use std::{
    collections::{HashMap, VecDeque},
    fs,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use axum::{
    Json,
    extract::State,
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};

use crate::{
    App,
    profiles::{Profile, ProfileError},
};

pub const ORIGIN: &str = "http://127.0.0.1:13338";
const PENDING: Duration = Duration::from_secs(180);
const SESSION: Duration = Duration::from_secs(35);
const ROUTE_MIN_HP_PERCENT: u64 = 40;
const BUTTERFLY_WING_ID: u64 = 602;
const MASTELA_ID: u64 = 522;
const RECONNECT: Duration = Duration::from_secs(12);
const UNAVAILABLE: ProfileError = ("SESSION_ERROR", "Sessão indisponível.");

pub struct Offline(Mutex<HashMap<String, Launch>>, PathBuf, String);

#[derive(serde::Deserialize, serde::Serialize)]
struct Settings {
    active: Value,
    pending: Option<PendingSettings>,
}

#[derive(serde::Deserialize, serde::Serialize)]
struct PendingSettings {
    values: Value,
    tower: String,
    game: Option<String>,
}

#[derive(serde::Deserialize, serde::Serialize)]
struct Connection {
    ticket: String,
    desktop: bool,
    #[serde(default)]
    hunting: bool,
}

#[derive(serde::Deserialize, serde::Serialize)]
struct Recovery {
    automatic: bool,
    resume_hunt: bool,
}

impl Default for Recovery {
    fn default() -> Self {
        Self {
            automatic: true,
            resume_hunt: true,
        }
    }
}

struct Launch {
    ticket: String,
    profile: Option<Profile>,
    updated: Instant,
    state: Value,
    combat: Option<Value>,
    movement: Option<Value>,
    hunting: bool,
    desktop: bool,
    resume_pending: bool,
    events: VecDeque<Value>,
    event_seq: u64,
    settings: Value,
    town_trip: Option<TownTrip>,
    route_started: Option<(Instant, bool)>,
    hunt_route: Option<HuntRoute>,
    last_crossing: Option<(String, Instant)>,
    auto_sale_trip: Option<AutoSaleTrip>,
    sale_armed: bool,
    death: DeathRecovery,
    emergency_deadline: Option<Instant>,
    teleport_origin: Option<(String, [i64; 2])>,
    teleport_resume: bool,
}

#[derive(Default)]
struct DeathRecovery {
    dead: bool,
    recent: VecDeque<Instant>,
    trip: Option<(String, Instant)>,
}

#[derive(Clone, Copy, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
enum SalePhase {
    Travel,
    Florist,
    Selling,
    Return,
    ReturnPaused,
    Uncertain,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum SaleTrigger {
    Weight,
    Manual,
    Reconnect,
    Death,
}

impl SalePhase {
    fn paused(self) -> bool {
        matches!(self, Self::Uncertain | Self::ReturnPaused)
    }
}

#[derive(Clone, serde::Deserialize, serde::Serialize)]
struct AutoSaleTrip {
    id: u64,
    origin: String,
    steps: HashMap<String, [u16; 2]>,
    items: Vec<u64>,
    phase: SalePhase,
    #[serde(skip, default = "Instant::now")]
    deadline: Instant,
    before_sale: Option<(u64, u64, Vec<u64>)>,
    pending_shortcut: Option<u64>,
    #[serde(skip)]
    reconciles_after_restart: bool,
}

#[derive(serde::Deserialize, serde::Serialize)]
struct SaleCheckpoint {
    ticket: String,
    deadline_ms: u64,
    trip: AutoSaleTrip,
}

struct HuntRoute {
    destination: String,
    steps: HashMap<String, [u16; 2]>,
    deadline: Instant,
}

struct TownTrip {
    slot: u64,
    destination: String,
    issued_at: Option<Instant>,
}

fn hunting_portal(map: &str) -> Option<[u16; 2]> {
    match map {
        "prontera" => Some([22, 203]),
        "prt_fild05" => Some([13, 63]),
        "prt_fild04" => Some([17, 114]),
        "gef_fild01" => Some([16, 102]),
        _ => None,
    }
}

fn valid_skill_target(target: &Value) -> bool {
    target.is_null() || matches!(target.as_str(), Some("none" | "self" | "enemy"))
}

fn valid_strategy(strategy: &Value) -> bool {
    strategy["name"].as_str().is_some_and(|name| !name.trim().is_empty())
        && strategy["steps"].as_array().is_some_and(|steps| {
            !steps.is_empty() && steps.iter().all(|step| {
                step["repeat"].as_u64().is_some_and(|repeat| repeat > 0)
                    && (step["type"] == "attack"
                        || (step["type"] == "skill" && step["slot"].as_u64().is_some_and(|slot| slot < 9)
                            && valid_skill_target(&step["target"])))
            })
        })
}

impl Offline {
    pub fn new(path: PathBuf) -> Self {
        let started = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
        Self(Mutex::default(), path, format!("{}-{}", std::process::id(), started.as_nanos()))
    }

    fn settings_path(&self, id: &str) -> PathBuf {
        self.1.join(format!("{id}.settings.json"))
    }

    fn read_settings(&self, id: &str) -> Result<Settings, ProfileError> {
        match fs::read(self.settings_path(id)) {
            Ok(bytes) => return serde_json::from_slice(&bytes).map_err(|_| UNAVAILABLE),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err(UNAVAILABLE),
        }
        // Existing profiles keep their last effective settings on upgrade.
        let mut active = json!({
            "recovery": Recovery::default(),
            "death-recovery": {"automatic": false, "minHp": 80},
            "cura": {"enabled":false,"threshold":40,"slot":0},
            "atalho-caca": {"enabled":false,"slot":0,"confirm":false,"delaySeconds":3},
            "auto-sale": {"enabled":false,"threshold":80,"slot":2},
            "periodic-shortcuts": [],
            "map-rules": {},
            "destino-caca": null,
            "strategies": [],
        });
        for (key, value) in active.as_object_mut().unwrap() {
            match fs::read(self.1.join(format!("{id}.{key}.json"))) {
                Ok(bytes) => *value = serde_json::from_slice(&bytes).map_err(|_| UNAVAILABLE)?,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => return Err(UNAVAILABLE),
            }
        }
        Ok(Settings { active, pending: None })
    }

    fn write_settings(&self, id: &str, settings: &Settings) -> Result<(), ProfileError> {
        let path = self.settings_path(id);
        let temp = path.with_extension("tmp");
        let data = serde_json::to_vec(settings).map_err(|_| UNAVAILABLE)?;
        fs::create_dir_all(&self.1)
            .and_then(|()| fs::write(&temp, data))
            .and_then(|()| fs::rename(temp, path))
            .map_err(|_| UNAVAILABLE)
    }

    fn setting(&self, id: &str, key: &str) -> Result<Value, ProfileError> {
        let settings = self.read_settings(id)?;
        Ok(settings.pending.as_ref().map_or(&settings.active, |p| &p.values)[key].clone())
    }

    pub fn pending_settings(&self, id: &str) -> Result<Value, ProfileError> {
        let settings = self.read_settings(id)?;
        let Some(pending) = settings.pending else { return Ok(json!({})); };
        let mut changes = serde_json::Map::new();
        for (key, value) in pending.values.as_object().ok_or(UNAVAILABLE)? {
            let current = &settings.active[key];
            if current != value {
                changes.insert(key.clone(), json!({"current": current, "saved": value}));
            }
        }
        Ok(Value::Object(changes))
    }

    fn stage_setting(&self, id: &str, key: &str, value: &Value, game: Option<String>) -> Result<(), ProfileError> {
        let mut settings = self.read_settings(id)?;
        let mut values = settings.pending.as_ref().map_or(&settings.active, |p| &p.values).clone();
        if values[key] == *value { return Ok(()) }
        values[key] = value.clone();
        settings.pending = (values != settings.active).then(|| PendingSettings {
            values, tower: self.2.clone(), game,
        });
        self.write_settings(id, &settings)
    }

    fn save_setting(&self, id: &str, key: &str, value: Value) -> Result<Value, ProfileError> {
        let launches = self.0.lock().map_err(|_| UNAVAILABLE)?;
        let game = launches.get(id).map(|launch| launch.ticket.clone())
            .or_else(|| self.connection(id).map(|connection| connection.ticket));
        self.stage_setting(id, key, &value, game)?;
        Ok(value)
    }

    fn activate_settings(&self, id: &str, launch: &mut Launch) -> Result<(), ProfileError> {
        let mut settings = self.read_settings(id)?;
        if settings.pending.as_ref().is_some_and(|pending| {
            pending.tower != self.2 && pending.game.as_deref() != Some(launch.ticket.as_str())
        }) {
            settings.active = settings.pending.take().unwrap().values;
            self.write_settings(id, &settings)?;
            launch.settings = settings.active;
            launch.push_event("Torre", "Configurações pendentes aplicadas após reiniciar a Torre e o jogo.", "INFO");
        }
        Ok(())
    }

    fn connection_path(&self, id: &str) -> PathBuf {
        self.1.join(format!("{id}.json"))
    }

    fn connection(&self, id: &str) -> Option<Connection> {
        if !valid_profile_id(id) {
            return None;
        }
        serde_json::from_slice(&fs::read(self.connection_path(id)).ok()?).ok()
    }

    fn save_connection(&self, id: &str, connection: &Connection) -> Result<(), ProfileError> {
        let data = serde_json::to_vec(connection).map_err(|_| UNAVAILABLE)?;
        fs::create_dir_all(&self.1)
            .and_then(|()| fs::write(self.connection_path(id), data))
            .map_err(|_| UNAVAILABLE)
    }

    fn sale_checkpoint_path(&self, id: &str) -> PathBuf {
        self.1.join(format!("{id}.sale.json"))
    }

    fn save_sale_checkpoint(&self, id: &str, ticket: &str, trip: &AutoSaleTrip) -> Result<(), ProfileError> {
        let path = self.sale_checkpoint_path(id);
        let tmp = path.with_extension("tmp");
        let deadline_ms = now_ms().saturating_add(
            trip.deadline.saturating_duration_since(Instant::now()).as_millis() as u64,
        );
        let bytes = serde_json::to_vec(&json!({"ticket": ticket, "deadline_ms": deadline_ms, "trip": trip}))
            .map_err(|_| UNAVAILABLE)?;
        fs::create_dir_all(&self.1).and_then(|()| {
            use std::io::Write;
            let mut file = fs::File::create(&tmp)?;
            file.write_all(&bytes)?;
            file.sync_all()?;
            drop(file);
            fs::rename(&tmp, &path)
        }).map_err(|_| UNAVAILABLE)
    }

    fn read_sale_checkpoint(&self, id: &str) -> Result<Option<SaleCheckpoint>, ProfileError> {
        match fs::read(self.sale_checkpoint_path(id)) {
            Ok(bytes) => serde_json::from_slice(&bytes).map(Some).map_err(|_| UNAVAILABLE),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(_) => Err(UNAVAILABLE),
        }
    }

    fn clear_sale_checkpoint(&self, id: &str) -> Result<(), ProfileError> {
        match fs::remove_file(self.sale_checkpoint_path(id)) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(_) => Err(UNAVAILABLE),
        }
    }

    fn cancel_sale_checkpoint(&self, id: &str, ticket: &str, trip: &mut AutoSaleTrip) -> Result<(), ProfileError> {
        if matches!(trip.phase, SalePhase::Return | SalePhase::ReturnPaused) {
            trip.phase = SalePhase::ReturnPaused;
            return self.save_sale_checkpoint(id, ticket, trip);
        }
        if matches!(trip.phase, SalePhase::Selling | SalePhase::Uncertain) {
            trip.phase = SalePhase::Uncertain;
            self.save_sale_checkpoint(id, ticket, trip)
        } else {
            self.clear_sale_checkpoint(id)
        }
    }

    pub fn recovery(&self, id: &str, rule: Option<&Value>) -> Result<Value, ProfileError> {
        let Some(rule) = rule else { return self.setting(id, "recovery") };
        let settings: Recovery = serde_json::from_value(rule.clone())
            .map_err(|_| ("INVALID_ARGUMENT", "Opções de reconexão inválidas."))?;
        self.save_setting(id, "recovery", json!(settings))
    }

    pub fn death_recovery(&self, id: &str, rule: Option<&Value>) -> Result<Value, ProfileError> {
        let Some(rule) = rule else {
            let saved = self.setting(id, "death-recovery")?;
            return Ok(if saved.is_null() { json!({"automatic": false, "minHp": 80}) } else { saved });
        };
        let (Some(automatic), Some(min_hp)) = (
            rule["automatic"].as_bool(),
            rule["minHp"].as_u64().filter(|hp| (1..=100).contains(hp)),
        ) else {
            return Err(("INVALID_ARGUMENT", "Escolha o modo e um HP mínimo de 1 a 100%."));
        };
        self.save_setting(id, "death-recovery", json!({"automatic": automatic, "minHp": min_hp}))
    }

    pub fn healing(&self, id: &str, rule: Option<&Value>) -> Result<Value, ProfileError> {
        let Some(rule) = rule else { return self.setting(id, "cura") };
        let enabled = rule["enabled"].as_bool();
        let threshold = rule["threshold"]
            .as_u64()
            .filter(|value| (1..=100).contains(value));
        let slot = rule["slot"].as_u64().filter(|value| *value < 9);
        let (Some(enabled), Some(threshold), Some(slot)) = (enabled, threshold, slot) else {
            return Err((
                "INVALID_ARGUMENT",
                "Informe HP entre 1% e 100% e um atalho de F1 a F9.",
            ));
        };
        let rule = json!({"enabled": enabled, "threshold": threshold, "slot": slot});
        self.save_setting(id, "cura", rule)
    }

    pub fn empty_shortcut(&self, id: &str, rule: Option<&Value>) -> Result<Value, ProfileError> {
        let Some(rule) = rule else { return self.setting(id, "atalho-caca") };
        let (Some(enabled), Some(slot), Some(confirm)) = (
            rule["enabled"].as_bool(),
            rule["slot"].as_u64().filter(|slot| *slot < 9),
            rule["confirm"].as_bool(),
        ) else {
            return Err((
                "INVALID_ARGUMENT",
                "Escolha um atalho de F1 a F9 e a opção de confirmação.",
            ));
        };
        let delay = rule.get("delaySeconds").map_or(Some(3), Value::as_u64)
            .filter(|seconds| *seconds <= 3600)
            .ok_or(("INVALID_ARGUMENT", "Informe um tempo inteiro entre 0 e 3600 segundos."))?;
        let rule = json!({"enabled": enabled, "slot": slot, "confirm": confirm, "delaySeconds": delay});
        self.save_setting(id, "atalho-caca", rule)
    }

    pub fn auto_sale(&self, id: &str, rule: Option<&Value>) -> Result<Value, ProfileError> {
        let Some(rule) = rule else { return self.setting(id, "auto-sale") };
        if !rule["enabled"].is_boolean()
            || !rule["threshold"].as_u64().is_some_and(|n| (1..=100).contains(&n))
            || !rule["slot"].as_u64().is_some_and(|n| n < 9)
        {
            return Err(("INVALID_ARGUMENT", "Informe o limite entre 1% e 100% e um atalho de F1 a F9."));
        }
        self.save_setting(id, "auto-sale", rule.clone())
    }

    fn set_hunting(&self, id: &str, enabled: bool) -> Result<(), ProfileError> {
        let mut connection = self.connection(id).ok_or(UNAVAILABLE)?;
        connection.hunting = enabled;
        self.save_connection(id, &connection)
    }

    fn start_auto_sale(
        &self, id: &str, launch: &mut Launch, map: &str, portals: &crate::maps::Portals, trigger: SaleTrigger,
    ) -> Result<(), ProfileError> {
        let explicit = trigger != SaleTrigger::Weight;
        let rule = &launch.settings["auto-sale"];
        let character = &launch.state["character"];
        if !character["ts"].as_u64().is_some_and(|ts| now_ms().saturating_sub(ts) < 10_000) {
            if explicit { return Err(("INVENTORY_UNAVAILABLE", "Aguarde a Torre atualizar o inventário.")); }
            return Ok(());
        }
        if !explicit {
            if rule["enabled"] != true { return Ok(()); }
            let (Some(weight), Some(max)) = (character["weight"].as_f64(), character["weightMax"].as_f64()) else {
                return Ok(());
            };
            if max <= 0.0 || weight * 100.0 < max * rule["threshold"].as_f64().unwrap_or(80.0) {
                launch.sale_armed = true;
                return Ok(());
            }
            if !launch.sale_armed { return Ok(()); }
        }
        let Some(inventory) = character["saleInventory"].as_array() else {
            if explicit { return Err(("INVENTORY_UNAVAILABLE", "O cliente não disponibilizou a lista de itens para venda.")); }
            return Ok(());
        };
        let cards = character["protectedCards"].as_array()
            .filter(|cards| cards.iter().all(|card| card.as_u64().is_some_and(|id| id > 0)));
        if trigger == SaleTrigger::Death && cards.is_none() {
            return Err(("INVENTORY_UNAVAILABLE", "O servidor ainda não confirmou quais itens são cartas."));
        }
        let origin = if explicit {
            launch.settings["destino-caca"].as_str().unwrap_or(map)
        } else { map };
        if map != "prontera" && launch.state["emergencyStock"].as_u64().unwrap_or_default() < 2 {
            if explicit {
                return Err(("EMERGENCY_RESERVE", "A venda em campo exige uma Asa de Borboleta para ir à cidade e outra de reserva."));
            }
            return Ok(());
        }
        let rules = &launch.settings["map-rules"];
        let mut items = std::collections::BTreeSet::new();
        for monster in rules[origin]["rules"].as_object().into_iter().flat_map(|rules| rules.values()) {
            for (item, sell) in monster["sell"].as_object().into_iter().flatten() {
                if sell == true {
                    if let Ok(id) = item.parse::<u64>() {
                        if !matches!(id, BUTTERFLY_WING_ID | MASTELA_ID) && inventory.contains(&json!(id))
                            && !cards.is_some_and(|cards| cards.contains(&json!(id)))
                        { items.insert(id); }
                    }
                }
            }
        }
        if items.is_empty() {
            if explicit { return Err(("NO_SALE_ITEMS", "O inventário não tem itens marcados para venda nesse mapa de caça.")); }
            return Ok(());
        }
        let Some(steps) = portals.route("prontera", origin) else {
            return Err(("ROUTE_UNAVAILABLE", "Não há rota conhecida de Prontera até o mapa de caça."));
        };
        if self.read_sale_checkpoint(id)?.is_some() {
            return Err(("SALE_REVIEW_REQUIRED", "Há uma venda anterior pendente de conferência. Nenhuma nova venda foi enviada."));
        }
        launch.sale_armed = false;
        self.set_hunting(id, false)?;
        launch.hunting = false;
        launch.combat = None;
        launch.movement = None;
        let in_town = map == "prontera";
        let slot = rule["slot"].as_u64().unwrap_or(2);
        let trip = AutoSaleTrip {
            id: now_ms(), origin: origin.into(), steps, items: items.into_iter().collect(),
            phase: if in_town { SalePhase::Florist } else { SalePhase::Travel },
            deadline: Instant::now() + Duration::from_secs(if in_town { 180 } else { 20 }),
            before_sale: None,
            pending_shortcut: (!in_town).then_some(slot),
            reconciles_after_restart: false,
        };
        self.save_sale_checkpoint(id, &launch.ticket, &trip)?;
        launch.auto_sale_trip = Some(trip);
        launch.last_crossing = None;
        let event = match trigger {
            SaleTrigger::Manual => format!("Venda manual iniciada. Destino de retorno: {origin}."),
            SaleTrigger::Weight => format!("Limite de peso atingido em {map}. Auto Vendas iniciada."),
            SaleTrigger::Reconnect => format!("Reconexão: limite de peso atingido em {map}. Auto Vendas iniciada; retorno a {origin}."),
            SaleTrigger::Death => format!("HP recuperado após a morte. Venda de itens autorizados antes do retorno a {origin}."),
        };
        launch.push_event("rotina", &event, "INFO");
        Ok(())
    }

    pub fn sell_now(&self, id: &str, portals: &crate::maps::Portals) -> Result<Value, ProfileError> {
        let mut launches = self.0.lock().map_err(|_| UNAVAILABLE)?;
        let launch = launches.get_mut(id).filter(|launch| launch.live() && launch.state["state"] == "in_map")
            .ok_or(("SESSION_NOT_FOUND", "Abra o personagem no Ragnarok Offline primeiro."))?;
        if launch.death.dead || launch.death.trip.is_some() || launch.auto_sale_trip.is_some()
            || launch.hunt_route.is_some() || launch.town_trip.is_some() || launch.route_started.is_some()
        {
            return Err(("BUSY", "Aguarde o personagem concluir a rotina atual."));
        }
        let map = launch.state["map"].as_str().unwrap_or_default().trim_end_matches(".gat").to_owned();
        self.start_auto_sale(id, launch, &map, portals, SaleTrigger::Manual)?;
        launch.state["routeFailure"] = Value::Null;
        Ok(json!({"state": "queued"}))
    }

    fn resume_after_reconnect(
        &self, id: &str, launch: &mut Launch, map: &str, portals: &crate::maps::Portals,
    ) -> Result<(), ProfileError> {
        let character = &launch.state["character"];
        let Some((weight, max)) = character["weight"].as_f64().zip(character["weightMax"].as_f64())
            .filter(|(weight, max)| *weight >= 0.0 && *max > 0.0)
            .filter(|_| character["ts"].as_u64().is_some_and(|ts| now_ms().saturating_sub(ts) < 10_000))
        else { return Ok(()) };
        let rule = &launch.settings["auto-sale"];
        let percent = weight * 100.0 / max;
        let threshold = rule["threshold"].as_f64().unwrap_or(80.0);
        if percent >= threshold {
            if rule["enabled"] != true {
                return Err(("OVERWEIGHT", "Limite de peso atingido e Auto Vendas desligada."));
            }
            self.start_auto_sale(id, launch, map, portals, SaleTrigger::Reconnect)?;
        } else {
            let destination = launch.settings["destino-caca"].as_str().unwrap_or(map).to_owned();
            if destination == map {
                self.set_hunting(id, true)?;
                launch.hunting = true;
                launch.sale_armed = true;
                launch.push_event("Torre", &format!("Caça retomada após a reconexão em {map}, com {percent:.1}% de peso."), "INFO");
            } else {
                let steps = portals.route(map, &destination)
                    .ok_or(("ROUTE_UNAVAILABLE", "Não há rota conhecida até o destino de caça."))?;
                self.set_hunting(id, true)?;
                launch.hunt_route = Some(HuntRoute {
                    destination: destination.clone(), steps, deadline: Instant::now() + Duration::from_secs(600),
                });
                launch.push_event("mapa", &format!("Reconexão: {percent:.1}% de peso. Indo de {map} para {destination} antes de caçar."), "INFO");
            }
        }
        launch.resume_pending = false;
        Ok(())
    }

    pub fn periodic_shortcuts(&self, id: &str, rules: Option<&Value>) -> Result<Value, ProfileError> {
        if let Some(rules) = rules {
            let mut ids = std::collections::HashSet::new();
            let valid = rules.as_array().is_some_and(|rules| rules.iter().all(|rule| {
                rule["id"].as_str().is_some_and(|id|
                    !id.is_empty() && id.len() <= 40 && ids.insert(id))
                    && rule["slot"].as_u64().is_some_and(|slot| slot < 9)
                    && rule["intervalMs"].as_u64().is_some_and(|ms| (1..=2_147_483_647).contains(&ms))
                    && rule["enabled"].is_boolean()
                    && valid_skill_target(&rule["target"])
            }));
            if !valid {
                return Err(("INVALID_ARGUMENT", "Informe uma tecla de F1 a F9 e um intervalo positivo em ms por regra."));
            }
            return self.save_setting(id, "periodic-shortcuts", rules.clone());
        }
        self.setting(id, "periodic-shortcuts")
    }

    pub fn map_rules(&self, id: &str, change: Option<(&str, &Value)>) -> Result<Value, ProfileError> {
        let launches = self.0.lock().map_err(|_| UNAVAILABLE)?;
        let mut maps = self.setting(id, "map-rules")?;
        let Some((map, rules)) = change else {
            return Ok(maps);
        };
        let invalid = ("INVALID_ARGUMENT", "Regras de monstros inválidas.");
        let entries = rules.as_object().ok_or(invalid)?;
        for (mob, rule) in entries {
            if mob.parse::<u32>().map_or(true, |id| id == 0)
                || !matches!(rule["action"].as_str(), Some("attack" | "ignore" | "strategy"))
                || !rule["priority"].as_u64().is_some_and(|p| (1..=5).contains(&p))
                || !rule["loot"].as_object().is_some_and(|loot| {
                    loot.iter().all(|(item, take)| item.parse::<u32>().is_ok() && take.is_boolean())
                })
                || rule.get("sell").is_some_and(|sell| {
                    !sell.as_object().is_some_and(|items| {
                        items.iter().all(|(item, sell)| {
                            rule["loot"].get(item).is_some() && sell.is_boolean()
                        })
                    })
                })
            {
                return Err(invalid);
            }
            if rule["action"] == "strategy" && !valid_strategy(&rule["strategy"]) {
                return Err(("INVALID_ARGUMENT", "Selecione F1 a F9 em cada etapa de habilidade."));
            }
        }
        if maps[map]["rules"] == *rules { return Ok(maps); }
        let revision = maps[map]["revision"].as_u64().unwrap_or(0).saturating_add(1);
        maps[map] = json!({"revision": revision, "rules": rules});
        let game = launches.get(id).map(|launch| launch.ticket.clone())
            .or_else(|| self.connection(id).map(|connection| connection.ticket));
        self.stage_setting(id, "map-rules", &maps, game)?;
        Ok(maps)
    }

    pub fn strategies(&self, id: &str, rules: Option<&Value>) -> Result<Value, ProfileError> {
        let Some(rules) = rules else { return self.setting(id, "strategies") };
        if !rules.as_array().is_some_and(|items| items.iter().all(valid_strategy)) {
            return Err(("INVALID_ARGUMENT", "Preencha o nome e as etapas de cada estratégia."));
        }
        self.save_setting(id, "strategies", rules.clone())
    }

    pub fn reconnect(&self, id: &str) -> Result<Value, ProfileError> {
        let mut launches = self.0.lock().map_err(|_| UNAVAILABLE)?;
        if let Some(launch) = launches.get(id).filter(|launch| launch.live()) {
            return Ok(json!({"state": launch.state["state"]}));
        }
        let connection = self.connection(id).ok_or((
            "SESSION_NOT_FOUND",
            "Não há uma sessão recuperável para este perfil. Reabra o jogo pela Torre.",
        ))?;
        let resume = self.read_settings(id)?.active["recovery"]["resume_hunt"] == true;
        let launch = self.prepare_reconnect(&mut launches, id, connection, resume)?;
        Ok(launch.state.clone())
    }

    pub fn go_to_town(&self, id: &str, slot: u64, destination: &str) -> Result<Value, ProfileError> {
        let mut launches = self.0.lock().map_err(|_| UNAVAILABLE)?;
        let launch = launches.get_mut(id)
            .filter(|launch| launch.live() && launch.state["state"] == "in_map")
            .ok_or(("SESSION_NOT_FOUND", "Abra o personagem no Ragnarok Offline primeiro."))?;
        if launch.auto_sale_trip.is_some() || launch.town_trip.is_some() || launch.route_started.is_some() || launch.hunt_route.is_some() {
            return Err(("BUSY", "Já existe uma ida à cidade em andamento."));
        }
        let already_there = launch.state["map"].as_str()
            .is_some_and(|map| map.trim_end_matches(".gat") == destination);
        let mut connection = self.connection(id).ok_or(UNAVAILABLE)?;
        connection.hunting = false;
        self.save_connection(id, &connection)?;
        launch.hunting = false;
        launch.combat = None;
        launch.movement = None;
        if already_there {
            if destination == "prontera" {
                launch.route_started = Some((Instant::now(), true));
                return Ok(json!({"state": "queued"}));
            }
            return Ok(json!({"state": "arrived", "map": destination}));
        }
        launch.town_trip = Some(TownTrip { slot, destination: destination.to_owned(), issued_at: None });
        launch.push_event("rotina", &format!("Indo para {destination} pelo atalho F{}.", slot + 1), "INFO");
        Ok(json!({"state": "queued"}))
    }

    pub fn return_to_hunting_map(&self, id: &str) -> Result<Value, ProfileError> {
        self.hunt(id, &json!(false), &crate::maps::Portals::default())?;
        let mut launches = self.0.lock().map_err(|_| UNAVAILABLE)?;
        let launch = launches.get_mut(id)
            .filter(|launch| launch.live() && launch.state["state"] == "in_map")
            .ok_or(("SESSION_NOT_FOUND", "Abra o personagem no Ragnarok Offline primeiro."))?;
        let map = launch.state["map"].as_str().unwrap_or_default().trim_end_matches(".gat");
        if hunting_portal(map).is_none() {
            return Err(("ROUTE_UNAVAILABLE", "A rota de retorno começa em Prontera ou em um dos mapas intermediários."));
        }
        if launch.town_trip.is_some() {
            return Err(("BUSY", "Aguarde a viagem em andamento."));
        }
        launch.combat = None;
        launch.movement = None;
        launch.route_started = Some((Instant::now(), false));
        launch.push_event("rotina", "Retorno a gef_fild09 iniciado pelos portais.", "INFO");
        Ok(json!({"state": "queued"}))
    }

    fn prepare_reconnect<'a>(
        &self,
        launches: &'a mut HashMap<String, Launch>,
        id: &str,
        connection: Connection,
        resume: bool,
    ) -> Result<&'a mut Launch, ProfileError> {
        let settings = self.read_settings(id)?.active;
        let persisted_sale = self.read_sale_checkpoint(id)?;
        let launch = launches.entry(id.to_owned()).or_insert_with(|| Launch {
            ticket: connection.ticket.clone(),
            desktop: connection.desktop,
            profile: None,
            state: Value::Null,
            updated: Instant::now(),
            combat: None,
            movement: None,
            hunting: false,
            events: VecDeque::new(),
            event_seq: now_ms(),
            settings: settings.clone(),
            town_trip: None,
            route_started: None,
            hunt_route: None,
            last_crossing: None,
            auto_sale_trip: None,
            sale_armed: true,
            death: DeathRecovery::default(),
            emergency_deadline: None,
            teleport_origin: None,
            teleport_resume: false,
            resume_pending: false,
        });
        let same_client = launch.ticket == connection.ticket && launch.desktop == connection.desktop;
        let now = Instant::now();
        let last_contact = launch.updated;
        launch.ticket = connection.ticket;
        launch.desktop = connection.desktop;
        launch.profile = None;
        launch.combat = None;
        launch.movement = None;
        launch.resume_pending = resume && (connection.hunting || (same_client
            && (launch.resume_pending || launch.hunt_route.is_some())));
        launch.hunting = false;
        launch.settings = settings;
        launch.last_crossing = None;
        if resume && same_client {
            if launch.resume_pending { launch.hunt_route = None; }
            if let Some(trip) = &mut launch.auto_sale_trip {
                let remaining = trip.deadline.saturating_duration_since(last_contact);
                trip.deadline = now + if trip.phase == SalePhase::Selling {
                    remaining.max(Duration::from_secs(15))
                } else { remaining };
            }
        } else {
            launch.town_trip = None;
            launch.route_started = None;
            launch.hunt_route = None;
            launch.auto_sale_trip = None;
            launch.death = DeathRecovery::default();
            launch.sale_armed = true;
        }
        if let Some(checkpoint) = persisted_sale.filter(|checkpoint| checkpoint.ticket == launch.ticket) {
            if resume && launch.auto_sale_trip.is_none() {
                let mut trip = checkpoint.trip;
                trip.reconciles_after_restart = trip.phase == SalePhase::Selling;
                trip.deadline = now + if trip.reconciles_after_restart {
                    Duration::from_secs(20)
                } else {
                    Duration::from_millis(checkpoint.deadline_ms.saturating_sub(now_ms()).min(600_000))
                };
                launch.hunting = false;
                launch.sale_armed = false;
                launch.auto_sale_trip = Some(trip);
            } else if !resume {
                let mut trip = checkpoint.trip;
                self.cancel_sale_checkpoint(id, &launch.ticket, &mut trip)?;
                if trip.phase.paused() { launch.auto_sale_trip = Some(trip); }
            }
        }
        if launch.auto_sale_trip.is_some() || launch.town_trip.is_some() || launch.route_started.is_some()
            || launch.death.trip.is_some()
        {
            launch.resume_pending = false;
        }
        launch.updated = now;
        launch.state = json!({"state": "reconnecting", "message": "Procurando a sessão já aberta deste perfil…"});
        launch.push_event("Torre", "Comunicação com o jogo interrompida.", "WARN");
        Ok(launch)
    }

    fn find_connection(
        &self,
        ticket: &str,
        desktop: bool,
        profile_id: Option<&str>,
    ) -> Option<(String, Connection)> {
        let id = profile_id.filter(|id| valid_profile_id(id))?;
        let connection = self.connection(id)?;
        (connection.ticket == ticket && connection.desktop == desktop)
            .then(|| (id.to_owned(), connection))
    }

    pub fn launch(&self, id: &str, ticket: &str, profile: Profile) -> Result<Value, ProfileError> {
        self.register(id, ticket, profile, false)?;
        Ok(json!({"url": format!("{ORIGIN}/api.html?app=ONLINE#torre={ticket}")}))
    }

    pub fn launch_desktop(
        &self,
        id: &str,
        ticket: &str,
        profile: Profile,
    ) -> Result<Value, ProfileError> {
        let executable = std::env::var_os("LOCALAPPDATA")
            .map(std::path::PathBuf::from)
            .map(|dir| dir.join("Programs/Ragnarok/Ragnarok Offline.exe"))
            .filter(|path| path.is_file())
            .ok_or((
                "CLIENT_UNAVAILABLE",
                "O aplicativo Ragnarok Offline não foi encontrado no Windows.",
            ))?;
        self.register(id, ticket, profile, true)?;
        if std::process::Command::new(executable)
            .args([
                "--disable-background-timer-throttling",
                "--disable-renderer-backgrounding",
                "--disable-backgrounding-occluded-windows",
            ])
            .envs([
                ("RAGNAROK_OFFLINE_ASSET_PORT", "13338"),
                ("RAGNAROK_OFFLINE_LOGIN_PORT", "16900"),
                ("RAGNAROK_OFFLINE_CHAR_PORT", "16121"),
                ("RAGNAROK_OFFLINE_MAP_PORT", "15121"),
                ("RAGNAROK_OFFLINE_WEB_PORT", "18888"),
            ])
            .spawn()
            .is_err()
        {
            self.0.lock().map_err(|_| UNAVAILABLE)?.remove(id);
            return Err((
                "CLIENT_UNAVAILABLE",
                "Não foi possível abrir o aplicativo Ragnarok Offline.",
            ));
        }
        Ok(json!({"state": "connecting"}))
    }

    fn register(
        &self,
        id: &str,
        ticket: &str,
        profile: Profile,
        desktop: bool,
    ) -> Result<(), ProfileError> {
        if ticket.len() != 64 || !ticket.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err(("INVALID_ARGUMENT", "Código de abertura inválido."));
        }
        let mut launches = self.0.lock().map_err(|_| UNAVAILABLE)?;
        launches.retain(|_, launch| launch.live());
        if launches.contains_key(id) || launches.values().any(|launch| launch.ticket == ticket) {
            return Err((
                "SESSION_ACTIVE",
                "Já existe uma abertura ou sessão ativa para esse perfil.",
            ));
        }
        if desktop && launches.values().any(|launch| launch.desktop) {
            return Err((
                "SESSION_ACTIVE",
                "Saia da sessão anterior no aplicativo Ragnarok Offline antes de abrir outro perfil.",
            ));
        }
        launches.insert(id.to_owned(), Launch {
            ticket: ticket.to_owned(),
            profile: Some(profile),
            updated: Instant::now(),
            state: json!({"state": "connecting", "message": "Inicializando o Ragnarok Offline. Na primeira abertura após fechar o jogo, isso pode levar mais de 30 segundos."}),
            combat: None,
            movement: None,
            hunting: false,
            desktop,
            events: VecDeque::new(),
            event_seq: now_ms(),
            settings: self.read_settings(id)?.active,
            town_trip: None,
            route_started: None,
            hunt_route: None,
            last_crossing: None,
            auto_sale_trip: None,
            sale_armed: true,
            death: DeathRecovery::default(),
            emergency_deadline: None,
            teleport_origin: None,
            teleport_resume: false,
            resume_pending: false,
        });
        Ok(())
    }

    pub fn events(&self, id: &str, after: u64) -> Result<Value, ProfileError> {
        let launches = self.0.lock().map_err(|_| UNAVAILABLE)?;
        let events: Vec<_> = launches
            .get(id)
            .into_iter()
            .flat_map(|launch| launch.events.iter())
            .filter(|event| event["seq"].as_u64().is_some_and(|seq| seq > after))
            .collect();
        Ok(json!(events))
    }

    pub fn status(&self, id: &str) -> Result<Value, ProfileError> {
        let launches = self.0.lock().map_err(|_| UNAVAILABLE)?;
        let settings = self.read_settings(id)?;
        let pending = settings.pending.is_some();
        let disconnected = || {
            let connection = self.connection(id);
            json!({"state": "closed", "settingsPending": pending,
                "automaticRecovery": settings.active["recovery"]["automatic"], "recoverable": connection.is_some(),
                "hunting": connection.is_some_and(|connection| connection.hunting)})
        };
        let Some(launch) = launches.get(id) else {
            return Ok(disconnected());
        };
        if launch.live() {
            let mut state = launch.state.clone();
            state["combat"] = json!(launch.combat);
            state["movement"] = json!(launch.movement);
            state["hunting"] = json!(launch.hunting);
            state["resumePending"] = json!(launch.resume_pending);
            state["characterDead"] = json!(launch.death.dead);
            state["deathRecovering"] = json!(launch.death.trip.is_some());
            state["settingsPending"] = json!(pending);
            let sale_phase = launch.auto_sale_trip.as_ref().map(|trip| trip.phase);
            state["saleUncertain"] = json!(sale_phase == Some(SalePhase::Uncertain));
            state["autoSelling"] = json!(sale_phase.is_some_and(|phase| !phase.paused()));
            if sale_phase == Some(SalePhase::ReturnPaused) && state["routeFailure"].is_null() {
                state["routeFailure"] = json!("Retorno da venda pausado por HP baixo. Recupere o HP antes de reiniciar o trajeto.");
            }
            state["huntDestination"] = json!(launch.hunt_route.as_ref().map(|route| &route.destination));
            return Ok(state);
        }
        let mut state = match launch.state["state"].as_str() {
            Some("connecting") => {
                let message = if launch.profile.is_some() {
                    "O Ragnarok Offline não se apresentou à Torre durante a inicialização."
                } else {
                    "O Ragnarok Offline iniciou, mas não confirmou a entrada no mapa."
                };
                json!({"state": "failed", "message": message})
            }
            Some("reconnecting") => {
                json!({"state": "failed", "message": "O cliente deste perfil não respondeu. Se o jogo tiver sido fechado, reabra-o pela Torre."})
            }
            _ => disconnected(),
        };
        state["settingsPending"] = json!(pending);
        Ok(state)
    }

    pub fn hunt_destination(&self, id: &str, destination: Option<&Value>) -> Result<Value, ProfileError> {
        match destination {
            Some(value) => self.save_setting(id, "destino-caca", value.clone()),
            None => self.setting(id, "destino-caca"),
        }
    }

    pub fn hunt(&self, id: &str, enabled: &Value, portals: &crate::maps::Portals) -> Result<Value, ProfileError> {
        let enabled = enabled.as_bool().ok_or((
            "INVALID_ARGUMENT",
            "Informe se a caça deve iniciar ou parar.",
        ))?;
        let mut launches = self.0.lock().map_err(|_| UNAVAILABLE)?;
        let mut launch = launches.get_mut(id);
        if enabled {
            if let Some(launch) = launch.as_deref_mut().filter(|launch| launch.live() && launch.state["state"] == "in_map") {
                if launch.state["safetyReady"] != true
                    || matches!(launch.state["emergencyStatus"].as_str(), Some("waiting" | "recovering" | "failed"))
                {
                    return Err(("EMERGENCY_NOT_READY", "Caça bloqueada: configure uma Asa de Mosca ou a habilidade Teleporte em F2."));
                }
                if let Some(trip) = launch.auto_sale_trip.as_mut().filter(|trip| trip.phase == SalePhase::ReturnPaused) {
                    if launch.state["map"] != "prontera.gat" && launch.state["map"] != "prontera" {
                        return Err(("EMERGENCY_NOT_READY", "O retorno da venda só pode ser retomado após chegar a Prontera."));
                    }
                    let stats = &launch.state["character"];
                    let safe = stats["ts"].as_u64().is_some_and(|ts| now_ms().saturating_sub(ts) < 10_000)
                        && stats["hp"].as_u64().zip(stats["hpMax"].as_u64()).is_some_and(|(hp, max)| {
                            max > 0 && hp.saturating_mul(100) >= max.saturating_mul(ROUTE_MIN_HP_PERCENT)
                        });
                    if !safe {
                        return Err(("LOW_HP", "Recupere pelo menos 40% de HP antes de retomar o retorno da venda."));
                    }
                    let mut resumed = trip.clone();
                    resumed.phase = SalePhase::Return;
                    resumed.deadline = Instant::now() + Duration::from_secs(600);
                    self.save_sale_checkpoint(id, &launch.ticket, &resumed)?;
                    *trip = resumed;
                    launch.state["routeFailure"] = Value::Null;
                    launch.state["emergencyStatus"] = Value::Null;
                    launch.last_crossing = None;
                    launch.push_event("rotina", "HP suficiente. Retorno da venda retomado.", "INFO");
                    return Ok(json!({"hunting": false, "autoSelling": true}));
                }
            }
        }
        if enabled && launch.as_ref().is_some_and(|launch| launch.death.dead || launch.death.trip.is_some()) {
            return Err(("BUSY", "O personagem está morto ou em recuperação."));
        }
        if enabled && launch.as_ref().is_some_and(|launch| launch.auto_sale_trip.is_some() || launch.town_trip.is_some() || launch.route_started.is_some()) {
            return Err(("BUSY", "Aguarde a chegada ao destino antes de iniciar a caça."));
        }
        if enabled
            && !launch
                .as_ref()
                .is_some_and(|launch| launch.live() && launch.state["state"] == "in_map")
        {
            return Err((
                "SESSION_NOT_FOUND",
                "Abra o personagem no Ragnarok Offline primeiro.",
            ));
        }
        if let Some(current) = launch.as_ref().filter(|current| enabled && current.hunt_route.is_none()) {
            let map = current.state["map"].as_str().unwrap_or_default().trim_end_matches(".gat");
            let destination = current.settings["destino-caca"].clone();
            if let Some(destination) = destination.as_str().filter(|destination| *destination != map) {
                let steps = portals.route(map, destination).ok_or((
                    "ROUTE_UNAVAILABLE", "Nenhuma rota de portais conhecida para esse destino.",
                ))?;
                let mut connection = self.connection(id).ok_or(UNAVAILABLE)?;
                connection.hunting = true;
                self.save_connection(id, &connection)?;
                let current = launch.unwrap();
                current.hunting = false;
                current.last_crossing = None;
                current.combat = None;
                current.movement = None;
                current.hunt_route = Some(HuntRoute {
                    destination: destination.into(), steps,
                    deadline: Instant::now() + Duration::from_secs(600),
                });
                current.state["routeFailure"] = Value::Null;
                current.state["emergencyStatus"] = Value::Null;
                current.push_event("mapa", &format!("Indo para {destination} para iniciar a caça."), "INFO");
                return Ok(json!({"hunting": false, "huntDestination": destination}));
            }
        }
        if enabled && launch.as_ref().is_some_and(|launch| launch.hunt_route.is_some()) {
            return Err(("BUSY", "A rota para o destino já está em andamento."));
        }
        if let Some(mut connection) = self.connection(id) {
            connection.hunting = enabled;
            self.save_connection(id, &connection)?;
        } else if enabled {
            return Err((
                "SESSION_NOT_FOUND",
                "Conexão deste perfil não está registrada.",
            ));
        }
        if let Some(launch) = launch {
            launch.hunting = enabled;
            launch.resume_pending = false;
            if !enabled {
                launch.teleport_resume = false;
                launch.teleport_origin = None;
                launch.emergency_deadline = None;
                launch.state["emergencyStatus"] = Value::Null;
            }
            if enabled {
                launch.state["routeFailure"] = Value::Null;
                launch.state["emergencyStatus"] = Value::Null;
            }
            launch.last_crossing = None;
            if !enabled && launch.death.trip.take().is_some() {
                launch.push_event("morte", "Recuperação após morte cancelada.", "INFO");
            }
            if enabled {
                launch.sale_armed = true;
            } else if let Some(trip) = &mut launch.auto_sale_trip {
                self.cancel_sale_checkpoint(id, &launch.ticket, trip)?;
                if !trip.phase.paused() { launch.auto_sale_trip = None; }
                launch.push_event("rotina", "Auto Vendas cancelada. Uma venda já enviada permanece bloqueada até conferência.", "INFO");
            }
            if launch.hunt_route.take().is_some() {
                launch.push_event("mapa", "Deslocamento para a caça cancelado.", "INFO");
            }
        }
        Ok(json!({"hunting": enabled}))
    }

    pub fn attack(&self, id: &str) -> Result<Value, ProfileError> {
        let mut launches = self.0.lock().map_err(|_| UNAVAILABLE)?;
        let launch = launches
            .get_mut(id)
            .filter(|launch| launch.live() && launch.state["state"] == "in_map")
            .ok_or((
                "SESSION_NOT_FOUND",
                "Abra o personagem no Ragnarok Offline primeiro.",
            ))?;
        if launch
            .combat
            .as_ref()
            .is_some_and(|combat| combat["state"] == "queued")
        {
            return Err((
                "ATTACK_PENDING",
                "O cliente ainda não recebeu o ataque anterior.",
            ));
        }
        launch.combat = Some(json!({"state": "queued"}));
        Ok(json!({"state": "queued"}))
    }

    pub fn walk(&self, id: &str, direction: &Value) -> Result<Value, ProfileError> {
        let vector = match direction.as_str() {
            Some("up") => [0, 1],
            Some("down") => [0, -1],
            Some("left") => [-1, 0],
            Some("right") => [1, 0],
            _ => return Err(("INVALID_ARGUMENT", "Escolha uma direção para caminhar.")),
        };
        let mut launches = self.0.lock().map_err(|_| UNAVAILABLE)?;
        let launch = launches
            .get_mut(id)
            .filter(|launch| launch.live() && launch.state["state"] == "in_map")
            .ok_or((
                "SESSION_NOT_FOUND",
                "Abra o personagem no Ragnarok Offline primeiro.",
            ))?;
        if launch.movement.as_ref().is_some_and(|movement| {
            matches!(movement["state"].as_str(), Some("queued" | "walking"))
        }) {
            return Err(("WALK_PENDING", "Aguarde a conclusão da caminhada anterior."));
        }
        launch.movement = Some(json!({"state": "queued", "vector": vector}));
        Ok(json!({"state": "queued"}))
    }

    pub fn walk_to(&self, id: &str, args: &Value) -> Result<Value, ProfileError> {
        let coord = |key: &str| args[key].as_u64().filter(|value| *value < 2048);
        let (Some(x), Some(y)) = (coord("x"), coord("y")) else {
            return Err(("INVALID_ARGUMENT", "Selecione uma célula válida do minimapa."));
        };
        let mut launches = self.0.lock().map_err(|_| UNAVAILABLE)?;
        let launch = launches.get_mut(id)
            .filter(|launch| launch.live() && launch.state["state"] == "in_map")
            .ok_or(("SESSION_NOT_FOUND", "Abra o personagem no Ragnarok Offline primeiro."))?;
        if launch.state["map"] != args["map"] || launch.hunting || launch.route_started.is_some() || launch.hunt_route.is_some()
            || launch.town_trip.is_some() || launch.auto_sale_trip.is_some()
        {
            return Err(("BUSY", "A caminhada manual exige o mapa atual e a caçada parada."));
        }
        launch.movement = Some(json!({"state": "walking", "destination": [x, y],
            "map": args["map"], "deadline": now_ms() + 30_000}));
        Ok(json!({"state": "walking"}))
    }
}

impl Launch {
    fn push_event(&mut self, source: &str, message: &str, severity: &str) {
        self.event_seq += 1;
        if self.events.len() == 400 {
            self.events.pop_front();
        }
        let ts = now_ms();
        self.events
            .push_back(json!({"seq": self.event_seq, "type": "log:entry", "ts": ts,
            "data": {"source": source, "message": message, "severity": severity}}));
    }
    fn live(&self) -> bool {
        self.updated.elapsed()
            < match self.state["state"].as_str() {
                Some("connecting") => PENDING,
                Some("reconnecting") => RECONNECT,
                _ => SESSION,
            }
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn valid_profile_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 40 && id.bytes().all(|byte| byte.is_ascii_digit() || byte == b'-')
}

fn map_position(message: &Value) -> bool {
    message["position"]
        .as_array()
        .is_some_and(|position| position.len() == 2 && position.iter().all(Value::is_i64))
        && message["map"]
            .as_str()
            .is_some_and(|map| !map.is_empty() && map.len() <= 80)
}

pub(super) async fn game(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    body: String,
) -> Response {
    if !headers
        .get(header::ORIGIN)
        .is_some_and(|origin| origin == ORIGIN)
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    let desktop = headers
        .get(header::USER_AGENT)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|agent| agent.contains("Electron/"));
    let reply = exchange(&app.offline, &body, desktop, &app.portals);
    (
        [
            (header::ACCESS_CONTROL_ALLOW_ORIGIN, ORIGIN),
            (header::CACHE_CONTROL, "no-store"),
        ],
        reply,
    )
        .into_response()
}

fn choose_hunt_target(rules: &Value, targets: &str, position: [u64; 2], observation: &Value) -> Value {
    let current = observation["current"].as_u64();
    let strategy = observation["strategyTarget"].as_u64();
    let mut any = false;
    let mut best = None;
    for record in targets.split(';') {
        let mut fields = record.trim_start_matches(|c: char| c == '-' || c.is_whitespace())
            .trim_end().split(',').map(str::parse::<u64>);
        let (Some(Ok(id)), Some(Ok(kind)), Some(Ok(x)), Some(Ok(y)), None) =
            (fields.next(), fields.next(), fields.next(), fields.next(), fields.next())
        else { continue };
        if id == 0 { continue }
        any = true;
        let rule = &rules[kind.to_string().as_str()];
        if rule["action"] == "ignore" { continue }
        let action = if rule["action"] == "strategy" { "strategy" } else { "attack" };
        let distance = position[0].abs_diff(x).max(position[1].abs_diff(y));
        let hold = current == Some(id) && action == "attack";
        let rank = (if hold { 0 } else if strategy == Some(id) && action == "strategy" { 1 } else { 2 },
            rule["priority"].as_u64().unwrap_or(3), distance);
        if best.as_ref().is_none_or(|(previous, _)| rank < *previous) {
            best = Some((rank, json!({
                "id": id, "type": kind, "position": [x,y], "rule": rule,
                "action": if hold { "hold" } else { action }
            })));
        }
    }
    json!({"hasMonsters":any, "target":best.map(|(_, target)| target)})
}

fn exchange(offline: &Offline, body: &str, desktop: bool, portals: &crate::maps::Portals) -> Response {
    let Ok(message) = serde_json::from_str::<Value>(body) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let Ok(mut launches) = offline.0.lock() else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    if message["event"] == "desktop" {
        if !desktop {
            return StatusCode::FORBIDDEN.into_response();
        }
        return launches
            .values()
            .find(|launch| launch.desktop && launch.live() && launch.profile.is_some())
            .map_or_else(
                || StatusCode::NO_CONTENT.into_response(),
                |launch| Json(json!({"ticket": launch.ticket})).into_response(),
            );
    }
    let Some(ticket) = message["ticket"].as_str() else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let live_ticket = launches
        .values()
        .any(|launch| launch.live() && launch.ticket == ticket);
    if !live_ticket && message["event"] == "map" && map_position(&message) {
        if let Some((id, connection)) =
            offline.find_connection(ticket, desktop, message["profileId"].as_str())
        {
            if !launches.get(&id).is_some_and(Launch::live) {
                let Ok(settings) = offline.read_settings(&id).map(|settings| settings.active["recovery"].clone()) else {
                    return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                };
                if settings["automatic"] == true
                    && offline
                        .prepare_reconnect(
                            &mut launches,
                            &id,
                            connection,
                            settings["resume_hunt"] == true,
                        )
                        .is_err()
                {
                    return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                }
            }
        }
    }
    let Some((id, launch)) = launches.iter_mut().find(|(_, launch)| {
        launch.live() && launch.ticket == ticket && (!launch.desktop || desktop)
    }) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if message["event"] == "claim" {
        let Some(profile) = launch.profile.as_ref() else {
            return StatusCode::GONE.into_response();
        };
        let connection = Connection {
            ticket: launch.ticket.clone(),
            desktop: launch.desktop,
            hunting: false,
        };
        if offline.save_connection(id, &connection).is_err() {
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        }
        let result = json!({"login": profile.login, "password": profile.password, "selection": profile.character, "profileId": id});
        launch.profile = None;
        launch.updated = Instant::now();
        launch.state["message"] = json!("Cliente conectado. Entrando no personagem e carregando o mapa…");
        return Json(result).into_response();
    }
    if launch.profile.is_some() {
        return StatusCode::FORBIDDEN.into_response();
    }
    if message["event"] == "huntTargets" {
        let Some(map) = launch.state["map"].as_str().filter(|map| message["map"] == *map) else {
            return StatusCode::CONFLICT.into_response();
        };
        if launch.state["state"] != "in_map" || !launch.hunting
            || launch.hunt_route.is_some() || launch.auto_sale_trip.is_some()
            || launch.town_trip.is_some() || launch.route_started.is_some()
        {
            return StatusCode::CONFLICT.into_response();
        }
        let Some(targets) = message["targets"].as_str() else {
            return StatusCode::BAD_REQUEST.into_response();
        };
        let Some(position) = launch.state["position"].as_array().filter(|position| position.len() == 2) else {
            return StatusCode::CONFLICT.into_response();
        };
        let (Some(x), Some(y)) = (position[0].as_u64(), position[1].as_u64()) else {
            return StatusCode::CONFLICT.into_response();
        };
        let rules = &launch.settings["map-rules"][map.trim_end_matches(".gat")]["rules"];
        return Json(choose_hunt_target(rules, targets, [x, y], &message)).into_response();
    }
    launch.state = match message["event"].as_str() {
        Some("map")
            if message["map"]
                .as_str()
                .is_some_and(|map| !map.is_empty() && map.len() <= 80) =>
        {
            if launch.state["state"] != "in_map" && map_position(&message)
                && offline.activate_settings(id, launch).is_err()
            {
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
            if launch.state["state"] == "reconnecting" {
                if !map_position(&message) {
                    return StatusCode::CONFLICT.into_response();
                }
                launch.push_event(
                    "Torre",
                    "Conexão recuperada com o cliente já aberto.",
                    "INFO",
                );
                if let Some(trip) = &launch.auto_sale_trip {
                    let stage = match trip.phase {
                        SalePhase::Travel => "viagem a Prontera",
                        SalePhase::Florist => "ida à Florista Mel",
                        SalePhase::Selling => "verificação da venda já iniciada, sem reenviar a ordem",
                        SalePhase::Return => "retorno ao mapa de caça",
                        SalePhase::ReturnPaused => "pausa do retorno por HP baixo",
                        SalePhase::Uncertain => "pausa para conferência de uma venda de resultado incerto",
                    };
                    launch.push_event("rotina", &format!("Reconexão: retomando {stage}."), "INFO");
                } else if launch.resume_pending {
                    launch.push_event("Torre", "Reconexão: aguardando peso e mapa atualizados antes de retomar.", "INFO");
                } else if let Some(mut connection) = offline.connection(id) {
                    connection.hunting = false;
                    if offline.save_connection(id, &connection).is_err() {
                        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                    }
                }
            } else if launch.state["map"] != message["map"] {
                let map = message["map"].as_str().unwrap_or_default();
                if let Some(previous) = launch.state["map"].as_str() {
                    let previous = previous.trim_end_matches(".gat").to_owned();
                    let current = map.trim_end_matches(".gat");
                    let revisiting = launch.last_crossing.as_ref().is_some_and(|(from, time)| {
                        from == current && time.elapsed() < Duration::from_secs(20)
                    });
                    if revisiting && (launch.hunting || launch.hunt_route.is_some() || launch.route_started.is_some()
                        || launch.auto_sale_trip.as_ref().is_some_and(|trip| !trip.phase.paused())) {
                        if let Some(mut connection) = offline.connection(id) {
                            connection.hunting = false;
                            if offline.save_connection(id, &connection).is_err() {
                                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                            }
                        }
                        launch.hunting = false;
                        launch.hunt_route = None;
                        launch.route_started = None;
                        if let Some(trip) = &mut launch.auto_sale_trip {
                            if offline.cancel_sale_checkpoint(id, &launch.ticket, trip).is_err() {
                                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                            }
                            if !trip.phase.paused() { launch.auto_sale_trip = None; }
                        }
                        launch.push_event("mapa", &format!("Movimento pausado: travessia repetida entre {previous} e {current}."), "WARN");
                    }
                    launch.last_crossing = Some((previous, Instant::now()));
                }
                launch.push_event("mapa", &format!("Entrou em {map}."), "INFO");
            }
            launch.updated = Instant::now();
            let character = launch.state.get("character").cloned();
            let was_blocked = launch.state["safetyBlocked"] == true;
            let mut route_failure = launch.state["routeFailure"].clone();
            let mut emergency_status = launch.state["emergencyStatus"].clone();
            let emergency_slot = launch.settings["auto-sale"]["slot"].as_u64().unwrap_or(2);
            let proof = &message["emergency"];
            let town_ready = proof["slot"].as_u64() == Some(emergency_slot)
                && proof["saveMap"] == "prontera" && proof["stock"].as_u64().is_some_and(|stock| stock > 0);
            let safety_ready = message["localTeleportReady"] == true;
            if was_blocked && safety_ready { route_failure = Value::Null; }
            launch.state = json!({"state": "in_map", "map": message["map"],
                "position": message["position"], "character": character, "routeFailure": route_failure,
                "safetyReady": safety_ready, "emergencyStatus": emergency_status,
                "safetyBlocked": was_blocked && !safety_ready,
                "emergencyStock": if town_ready { proof["stock"].as_u64().unwrap_or_default() } else { 0 },
                "huntStuck": launch.hunting && message["huntStuck"] == true});
            let map = message["map"].as_str().unwrap_or_default().trim_end_matches(".gat");
            let stats = &launch.state["character"];
            let server_health = stats["ts"].as_u64()
                .filter(|ts| now_ms().saturating_sub(*ts) < 10_000)
                .and(stats["hp"].as_u64().zip(stats["hpMax"].as_u64()))
                .filter(|(_, max)| *max > 0);
            let health = server_health.or_else(|| message["hp"].as_u64().zip(message["maxHp"].as_u64()));
            if let Some((hp, max_hp)) = health {
                if hp == 0 {
                    if !launch.death.dead {
                        let recovering = launch.death.trip.take().is_some();
                        let active = launch.hunting || launch.resume_pending || launch.hunt_route.is_some() || launch.auto_sale_trip.is_some()
                            || launch.teleport_resume || recovering;
                        let destination = launch.settings["destino-caca"].as_str()
                            .or_else(|| launch.auto_sale_trip.as_ref().map(|trip| trip.origin.as_str()))
                            .unwrap_or(map).to_owned();
                        if active && offline.set_hunting(id, false).is_err() {
                            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                        }
                        launch.death.dead = true;
                        launch.teleport_resume = false;
                        launch.teleport_origin = None;
                        launch.emergency_deadline = None;
                        launch.state["emergencyStatus"] = Value::Null;
                        launch.hunting = false;
                        launch.resume_pending = false;
                        launch.hunt_route = None;
                        if let Some(trip) = &mut launch.auto_sale_trip {
                            if offline.cancel_sale_checkpoint(id, &launch.ticket, trip).is_err() {
                                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                            }
                            if !trip.phase.paused() { launch.auto_sale_trip = None; }
                        }
                        launch.town_trip = None;
                        launch.route_started = None;
                        launch.last_crossing = None;
                        launch.combat = None;
                        launch.movement = None;
                        launch.push_event("morte", "Personagem morreu. Ações da Torre interrompidas.", "WARN");
                        let now = Instant::now();
                        launch.death.recent.retain(|death| now.duration_since(*death) < Duration::from_secs(300));
                        launch.death.recent.push_back(now);
                        if active && launch.settings["death-recovery"]["automatic"] == true {
                            if launch.death.recent.len() >= 2 {
                                launch.push_event("morte", "Caça interrompida: duas mortes em cinco minutos.", "WARN");
                            } else {
                                launch.death.trip = Some((destination, now));
                            }
                        }
                    }
                    if launch.death.trip.as_ref().is_some_and(|(_, start)| start.elapsed() >= Duration::from_secs(20)) {
                        launch.death.trip = None;
                        launch.push_event("morte", "O jogo não confirmou o retorno ao ponto salvo.", "WARN");
                    }
                    return Json(json!({"hunt": false, "returnToSavePoint": launch.death.trip.is_some()})).into_response();
                }
                launch.death.dead = false;
                if let Some((destination, start)) = launch.death.trip.clone() {
                    let mut healing = launch.settings["cura"].clone();
                    let min_hp = launch.settings["death-recovery"]["minHp"].as_u64().unwrap_or(80);
                    healing["threshold"] = json!(min_hp);
                    if max_hp == 0 || hp.saturating_mul(100) < max_hp.saturating_mul(min_hp) {
                        if start.elapsed() < Duration::from_secs(30) {
                            return Json(json!({"hunt": false, "healing": healing})).into_response();
                        }
                        launch.death.trip = None;
                        launch.push_event("morte", "Caça interrompida: o HP mínimo não foi recuperado. Confira a cura e o atalho.", "WARN");
                    } else {
                        launch.death.trip = None;
                        launch.last_crossing = None;
                        if let Some(trip) = &mut launch.auto_sale_trip {
                            if trip.phase != SalePhase::ReturnPaused {
                                launch.push_event("morte", "Retomada pausada para conferir a venda anterior.", "WARN");
                                return Json(json!({"hunt": false, "emergencySlot": emergency_slot})).into_response();
                            }
                            let mut resumed = trip.clone();
                            resumed.phase = SalePhase::Return;
                            resumed.deadline = Instant::now() + Duration::from_secs(600);
                            if offline.save_sale_checkpoint(id, &launch.ticket, &resumed).is_err() {
                                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                            }
                            *trip = resumed;
                            return Json(json!({"hunt": false, "emergencySlot": emergency_slot})).into_response();
                        }
                        if launch.settings["map-rules"][&destination]["rules"].as_object().is_some_and(|rules|
                            rules.values().any(|rule| rule["sell"].as_object().is_some_and(|items| items.values().any(|sell| sell == true))))
                        {
                            match offline.start_auto_sale(id, launch, map, portals, SaleTrigger::Death) {
                                Ok(()) => return Json(json!({"hunt": false, "emergencySlot": emergency_slot})).into_response(),
                                Err(("NO_SALE_ITEMS", _)) => {}
                                Err(("INVENTORY_UNAVAILABLE", _)) if start.elapsed() < Duration::from_secs(30) => {
                                    launch.death.trip = Some((destination, start));
                                    return Json(json!({"hunt": false, "emergencySlot": emergency_slot})).into_response();
                                }
                                Err((_, reason)) => {
                                    launch.push_event("morte", &format!("Retomada após morte pausada: {reason}"), "WARN");
                                    return Json(json!({"hunt": false, "emergencySlot": emergency_slot})).into_response();
                                }
                            }
                        }
                        if destination == map {
                            if offline.set_hunting(id, true).is_err() {
                                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                            }
                            launch.hunting = true;
                            launch.push_event("morte", "HP recuperado. Caça retomada.", "INFO");
                        } else if let Some(steps) = portals.route(map, &destination) {
                            launch.push_event("morte", &format!("HP recuperado. Voltando a {destination} para retomar a caça."), "INFO");
                            launch.hunt_route = Some(HuntRoute {
                                destination, steps, deadline: Instant::now() + Duration::from_secs(600),
                            });
                        } else {
                            launch.push_event("morte", &format!("Caça interrompida: rota indisponível de {map} a {destination}."), "WARN");
                        }
                    }
                }
            }
            let traveling_for_sale = launch.auto_sale_trip.as_ref().is_some_and(|trip|
                matches!(trip.phase, SalePhase::Travel | SalePhase::Florist | SalePhase::Return));
            let moving_on_route = traveling_for_sale || launch.hunt_route.is_some() || launch.route_started.is_some();
            let low_route_hp = [health, message["hp"].as_u64().zip(message["maxHp"].as_u64())]
                .into_iter().flatten().any(|(hp, max)| {
                    max > 0 && hp > 0 && hp.saturating_mul(100) < max.saturating_mul(ROUTE_MIN_HP_PERCENT)
                });
            if emergency_status == "waiting" {
                let origin = launch.teleport_origin.as_ref();
                let arrived = origin.is_some_and(|(from_map, from)| from_map == map && map_position(&message)
                    && (0..2).any(|axis| message["position"][axis].as_i64().unwrap().abs_diff(from[axis]) > 8));
                let changed_map = origin.is_some_and(|(from_map, _)| from_map != map);
                if arrived {
                    emergency_status = json!("recovering");
                    launch.emergency_deadline = Some(Instant::now() + Duration::from_secs(30));
                    launch.state["emergencyStatus"] = emergency_status.clone();
                    launch.state["routeFailure"] = json!("Teleporte no mesmo mapa confirmado. Recuperando HP.");
                    launch.push_event("mapa", "Teleporte no mesmo mapa confirmado. Recuperando HP.", "INFO");
                } else if changed_map || launch.emergency_deadline.is_some_and(|deadline| Instant::now() >= deadline) {
                    emergency_status = json!("failed");
                    launch.state["emergencyStatus"] = emergency_status.clone();
                    let reason = "O jogo não confirmou o teleporte no mesmo mapa. A caça permanece pausada.";
                    launch.state["routeFailure"] = json!(reason);
                    launch.push_event("mapa", reason, "WARN");
                } else {
                    return Json(json!({"hunt": false, "emergencySlot": emergency_slot,
                        "emergencyConfirm": true})).into_response();
                }
            }
            if emergency_status == "recovering" {
                let healing = &launch.settings["cura"];
                let threshold = healing["threshold"].as_u64().unwrap_or(80);
                let recovered = health.is_some_and(|(hp, max)| max > 0 && hp.saturating_mul(100) >= max.saturating_mul(threshold));
                if recovered && message["underAttack"] != true && safety_ready {
                    launch.state["emergencyStatus"] = Value::Null;
                    launch.state["routeFailure"] = Value::Null;
                    launch.emergency_deadline = None;
                    launch.teleport_origin = None;
                    if let Some(trip) = &mut launch.auto_sale_trip {
                        if trip.phase == SalePhase::ReturnPaused {
                            let mut resumed = trip.clone();
                            resumed.phase = SalePhase::Return;
                            resumed.deadline = Instant::now() + Duration::from_secs(600);
                            if offline.save_sale_checkpoint(id, &launch.ticket, &resumed).is_err() {
                                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                            }
                            *trip = resumed;
                        }
                    } else {
                        launch.resume_pending = launch.teleport_resume;
                    }
                    launch.teleport_resume = false;
                    launch.push_event("mapa", "HP recuperado após o teleporte. Retomando a rotina.", "INFO");
                    return Json(json!({"hunt": false, "emergencySlot": emergency_slot})).into_response();
                }
                if message["healingFailed"] != true && launch.emergency_deadline.is_some_and(|deadline| Instant::now() < deadline) {
                    return Json(json!({"hunt": false, "emergencySlot": emergency_slot, "healing": healing})).into_response();
                }
                emergency_status = json!("failed");
                launch.state["emergencyStatus"] = emergency_status.clone();
                let reason = "O HP não foi recuperado ou o personagem continua sob ataque. A caça permanece pausada.";
                launch.state["routeFailure"] = json!(reason);
                launch.push_event("mapa", reason, "WARN");
            }
            if emergency_status == "failed" {
                return Json(json!({"hunt": false, "emergencySlot": emergency_slot})).into_response();
            }
            if (moving_on_route || launch.hunting || launch.resume_pending) && low_route_hp {
                if offline.set_hunting(id, false).is_err() {
                    return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                }
                launch.teleport_resume = launch.hunting || launch.resume_pending || launch.hunt_route.is_some() || traveling_for_sale;
                launch.hunting = false;
                launch.resume_pending = false;
                if let Some(trip) = &mut launch.auto_sale_trip {
                    if matches!(trip.phase, SalePhase::Return | SalePhase::ReturnPaused) {
                        let mut paused = trip.clone();
                        paused.phase = SalePhase::ReturnPaused;
                        if offline.save_sale_checkpoint(id, &launch.ticket, &paused).is_err() {
                            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                        }
                        *trip = paused;
                    } else {
                        if offline.clear_sale_checkpoint(id).is_err() {
                            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                        }
                        launch.auto_sale_trip = None;
                    }
                }
                launch.hunt_route = None;
                launch.route_started = None;
                launch.combat = None;
                launch.movement = None;
                let teleport_slot = (map != "prontera" && safety_ready && map_position(&message)).then_some(1);
                let (status, detail) = if teleport_slot.is_some() {
                    launch.emergency_deadline = Some(Instant::now() + Duration::from_secs(12));
                    launch.teleport_origin = Some((map.to_owned(), [
                        message["position"][0].as_i64().unwrap(), message["position"][1].as_i64().unwrap(),
                    ]));
                    ("waiting", "aguardando confirmação do teleporte no mesmo mapa")
                } else if map == "prontera" {
                    launch.emergency_deadline = Some(Instant::now() + Duration::from_secs(30));
                    ("recovering", "recuperando HP na cidade")
                } else {
                    ("failed", "atalho de teleporte indisponível. A caça permanece pausada")
                };
                let failure = format!("HP abaixo de {ROUTE_MIN_HP_PERCENT}% em {map}: {detail}.");
                launch.state["emergencyStatus"] = json!(status);
                launch.state["routeFailure"] = json!(failure);
                launch.push_event("mapa", &failure, "WARN");
                return Json(json!({"hunt": false, "emergencySlot": emergency_slot,
                    "emergencyTeleport": teleport_slot, "emergencyConfirm": true,
                    "healing": (status == "recovering").then_some(&launch.settings["cura"])})).into_response();
            }
            if !safety_ready && (moving_on_route || launch.hunting) {
                if launch.state["routeFailure"].is_null() {
                    let message = if map == "prontera" {
                        "Teleporte de F2 não verificado. Caça e retorno bloqueados."
                    } else {
                        "Teleporte de F2 não verificado em campo. O personagem pode continuar sob ataque."
                    };
                    launch.state["routeFailure"] = json!(message);
                    launch.state["safetyBlocked"] = json!(true);
                    launch.push_event("mapa", message, "WARN");
                }
                return Json(json!({"hunt": false, "emergencySlot": emergency_slot})).into_response();
            }
            if launch.resume_pending && safety_ready {
                if let Err((_, reason)) = offline.resume_after_reconnect(id, launch, map, portals) {
                    if offline.set_hunting(id, false).is_err() {
                        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                    }
                    launch.resume_pending = false;
                    let failure = format!("Retomada pausada: {reason}");
                    launch.state["routeFailure"] = json!(failure);
                    launch.push_event("Torre", &failure, "WARN");
                }
            }
            let walk = launch
                .movement
                .as_mut()
                .filter(|movement| movement["state"] == "queued")
                .map(|movement| {
                    movement["state"] = json!("walking");
                    movement["vector"].clone()
                });
            let walk_to = launch.movement.as_mut().and_then(|movement| {
                (movement["state"] == "walking" && movement["destination"].is_array()).then_some(())?;
                if message["map"] != movement["map"] {
                    movement["state"] = json!("blocked");
                } else if message["position"] == movement["destination"] {
                    movement["state"] = json!("moved");
                } else if now_ms() >= movement["deadline"].as_u64().unwrap_or_default() {
                    movement["state"] = json!("blocked");
                } else {
                    return Some(movement["destination"].clone());
                }
                None
            });
            let attack = launch
                .combat
                .as_ref()
                .is_some_and(|combat| combat["state"] == "queued")
                && !launch
                    .movement
                    .as_ref()
                    .is_some_and(|movement| movement["state"] == "walking");
            if attack {
                launch.combat = Some(json!({"state": "sent"}));
            }
            let mut portal = None;
            let mut florist = false;
            if let Some(route) = &launch.hunt_route {
                if route.destination == map {
                    launch.hunt_route = None;
                    let saved = offline.connection(id).ok_or(UNAVAILABLE).and_then(|mut connection| {
                        connection.hunting = true;
                        offline.save_connection(id, &connection)
                    });
                    if saved.is_ok() {
                        launch.hunting = true;
                        launch.push_event("mapa", &format!("Chegou a {map}. Caça iniciada."), "INFO");
                    } else {
                        launch.push_event("Torre", "Não foi possível iniciar a caça após a chegada.", "WARN");
                    }
                } else if Instant::now() < route.deadline && route.steps.contains_key(map) {
                    portal = route.steps.get(map).copied();
                } else {
                    let reason = if route.deadline <= Instant::now() { "tempo de viagem esgotado" }
                        else { "não há portal planejado a partir deste mapa" };
                    if offline.set_hunting(id, false).is_err() {
                        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                    }
                    launch.hunt_route = None;
                    let failure = format!("Rota travada em {map}: {reason}.");
                    launch.state["routeFailure"] = json!(failure);
                    launch.push_event("mapa", &failure, "WARN");
                }
            }
            if let Some((started, to_florist)) = launch.route_started {
                if to_florist && map == "prontera" && started.elapsed() < Duration::from_secs(300) {
                    let near = message["position"][0].as_i64().is_some_and(|x| (x - 58).abs() <= 2)
                        && message["position"][1].as_i64().is_some_and(|y| (y - 182).abs() <= 2);
                    if near {
                        florist = true;
                        launch.route_started = None;
                        launch.push_event("rotina", "Chegada à Florista Mel confirmada.", "INFO");
                    } else {
                        portal = Some([58, 182]);
                    }
                } else if !to_florist && map == "gef_fild09" {
                    launch.route_started = None;
                    launch.push_event("rotina", "Retorno a gef_fild09 confirmado.", "INFO");
                } else if to_florist || started.elapsed() >= Duration::from_secs(600) || hunting_portal(map).is_none() {
                    launch.route_started = None;
                    launch.push_event("rotina", &format!("A rota foi interrompida em {map}."), "WARN");
                } else {
                    portal = hunting_portal(map);
                }
            }
            let mut town_shortcut = None;
            if let Some(trip) = &mut launch.town_trip {
                if trip.destination == map {
                    launch.town_trip = None;
                    launch.push_event("rotina", &format!("Chegada a {map} confirmada."), "INFO");
                    if map == "prontera" {
                        launch.route_started = Some((Instant::now(), true));
                    }
                } else if let Some(issued_at) = trip.issued_at {
                    if issued_at.elapsed() >= Duration::from_secs(20) {
                        launch.town_trip = None;
                        launch.push_event("rotina", "O jogo não confirmou a chegada à cidade.", "WARN");
                    }
                } else {
                    trip.issued_at = Some(Instant::now());
                    town_shortcut = Some(trip.slot);
                }
            }
            let mut sale_items = None;
            let mut sale_range = false;
            if let Some(trip) = &mut launch.auto_sale_trip {
                let prior_trip = trip.clone();
                let near_florist = || message["position"][0].as_i64().is_some_and(|x| (x - 58).abs() <= 1)
                    && message["position"][1].as_i64().is_some_and(|y| (y - 182).abs() <= 1);
                let mut failure = None;
                let inventory = &launch.state["character"];
                let observation = inventory["ts"].as_u64().zip(inventory["zeny"].as_u64())
                    .zip(inventory["saleInventory"].as_array());
                let sold_types = if trip.phase == SalePhase::Selling && map == "prontera" {
                    trip.before_sale.as_ref().zip(observation).and_then(|((before_ts, before_zeny, before_items), ((ts, zeny), items))| {
                        (ts > *before_ts && zeny > *before_zeny).then(|| {
                            before_items.iter().filter(|id| !items.contains(&json!(id))).count()
                        })
                    }).unwrap_or_default()
                } else { 0 };
                if sold_types > 0 {
                    trip.phase = SalePhase::Return;
                    trip.deadline = Instant::now() + Duration::from_secs(600);
                    launch.last_crossing = None;
                }
                if !trip.phase.paused() && Instant::now() >= trip.deadline {
                    failure = Some(match trip.phase {
                        SalePhase::Travel => "O atalho não levou o personagem a Prontera.",
                        SalePhase::Florist => "O personagem não chegou à Florista Mel.",
                        SalePhase::Selling => "O jogo não confirmou a venda.",
                        SalePhase::Return => "O personagem não confirmou a chegada ao mapa de caça.",
                        SalePhase::Uncertain => unreachable!(),
                        SalePhase::ReturnPaused => unreachable!(),
                    });
                } else {
                    match trip.phase {
                        SalePhase::Travel if map == "prontera" => {
                            trip.phase = SalePhase::Florist;
                            trip.pending_shortcut = None;
                            trip.deadline = Instant::now() + Duration::from_secs(180);
                        }
                        SalePhase::Florist if map == "prontera" => {
                            if near_florist() && observation.is_some_and(|((ts, _), _)| now_ms().saturating_sub(ts) < 10_000) {
                                trip.before_sale = observation.and_then(|((ts, zeny), inventory)| {
                                    (now_ms().saturating_sub(ts) < 10_000).then(|| (
                                        ts, zeny, trip.items.iter().copied()
                                            .filter(|id| inventory.contains(&json!(id))).collect(),
                                    ))
                                });
                                trip.phase = SalePhase::Selling;
                                trip.deadline = Instant::now() + Duration::from_secs(15);
                                sale_items = Some(json!({"id": trip.id, "items": trip.items}));
                            } else {
                                sale_range = true;
                                portal = Some([58, 182]);
                            }
                        }
                        SalePhase::Return if map == trip.origin => {
                            if offline.set_hunting(id, true).is_err() {
                                failure = Some("Não foi possível retomar a caça.");
                            } else if offline.clear_sale_checkpoint(id).is_err() {
                                let _ = offline.set_hunting(id, false);
                                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                            } else {
                                launch.auto_sale_trip = None;
                                launch.hunting = true;
                                launch.push_event("rotina", &format!("Voltando à caça em {map} após a venda."), "INFO");
                            }
                        }
                        SalePhase::Return => {
                            portal = trip.steps.get(map).copied();
                            if portal.is_none() { failure = Some("O personagem saiu da rota de retorno."); }
                        }
                        SalePhase::Florist | SalePhase::Selling if map != "prontera" => {
                            failure = Some("O personagem saiu de Prontera antes da venda.");
                        }
                        SalePhase::Travel => {
                            if let Some(slot) = trip.pending_shortcut.take() {
                                town_shortcut = Some(slot);
                                trip.deadline = Instant::now() + Duration::from_secs(20);
                            }
                        }
                        _ => {}
                    }
                }
                if let Some(failure) = failure {
                    if let Some(trip) = &mut launch.auto_sale_trip {
                        if offline.cancel_sale_checkpoint(id, &launch.ticket, trip).is_err() {
                            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                        }
                        if !trip.phase.paused() { launch.auto_sale_trip = None; }
                    }
                    launch.push_event("rotina", &format!("Auto Vendas pausada: {failure}"), "WARN");
                } else if let Some(trip) = &mut launch.auto_sale_trip {
                    if trip.phase != prior_trip.phase || trip.pending_shortcut != prior_trip.pending_shortcut {
                        if offline.save_sale_checkpoint(id, &launch.ticket, trip).is_err() {
                            *trip = prior_trip;
                            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                        }
                    }
                }
                if sold_types > 0 {
                    launch.push_event("rotina", &format!("Venda confirmada pelo inventário e pelos zenys: {sold_types} tipos de item saíram. Voltando ao mapa de caça."), "INFO");
                }
            } else if launch.hunting && launch.hunt_route.is_none() && launch.route_started.is_none()
                && launch.town_trip.is_none() && walk.is_none() && walk_to.is_none() && !attack
            {
                match offline.start_auto_sale(id, launch, map, portals, SaleTrigger::Weight) {
                    Ok(()) => {}
                    Err((_, message)) => {
                        launch.sale_armed = false;
                        launch.push_event("rotina", &format!("Auto Vendas pausada: {message}"), "WARN");
                    }
                }
            }
            let map_rules = if launch.hunting { &launch.settings["map-rules"][map] } else { &Value::Null };
            let periodic = if launch.hunting { launch.settings["periodic-shortcuts"].clone() } else { json!([]) };
            let healing = if launch.hunting || portal.is_some() || town_shortcut.is_some() {
                &launch.settings["cura"]
            } else { &Value::Null };
            return Json(json!({"attack": attack, "walk": walk, "walkTo": walk_to, "hunt": launch.hunting, "healing": healing,
                "emergencySlot": emergency_slot,
                "periodicShortcuts": periodic,
                "emptyShortcut": launch.settings["atalho-caca"], "mapRules": map_rules, "townShortcut": town_shortcut,
                "portalAreas": portals.areas(map).collect::<Vec<_>>(),
                "routePortal": portal, "routeRange": if sale_range { 1 } else if launch.route_started.is_some_and(|(_, florist)| florist) { 2 } else { 0 },
                "autoSale": sale_items, "talkToFlorist": florist}))
                .into_response();
        }
        Some("emergencyResult") => {
            if launch.state["emergencyStatus"] != "waiting" || launch.state["map"] != message["map"] {
                return StatusCode::CONFLICT.into_response();
            }
            if message["dispatched"] == false {
                launch.emergency_deadline = None;
                launch.state["emergencyStatus"] = json!("failed");
                let reason = "Emergência: o cliente recusou o atalho. Não há fuga confirmada; o personagem pode continuar sob ataque.";
                launch.state["routeFailure"] = json!(reason);
                launch.push_event("mapa", reason, "WARN");
            }
            return StatusCode::NO_CONTENT.into_response();
        }
        Some("routeRetry" | "routeStalled") => {
            if launch.state["map"] != message["map"] || !map_position(&message)
                || (launch.hunt_route.is_none() && launch.route_started.is_none() && launch.auto_sale_trip.is_none())
            {
                return StatusCode::CONFLICT.into_response();
            }
            let map = message["map"].as_str().unwrap_or_default().trim_end_matches(".gat");
            let x = &message["position"][0];
            let y = &message["position"][1];
            if message["event"] == "routeRetry" {
                let Some(attempt) = message["attempt"].as_u64().filter(|attempt| (1..=2).contains(attempt)) else {
                    return StatusCode::BAD_REQUEST.into_response();
                };
                launch.push_event("mapa", &format!("Sem avanço na rota em {map} ({x}, {y}). Tentativa de recuperação {attempt}/2."), "WARN");
                return StatusCode::NO_CONTENT.into_response();
            }
            let Some(reason) = message["reason"].as_str().and_then(|reason| match reason {
                "input_blocked" => Some("o cliente não liberou o movimento"),
                "no_crossing" => Some("o portal não confirmou a travessia"),
                "no_progress" => Some("o personagem não avançou após duas tentativas"),
                "unreachable" => Some("o cliente não encontrou caminho alcançável"),
                _ => None,
            }) else {
                return StatusCode::BAD_REQUEST.into_response();
            };
            launch.hunt_route = None;
            launch.route_started = None;
            if let Some(trip) = &mut launch.auto_sale_trip {
                if offline.cancel_sale_checkpoint(id, &launch.ticket, trip).is_err() {
                    return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                }
                if !trip.phase.paused() { launch.auto_sale_trip = None; }
            }
            let failure = format!("Rota travada em {map} ({x}, {y}): {reason}.");
            if offline.set_hunting(id, false).is_err() {
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
            launch.state["routeFailure"] = json!(failure);
            launch.push_event("mapa", &failure, "WARN");
            return StatusCode::NO_CONTENT.into_response();
        }
        Some("autoSaleResult") => {
            let Some(trip) = launch.auto_sale_trip.as_mut().filter(|trip| {
                trip.phase == SalePhase::Selling && message["saleId"] == trip.id
            }) else {
                return StatusCode::CONFLICT.into_response();
            };
            if trip.reconciles_after_restart {
                return StatusCode::NO_CONTENT.into_response();
            }
            if let Some(count) = message["count"].as_u64().filter(|count| *count > 0) {
                let previous = trip.clone();
                trip.phase = SalePhase::Return;
                trip.deadline = Instant::now() + Duration::from_secs(600);
                if offline.save_sale_checkpoint(id, &launch.ticket, trip).is_err() {
                    *trip = previous;
                    return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                }
                launch.last_crossing = None;
                launch.push_event("rotina", &format!("Venda confirmada na Florista Mel: {count} unidades. Voltando ao mapa de caça."), "INFO");
            } else {
                let reason = match message["reason"].as_str() {
                    Some("blocked") => "a interação estava bloqueada",
                    Some("npc") => "a Florista Mel não estava ao alcance do cliente",
                    Some("empty") => "nenhum item autorizado apareceu na lista do NPC",
                    Some("timeout") => "a interação com o NPC expirou",
                    Some("rejected") => "o NPC recusou a venda",
                    _ => "o cliente não confirmou a transação",
                };
                launch.push_event("rotina", &format!("Venda sem confirmação: {reason}. Conferindo inventário e zenys."), "INFO");
            }
            return StatusCode::NO_CONTENT.into_response();
        }
        Some("character") if launch.state["state"] == "in_map" => {
            let Some(mut character) = message["character"].as_object().cloned().filter(|data| {
                data["name"]
                    .as_str()
                    .is_some_and(|name| !name.is_empty() && name.len() <= 80)
            }) else {
                return StatusCode::BAD_REQUEST.into_response();
            };
            character.insert("ts".into(), json!(now_ms()));
            launch.state["character"] = Value::Object(character);
            return StatusCode::NO_CONTENT.into_response();
        }
        Some("walkResult") => {
            if launch
                .movement
                .as_ref()
                .is_some_and(|movement| movement["state"] == "walking")
            {
                let moved = message["moved"] == true;
                launch.push_event(
                    "movimento",
                    if moved {
                        "Caminhada confirmada."
                    } else {
                        "O personagem não mudou de posição."
                    },
                    if moved { "INFO" } else { "WARN" },
                );
                launch.movement = Some(
                    json!({"state": if message["moved"] == true { "moved" } else { "blocked" }}),
                );
            }
            return StatusCode::NO_CONTENT.into_response();
        }
        Some("attackResult") => {
            if launch
                .combat
                .as_ref()
                .is_some_and(|combat| combat["state"] == "sent")
            {
                launch.combat = Some(
                    json!({"state": if message["dispatched"] == true { "attacking" } else { "blocked" }}),
                );
            }
            return StatusCode::NO_CONTENT.into_response();
        }
        Some("damage") => {
            if let Some(amount) = message["amount"].as_u64().filter(|&amount| amount > 0) {
                if launch.hunting
                    || launch.combat.as_ref().is_some_and(|combat| {
                        matches!(combat["state"].as_str(), Some("sent" | "attacking" | "hit"))
                    })
                {
                    launch.combat = Some(json!({"state": "hit", "damage": amount}));
                }
            }
            return StatusCode::NO_CONTENT.into_response();
        }
        Some("log") => {
            let Some(source @ ("combate" | "derrota" | "drop" | "coleta" | "cura" | "caça" | "mapa")) =
                message["source"].as_str()
            else {
                return StatusCode::BAD_REQUEST.into_response();
            };
            let Some(text) = message["message"].as_str().filter(|text| {
                !text.is_empty() && text.len() <= 300 && !text.chars().any(char::is_control)
            }) else {
                return StatusCode::BAD_REQUEST.into_response();
            };
            let severity =
                if matches!(source, "coleta" | "cura" | "caça") && message["severity"] == "WARN" {
                    "WARN"
                } else {
                    "INFO"
                };
            launch.push_event(source, text, severity);
            return StatusCode::NO_CONTENT.into_response();
        }
        Some("failed") => {
            json!({"state": "failed", "message": "O cliente não conseguiu entrar com o perfil selecionado."})
        }
        Some("closed") => json!({"state": "closed"}),
        _ => return StatusCode::BAD_REQUEST.into_response(),
    };
    launch.updated = Instant::now();
    if launch.state["state"] == "closed" {
        if let Some(trip) = &mut launch.auto_sale_trip {
            if offline.cancel_sale_checkpoint(id, &launch.ticket, trip).is_err() {
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
        }
        let _ = fs::remove_file(offline.connection_path(id));
        launches.retain(|_, entry| entry.ticket != ticket);
    }
    StatusCode::NO_CONTENT.into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn exchange(offline: &Offline, body: &str, desktop: bool) -> Response {
        let mut message: Value = serde_json::from_str(body).unwrap();
        if message["event"] == "map" {
            message["emergency"] = verified_test_escape();
            message["localTeleportReady"] = json!(true);
        }
        super::exchange(offline, &message.to_string(), desktop, &crate::maps::Portals::default())
    }

    fn verified_test_escape() -> Value {
        json!({"slot":2,"saveMap":"prontera","stock":5})
    }

    fn heartbeat(offline: &Offline, id: &str, ticket: &str, x: u32) -> StatusCode {
        exchange(
            offline,
            &json!({"event": "map", "profileId": id, "ticket": ticket,
            "map": "test.gat", "position": [x, 2]})
            .to_string(),
            false,
        )
        .status()
    }

    #[test]
    fn death_recovery_heals_then_routes_to_configured_map_and_limits_retries() {
        let root = std::env::temp_dir().join(format!("crowerro-death-{}-{}", std::process::id(), now_ms()));
        fs::create_dir_all(root.join("npc/re")).unwrap();
        fs::write(root.join("npc/scripts_warps.conf"), "npc: npc/test.txt").unwrap();
        fs::write(root.join("npc/re/scripts_warps.conf"), "").unwrap();
        fs::write(root.join("npc/test.txt"), "save,3,4,0\twarp\tfirst\t1,1,destination,8,9").unwrap();
        let portals = crate::maps::Portals::load(&root, &["save".into(), "destination".into()].into()).unwrap();
        fs::write(root.join("1.death-recovery.json"), r#"{"automatic":true,"minHp":80}"#).unwrap();
        fs::write(root.join("1.destino-caca.json"), r#""destination""#).unwrap();
        let offline = Offline::new(root.clone());
        let ticket = "c".repeat(64);
        let profile = serde_json::from_value(json!({"name":"Teste","login":"local","password":"local","mode":"slot","character":1})).unwrap();
        offline.launch("1", &ticket, profile).unwrap();
        assert_eq!(exchange(&offline, &json!({"event":"claim","ticket":ticket}).to_string(), false).status(), StatusCode::OK);
        let map = |name: &str, hp: u32| {
            assert_eq!(super::exchange(&offline, &json!({"event":"map","profileId":"1","ticket":ticket,
                "map":name,"position":[10,10],"hp":hp,"maxHp":100,"emergency":verified_test_escape(),"localTeleportReady":true}).to_string(), false, &portals).status(), StatusCode::OK);
        };
        let report_hp = |hp: u32| {
            assert_eq!(exchange(&offline, &json!({"event":"character","ticket":ticket,
                "character":{"name":"Teste","hp":hp,"hpMax":100}}).to_string(), false).status(), StatusCode::NO_CONTENT);
        };
        map("destination.gat", 100);
        offline.hunt("1", &json!(true), &portals).unwrap();
        report_hp(0);
        map("destination.gat", 1);
        assert_eq!(offline.status("1").unwrap()["deathRecovering"], true);
        assert_eq!(offline.status("1").unwrap()["hunting"], false);
        report_hp(79);
        map("save.gat", 79);
        assert!(offline.status("1").unwrap()["huntDestination"].is_null());
        report_hp(80);
        map("save.gat", 80);
        assert_eq!(offline.status("1").unwrap()["huntDestination"], "destination");
        assert_eq!(offline.status("1").unwrap()["hunting"], false);
        map("destination.gat", 80);
        assert_eq!(offline.status("1").unwrap()["hunting"], true);
        report_hp(0);
        map("destination.gat", 1);
        assert_eq!(offline.status("1").unwrap()["deathRecovering"], false);
        assert_eq!(offline.status("1").unwrap()["hunting"], false);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn recovery_sells_only_marked_unprotected_items_after_healing_below_the_weight_limit() {
        let root = std::env::temp_dir().join(format!("crowerro-death-sale-{}-{}", std::process::id(), now_ms()));
        fs::create_dir_all(root.join("npc/re")).unwrap();
        fs::write(root.join("npc/scripts_warps.conf"), "npc: npc/test.txt").unwrap();
        fs::write(root.join("npc/re/scripts_warps.conf"), "").unwrap();
        fs::write(root.join("npc/test.txt"), "prontera,3,4,0\twarp\tfirst\t1,1,field,8,9").unwrap();
        let portals = crate::maps::Portals::load(&root, &["prontera".into(), "field".into()].into()).unwrap();
        fs::write(root.join("1.death-recovery.json"), r#"{"automatic":true,"minHp":80}"#).unwrap();
        fs::write(root.join("1.destino-caca.json"), r#""field""#).unwrap();
        fs::write(root.join("1.map-rules.json"), json!({"field":{"rules":{
            "1001":{"sell":{"931":true,"522":true,"4066":true,"602":true,"712":false}}
        }}}).to_string()).unwrap();
        let offline = Offline::new(root.clone());
        let ticket = "a".repeat(64);
        let profile = serde_json::from_value(json!({"name":"Teste","login":"local","password":"local","mode":"slot","character":1})).unwrap();
        offline.launch("1", &ticket, profile).unwrap();
        assert_eq!(exchange(&offline, &json!({"event":"claim","ticket":ticket}).to_string(), false).status(), StatusCode::OK);
        let map = |name: &str, hp: u64| {
            assert_eq!(super::exchange(&offline, &json!({"event":"map","profileId":"1","ticket":ticket,
                "map":name,"position":[57,183],"hp":hp,"maxHp":100,"localTeleportReady":true}).to_string(), false, &portals).status(), StatusCode::OK);
        };
        let stats = |hp: u64| {
            assert_eq!(exchange(&offline, &json!({"event":"character","ticket":ticket,
                "character":{"name":"Teste","hp":hp,"hpMax":100,"weight":20,"weightMax":100,"zeny":100,
                    "saleInventory":[931,522,4066,602,712],"protectedCards":[4066]}}).to_string(), false).status(), StatusCode::NO_CONTENT);
        };
        map("field.gat", 100);
        offline.hunt("1", &json!(true), &portals).unwrap();
        map("field.gat", 0);
        stats(79);
        map("prontera.gat", 79);
        assert!(offline.read_sale_checkpoint("1").unwrap().is_none());
        stats(80);
        map("prontera.gat", 80);
        let sale = offline.read_sale_checkpoint("1").unwrap().unwrap();
        assert_eq!(sale.trip.origin, "field");
        assert_eq!(sale.trip.items, [931]);
        assert_eq!(offline.status("1").unwrap()["hunting"], false);
        map("prontera.gat", 80);
        assert_eq!(exchange(&offline, &json!({"event":"autoSaleResult","ticket":ticket,
            "saleId":sale.trip.id,"count":1}).to_string(), false).status(), StatusCode::NO_CONTENT);
        map("field.gat", 80);
        assert_eq!(offline.status("1").unwrap()["hunting"], true);
        assert!(offline.read_sale_checkpoint("1").unwrap().is_none());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn auto_sale_requires_weight_and_allowed_stock_and_resumes_after_arrival() {
        let root = std::env::temp_dir().join(format!("crowerro-auto-sale-{}-{}", std::process::id(), now_ms()));
        let offline = Offline::new(root.clone());
        let id = "1";
        let ticket = "b".repeat(64);
        let profile = serde_json::from_value(json!({"name":"Teste","login":"local","password":"local","mode":"slot","character":1})).unwrap();
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("1.auto-sale.json"), json!({"enabled":true,"threshold":80,"slot":2}).to_string()).unwrap();
        fs::write(root.join("1.map-rules.json"), json!({"prontera":{"rules":{
            "1001":{"sell":{"501":true,"502":false}}, "1002":{"sell":{"503":true}}
        }}}).to_string()).unwrap();
        offline.launch(id, &ticket, profile).unwrap();
        assert_eq!(exchange(&offline, &json!({"event":"claim","ticket":ticket}).to_string(), false).status(), StatusCode::OK);
        let map = |name: &str, pos: [u16; 2]| {
            assert_eq!(exchange(&offline, &json!({"event":"map","profileId":id,"ticket":ticket,
                "map":name,"position":pos}).to_string(), false).status(), StatusCode::OK);
        };
        map("prontera.gat", [58, 181]);
        offline.hunt(id, &json!(true), &crate::maps::Portals::default()).unwrap();
        let stats = |weight: u32, inventory: Vec<u32>, zeny: u64| {
            let stats = json!({"event":"character","ticket":ticket,
                "character":{"name":"Teste","weight":weight,"weightMax":100,"saleInventory":inventory,"zeny":zeny}});
            assert_eq!(exchange(&offline, &stats.to_string(), false).status(), StatusCode::NO_CONTENT);
        };
        stats(79, vec![501, 502], 100);
        map("prontera.gat", [58, 180]);
        assert_eq!(offline.status(id).unwrap()["hunting"], true);
        stats(80, vec![502], 100);
        map("prontera.gat", [58, 180]);
        assert_eq!(offline.status(id).unwrap()["hunting"], true);
        stats(80, vec![501, 502], 100);
        map("prontera.gat", [58, 180]);
        assert_eq!(offline.status(id).unwrap()["hunting"], false);
        assert_eq!(offline.status(id).unwrap()["autoSelling"], true);
        {
            let launches = offline.0.lock().unwrap();
            let trip = launches[id].auto_sale_trip.as_ref().unwrap();
            assert_eq!(trip.items, [501]);
        }
        offline.0.lock().unwrap().get_mut(id).unwrap().updated -= SESSION + Duration::from_secs(1);
        map("prontera.gat", [58, 180]);
        assert!(offline.status(id).unwrap()["autoSelling"] == true);
        stats(80, vec![501, 502], 100);
        map("prontera.gat", [58, 180]);
        assert!(offline.0.lock().unwrap()[id].auto_sale_trip.as_ref().unwrap().before_sale.is_none());
        map("prontera.gat", [58, 181]);
        let sale_id = offline.0.lock().unwrap()[id].auto_sale_trip.as_ref().unwrap().id;
        offline.0.lock().unwrap().get_mut(id).unwrap().updated -= SESSION + Duration::from_secs(1);
        map("prontera.gat", [58, 181]);
        {
            let launches = offline.0.lock().unwrap();
            let trip = launches[id].auto_sale_trip.as_ref().unwrap();
            assert!(trip.phase == SalePhase::Selling);
            assert_eq!(trip.id, sale_id);
            assert_eq!(trip.items, [501]);
            assert!(trip.before_sale.is_some());
        }
        let report = |sale_id| exchange(&offline, &json!({"event":"autoSaleResult","ticket":ticket,
            "saleId":sale_id,"count":0}).to_string(), false).status();
        assert_eq!(report(sale_id + 1), StatusCode::CONFLICT);
        assert_eq!(report(sale_id), StatusCode::NO_CONTENT);
        assert_eq!(offline.status(id).unwrap()["hunting"], false);
        std::thread::sleep(Duration::from_millis(2));
        stats(50, vec![502], 100);
        map("prontera.gat", [58, 180]);
        assert_eq!(offline.status(id).unwrap()["hunting"], false);
        stats(50, vec![502], 130);
        map("prontera.gat", [58, 180]);
        assert_eq!(offline.status(id).unwrap()["hunting"], true);
        map("prontera.gat", [58, 180]);
        assert_eq!(offline.status(id).unwrap()["autoSelling"], false);
        {
            let mut launches = offline.0.lock().unwrap();
            let launch = launches.get_mut(id).unwrap();
            launch.settings["auto-sale"]["enabled"] = json!(false);
            launch.settings["destino-caca"] = json!("prontera");
        }
        assert!(offline.sell_now(id, &crate::maps::Portals::default()).is_err());
        stats(20, vec![501, 502], 130);
        map("test.gat", [10, 10]);
        assert_eq!(offline.sell_now(id, &crate::maps::Portals::default()).unwrap()["state"], "queued");
        {
            let launches = offline.0.lock().unwrap();
            let trip = launches[id].auto_sale_trip.as_ref().unwrap();
            assert_eq!(trip.origin, "prontera");
            assert_eq!(trip.items, [501]);
            assert_eq!(trip.pending_shortcut, Some(2));
        }
        assert!(offline.sell_now(id, &crate::maps::Portals::default()).is_err());
        map("test.gat", [10, 10]);
        assert!(offline.0.lock().unwrap()[id].auto_sale_trip.as_ref().unwrap().pending_shortcut.is_none());
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn sale_checkpoints_survive_new_core_without_reissuing_uncertain_sale() {
        let root = std::env::temp_dir().join(format!("crowerro-sale-restart-{}-{}", std::process::id(), now_ms()));
        fs::create_dir_all(root.join("npc/re")).unwrap();
        fs::write(root.join("npc/scripts_warps.conf"), "npc: npc/test.txt").unwrap();
        fs::write(root.join("npc/re/scripts_warps.conf"), "").unwrap();
        fs::write(root.join("npc/test.txt"), "prontera,3,4,0\twarp\tfirst\t1,1,field,8,9").unwrap();
        let portals = crate::maps::Portals::load(&root, &["prontera".into(), "field".into()].into()).unwrap();
        let id = "1";
        let ticket = "d".repeat(64);
        fs::write(root.join("1.destino-caca.json"), r#""field""#).unwrap();
        fs::write(root.join("1.map-rules.json"), json!({"field":{"rules":{
            "1001":{"sell":{"931":true,"4066":false,"602":true}}
        }}}).to_string()).unwrap();
        let profile = serde_json::from_value(json!({"name":"Teste","login":"local","password":"local","mode":"slot","character":1})).unwrap();
        let mut offline = Offline::new(root.clone());
        offline.launch(id, &ticket, profile).unwrap();
        assert_eq!(exchange(&offline, &json!({"event":"claim","ticket":ticket}).to_string(), false).status(), StatusCode::OK);
        let stats = |offline: &Offline, zeny: u64, items: Value| {
            assert_eq!(exchange(offline, &json!({"event":"character","ticket":ticket,
                "character":{"name":"Teste","weight":20,"weightMax":100,"saleInventory":items,"zeny":zeny}}
            ).to_string(), false).status(), StatusCode::NO_CONTENT);
        };
        let map = |offline: &Offline, name: &str, position: [u16; 2]| {
            super::exchange(offline, &json!({"event":"map","profileId":id,"ticket":ticket,
                "map":name,"position":position,"emergency":verified_test_escape(),"localTeleportReady":true}).to_string(), false, &portals)
        };
        async fn command(response: Response) -> Value {
            assert_eq!(response.status(), StatusCode::OK);
            let bytes = axum::body::to_bytes(response.into_body(), 8192).await.unwrap();
            serde_json::from_slice(&bytes).unwrap()
        }
        command(map(&offline, "field.gat", [8,9])).await;
        let mut zeny = 100;
        for confirm in [true, false] {
            stats(&offline, zeny, json!([931,4066,602]));
            offline.sell_now(id, &portals).unwrap();
            offline = Offline::new(root.clone());
            assert_eq!(command(map(&offline, "field.gat", [8,9])).await["townShortcut"], 2);
            assert!(command(map(&offline, "field.gat", [8,9])).await["townShortcut"].is_null());
            command(map(&offline, "prontera.gat", [56,184])).await;

            offline = Offline::new(root.clone());
            assert_eq!(command(map(&offline, "prontera.gat", [56,184])).await["routePortal"], json!([58,182]));
            stats(&offline, zeny, json!([931,4066,602]));
            let sale = command(map(&offline, "prontera.gat", [57,183])).await;
            assert_eq!(sale["autoSale"]["items"], json!([931]));
            assert!(sale["autoSale"]["id"].is_number());

            offline = Offline::new(root.clone());
            assert!(command(map(&offline, "prontera.gat", [57,183])).await["autoSale"].is_null());
            assert_eq!(exchange(&offline, &json!({"event":"autoSaleResult","ticket":ticket,
                "saleId":sale["autoSale"]["id"],"count":1}).to_string(), false).status(), StatusCode::NO_CONTENT);
            std::thread::sleep(Duration::from_millis(2));
            stats(&offline, zeny, json!([4066]));
            let waiting = command(map(&offline, "prontera.gat", [57,183])).await;
            assert!(waiting["autoSale"].is_null());
            assert!(waiting["routePortal"].is_null());
            if confirm {
                zeny += 88;
                stats(&offline, zeny, json!([4066]));
                assert_eq!(command(map(&offline, "prontera.gat", [57,183])).await["routePortal"], json!([3,4]));
                offline = Offline::new(root.clone());
                assert_eq!(command(map(&offline, "prontera.gat", [57,183])).await["routePortal"], json!([3,4]));
                let danger = super::exchange(&offline, &json!({"event":"map","profileId":id,"ticket":ticket,
                    "map":"prontera.gat","position":[57,183],"hp":35,"maxHp":100,"emergency":verified_test_escape(),"localTeleportReady":true}).to_string(), false, &portals);
                let paused = command(danger).await;
                assert!(paused["routePortal"].is_null());
                assert!(paused["emergencyTeleport"].is_null());
                assert!(offline.read_sale_checkpoint(id).unwrap().unwrap().trip.phase == SalePhase::ReturnPaused);
                offline = Offline::new(root.clone());
                assert!(command(map(&offline, "prontera.gat", [57,183])).await["routePortal"].is_null());
                assert!(offline.hunt(id, &json!(true), &portals).is_err());
                assert_eq!(exchange(&offline, &json!({"event":"character","ticket":ticket,
                    "character":{"name":"Teste","hp":80,"hpMax":100,"saleInventory":[4066],"zeny":zeny}}
                ).to_string(), false).status(), StatusCode::NO_CONTENT);
                assert_eq!(offline.hunt(id, &json!(true), &portals).unwrap()["autoSelling"], true);
                assert_eq!(command(map(&offline, "prontera.gat", [57,183])).await["routePortal"], json!([3,4]));
                assert_eq!(command(map(&offline, "field.gat", [8,9])).await["hunt"], true);
                assert!(offline.read_sale_checkpoint(id).unwrap().is_none());
            } else {
                offline.0.lock().unwrap().get_mut(id).unwrap().auto_sale_trip.as_mut().unwrap().deadline = Instant::now();
                assert!(command(map(&offline, "prontera.gat", [57,183])).await["autoSale"].is_null());
                offline = Offline::new(root.clone());
                assert!(command(map(&offline, "prontera.gat", [57,183])).await["autoSale"].is_null());
                let state = offline.status(id).unwrap();
                assert_eq!(state["saleUncertain"], true);
                assert_eq!(state["hunting"], false);
                assert!(offline.sell_now(id, &portals).is_err());
            }
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn emergency_teleports_below_forty_without_sending_the_character_to_town() {
        let root = std::env::temp_dir().join(format!("crowerro-emergency-{}-{}", std::process::id(), now_ms()));
        let offline = Offline::new(root.clone());
        let portals = crate::maps::Portals::default();
        let id = "1";
        let ticket = "e".repeat(64);
        let profile = serde_json::from_value(json!({"name":"Teste","login":"local","password":"local","mode":"slot","character":1})).unwrap();
        offline.launch(id, &ticket, profile).unwrap();
        assert_eq!(exchange(&offline, &json!({"event":"claim","ticket":ticket}).to_string(), false).status(), StatusCode::OK);
        let checkpoint = AutoSaleTrip {
            id: 55, origin: "destination".into(), steps: HashMap::from([("field".into(), [8, 9])]), items: vec![931],
            phase: SalePhase::Return, deadline: Instant::now() + Duration::from_secs(60),
            before_sale: Some((0, 100, vec![931])), pending_shortcut: None, reconciles_after_restart: false,
        };
        let pulse = |map: &str, x: u64, hp: u64, ready: bool, under_attack: bool| {
            super::exchange(&offline, &json!({"event":"map","profileId":id,"ticket":ticket,"map":map,
                "position":[x,52],"hp":hp,"maxHp":100,"underAttack":under_attack,
                "localTeleportReady":ready}).to_string(), false, &portals)
        };
        async fn reply(response: Response) -> Value {
            assert_eq!(response.status(), StatusCode::OK);
            serde_json::from_slice(&axum::body::to_bytes(response.into_body(), 8192).await.unwrap()).unwrap()
        }
        reply(pulse("prontera.gat", 18, 100, false, false)).await;
        assert_eq!(offline.hunt(id, &json!(true), &portals).unwrap_err().0, "EMERGENCY_NOT_READY");
        reply(pulse("field.gat", 18, 72, true, false)).await;
        offline.save_sale_checkpoint(id, &ticket, &checkpoint).unwrap();
        offline.0.lock().unwrap().get_mut(id).unwrap().auto_sale_trip = Some(checkpoint);
        let normal = reply(pulse("field.gat", 18, 40, true, true)).await;
        assert!(normal["emergencyTeleport"].is_null());
        let emergency = reply(pulse("field.gat", 18, 39, true, true)).await;
        assert_eq!(emergency["emergencyTeleport"], 1);
        assert!(emergency["townShortcut"].is_null());
        assert!(emergency["autoSale"].is_null());
        assert_eq!(offline.status(id).unwrap()["emergencyStatus"], "waiting");
        assert_eq!(offline.read_sale_checkpoint(id).unwrap().unwrap().trip.id, 55);
        assert!(offline.read_sale_checkpoint(id).unwrap().unwrap().trip.phase == SalePhase::ReturnPaused);
        assert!(reply(pulse("field.gat", 18, 39, true, true)).await["emergencyTeleport"].is_null());
        assert_eq!(exchange(&offline, &json!({"event":"emergencyResult","ticket":ticket,
            "map":"field.gat","dispatched":true}).to_string(), false).status(), StatusCode::NO_CONTENT);
        assert!(reply(pulse("field.gat", 40, 39, true, false)).await["routePortal"].is_null());
        assert_eq!(offline.status(id).unwrap()["emergencyStatus"], "recovering");
        reply(pulse("field.gat", 40, 80, true, false)).await;
        assert_eq!(reply(pulse("field.gat", 40, 81, true, false)).await["routePortal"], json!([8,9]));
        assert!(offline.read_sale_checkpoint(id).unwrap().unwrap().trip.phase == SalePhase::Return);
        assert_eq!(reply(pulse("field.gat", 40, 39, true, false)).await["emergencyTeleport"], 1);
        assert_eq!(exchange(&offline, &json!({"event":"emergencyResult","ticket":ticket,
            "map":"field.gat","dispatched":false}).to_string(), false).status(), StatusCode::NO_CONTENT);
        assert!(reply(pulse("field.gat", 40, 38, true, true)).await["emergencyTeleport"].is_null());
        assert_eq!(offline.status(id).unwrap()["emergencyStatus"], "failed");
        assert!(!offline.status(id).unwrap()["hunting"].as_bool().unwrap());
        assert!(offline.read_sale_checkpoint(id).unwrap().unwrap().trip.phase == SalePhase::ReturnPaused);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn destination_waits_for_arrival_and_can_be_cancelled() {
        let root = std::env::temp_dir().join(format!("crowerro-destination-{}-{}", std::process::id(), now_ms()));
        fs::create_dir_all(root.join("npc/re")).unwrap();
        fs::write(root.join("npc/scripts_warps.conf"), "npc: npc/test.txt").unwrap();
        fs::write(root.join("npc/re/scripts_warps.conf"), "").unwrap();
        fs::write(root.join("npc/test.txt"),
            "test,3,4,0\twarp\tfirst\t1,1,intermediate,8,9\nintermediate,9,10,0\twarp\tsecond\t1,1,orcs,1,2").unwrap();
        let portals = crate::maps::Portals::load(&root, &["test".into(), "intermediate".into(), "orcs".into()].into()).unwrap();
        assert_eq!(portals.route("test", "orcs").unwrap()["test"], [3, 4]);
        assert_eq!(portals.areas("test").collect::<Vec<_>>(), [[3, 4, 1, 1]]);
        assert!(portals.route("orcs", "test").is_none());

        let offline = Offline::new(root.clone());
        let id = "1";
        let ticket = "a".repeat(64);
        let profile = serde_json::from_value(json!({"name":"Teste","login":"local","password":"local","mode":"slot","character":1})).unwrap();
        fs::write(root.join("1.destino-caca.json"), json!("orcs").to_string()).unwrap();
        offline.launch(id, &ticket, profile).unwrap();
        assert_eq!(exchange(&offline, &json!({"event":"claim","ticket":ticket}).to_string(), false).status(), StatusCode::OK);
        let map = |name: &str| {
            assert_eq!(exchange(&offline, &json!({"event":"map","profileId":id,"ticket":ticket,
                "map":name,"position":[1,2]}).to_string(), false).status(), StatusCode::OK);
        };
        map("test.gat");
        offline.hunt(id, &json!(true), &portals).unwrap();
        let stalled = |name: &str| exchange(&offline, &json!({
            "event":"routeStalled","profileId":id,"ticket":ticket,
            "map":name,"position":[1,2],"reason":"input_blocked",
        }).to_string(), false).status();
        assert_eq!(stalled("intermediate.gat"), StatusCode::CONFLICT);
        assert_eq!(stalled("test.gat"), StatusCode::NO_CONTENT);
        map("test.gat");
        let state = offline.status(id).unwrap();
        assert!(state["huntDestination"].is_null());
        assert_eq!(state["routeFailure"], "Rota travada em test (1, 2): o cliente não liberou o movimento.");
        offline.hunt(id, &json!(true), &portals).unwrap();
        assert!(offline.status(id).unwrap()["routeFailure"].is_null());
        map("intermediate.gat");
        let state = offline.status(id).unwrap();
        assert_eq!(state["hunting"], false);
        assert_eq!(state["huntDestination"], "orcs");

        offline.hunt(id, &json!(false), &portals).unwrap();
        map("orcs.gat");
        assert_eq!(offline.status(id).unwrap()["hunting"], false);

        map("test.gat");
        offline.hunt(id, &json!(true), &portals).unwrap();
        map("orcs.gat");
        assert_eq!(offline.status(id).unwrap()["hunting"], true);
        assert_eq!(offline.hunt_destination(id, None).unwrap(), "orcs");
        map("intermediate.gat");
        map("orcs.gat");
        assert_eq!(offline.status(id).unwrap()["hunting"], false);
        assert!(!offline.connection(id).unwrap().hunting);
        assert!(offline.events(id, 0).unwrap().as_array().unwrap().iter()
            .any(|event| event["data"]["message"].as_str().is_some_and(|text| text.contains("travessia repetida"))));

        offline.hunt_destination(id, Some(&Value::Null)).unwrap();
        assert_eq!(offline.hunt_destination(id, None).unwrap(), Value::Null);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn tower_selects_targets_by_rules_and_keeps_existing_combat() {
        let rules = json!({
            "1": {"action":"ignore","priority":1},
            "2": {"action":"attack","priority":5},
            "3": {"action":"strategy","priority":2}
        });
        let list = "-10,1,1,1;-20,2,1,2;-30,3,5,5;-";
        let selected = choose_hunt_target(&rules, list, [1,1], &json!({}));
        assert_eq!(selected["target"]["id"], 30);
        assert_eq!(selected["target"]["action"], "strategy");
        let held = choose_hunt_target(&rules, list, [1,1], &json!({"current":20}));
        assert_eq!(held["target"]["action"], "hold");
        assert_eq!(held["target"]["id"], 20);
        let default = choose_hunt_target(&Value::Null, "21,2,2,3;20,2,1,2;", [1,1], &json!({}));
        assert_eq!(default["target"]["id"], 20);
        assert_eq!(choose_hunt_target(&rules, "10,1,1,1;", [1,1], &json!({})),
            json!({"hasMonsters":true,"target":null}));
        assert_eq!(choose_hunt_target(&rules, "-", [1,1], &json!({})),
            json!({"hasMonsters":false,"target":null}));
    }

    #[test]
    fn skill_targets_are_saved_per_profile() {
        let root = std::env::temp_dir().join(format!("crowerro-skill-targets-{}-{}", std::process::id(), now_ms()));
        let tower = Offline::new(root.clone());
        let strategy = json!([{"name":"Teste","steps":[
            {"type":"skill","slot":0,"repeat":1},
            {"type":"skill","slot":1,"repeat":1,"target":"none"},
            {"type":"skill","slot":2,"repeat":1,"target":"self"},
            {"type":"skill","slot":3,"repeat":2,"target":"enemy"}
        ]}]);
        let periodic = json!([{"id":"one","slot":0,"enabled":true,"intervalMs":500,"target":"enemy"}]);
        tower.strategies("1", Some(&strategy)).unwrap();
        tower.periodic_shortcuts("1", Some(&periodic)).unwrap();
        assert_eq!(tower.strategies("1", None).unwrap(), strategy);
        assert_eq!(tower.periodic_shortcuts("1", None).unwrap(), periodic);
        assert_eq!(tower.strategies("2", None).unwrap(), json!([]));
        assert_eq!(tower.periodic_shortcuts("2", None).unwrap(), json!([]));
        assert_eq!(tower.pending_settings("1").unwrap()["strategies"]["saved"], strategy);
        assert!(tower.periodic_shortcuts("1", Some(&json!([
            {"id":"one","slot":0,"enabled":true,"intervalMs":500,"target":"ground"}
        ]))).is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn saved_settings_require_both_restarts_in_either_order() {
        for tower_first in [true, false] {
            let root = std::env::temp_dir().join(format!("crowerro-settings-{}-{}-{tower_first}", std::process::id(), now_ms()));
            let mut tower = Offline::new(root.clone());
            let id = "1";
            let first = "a".repeat(64);
            let second = "b".repeat(64);
            let launch = |tower: &Offline, ticket: &str| {
                let profile = serde_json::from_value(json!({"name":"Teste","login":"local","password":"local","mode":"slot","character":1})).unwrap();
                tower.launch(id, ticket, profile).unwrap();
                assert_eq!(exchange(tower, &json!({"event":"claim","ticket":ticket}).to_string(), false).status(), StatusCode::OK);
                assert_eq!(heartbeat(tower, id, ticket, 1), StatusCode::OK);
            };
            let active_threshold = |tower: &Offline| tower.0.lock().unwrap()[id].settings["cura"]["threshold"].as_u64().unwrap();
            launch(&tower, &first);
            tower.healing(id, Some(&json!({"enabled":true,"threshold":60,"slot":2}))).unwrap();
            tower.hunt_destination(id, Some(&json!("orcs"))).unwrap();
            assert_eq!(tower.healing(id, None).unwrap()["threshold"], 60);
            assert_eq!(tower.status(id).unwrap()["settingsPending"], true);
            assert_eq!(active_threshold(&tower), 40);
            let changes = tower.pending_settings(id).unwrap();
            assert_eq!(changes.as_object().unwrap().len(), 2);
            assert_eq!(changes["cura"]["current"]["threshold"], 40);
            assert_eq!(changes["cura"]["saved"]["threshold"], 60);
            assert_eq!(heartbeat(&tower, id, &first, 2), StatusCode::OK);
            assert_eq!(tower.0.lock().unwrap()[id].settings["destino-caca"], Value::Null);
            if tower_first {
                tower = Offline::new(root.clone());
                assert_eq!(heartbeat(&tower, id, &first, 2), StatusCode::OK);
            } else {
                assert_eq!(exchange(&tower, &json!({"event":"closed","ticket":first}).to_string(), false).status(), StatusCode::NO_CONTENT);
                launch(&tower, &second);
            }
            assert_eq!(active_threshold(&tower), 40);
            assert_eq!(tower.status(id).unwrap()["settingsPending"], true);
            if tower_first {
                assert_eq!(exchange(&tower, &json!({"event":"closed","ticket":first}).to_string(), false).status(), StatusCode::NO_CONTENT);
                launch(&tower, &second);
            } else {
                tower = Offline::new(root.clone());
                assert_eq!(heartbeat(&tower, id, &second, 3), StatusCode::OK);
            }
            assert_eq!(active_threshold(&tower), 60);
            assert_eq!(tower.0.lock().unwrap()[id].settings["destino-caca"], "orcs");
            assert_eq!(tower.status(id).unwrap()["settingsPending"], false);
            assert_eq!(tower.pending_settings(id).unwrap(), json!({}));
            fs::remove_dir_all(root).unwrap();
        }
    }

    #[test]
    fn reconnect_uses_fresh_weight_and_current_map_before_selecting_a_routine() {
        let root = std::env::temp_dir().join(format!("crowerro-resume-weight-{}-{}", std::process::id(), now_ms()));
        fs::create_dir_all(root.join("npc/re")).unwrap();
        fs::write(root.join("npc/scripts_warps.conf"), "npc: npc/test.txt").unwrap();
        fs::write(root.join("npc/re/scripts_warps.conf"), "").unwrap();
        fs::write(root.join("npc/test.txt"), "prontera,3,4,0\twarp\tfirst\t1,1,field,8,9").unwrap();
        let portals = crate::maps::Portals::load(&root, &["prontera".into(), "field".into()].into()).unwrap();
        let id = "1";
        let ticket = "f".repeat(64);
        fs::write(root.join("1.destino-caca.json"), r#""field""#).unwrap();
        fs::write(root.join("1.auto-sale.json"), r#"{"enabled":true,"threshold":60,"slot":2}"#).unwrap();
        fs::write(root.join("1.map-rules.json"), json!({"field":{"rules":{
            "1001":{"sell":{"931":true,"4066":false}}
        }}}).to_string()).unwrap();
        let profile = serde_json::from_value(json!({"name":"Teste","login":"local","password":"local","mode":"slot","character":1})).unwrap();
        let map = |offline: &Offline, name: &str| {
            super::exchange(offline, &json!({"event":"map","profileId":id,"ticket":ticket,
                "map":name,"position":[57,183],"hp":90,"maxHp":100,"emergency":verified_test_escape(),"localTeleportReady":true}).to_string(), false, &portals).status()
        };
        let stats = |offline: &Offline, weight: u64| {
            assert_eq!(exchange(offline, &json!({"event":"character","ticket":ticket,
                "character":{"name":"Teste","weight":weight,"weightMax":100,"saleInventory":[931,4066],"zeny":100}}
            ).to_string(), false).status(), StatusCode::NO_CONTENT);
        };
        let mut offline = Offline::new(root.clone());
        offline.launch(id, &ticket, profile).unwrap();
        assert_eq!(exchange(&offline, &json!({"event":"claim","ticket":ticket}).to_string(), false).status(), StatusCode::OK);
        assert_eq!(map(&offline, "field.gat"), StatusCode::OK);
        offline.hunt(id, &json!(true), &portals).unwrap();
        offline = Offline::new(root.clone());
        assert_eq!(map(&offline, "prontera.gat"), StatusCode::OK);
        let state = offline.status(id).unwrap();
        assert_eq!(state["resumePending"], true);
        assert_eq!(state["hunting"], false);
        assert!(state["huntDestination"].is_null());
        stats(&offline, 20);
        assert_eq!(map(&offline, "prontera.gat"), StatusCode::OK);
        assert_eq!(offline.status(id).unwrap()["huntDestination"], "field");
        assert_eq!(map(&offline, "field.gat"), StatusCode::OK);
        assert_eq!(offline.status(id).unwrap()["hunting"], true);

        offline = Offline::new(root.clone());
        assert_eq!(map(&offline, "prontera.gat"), StatusCode::OK);
        stats(&offline, 60);
        assert_eq!(map(&offline, "prontera.gat"), StatusCode::OK);
        assert_eq!(offline.status(id).unwrap()["hunting"], false);
        let sale = offline.read_sale_checkpoint(id).unwrap().unwrap();
        assert_eq!(sale.trip.origin, "field");
        assert_eq!(sale.trip.items, [931]);
        assert!(sale.trip.phase == SalePhase::Selling);
        offline = Offline::new(root.clone());
        assert_eq!(map(&offline, "prontera.gat"), StatusCode::OK);
        assert_eq!(offline.status(id).unwrap()["resumePending"], false);
        assert_eq!(offline.read_sale_checkpoint(id).unwrap().unwrap().trip.id, sale.trip.id);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn reconnects_only_the_matching_client_and_preserves_stop() {
        let root = std::env::temp_dir().join(format!(
            "crowerro-recovery-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let offline = Offline::new(root.clone());
        let first = "a".repeat(64);
        let second = "b".repeat(64);
        for (id, ticket) in [("1", &first), ("2", &second)] {
            let profile = serde_json::from_value(json!({"name":"Teste","login":"local","password":"local","mode":"slot","character":1})).unwrap();
            offline.launch(id, ticket, profile).unwrap();
            assert_eq!(
                exchange(
                    &offline,
                    &json!({"event":"claim","ticket":ticket}).to_string(),
                    false
                )
                .status(),
                StatusCode::OK
            );
            assert_eq!(heartbeat(&offline, id, ticket, 1), StatusCode::OK);
            offline.hunt(id, &json!(true), &crate::maps::Portals::default()).unwrap();
        }

        let offline = Offline::new(root.clone());
        assert_eq!(heartbeat(&offline, "1", &second, 99), StatusCode::NOT_FOUND);
        offline.hunt("2", &json!(false), &crate::maps::Portals::default()).unwrap();
        assert_eq!(heartbeat(&offline, "1", &first, 4), StatusCode::OK);
        assert_eq!(heartbeat(&offline, "2", &second, 8), StatusCode::OK);
        assert_eq!(offline.status("1").unwrap()["hunting"], false);
        assert_eq!(offline.status("1").unwrap()["resumePending"], true);
        let stats = json!({"event": "character", "ticket": first,
            "character": {"name": "Aprendiz", "baseLevel": 5, "zeny": 100,"weight":20,"weightMax":100}});
        assert_eq!(
            exchange(&offline, &stats.to_string(), false).status(),
            StatusCode::NO_CONTENT
        );
        assert_eq!(heartbeat(&offline, "1", &first, 4), StatusCode::OK);
        assert_eq!(offline.status("1").unwrap()["character"]["zeny"], 100);
        assert!(offline.status("2").unwrap()["character"].is_null());
        assert_eq!(offline.status("1").unwrap()["hunting"], true);
        assert_eq!(offline.status("2").unwrap()["hunting"], false);
        assert_eq!(offline.status("1").unwrap()["position"], json!([4, 2]));
        assert_eq!(offline.status("2").unwrap()["position"], json!([8, 2]));
        for id in ["1", "2"] {
            fs::remove_file(offline.connection_path(id)).unwrap();
        }
        fs::remove_dir(root).unwrap();
    }
}
