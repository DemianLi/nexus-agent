//! 宿主對外的 HTTPS：密碼學實作固定用 ring，信任的根只來自設定指定的 PEM 檔，不讀系統的信任庫。
//! 宿主裡要 HTTP 客戶端的地方都經 [`http_client`]，代理照 [`crate::proxy`] 的政策；`tests/tls.rs` 掃原始碼，擋掉幾種已知的繞過寫法（清單在那個測試）。

use crate::proxy::ProxyPolicy;
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::CertificateDer;
use rustls::{ClientConfig, RootCertStore};
use std::cell::Cell;
use std::future::Future;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

/// 從 `roots` 這個 PEM 檔讀根憑證，建一份用 ring 的 TLS 設定。檔裡沒有任何一張憑證、或有一張認不得，都回錯。
pub fn client_config(roots: &Path) -> Result<ClientConfig, String> {
    let shown = roots.display();
    let mut store = RootCertStore::empty();
    let certs = CertificateDer::pem_file_iter(roots)
        .map_err(|err| format!("讀不了根憑證檔 {shown}：{err}"))?;
    for (i, cert) in certs.enumerate() {
        let cert = cert.map_err(|err| format!("根憑證檔 {shown} 第 {} 張認不得：{err}", i + 1))?;
        store
            .add(cert)
            .map_err(|err| format!("根憑證檔 {shown} 第 {} 張認不得：{err}", i + 1))?;
    }
    if store.is_empty() {
        return Err(format!("根憑證檔 {shown} 裡沒有憑證"));
    }
    with_roots(store)
}

/// 沒設根憑證（`NODE_EXTRA_CA_CERTS` 沒設）時用的 TLS 設定：信任庫是空的，任何 HTTPS 伺服器（含 https 的代理）都驗不過。stdio，以及直連或走 http 代理的純 HTTP 不經 TLS，不受影響。
/// 設了卻讀不了、空檔、認不得的，[`client_config`] 回錯；呼叫端（`mcp` 插件）把它降成這一份空信任庫並記下原因，不讓整個插件起不來。
pub fn empty_client_config() -> Result<ClientConfig, String> {
    with_roots(RootCertStore::empty())
}

fn with_roots(store: RootCertStore) -> Result<ClientConfig, String> {
    ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
        .with_safe_default_protocol_versions()
        .map_err(|err| format!("TLS 設定建不起來：{err}"))
        .map(|builder| builder.with_root_certificates(store).with_no_client_auth())
}

/// 一次請求跟著轉址走過什麼。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Redirected {
    No,
    /// 只有 307、308：照語意，轉走的那一站沒有處理。
    Resent,
    /// 有 301、302、303：`POST` 變成 `GET`，轉走的那一站可能已經處理完。
    Answered,
}

tokio::task_local! {
    static REDIRECTED: Cell<Redirected>;
}

/// 跑 `request`，一併回它跟著轉址走過什麼。只看得到在這個 future 裡直接送的請求，`spawn` 出去的看不到。
pub async fn watch_redirects<T>(request: impl Future<Output = T>) -> (T, Redirected) {
    REDIRECTED
        .scope(Cell::new(Redirected::No), async {
            let output = request.await;
            (output, REDIRECTED.with(Cell::get))
        })
        .await
}

/// 最多跟幾次轉址，同 reqwest 的預設。
const MAX_REDIRECTS: usize = 10;

/// 照 reqwest 的預設跟轉址，順便記給 [`watch_redirects`]。
fn redirect_policy() -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(|attempt| {
        // `previous` 的第一個是原本的網址，不是轉址。
        if attempt.previous().len() > MAX_REDIRECTS {
            return attempt.error("too many redirects");
        }
        let resent = matches!(attempt.status().as_u16(), 307 | 308);
        let _ = REDIRECTED.try_with(|seen| {
            if !resent {
                seen.set(Redirected::Answered);
            } else if seen.get() == Redirected::No {
                seen.set(Redirected::Resent);
            }
        });
        attempt.follow()
    })
}

/// 用 [`client_config`] 的設定建 HTTP 客戶端，照 `proxy` 走代理（[`crate::proxy`]）。
/// 只認 `proxy` 這份政策，不讀環境變數：一律先 `.no_proxy()` 關掉 reqwest 自己讀的環境代理，有代理時再裝 `Proxy::custom`。
/// 經 CONNECT 隧道的 HTTPS 一樣用這份 TLS 設定驗伺服器。
/// 不留閒置連線：server 收掉閒置連線時，剛好送在上面的 `tools/call` 會失敗，而呼叫可能有副作用，不能重送。
/// `connect_timeout` 只管建立連線（解名字、TCP、代理的隧道、TLS），連上之後多久回不歸它管。跟著轉址走的每一站各算一次，所以到了不一定是「請求還沒送出」，要看 [`watch_redirects`]。
pub fn http_client(
    config: ClientConfig,
    proxy: &ProxyPolicy,
    connect_timeout: Duration,
) -> Result<reqwest::Client, String> {
    let builder = reqwest::Client::builder()
        .tls_backend_preconfigured(config)
        .no_proxy()
        .connect_timeout(connect_timeout)
        .redirect(redirect_policy())
        .pool_max_idle_per_host(0);
    let builder = if proxy.is_direct() {
        builder
    } else {
        let policy = proxy.clone();
        builder.proxy(reqwest::Proxy::custom(move |url| {
            policy.proxy_for(url).cloned()
        }))
    };
    builder
        .build()
        .map_err(|err| format!("HTTP 客戶端建不起來：{err}"))
}

/// 建 [`http_client`] 要的 TLS 設定與代理政策：建立連線的期限每台 server 不同，所以客戶端到連線當下才建。
#[derive(Clone)]
pub struct HttpClients {
    config: ClientConfig,
    proxy: ProxyPolicy,
}

impl HttpClients {
    pub fn new(config: ClientConfig, proxy: ProxyPolicy) -> HttpClients {
        HttpClients { config, proxy }
    }

    /// # Errors
    /// 客戶端建不起來。
    pub fn client(&self, connect_timeout: Duration) -> Result<reqwest::Client, String> {
        http_client(self.config.clone(), &self.proxy, connect_timeout)
    }
}
