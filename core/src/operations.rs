use serde_json::Value;
use std::{
    collections::{HashMap, hash_map::Entry},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::Notify;

type Error = (&'static str, &'static str);
pub const CANCELLED: Error = ("CANCELLED", "Core: operação cancelada ou fora do prazo.");
const INVALID: Error = (
    "INVALID_ARGUMENT",
    "Identificador ou prazo da operação inválido.",
);

pub struct Operation<'a> {
    id: &'a str,
    deadline: u64,
}

impl<'a> Operation<'a> {
    pub fn read(args: &'a Value) -> Result<Option<Self>, Error> {
        if args.get("operationId").is_none() && args.get("deadlineMs").is_none() {
            return Ok(None);
        }
        let id = args["operationId"]
            .as_str()
            .filter(|id| {
                id.len() == 36
                    && id
                        .bytes()
                        .all(|byte| byte.is_ascii_hexdigit() || byte == b'-')
            })
            .ok_or(INVALID)?;
        let deadline = args["deadlineMs"].as_u64().ok_or(INVALID)?;
        if deadline.saturating_sub(super::now_ms()) > crate::lab::timeouts().bridge_ms {
            return Err(INVALID);
        }
        Ok(Some(Self { id, deadline }))
    }
}

enum State {
    Running(Arc<Notify>),
    Cancelled,
    Finished,
}

#[derive(Default)]
pub struct Operations(Mutex<HashMap<String, (u64, State)>>);

impl Operations {
    pub fn cancel(&self, operation: Operation<'_>) -> &'static str {
        let now = super::now_ms();
        let mut entries = self.0.lock().expect("operation registry");
        entries.retain(|_, (expiry, state)| *expiry > now || matches!(state, State::Running(_)));
        if let Some((_, state)) = entries.get_mut(operation.id) {
            return match state {
                State::Running(signal) => {
                    signal.notify_one();
                    "requested"
                }
                State::Cancelled => "cancelled",
                State::Finished => "finished",
            };
        }
        if operation.deadline <= now {
            return "expired";
        }
        entries.insert(operation.id.into(), (operation.deadline, State::Cancelled));
        "cancelled"
    }

    pub async fn run<T>(
        &self,
        operation: Operation<'_>,
        work: impl Future<Output = Result<T, Error>>,
    ) -> Result<T, Error> {
        let signal = Arc::new(Notify::new());
        {
            let now = super::now_ms();
            if operation.deadline <= now {
                return Err(CANCELLED);
            }
            let mut entries = self.0.lock().expect("operation registry");
            entries
                .retain(|_, (expiry, state)| *expiry > now || matches!(state, State::Running(_)));
            match entries.entry(operation.id.into()) {
                Entry::Vacant(entry) => {
                    entry.insert((operation.deadline, State::Running(signal.clone())))
                }
                Entry::Occupied(entry) if matches!(entry.get().1, State::Cancelled) => {
                    return Err(CANCELLED);
                }
                Entry::Occupied(_) => {
                    return Err(("DUPLICATE_OPERATION", "Core: operação já recebida."));
                }
            };
        }
        let remaining = operation.deadline.saturating_sub(super::now_ms());
        let mut active = ActiveOperation {
            registry: self,
            id: operation.id,
            state: State::Cancelled,
        };
        if remaining == 0 {
            return Err(CANCELLED);
        }
        tokio::select! {
            biased;
            _ = signal.notified() => Err(CANCELLED),
            _ = tokio::time::sleep(Duration::from_millis(remaining)) => Err(CANCELLED),
            result = work => {
                active.state = State::Finished;
                result
            },
        }
    }
}

struct ActiveOperation<'a> {
    registry: &'a Operations,
    id: &'a str,
    state: State,
}

impl Drop for ActiveOperation<'_> {
    fn drop(&mut self) {
        if let Some((_, state)) = self
            .registry
            .0
            .lock()
            .expect("operation registry")
            .get_mut(self.id)
        {
            *state = std::mem::replace(&mut self.state, State::Cancelled);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "01234567-0123-0123-0123-0123456789ab";

    #[tokio::test]
    async fn cancelled_before_arrival_never_dispatches() {
        let operations = Operations::default();
        let deadline = super::super::now_ms() + 2000;
        assert_eq!(
            operations.cancel(Operation { id: ID, deadline }),
            "cancelled"
        );
        let result: Result<(), _> = operations
            .run(Operation { id: ID, deadline }, async {
                panic!("o comando cancelado chegou ao dispatch");
            })
            .await;
        assert_eq!(result, Err(CANCELLED));
    }

    #[tokio::test]
    async fn expired_command_never_dispatches() {
        let operations = Operations::default();
        let deadline = super::super::now_ms();
        let result: Result<(), _> = operations
            .run(Operation { id: ID, deadline }, async {
                panic!("o comando expirado chegou ao dispatch");
            })
            .await;
        assert_eq!(result, Err(CANCELLED));
    }

    #[tokio::test]
    async fn cancellation_interrupts_work_waiting_to_apply() {
        let operations = Operations::default();
        let deadline = super::super::now_ms() + 2000;
        let started = Notify::new();
        let ready_to_apply = Notify::new();
        let cancel = async {
            started.notified().await;
            assert_eq!(
                operations.cancel(Operation { id: ID, deadline }),
                "requested"
            );
            ready_to_apply.notify_one();
        };
        let work = async {
            started.notify_one();
            ready_to_apply.notified().await;
            panic!("o comando aplicou a mudança após o cancelamento");
        };
        let (result, ()): (Result<(), _>, _) =
            tokio::join!(operations.run(Operation { id: ID, deadline }, work), cancel);
        assert_eq!(result, Err(CANCELLED));
    }
}
