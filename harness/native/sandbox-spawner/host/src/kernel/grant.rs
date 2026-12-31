//! 能力授權：政策表與綁定參數、委派只縮小、封住與撤銷主體前綴。
//!
//! 授權以字串為鍵（服務名、方法名），身分是呼叫它的 fiber，不發可以傳來傳去的 handle 值。
//!
//! - **政策表** [`Policy`]：誰（插件名加主體前綴，或宿主）能對哪個服務（可再限定提供者那一列）做什麼（[`Scope`]）。
//!   沒裝政策表時，綁定與讀服務照舊只看擁有者；裝了之後沒列到的一律拒絕。只能在掛任何插件之前裝，所以綁定成立之後授權不會變。
//! - **呼叫檢查** [`Kernel::authorize`]：看得到方法名的檢查點，成功把這次呼叫的 [`Scope`] 交回呼叫它的人（送到提供者手上還沒接）。
//!   `Cx::service` 拿到的是型別值，內核看不到呼叫了哪個方法，所以型別取用是整個服務的授權；只有走 `authorize` 的呼叫才比到方法。
//! - **誰從政策表拿授權**：只有宿主組出來的列（往上每一層都是根或 group）。插件自己掛的子插件（包括它 `load` 的列）
//!   名字是掛它的插件取的，政策表不認（`provider` 欄也一樣）；它只有父明確委派給它的授權（`authorize` 對它不論有沒有裝政策表都只看委派）。
//! - **委派** `Cx::delegate`：只給直接的子 fiber，範圍必須整個落在委派者的範圍裡。每次用的時候沿委派鏈往上重查，
//!   父的綁定沒了，回 [`KernelError::Expired`]（父重新裝載時子插件隨之收掉，舊委派跟著沒了）。換掉給某個子 fiber 的委派時，它往下委派出去的一併失效，不會復活。
//! - **封住** [`Kernel::seal`]：主體前綴一經封住不能解開。底下的 fiber 卸載後停在 [`super::Health::Sealed`]，不再 apply；
//!   它們持有的與指向它們的授權當下就回 `Expired`，不等下一次 `run`。「重起中」是 `Loading`／`Unloading`，「已封住」是 `Sealed`。
//!   子插件與 group 的列是父的 effect，隨父卸載收掉，所以留在樹上顯示 `Sealed` 的是封住範圍裡最上層的那幾列。

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

use super::binding::{may_bind, Subject};
use super::config::ConfigError;
use super::{Cx, FiberId, Kernel, KernelError, KernelEvent, State};

/// 一項授權能做到哪：方法、路徑範圍、配額。沒限制的那一項是「全部」。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Scope {
    methods: Option<BTreeSet<String>>,
    paths: Option<BTreeSet<Vec<String>>>,
    limits: BTreeMap<String, u64>,
}

fn segments(path: &str) -> Option<Vec<String>> {
    let path = path.strip_prefix('/').unwrap_or(path);
    if path.is_empty() {
        return Some(Vec::new());
    }
    path.split('/')
        .map(|s| (!matches!(s, "" | "." | "..")).then(|| s.to_string()))
        .collect()
}

impl Scope {
    /// 不限方法、路徑與配額。
    pub fn all() -> Scope {
        Scope::default()
    }

    pub fn methods(mut self, methods: &[&str]) -> Scope {
        self.methods = Some(methods.iter().map(|m| m.to_string()).collect());
        self
    }

    /// 只在這些路徑底下（含本身）。
    pub fn paths(mut self, paths: &[&str]) -> Result<Scope, ConfigError> {
        self.paths = Some(
            paths
                .iter()
                .map(|p| segments(p).ok_or_else(|| ConfigError(format!("路徑「{p}」不合法"))))
                .collect::<Result<_, _>>()?,
        );
        Ok(self)
    }

    /// 配額上限；沒設的名字是不限。
    pub fn limit(mut self, name: &str, max: u64) -> Scope {
        self.limits.insert(name.to_string(), max);
        self
    }

    pub fn allows_method(&self, method: &str) -> bool {
        self.methods.as_ref().is_none_or(|m| m.contains(method))
    }

    /// 不合法的路徑一律不許，就算範圍不限路徑。
    pub fn allows_path(&self, path: &str) -> bool {
        let Some(path) = segments(path) else {
            return false;
        };
        self.paths
            .as_ref()
            .is_none_or(|ps| ps.iter().any(|p| path.starts_with(p)))
    }

    pub fn max(&self, name: &str) -> Option<u64> {
        self.limits.get(name).copied()
    }

    /// `other` 能做的每一件事，`self` 都能做。
    pub fn covers(&self, other: &Scope) -> bool {
        let methods = match (&self.methods, &other.methods) {
            (None, _) => true,
            (Some(_), None) => false,
            (Some(mine), Some(theirs)) => theirs.is_subset(mine),
        };
        let paths = match (&self.paths, &other.paths) {
            (None, _) => true,
            (Some(_), None) => false,
            (Some(mine), Some(theirs)) => {
                theirs.iter().all(|t| mine.iter().any(|m| t.starts_with(m)))
            }
        };
        let limits = self
            .limits
            .iter()
            .all(|(name, max)| other.limits.get(name).is_some_and(|t| t <= max));
        methods && paths && limits
    }
}

/// 政策表一列的消費者。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Consumer {
    /// 宿主以框架的身分讀服務（[`Kernel::service_for`] 等）。型別讀取是整個服務，這一列的方法範圍不起作用。
    Host,
    /// 名叫 `name`、主體以 `subject` 開頭的插件列。
    Plugin { name: String, subject: Subject },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Rule {
    pub consumer: Consumer,
    pub service: String,
    /// 只認這個名字的提供者列；`None` 是任何一個。
    pub provider: Option<String>,
    pub scope: Scope,
}

/// 政策表。同一個消費者與服務有多列符合時，取最前面那一列。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Policy {
    pub rules: Vec<Rule>,
}

/// [`KernelError::Denied`] 與 [`KernelEvent::AccessDenied`] 的原因。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Denial {
    /// 主體不同、也不在提供者共享的前綴底下。
    Owner { consumer: String, provider: String },
    /// 政策表沒有讓這個消費者綁這個提供者。
    Policy { consumer: String, provider: String },
    /// 呼叫的方法不在授權範圍裡。
    Method(String),
    /// 沒有這個服務的授權。
    NotGranted,
    /// 委派要的範圍超出委派者自己的。
    Wider,
    /// 只能委派給直接的子 fiber。
    NotChild,
}

impl fmt::Display for Denial {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Denial::Owner { consumer, provider } => write!(
                f,
                "消費者的主體是 {consumer}，提供者的主體是 {provider}，沒有共享給它"
            ),
            Denial::Policy { consumer, provider } => {
                write!(f, "政策表沒有讓 {consumer} 取用 {provider} 提供的")
            }
            Denial::Method(method) => write!(f, "方法 {method} 不在授權範圍"),
            Denial::NotGranted => f.write_str("沒有授權"),
            Denial::Wider => f.write_str("委派的範圍超出自己的"),
            Denial::NotChild => f.write_str("只能委派給直接的子插件"),
        }
    }
}

#[derive(Clone, Copy)]
enum Reader {
    Host,
    Fiber(FiberId),
}

struct Delegation {
    from: FiberId,
    to: FiberId,
    service: String,
    scope: Scope,
    revoked: bool,
}

#[derive(Default)]
pub(crate) struct Grants {
    policy: Option<Policy>,
    sealed: Vec<Subject>,
    delegations: Vec<Delegation>,
    #[cfg(feature = "test-hooks")]
    allow_wider: bool,
}

impl Grants {
    pub(crate) fn subject_sealed(&self, subject: &Subject) -> bool {
        self.sealed.iter().any(|p| subject.starts_with(p))
    }
}

impl Kernel {
    /// 裝政策表。樹上已經有根以外的 fiber 就回 [`KernelError::PolicyAfterMount`]。
    pub fn set_policy(&mut self, policy: Policy) -> Result<(), KernelError> {
        if self.ids().len() > 1 {
            return Err(KernelError::PolicyAfterMount);
        }
        self.grants.policy = Some(policy);
        Ok(())
    }

    /// 只給測試的突變：之後的委派不比範圍，讓不變量 I6 的模擬證明它會紅。出貨的建置沒有（`test-hooks`）。
    #[cfg(feature = "test-hooks")]
    pub fn allow_wider_delegations(&mut self) {
        self.grants.allow_wider = true;
    }

    /// 封住並撤銷主體前綴 `prefix`：對話結束（空路徑是整棵樹）、登出或停用帳號。不能解開。授權當下就失效；
    /// 底下的 fiber 在之後的 [`Kernel::run`] 卸載。之後在底下登記任何東西、接線、委派都回 [`KernelError::Expired`]。
    pub fn seal(&mut self, prefix: &Subject) {
        if self.grants.subject_sealed(prefix) {
            return;
        }
        self.grants.sealed.push(prefix.clone());
        self.push_event(KernelEvent::Sealed {
            prefix: prefix.to_string(),
        });
        for id in self.ids() {
            if self.is_sealed(id) {
                self.dirty.push_back(id);
            }
        }
    }

    /// 這個 fiber 的主體在不在封住的前綴底下。
    pub fn is_sealed(&self, id: FiberId) -> bool {
        self.fiber(id)
            .is_some_and(|f| self.grants.subject_sealed(&f.subject))
    }

    pub(crate) fn serving(&self, id: FiberId) -> bool {
        self.fiber(id).is_some_and(|f| f.state == State::Active) && !self.is_sealed(id)
    }

    fn host_authored(&self, id: FiberId) -> bool {
        let mut at = self.fiber(id).and_then(|f| f.parent);
        while let Some(parent) = at {
            let Some(f) = self.fiber(parent) else {
                return false;
            };
            if f.parent.is_some() && f.group_rows.is_none() {
                return false;
            }
            at = f.parent;
        }
        true
    }

    fn policy_scope(&self, reader: Reader, uid: u64) -> Option<Scope> {
        let imp = self.store.get(uid)?;
        self.scope_between(reader, imp.name, imp.owner)
    }

    fn scope_between(&self, reader: Reader, service: &str, owner: FiberId) -> Option<Scope> {
        let Some(policy) = &self.grants.policy else {
            return Some(Scope::all());
        };
        let provider = self.fiber(owner)?;
        let consumer = match reader {
            Reader::Host => None,
            Reader::Fiber(id) => Some(self.fiber(id).filter(|_| self.host_authored(id))?),
        };
        policy
            .rules
            .iter()
            .find(|rule| {
                let who = match (&rule.consumer, consumer) {
                    (Consumer::Host, None) => true,
                    (Consumer::Plugin { name, subject }, Some(f)) => {
                        *name == f.name && f.subject.starts_with(subject)
                    }
                    _ => false,
                };
                who && rule.service == service
                    && rule
                        .provider
                        .as_ref()
                        .is_none_or(|p| *p == provider.name && self.host_authored(owner))
            })
            .map(|rule| rule.scope.clone())
    }

    pub(crate) fn policy_allows(&self, consumer: FiberId, uid: u64) -> bool {
        self.grants.policy.is_none() || self.policy_scope(Reader::Fiber(consumer), uid).is_some()
    }

    pub(crate) fn policy_allows_row(
        &self,
        consumer: FiberId,
        service: &str,
        provider: FiberId,
    ) -> bool {
        self.scope_between(Reader::Fiber(consumer), service, provider)
            .is_some()
    }

    pub(crate) fn host_allows(&self, uid: u64) -> bool {
        self.policy_scope(Reader::Host, uid).is_some()
    }

    fn grant_of(&self, id: FiberId, service: &str) -> Result<(u64, Scope), KernelError> {
        let f = self.fiber(id).ok_or(KernelError::Expired)?;
        if self.is_sealed(id) {
            return Err(KernelError::Expired);
        }
        let not_granted = || KernelError::Denied {
            service: service.to_string(),
            reason: Denial::NotGranted,
        };
        let (uid, scope) = if self.host_authored(id) {
            if !f.inject.iter().any(|(n, _)| n == service) {
                return Err(not_granted());
            }
            let (_, uid) = f
                .committed
                .iter()
                .find(|(n, _)| n == service)
                .ok_or(KernelError::Expired)?;
            if self.store.get(*uid).is_none() {
                return Err(KernelError::Expired);
            }
            (
                *uid,
                self.policy_scope(Reader::Fiber(id), *uid)
                    .ok_or_else(not_granted)?,
            )
        } else {
            let d = self
                .grants
                .delegations
                .iter()
                .find(|d| d.to == id && d.service == service)
                .ok_or_else(not_granted)?;
            let (uid, _) = self
                .grant_of(d.from, service)
                .map_err(|_| KernelError::Expired)?;
            if d.revoked {
                return Err(KernelError::Expired);
            }
            (uid, d.scope.clone())
        };
        let owner = self.store.get(uid).ok_or(KernelError::Expired)?.owner;
        if self.is_sealed(owner) {
            return Err(KernelError::Expired);
        }
        Ok((uid, scope))
    }

    /// `consumer` 能不能呼叫 `service` 的 `method`。可以就回它的範圍；被拒送一筆 [`KernelEvent::AccessDenied`]。
    /// 呼叫端自己要保證 `consumer` 是真正發出呼叫的那一列；插件用 [`Cx::authorize`]，身分是它自己。
    pub fn authorize(
        &mut self,
        consumer: FiberId,
        service: &str,
        method: &str,
    ) -> Result<Scope, KernelError> {
        let result = self.grant_of(consumer, service).and_then(|(_, scope)| {
            if scope.allows_method(method) {
                Ok(scope)
            } else {
                Err(KernelError::Denied {
                    service: service.to_string(),
                    reason: Denial::Method(method.to_string()),
                })
            }
        });
        self.audit_denied(consumer, &result);
        result
    }

    fn audit_denied<T>(&mut self, fiber: FiberId, result: &Result<T, KernelError>) {
        if let Err(KernelError::Denied { service, reason }) = result {
            let event = KernelEvent::AccessDenied {
                fiber,
                name: self.fiber_name(fiber),
                service: service.clone(),
                reason: reason.clone(),
            };
            self.push_event(event);
        }
    }

    fn delegate(
        &mut self,
        from: FiberId,
        to: FiberId,
        service: &str,
        scope: Scope,
    ) -> Result<(), KernelError> {
        self.can_register(from)?;
        let result = self.check_delegation(from, to, service, &scope);
        self.audit_denied(from, &result);
        result?;
        let mut delegations = std::mem::take(&mut self.grants.delegations);
        delegations.retain(|d| self.fiber(d.to).is_some() && !(d.to == to && d.service == service));
        let mut below = vec![to];
        while let Some(at) = below.pop() {
            for d in &mut delegations {
                if d.from == at && d.service == service && !d.revoked {
                    d.revoked = true;
                    below.push(d.to);
                }
            }
        }
        delegations.push(Delegation {
            from,
            to,
            service: service.to_string(),
            scope,
            revoked: false,
        });
        self.grants.delegations = delegations;
        let event = KernelEvent::Delegated {
            from,
            to,
            name: self.fiber_name(to),
            service: service.to_string(),
        };
        self.push_event(event);
        Ok(())
    }

    fn check_delegation(
        &self,
        from: FiberId,
        to: FiberId,
        service: &str,
        scope: &Scope,
    ) -> Result<(), KernelError> {
        let deny = |reason| KernelError::Denied {
            service: service.to_string(),
            reason,
        };
        let child = self.fiber(to).ok_or(KernelError::UnknownFiber)?;
        if child.parent != Some(from) {
            return Err(deny(Denial::NotChild));
        }
        if self.is_sealed(to) {
            return Err(KernelError::Expired);
        }
        let (uid, mine) = self.grant_of(from, service)?;
        #[cfg(feature = "test-hooks")]
        let allow_wider = self.grants.allow_wider;
        #[cfg(not(feature = "test-hooks"))]
        let allow_wider = false;
        if !allow_wider && !mine.covers(scope) {
            return Err(deny(Denial::Wider));
        }
        let imp = self.store.get(uid).ok_or(KernelError::Expired)?;
        if !may_bind(&child.subject, &imp.subject, imp.share.as_ref()) {
            return Err(deny(Denial::Owner {
                consumer: child.subject.to_string(),
                provider: imp.subject.to_string(),
            }));
        }
        Ok(())
    }
}

impl Cx<'_> {
    /// 同 [`Kernel::authorize`]，消費者是這個 fiber 自己。
    pub fn authorize(&mut self, service: &str, method: &str) -> Result<Scope, KernelError> {
        self.kernel.authorize(self.fiber, service, method)
    }

    /// 把自己對 `service` 的授權縮成 `scope` 交給直接的子 fiber `child`，送一筆 [`KernelEvent::Delegated`]。
    /// 超出自己範圍、不是直接的子 fiber、子 fiber 的主體綁不到提供者都回 [`KernelError::Denied`]；整個拒絕，不取交集。
    /// 同一個子 fiber 同一個服務再委派一次是換掉。
    pub fn delegate(
        &mut self,
        child: FiberId,
        service: &str,
        scope: Scope,
    ) -> Result<(), KernelError> {
        self.kernel.delegate(self.fiber, child, service, scope)
    }
}
