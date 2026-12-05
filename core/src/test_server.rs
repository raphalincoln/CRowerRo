use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{
        Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

type TestResult = Result<Value, (&'static str, &'static str)>;

const LOGIN: &str = "teste_rust";
const PASSWORD: &str = "somente-laboratorio";
const PIN: &str = "2468";
const CHARACTER: &str = "Aprendiz Rust";
const MAP: &str = "campo_teste";
const PORING_MAP: &str = "campo_porings";
const TARGET: &str = "Poring de teste";
const TARGET_HP: u8 = 24;
const ATTACK_DAMAGE: u8 = 8;
const RETENTION: Duration = Duration::from_secs(30 * 60);
const MAX_SESSIONS: usize = 32;

#[derive(Clone, Copy, PartialEq)]
enum Stage {
    Login,
    Pin,
    Character,
    Map,
}

struct Session {
    stage: Stage,
    updated: Instant,
    target_hp: u8,
    attacks: u32,
    last_damage: Option<u8>,
    map: &'static str,
}

#[derive(Default)]
pub struct TestServer {
    sessions: Mutex<HashMap<String, Session>>,
    next: AtomicU64,
}

impl TestServer {
    pub fn fixture(&self) -> Value {
        json!({"login": LOGIN, "password": PASSWORD, "pin": PIN, "character": CHARACTER, "slot": 1})
    }

    pub fn login(&self, args: &Value) -> TestResult {
        if args["login"] != LOGIN || args["password"] != PASSWORD {
            return Err((
                "TEST_LOGIN_REFUSED",
                "Servidor de teste recusou o usuário ou a senha.",
            ));
        }
        let mut sessions = self.sessions.lock().map_err(|_| unavailable())?;
        sessions.retain(|_, session| session.updated.elapsed() < RETENTION);
        if sessions.len() >= MAX_SESSIONS {
            return Err((
                "TEST_BUSY",
                "O servidor de teste atingiu seu limite de sessões.",
            ));
        }
        let timestamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let id = format!("{timestamp}-{}", self.next.fetch_add(1, Ordering::Relaxed));
        sessions.insert(
            id.clone(),
            Session {
                stage: Stage::Login,
                updated: Instant::now(),
                target_hp: TARGET_HP,
                attacks: 0,
                last_damage: None,
                map: MAP,
            },
        );
        Ok(json!({"sessionId": id, "state": "pin_required"}))
    }

    pub fn pin(&self, id: &str, args: &Value) -> TestResult {
        self.advance(id, Stage::Login, Stage::Pin, || {
            if args["pin"] != PIN {
                return Err(("TEST_PIN_REFUSED", "Servidor de teste recusou o PIN."));
            }
            Ok(json!({"state": "character_required"}))
        })
    }

    pub fn character(&self, id: &str, args: &Value) -> TestResult {
        self.advance(id, Stage::Pin, Stage::Character, || {
            let selected = (args["mode"] == "name" && args["character"] == CHARACTER)
                || (args["mode"] == "slot" && args["character"] == 1);
            if !selected {
                return Err((
                    "TEST_CHARACTER_NOT_FOUND",
                    "O personagem não existe nessa conta de teste.",
                ));
            }
            Ok(json!({"state": "map_required", "name": CHARACTER, "slot": 1}))
        })
    }

    pub fn enter_map(&self, id: &str) -> TestResult {
        self.advance(id, Stage::Character, Stage::Map, || {
            Ok(json!({"state": "in_map", "map": MAP}))
        })
    }

    pub fn snapshot(&self, id: &str) -> TestResult {
        let mut sessions = self.sessions.lock().map_err(|_| unavailable())?;
        let session = sessions
            .get_mut(id)
            .filter(|session| session.updated.elapsed() < RETENTION)
            .ok_or((
                "TEST_SESSION_NOT_FOUND",
                "Abra uma nova sessão no servidor de teste.",
            ))?;
        if session.stage != Stage::Map {
            return Err((
                "TEST_OUT_OF_ORDER",
                "O personagem ainda não entrou no mapa de teste.",
            ));
        }
        session.updated = Instant::now();
        Ok(Self::map_snapshot(session))
    }

    pub fn attack(&self, id: &str) -> TestResult {
        let mut sessions = self.sessions.lock().map_err(|_| unavailable())?;
        let session = sessions
            .get_mut(id)
            .filter(|session| session.updated.elapsed() < RETENTION)
            .ok_or((
                "TEST_SESSION_NOT_FOUND",
                "Abra uma nova sessão no servidor de teste.",
            ))?;
        if session.stage != Stage::Map {
            return Err((
                "TEST_OUT_OF_ORDER",
                "Entre no mapa de teste antes de atacar.",
            ));
        }
        if session.target_hp == 0 {
            return Err((
                "TEST_TARGET_DEFEATED",
                "O Poring de teste já foi derrotado.",
            ));
        }
        let damage = session.hit();
        session.updated = Instant::now();
        Ok(json!({"damage": damage, "target": TARGET, "snapshot": Self::map_snapshot(session)}))
    }

    fn map_snapshot(session: &Session) -> Value {
        json!({
            "seq": 0,
            "state": {
                "system": {"state": "IDLE", "reason": "Servidor de teste Rust"},
                "stats": {"total": session.attacks, "ok": session.attacks},
                "combat": {"target": TARGET, "hp": session.target_hp, "maxHp": TARGET_HP, "lastDamage": session.last_damage},
                "character": {
                    "name": CHARACTER, "slot": 1, "className": "Aprendiz",
                    "baseLevel": 1, "jobLevel": 1, "hp": 40, "hpMax": 40,
                    "sp": 11, "spMax": 11, "zeny": 0, "map": session.map,
                    "x": 20, "y": 20, "source": "test-server"
                }
            }
        })
    }

    pub fn maps(&self) -> Value {
        json!([
            {"id": MAP, "name": "Campo de teste", "monsterCount": 1},
            {"id": PORING_MAP, "name": "Campo dos Porings", "monsterCount": 1}
        ])
    }

    pub fn monsters(&self, args: &Value) -> TestResult {
        let map = destination(&args["map"])?;
        Ok(json!({"map": map, "monsters": [{
            "id": 1002, "name": TARGET, "level": 1, "hp": TARGET_HP, "count": 1,
            "element": "Neutro", "race": "Planta", "size": "Pequeno", "drops": []
        }]}))
    }

    pub fn sequence(&self, id: &str, args: &Value) -> TestResult {
        let map = destination(&args["map"])?;
        let steps = args["steps"]
            .as_array()
            .filter(|steps| steps.len() <= 20)
            .ok_or(("INVALID_ARGUMENT", "Informe até 20 etapas de combate."))?;
        let attacks = steps
            .iter()
            .map(|step| {
                let repeat = step["repeat"]
                    .as_u64()
                    .filter(|count| (1..=20).contains(count));
                match (step["type"].as_str(), repeat) {
                    (Some("attack"), Some(count)) => Ok(count),
                    _ => Err((
                        "INVALID_ARGUMENT",
                        "O Aprendiz de teste só pode usar ataques normais, de 1 a 20 por etapa.",
                    )),
                }
            })
            .collect::<Result<Vec<_>, _>>()?;

        let mut sessions = self.sessions.lock().map_err(|_| unavailable())?;
        let session = sessions
            .get_mut(id)
            .filter(|session| session.updated.elapsed() < RETENTION && session.stage == Stage::Map)
            .ok_or((
                "TEST_SESSION_NOT_FOUND",
                "Abra uma sessão no mapa de teste.",
            ))?;
        if session.map != map {
            session.map = map;
            session.target_hp = TARGET_HP;
            session.last_damage = None;
        }
        let mut hits = 0;
        for _ in 0..attacks.into_iter().sum::<u64>() {
            if session.target_hp == 0 {
                break;
            }
            session.hit();
            hits += 1;
        }
        session.updated = Instant::now();
        Ok(json!({"hits": hits, "snapshot": Self::map_snapshot(session)}))
    }

    fn advance(
        &self,
        id: &str,
        from: Stage,
        to: Stage,
        run: impl FnOnce() -> TestResult,
    ) -> TestResult {
        let mut sessions = self.sessions.lock().map_err(|_| unavailable())?;
        let session = sessions
            .get_mut(id)
            .filter(|session| session.updated.elapsed() < RETENTION)
            .ok_or((
                "TEST_SESSION_NOT_FOUND",
                "Abra uma nova sessão no servidor de teste.",
            ))?;
        if session.stage != from {
            return Err((
                "TEST_OUT_OF_ORDER",
                "Conclua a etapa anterior da sessão de teste.",
            ));
        }
        let result = run()?;
        session.stage = to;
        session.updated = Instant::now();
        Ok(result)
    }
}

impl Session {
    fn hit(&mut self) -> u8 {
        let damage = self.target_hp.min(ATTACK_DAMAGE);
        self.target_hp -= damage;
        self.attacks += 1;
        self.last_damage = Some(damage);
        damage
    }
}

fn destination(map: &Value) -> Result<&'static str, (&'static str, &'static str)> {
    match map.as_str() {
        Some(MAP) => Ok(MAP),
        Some(PORING_MAP) => Ok(PORING_MAP),
        _ => Err(("NOT_FOUND", "Mapa fora do servidor de teste.")),
    }
}

fn unavailable() -> (&'static str, &'static str) {
    ("TEST_UNAVAILABLE", "O servidor de teste está indisponível.")
}
