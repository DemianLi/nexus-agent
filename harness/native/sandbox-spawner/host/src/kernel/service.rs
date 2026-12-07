//! 服務：以名稱登記、以型別取用；以及插件宣告依賴時用的 semver 範圍。
//!
//! 服務表全樹只有一份，同一個名字、同一個主體同一時間只能有一個提供者；不同主體各有一份，互不可見，誰綁得到誰見 [`super::binding`]
//! （提交中的候選另外暫存，見 [`super::Kernel::commit`]）；不同型別可以用同一個 `NAME`。取用時同時核名稱與 [`TypeId`]：
//! 名稱對、型別不對回 [`KernelError::TypeMismatch`]，不會拿錯型別的值。
//!
//! 每個實體帶一把 [`ServiceKey`]：介面 id、版本、schema 雜湊。取用時先核鍵再核型別：
//! 介面 id 相同而版本或雜湊不同回 [`KernelError::ContractMismatch`]（附雙方的鍵）。

use std::any::{Any, TypeId};
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::fmt;
use std::sync::{Mutex, PoisonError};

use super::binding::Subject;
use super::{FiberId, KernelError};

/// 可以登記進樹的服務。`NAME` 是插件 `inject` 宣告時用的名字。
pub trait Service: Any {
    const NAME: &'static str;
    /// 介面版本，進 [`ServiceKey`]。編進執行檔的服務沒寫就是 `0.0.0`。
    const VERSION: &'static str = "0.0.0";
    /// 介面 schema 的雜湊，進 [`ServiceKey`]。沒寫就是空字串。
    const SCHEMA_HASH: &'static str = "";
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct ServiceKey {
    pub interface: String,
    pub version: String,
    pub schema_hash: String,
}

impl ServiceKey {
    pub fn new(interface: &str, version: &str, schema_hash: &str) -> ServiceKey {
        ServiceKey {
            interface: interface.to_string(),
            version: version.to_string(),
            schema_hash: schema_hash.to_string(),
        }
    }

    pub fn of<S: Service>() -> ServiceKey {
        ServiceKey::new(S::NAME, S::VERSION, S::SCHEMA_HASH)
    }
}

impl fmt::Display for ServiceKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "{}@{}#{}",
            self.interface, self.version, self.schema_hash
        )
    }
}

/// 插件對一個服務的依賴宣告。`range` 是 semver 範圍，掛載時解析，不合法就拒絕那一列；`None` 是不限版本。
/// 有寫範圍（`"*"` 也算）時，沒有版本的提供者一律不符合。
///
/// `optional` 是選配依賴：綁不到也照常 apply（[`super::Cx::unbound`] 列得出它）；之後出現綁得上的提供者，epoch 變了就重載接上，
/// 綁著的提供者失效也一樣重載。必填的（預設）綁不到就停在等待。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Inject {
    pub name: Cow<'static, str>,
    pub range: Option<Cow<'static, str>>,
    pub optional: bool,
    /// 宣告了 `provider: host`：這個依賴由宿主提供的介面（組合行程的 `HOST_SERVICES`），不是樹上別的列。
    pub host: bool,
}

impl Inject {
    pub const fn new(name: &'static str) -> Inject {
        Inject {
            name: Cow::Borrowed(name),
            range: None,
            optional: false,
            host: false,
        }
    }

    pub const fn optional(mut self) -> Inject {
        self.optional = true;
        self
    }

    pub const fn host(mut self) -> Inject {
        self.host = true;
        self
    }

    pub fn owned(name: &str, range: Option<&str>) -> Inject {
        Inject {
            name: Cow::Owned(name.to_string()),
            range: range.map(|r| Cow::Owned(r.to_string())),
            optional: false,
            host: false,
        }
    }

    pub const fn with_range(name: &'static str, range: &'static str) -> Inject {
        Inject {
            name: Cow::Borrowed(name),
            range: Some(Cow::Borrowed(range)),
            optional: false,
            host: false,
        }
    }
}

/// 列在 manifest 宣告提供的一個服務。名字是執行期讀進來的，經 [`intern`] 變成服務表要的 `&'static str`。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Provision {
    pub name: &'static str,
    pub version: Version,
}

const MAX_DECLARED_NAMES: usize = 1024;

pub(crate) fn intern(name: &str) -> Option<&'static str> {
    static NAMES: Mutex<Option<HashSet<&'static str>>> = Mutex::new(None);
    let mut guard = NAMES.lock().unwrap_or_else(PoisonError::into_inner);
    let names = guard.get_or_insert_with(HashSet::new);
    if let Some(found) = names.get(name) {
        return Some(found);
    }
    if names.len() >= MAX_DECLARED_NAMES {
        return None;
    }
    let kept: &'static str = Box::leak(name.to_string().into_boxed_str());
    names.insert(kept);
    Some(kept)
}

/// 一次 provide 的實體。`uid` 每次 provide 都不同，依賴它的 fiber 用它算 epoch：提供者換手，epoch 就跟著變。
pub(crate) struct Impl {
    pub name: &'static str,
    pub type_id: TypeId,
    pub key: ServiceKey,
    pub value: Box<dyn Any>,
    pub owner: FiberId,
    /// 提供者 fiber 的主體：同名的唯一性與消費者看不看得到都看它。
    pub subject: Subject,
    /// 共享給哪個主體前綴；`None` 是只給同主體。
    pub share: Option<Subject>,
    pub version: Option<Version>,
    /// 目前 committed 了這個實體的 fiber。不是空的，提供者就不能收掉自己的 effect。
    pub dependents: Vec<FiberId>,
    /// 用 `expose` 提供的才有：宿主照名字把它當成過橋的服務叫。
    pub remote: Option<super::remote::AsRemote>,
}

#[derive(Default)]
pub(crate) struct Store {
    impls: HashMap<u64, Impl>,
    by_name: HashMap<(&'static str, Subject), u64>,
    next_uid: u64,
}

impl Store {
    /// 登記一個實體，回它的 uid；同名同主體已經有人提供時回那一個的 uid。
    pub fn insert(&mut self, imp: Impl) -> Result<u64, u64> {
        if let Some(&uid) = self.by_name.get(&(imp.name, imp.subject.clone())) {
            return Err(uid);
        }
        self.next_uid += 1;
        let uid = self.next_uid;
        self.by_name.insert((imp.name, imp.subject.clone()), uid);
        self.impls.insert(uid, imp);
        Ok(uid)
    }

    pub fn insert_staged(&mut self, imp: Impl) -> u64 {
        self.next_uid += 1;
        let uid = self.next_uid;
        self.impls.insert(uid, imp);
        uid
    }

    pub fn publish(&mut self, uid: u64) -> Option<u64> {
        let imp = self.impls.get(&uid)?;
        self.by_name.insert((imp.name, imp.subject.clone()), uid)
    }

    pub fn remove(&mut self, uid: u64) -> Option<Impl> {
        let removed = self.impls.remove(&uid)?;
        let key = (removed.name, removed.subject.clone());
        if self.by_name.get(&key) == Some(&uid) {
            self.by_name.remove(&key);
        }
        Some(removed)
    }

    /// 名字表指著的、同名同主體的那一個實體。
    pub fn uid_of(&self, name: &str, subject: &Subject) -> Option<u64> {
        self.by_name
            .iter()
            .find(|((n, s), _)| *n == name && s == subject)
            .map(|(_, uid)| *uid)
    }

    /// 名字表指著的、同名的所有實體（每個主體一個），照 uid 排。
    pub fn published(&self, name: &str) -> Vec<u64> {
        let mut uids: Vec<u64> = self
            .by_name
            .iter()
            .filter(|((n, _), _)| *n == name)
            .map(|(_, uid)| *uid)
            .collect();
        uids.sort_unstable();
        uids
    }

    /// 這個 fiber 提供的、這個名字的實體。
    pub fn of_owner(&self, name: &str, owner: FiberId) -> Option<u64> {
        let mut uids: Vec<u64> = self
            .impls
            .iter()
            .filter(|(_, i)| i.name == name && i.owner == owner)
            .map(|(uid, _)| *uid)
            .collect();
        uids.sort_unstable();
        uids.first().copied()
    }

    pub fn get(&self, uid: u64) -> Option<&Impl> {
        self.impls.get(&uid)
    }

    pub fn get_mut(&mut self, uid: u64) -> Option<&mut Impl> {
        self.impls.get_mut(&uid)
    }

    pub fn values(&self) -> impl Iterator<Item = &Impl> {
        self.impls.values()
    }

    pub fn iter_mut(&mut self) -> impl Iterator<Item = (u64, &mut Impl)> {
        self.impls.iter_mut().map(|(&uid, imp)| (uid, imp))
    }
}

fn check_key<S: Service>(imp: &Impl) -> Result<(), KernelError> {
    let wanted = ServiceKey::of::<S>();
    if imp.key.version != wanted.version || imp.key.schema_hash != wanted.schema_hash {
        return Err(KernelError::ContractMismatch {
            service: S::NAME,
            provided: Box::new(imp.key.clone()),
            wanted: Box::new(wanted),
        });
    }
    Ok(())
}

pub(crate) fn downcast<S: Service>(imp: &Impl) -> Result<&S, KernelError> {
    check_key::<S>(imp)?;
    if imp.type_id != TypeId::of::<S>() {
        return Err(KernelError::TypeMismatch { service: S::NAME });
    }
    imp.value
        .downcast_ref::<S>()
        .ok_or(KernelError::TypeMismatch { service: S::NAME })
}

pub(crate) fn downcast_mut<S: Service>(imp: &mut Impl) -> Result<&mut S, KernelError> {
    check_key::<S>(imp)?;
    if imp.type_id != TypeId::of::<S>() {
        return Err(KernelError::TypeMismatch { service: S::NAME });
    }
    imp.value
        .downcast_mut::<S>()
        .ok_or(KernelError::TypeMismatch { service: S::NAME })
}

/// `主.次.修`，三段都是十進位整數，不帶前導 0。不收 pre-release 與 build metadata：契約檢查只比這三段。
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Version {
    pub major: u64,
    pub minor: u64,
    pub patch: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SemverError(pub String);

impl fmt::Display for SemverError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl Version {
    pub fn parse(text: &str) -> Result<Version, SemverError> {
        let bad = || SemverError(format!("版本「{text}」不是「主.次.修」"));
        let parts: Vec<&str> = text.split('.').collect();
        if parts.len() != 3 {
            return Err(bad());
        }
        let mut nums = [0u64; 3];
        for (slot, part) in nums.iter_mut().zip(&parts) {
            if part.is_empty()
                || !part.bytes().all(|b| b.is_ascii_digit())
                || (part.len() > 1 && part.starts_with('0'))
            {
                return Err(bad());
            }
            *slot = part.parse().map_err(|_| bad())?;
        }
        Ok(Version {
            major: nums[0],
            minor: nums[1],
            patch: nums[2],
        })
    }
}

impl fmt::Display for Version {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}.{}.{}", self.major, self.minor, self.patch)
    }
}

/// 收得下的範圍寫法：`*`、`1.2.3`（完全相等）、`^1.2.3`、`~1.2.3`、`>=1.2.3`。`^` 與 `~` 的意思同 npm。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Range {
    Any,
    Exact(Version),
    Caret(Version),
    Tilde(Version),
    AtLeast(Version),
}

impl Range {
    pub fn parse(text: &str) -> Result<Range, SemverError> {
        let text = text.trim();
        if text == "*" {
            return Ok(Range::Any);
        }
        if let Some(rest) = text.strip_prefix(">=") {
            return Ok(Range::AtLeast(Version::parse(rest)?));
        }
        if let Some(rest) = text.strip_prefix('^') {
            return Ok(Range::Caret(Version::parse(rest)?));
        }
        if let Some(rest) = text.strip_prefix('~') {
            return Ok(Range::Tilde(Version::parse(rest)?));
        }
        Ok(Range::Exact(Version::parse(text)?))
    }

    pub fn satisfies(&self, v: Version) -> bool {
        match *self {
            Range::Any => true,
            Range::Exact(want) => v == want,
            Range::AtLeast(want) => v >= want,
            Range::Tilde(want) => v.major == want.major && v.minor == want.minor && v >= want,
            Range::Caret(want) => {
                if v < want {
                    false
                } else if want.major > 0 {
                    v.major == want.major
                } else if want.minor > 0 {
                    v.major == 0 && v.minor == want.minor
                } else {
                    v == want
                }
            }
        }
    }
}
