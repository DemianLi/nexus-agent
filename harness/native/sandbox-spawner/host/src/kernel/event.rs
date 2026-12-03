//! 插件之間的事件。
//!
//! # 事件型別
//!
//! 事件型別是名稱、schema 雜湊與固定的派發模式（[`EventKey`]）。Rust 型別由 [`Event`] 的常數給；插件的 manifest 用 `events`
//! 宣告同一把鍵（[`super::Spec::from_manifest`]）。宣告了某個名稱的插件，用鍵不同的 Rust 型別登記或送出回
//! [`KernelError::EventMismatch`]；沒宣告的名稱不查。用錯模式（例如對 waterfall 事件呼叫 `emit`）回 [`KernelError::WrongMode`]。
//!
//! # 三種派發
//!
//! - emit、serial：listener 收 `&E`，一個回完才呼叫下一個。本地 listener 全是同步呼叫，兩種跑起來一樣。
//! - waterfall：listener 收前一個的結果、回下一個。停在第一個沒做完的（回錯或被重入），後面的不呼叫；
//!   呼叫方拿到 [`Flow::Stopped`]，帶最後一個做完的結果，內核另記一筆 [`KernelEvent::WaterfallStopped`]。
//!
//! # 共同規則
//!
//! - listener 收到的是同一個 Rust 型別的事件，名稱一樣、型別不同的不會收到。
//! - 派發時先取一份 listener 的固定快照，派發途中新登記或收掉的，不影響這一次。
//! - 呼叫順序照期望樹：父在子前面，同層照列在樹上的先後；不是照列掛的排在列後面、照掛上的先後。提交切換之前，候選排在
//!   同層現行的列後面。同一個 fiber 的照登記先後。fiber 重新 apply 不換位置。
//! - 每個 listener 各自接錯：回錯寫一筆 [`KernelEvent::ListenerFailed`]，emit 與 serial 的其他 listener 照跑，送的一方不會收到這個錯。
//! - listener 派發途中又觸發自己（重入）時，那一次不呼叫它，記成 `ListenerFailed`。
//! - 訂閱可以帶 [`SubscribeOptions`]：`from` 在呼叫前比送出方的主體前綴，不符的當作沒訂；`once` 在第一次呼叫之前註銷。
//!   送出方的主體是發事件那個 fiber 的主體，宿主送的是空主體。
//! - `internal/` 開頭的名稱只給內核用：插件不能登記、也不能送。內核自己的事件走 [`super::Kernel::drain_events`]。

use std::any::{Any, TypeId};
use std::borrow::Cow;
use std::cell::RefCell;
use std::fmt;
use std::rc::Rc;
use std::time::Instant;

use super::fiber::Entry;
use super::{Cx, FiberId, GraphChange, Kernel, KernelError, KernelEvent, PluginError, Subject};

/// 派發模式。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Emit,
    Serial,
    Waterfall,
}

impl Mode {
    pub(crate) fn name(self) -> &'static str {
        match self {
            Mode::Emit => "emit",
            Mode::Serial => "serial",
            Mode::Waterfall => "waterfall",
        }
    }

    pub(crate) fn parse(text: &str) -> Option<Mode> {
        [Mode::Emit, Mode::Serial, Mode::Waterfall]
            .into_iter()
            .find(|m| m.name() == text)
    }
}

/// 插件之間的事件。`NAME` 不能以 `internal/` 開頭。
pub trait Event: Any {
    const NAME: &'static str;
    const SCHEMA_HASH: &'static str = "";
    const MODE: Mode = Mode::Emit;
}

/// `MODE` 是 [`Mode::Waterfall`] 的事件。
pub trait WaterfallEvent: Event {
    /// 派發停下時寫進 [`KernelEvent::WaterfallStopped`] 的文字。宿主可能把它寫進 log，秘密不要放。
    fn record(&self) -> String;
}

/// 事件型別的鍵。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EventKey {
    pub name: Cow<'static, str>,
    pub schema_hash: Cow<'static, str>,
    pub mode: Mode,
}

impl EventKey {
    pub fn of<E: Event>() -> EventKey {
        EventKey {
            name: Cow::Borrowed(E::NAME),
            schema_hash: Cow::Borrowed(E::SCHEMA_HASH),
            mode: E::MODE,
        }
    }
}

impl fmt::Display for EventKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "{}（{}，schema 雜湊「{}」）",
            self.name,
            self.mode.name(),
            self.schema_hash
        )
    }
}

/// 一次 waterfall 的結果。
#[derive(Debug, PartialEq, Eq)]
pub enum Flow<E> {
    /// 每個 listener 都做完了；沒有 listener 時是送進去的值。
    Completed(E),
    /// 停在某個 listener，帶最後一個做完的結果。
    Stopped(E),
}

/// 訂閱的選項。
#[derive(Debug, Clone, Default)]
pub struct SubscribeOptions {
    /// 只呼叫一次，回錯也算。
    pub once: bool,
    /// 只收送出方主體以它開頭的事件。
    pub from: Option<Subject>,
}

pub const RESERVED_PREFIX: &str = "internal/";

pub(crate) type NotifyFn = dyn for<'a> FnMut(&mut Cx<'a>, &dyn Any) -> Result<(), PluginError>;

pub(crate) type TransformFn =
    dyn for<'a> FnMut(&mut Cx<'a>, &dyn Any) -> Result<Box<dyn Any>, PluginError>;

#[derive(Clone)]
pub(crate) enum Callback {
    Notify(Rc<RefCell<NotifyFn>>),
    Transform(Rc<RefCell<TransformFn>>),
}

pub(crate) struct Listener {
    pub id: u64,
    pub name: &'static str,
    pub type_id: TypeId,
    pub owner: FiberId,
    pub options: SubscribeOptions,
    pub callback: Callback,
}

struct Picked {
    id: u64,
    owner: FiberId,
    once: bool,
    callback: Callback,
}

enum Called<R> {
    /// `once` 的訂閱已經被這次派發裡更早的巢狀派發用掉。
    Spent,
    Failed,
    Done(R),
}

const WRONG_PAYLOAD: &str = "事件型別不符";

fn check_name(name: &'static str) -> Result<(), KernelError> {
    if name.starts_with(RESERVED_PREFIX) {
        Err(KernelError::Reserved { event: name })
    } else {
        Ok(())
    }
}

impl Kernel {
    /// 登記或送出 `E` 之前的檢查。`fiber` 是做這件事的插件，宿主是 `None`；`fits` 是呼叫的這個入口收不收 `E` 的模式。
    pub(crate) fn check_event<E: Event>(
        &self,
        fiber: Option<FiberId>,
        fits: impl FnOnce(Mode) -> bool,
    ) -> Result<(), KernelError> {
        check_name(E::NAME)?;
        if !fits(E::MODE) {
            return Err(KernelError::WrongMode {
                event: E::NAME,
                mode: E::MODE,
            });
        }
        let actual = EventKey::of::<E>();
        let declared = fiber
            .and_then(|id| self.fiber(id))
            .and_then(|f| f.spec.as_ref())
            .and_then(|spec| spec.events.iter().find(|k| k.name == E::NAME));
        match declared {
            Some(declared) if *declared != actual => Err(KernelError::EventMismatch {
                declared: Box::new(declared.clone()),
                actual: Box::new(actual),
            }),
            _ => Ok(()),
        }
    }

    pub(crate) fn add_listener<E: Event>(
        &mut self,
        owner: FiberId,
        options: SubscribeOptions,
        callback: Callback,
    ) -> u64 {
        self.next_listener += 1;
        let id = self.next_listener;
        self.graph_log.append(GraphChange::Subscribed {
            owner,
            id,
            event: E::NAME,
        });
        self.listeners.push(Listener {
            id,
            name: E::NAME,
            type_id: TypeId::of::<E>(),
            owner,
            options,
            callback,
        });
        id
    }

    pub(crate) fn remove_listener(&mut self, id: u64) {
        let before = self.listeners.len();
        self.listeners.retain(|l| l.id != id);
        if self.listeners.len() != before {
            self.graph_log.append(GraphChange::Unsubscribed { id });
        }
    }

    fn snapshot_listeners<E: Event>(&self, source: &Subject) -> Vec<Picked> {
        let mut picked: Vec<&Listener> = self
            .listeners
            .iter()
            .filter(|l| l.name == E::NAME && l.type_id == TypeId::of::<E>())
            .filter(|l| {
                l.options
                    .from
                    .as_ref()
                    .is_none_or(|prefix| source.starts_with(prefix))
            })
            .collect();
        picked.sort_by_cached_key(|l| (self.tree_position(l.owner), l.id));
        picked
            .into_iter()
            .map(|l| Picked {
                id: l.id,
                owner: l.owner,
                once: l.options.once,
                callback: l.callback.clone(),
            })
            .collect()
    }

    /// 呼叫一個 listener：`once` 的先註銷，重入的不呼叫，錯誤記成 `ListenerFailed`。
    fn call_listener<F: ?Sized, R>(
        &mut self,
        picked: &Picked,
        callback: &RefCell<F>,
        event: &'static str,
        call: impl FnOnce(&mut F, &mut Cx<'_>) -> Result<R, PluginError>,
    ) -> Called<R> {
        let owner = picked.owner;
        let name = self.fiber_name(owner);
        if picked.once && !self.spend(picked) {
            return Called::Spent;
        }
        let Ok(mut f) = callback.try_borrow_mut() else {
            self.push_event(KernelEvent::ListenerFailed {
                fiber: owner,
                name,
                event,
                error: "listener 在派發途中被重入，這一次不呼叫".to_string(),
            });
            return Called::Failed;
        };
        let started = Instant::now();
        let result = call(
            &mut f,
            &mut Cx {
                kernel: self,
                fiber: owner,
            },
        );
        drop(f);
        self.note_slow(owner, event, started);
        match result {
            Ok(value) => Called::Done(value),
            Err(error) => {
                self.push_event(KernelEvent::ListenerFailed {
                    fiber: owner,
                    name,
                    event,
                    error: error.0,
                });
                Called::Failed
            }
        }
    }

    fn spend(&mut self, picked: &Picked) -> bool {
        if !self.listeners.iter().any(|l| l.id == picked.id) {
            return false;
        }
        self.remove_listener(picked.id);
        if let Some(f) = self.fiber_mut(picked.owner) {
            f.entries
                .retain(|e| !matches!(e, Entry::Listener(id) if *id == picked.id));
        }
        true
    }

    /// emit 與 serial。
    pub(crate) fn dispatch<E: Event>(&mut self, source: &Subject, event: &E) {
        for picked in self.snapshot_listeners::<E>(source) {
            if let Callback::Notify(callback) = &picked.callback {
                self.call_listener(&picked, callback, E::NAME, |f, cx| f(cx, event));
            }
        }
    }

    pub(crate) fn dispatch_waterfall<E: WaterfallEvent>(
        &mut self,
        source: &Subject,
        mut value: E,
    ) -> Flow<E> {
        let mut completed = 0;
        for picked in self.snapshot_listeners::<E>(source) {
            let Callback::Transform(callback) = &picked.callback else {
                continue;
            };
            let called = self.call_listener(&picked, callback, E::NAME, |f, cx| {
                f(cx, &value)?
                    .downcast::<E>()
                    .map_err(|_| WRONG_PAYLOAD.into())
            });
            match called {
                Called::Spent => {}
                Called::Done(next) => {
                    value = *next;
                    completed += 1;
                }
                Called::Failed => {
                    let name = self.fiber_name(picked.owner);
                    self.push_event(KernelEvent::WaterfallStopped {
                        fiber: picked.owner,
                        name,
                        event: E::NAME,
                        completed,
                        output: value.record(),
                    });
                    return Flow::Stopped(value);
                }
            }
        }
        Flow::Completed(value)
    }

    pub(crate) fn note_slow(&mut self, owner: FiberId, what: &str, started: Instant) {
        let elapsed = started.elapsed();
        if elapsed > self.limits.slow_callback {
            let name = self.fiber_name(owner);
            self.push_event(KernelEvent::SlowCallback {
                fiber: owner,
                name,
                what: what.to_string(),
                elapsed,
            });
        }
    }
}
