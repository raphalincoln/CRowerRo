use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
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
const UNAVAILABLE: ProfileError = ("SESSION_ERROR", "Sessão indisponível.");

#[derive(Default)]
pub struct Offline(Mutex<HashMap<String, Launch>>);

struct Launch {
    ticket: String,
    profile: Option<Profile>,
    updated: Instant,
    state: Value,
    combat: Option<Value>,
    movement: Option<Value>,
    hunting: bool,
    desktop: bool,
}

impl Offline {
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
            state: json!({"state": "connecting", "message": "Aguardando o Ragnarok Offline local…"}),
            combat: None,
            movement: None,
            hunting: false,
            desktop,
        });
        Ok(())
    }

    pub fn status(&self, id: &str) -> Result<Value, ProfileError> {
        let mut launches = self.0.lock().map_err(|_| UNAVAILABLE)?;
        let Some(launch) = launches.get(id) else {
            return Ok(json!({"state": "closed"}));
        };
        if launch.live() {
            let mut state = launch.state.clone();
            state["combat"] = json!(launch.combat);
            state["movement"] = json!(launch.movement);
            state["hunting"] = json!(launch.hunting);
            return Ok(state);
        }
        let state = if launch.state["state"] == "connecting" {
            json!({"state": "failed", "message": "O Ragnarok Offline não confirmou a entrada no mapa."})
        } else {
            json!({"state": "closed"})
        };
        launches.remove(id);
        Ok(state)
    }

    pub fn hunt(&self, id: &str, enabled: &Value) -> Result<Value, ProfileError> {
        let enabled = enabled.as_bool().ok_or((
            "INVALID_ARGUMENT",
            "Informe se a caça deve iniciar ou parar.",
        ))?;
        let mut launches = self.0.lock().map_err(|_| UNAVAILABLE)?;
        let launch = launches
            .get_mut(id)
            .filter(|launch| launch.live() && launch.state["state"] == "in_map")
            .ok_or((
                "SESSION_NOT_FOUND",
                "Abra o personagem no Ragnarok Offline primeiro.",
            ))?;
        launch.hunting = enabled;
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
}

impl Launch {
    fn live(&self) -> bool {
        self.updated.elapsed()
            < if self.state["state"] == "connecting" {
                PENDING
            } else {
                SESSION
            }
    }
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
    let reply = exchange(&app.offline, &body, desktop);
    (
        [
            (header::ACCESS_CONTROL_ALLOW_ORIGIN, ORIGIN),
            (header::CACHE_CONTROL, "no-store"),
        ],
        reply,
    )
        .into_response()
}

fn exchange(offline: &Offline, body: &str, desktop: bool) -> Response {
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
    let Some(launch) = launches
        .values_mut()
        .find(|launch| launch.live() && launch.ticket == ticket)
    else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if message["event"] == "claim" {
        if launch.desktop && !desktop {
            return StatusCode::FORBIDDEN.into_response();
        }
        let Some(profile) = launch.profile.take() else {
            return StatusCode::GONE.into_response();
        };
        return Json(json!({"login": profile.login, "password": profile.password, "selection": profile.character})).into_response();
    }
    if launch.profile.is_some() {
        return StatusCode::FORBIDDEN.into_response();
    }
    launch.state = match message["event"].as_str() {
        Some("map")
            if message["map"]
                .as_str()
                .is_some_and(|map| !map.is_empty() && map.len() <= 80) =>
        {
            launch.updated = Instant::now();
            launch.state =
                json!({"state": "in_map", "map": message["map"], "position": message["position"]});
            let walk = launch
                .movement
                .as_mut()
                .filter(|movement| movement["state"] == "queued")
                .map(|movement| {
                    movement["state"] = json!("walking");
                    movement["vector"].clone()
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
            return Json(json!({"attack": attack, "walk": walk, "hunt": launch.hunting}))
                .into_response();
        }
        Some("walkResult") => {
            if launch
                .movement
                .as_ref()
                .is_some_and(|movement| movement["state"] == "walking")
            {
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
        Some("failed") => {
            json!({"state": "failed", "message": "O cliente não conseguiu entrar com o perfil selecionado."})
        }
        Some("closed") => json!({"state": "closed"}),
        _ => return StatusCode::BAD_REQUEST.into_response(),
    };
    launch.updated = Instant::now();
    if launch.state["state"] == "closed" {
        launches.retain(|_, entry| entry.ticket != ticket);
    }
    StatusCode::NO_CONTENT.into_response()
}
