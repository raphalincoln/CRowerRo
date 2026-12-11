use serde_json::{Value, json};
use std::collections::VecDeque;
use tokio::sync::watch;

pub struct Observation {
    seq: u64,
    state: Value,
    events: VecDeque<Value>,
    updates: watch::Sender<u64>,
}

impl Observation {
    pub fn new(seq: u64) -> Self {
        Self {
            seq,
            state: json!({}),
            events: VecDeque::new(),
            updates: watch::channel(seq).0,
        }
    }

    fn update(&mut self, field: &str, kind: &str, value: Value, ts: u64) {
        let stamp = match field {
            "character" => Some("ts"),
            "system" => Some("since"),
            _ => None,
        };
        let mut before = self.state[field].clone();
        let mut value = value;
        if let Some(stamp) = stamp {
            if let Some(before) = before.as_object_mut() {
                before.remove(stamp);
            }
        }
        if before == value {
            return;
        }
        if let Some(stamp) = stamp {
            value[stamp] = json!(ts);
        }
        self.state[field] = value.clone();
        self.seq += 1;
        if self.events.len() == 256 {
            self.events.pop_front();
        }
        self.events.push_back(
            json!({"v":1,"kind":"event","seq":self.seq,"ts":ts,"type":kind,"data":value}),
        );
    }

    pub fn observe(&mut self, result: &Result<Value, (&'static str, &'static str)>, ts: u64) {
        let before = self.seq;
        let (state, reason) = match result {
            Ok(_) => ("IDLE", "Consulta ao personagem salvo"),
            Err((_, reason)) => ("ERROR", *reason),
        };
        self.update(
            "system",
            "system:state",
            json!({"state":state,"reason":reason}),
            ts,
        );
        let online = result.as_ref().ok().and_then(|value| {
            value["online"]
                .as_bool()
                .or_else(|| value["online"].as_u64().map(|n| n != 0))
        });
        self.update(
            "agent",
            "agent:status_update",
            json!({"id":"rAthena","available":result.is_ok(),"online":online}),
            ts,
        );
        if let Ok(character) = result {
            self.update("character", "character:status", character.clone(), ts);
        }
        if self.seq != before {
            self.updates.send_replace(self.seq);
        }
    }

    pub fn subscribe(&self) -> watch::Receiver<u64> {
        self.updates.subscribe()
    }

    pub fn has_subscribers(&self) -> bool {
        self.updates.receiver_count() != 0
    }

    pub fn snapshot(&self) -> Value {
        json!({"seq":self.seq,"state":self.state})
    }

    pub fn events_after(&self, after: u64) -> Vec<&Value> {
        self.events
            .iter()
            .filter(|event| event["seq"].as_u64().is_some_and(|seq| seq > after))
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshot_cursor_matches_events_and_ignores_unchanged_reads() {
        let mut observation = Observation::new(100);
        observation.observe(&Ok(json!({"hp":40})), 200);
        assert_eq!(observation.snapshot()["seq"], 103);
        observation.observe(&Ok(json!({"hp":40})), 201);
        assert_eq!(observation.snapshot()["seq"], 103);
        observation.observe(&Ok(json!({"hp":35})), 202);
        observation.observe(&Err(("LAB_UNAVAILABLE", "Banco indisponível")), 203);
        let events = observation.events_after(103);
        assert_eq!(
            events
                .iter()
                .map(|event| event["seq"].as_u64().unwrap())
                .collect::<Vec<_>>(),
            [104, 105, 106]
        );
        assert_eq!(events[0]["type"], "character:status");
        assert_eq!(events[1]["type"], "system:state");
        assert_eq!(events[2]["type"], "agent:status_update");
        assert_eq!(observation.snapshot()["state"]["character"]["hp"], 35);
    }
}
