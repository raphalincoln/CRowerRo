mod event_stream;
mod lab;
mod maps;
mod observation;
mod offline;
mod operations;
mod profiles;
mod test_server;
mod ui_assets;

use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, Request, State},
    http::{StatusCode, header},
    middleware::{self, Next},
    response::{Html, IntoResponse, Response},
    routing::{get, post},
};
use lab::Lab;
use profiles::{Profile, Profiles};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{BTreeSet, HashMap},
    env,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};
use test_server::TestServer;
use tower_http::services::ServeDir;

const ADDRESS: &str = "127.0.0.1:5174";
const CAPABILITIES: &str = "lab-saved";
const INDEX: &str = include_str!("../../index.html");
const CATALOG: &str = include_str!("../../data/world.json");
type ObservationStream = Arc<tokio::sync::Mutex<observation::Observation>>;

struct App {
    lab: Lab,
    profiles: Profiles,
    offline: offline::Offline,
    test_server: TestServer,
    world: Value,
    maps: Option<BTreeSet<String>>,
    portals: maps::Portals,
    observations: Mutex<HashMap<Option<String>, ObservationStream>>,
    operations: operations::Operations,
}

#[derive(Deserialize)]
struct Command {
    v: u8,
    kind: String,
    id: u64,
    cmd: String,
    #[serde(default)]
    args: Value,
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..");
    let lab_path = env::var_os("CROWERRO_LAB_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| root.join("../work/rathena-lab"));
    let profiles_path = env::var_os("CROWERRO_PROFILES_DIR")
        .map(PathBuf::from)
        .or_else(|| {
            env::var_os("LOCALAPPDATA").map(|dir| PathBuf::from(dir).join("CRowerRo/perfis"))
        })
        .ok_or("Pasta local de perfis indisponível")?;
    let server = lab_path.join("server");
    let maps = maps::configured_maps(&server).ok();
    let portals = maps.as_ref().and_then(|maps| maps::Portals::load(&server, maps).ok()).unwrap_or_default();
    let app = Arc::new(App {
        lab: Lab::new(lab_path.join("crowerro-readonly.cnf")),
        offline: offline::Offline::new(profiles_path.join("conexoes-offline")),
        profiles: Profiles::new(profiles_path, lab_path.join("client-goro")),
        test_server: TestServer::default(),
        world: serde_json::from_str(CATALOG)?,
        maps,
        portals,
        observations: Mutex::default(),
        operations: operations::Operations::default(),
    });

    let router = Router::new()
        .route("/", get(index))
        .route("/core/command", post(command))
        .route("/core/events", get(event_stream::events))
        .route("/core/offline", post(offline::game))
        .route("/core/terrain/{map}", get(terrain))
        .route("/build/{version}/{*path}", get(ui_assets::asset))
        .nest_service("/css", ServeDir::new(root.join("css")))
        .nest_service("/js", ServeDir::new(root.join("js")))
        .nest_service("/data", ServeDir::new(root.join("data")))
        .layer(DefaultBodyLimit::max(8192))
        .layer(middleware::from_fn(local_only))
        .with_state(app.clone());
    let listener = tokio::net::TcpListener::bind(ADDRESS).await?;
    tokio::spawn(event_stream::sample(app));
    println!("Torre de Controle · laboratório local · http://{ADDRESS}/");
    axum::serve(listener, router).await?;
    Ok(())
}

async fn terrain(Path(map): Path<String>) -> Response {
    if map.is_empty() || map.len() > 32
        || !map.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"_@-".contains(&byte))
    {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let fetch = async {
        let socket = tokio::net::TcpStream::connect("127.0.0.1:13338").await.ok()?;
        let (mut sender, connection) = hyper::client::conn::http1::handshake(
            hyper_util::rt::TokioIo::new(socket),
        ).await.ok()?;
        tokio::spawn(connection);
        let request = Request::builder().uri(format!("/data/{map}.gat"))
            .header(header::HOST, "127.0.0.1:13338")
            .body(axum::body::Body::empty()).ok()?;
        let reply = sender.send_request(request).await.ok()?;
        if reply.status() != StatusCode::OK {
            return None;
        }
        let body = axum::body::to_bytes(axum::body::Body::new(reply.into_body()), 24_000_014).await.ok()?;
        body.starts_with(b"GRAT").then_some(body)
    };
    match tokio::time::timeout(std::time::Duration::from_secs(8), fetch).await {
        Ok(Some(body)) => ([(header::CONTENT_TYPE, "application/octet-stream")], body).into_response(),
        _ => StatusCode::BAD_GATEWAY.into_response(),
    }
}

async fn index() -> impl IntoResponse {
    let prefix = format!("/build/{}/", ui_assets::VERSION);
    let html = INDEX.replacen(
        "<head>",
        "<head>\n  <meta name=\"crowerro-host\" content=\"lab\" />",
        1,
    )
    .replacen("href=\"css/", &format!("href=\"{prefix}css/"), 1)
    .replacen("src=\"js/", &format!("src=\"{prefix}js/"), 1);
    ([(header::CACHE_CONTROL, "no-cache")], Html(html))
}

async fn local_only(request: Request, next: Next) -> Result<Response, StatusCode> {
    let origin = request.headers().get(header::ORIGIN);
    let allowed_host = request
        .headers()
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
        == Some(ADDRESS);
    let allowed_origin = origin.is_none_or(|value| value == "http://127.0.0.1:5174")
        || (request.uri().path() == "/core/offline"
            && origin.is_some_and(|value| value == offline::ORIGIN));
    if !allowed_host || !allowed_origin {
        return Err(StatusCode::FORBIDDEN);
    }
    Ok(next.run(request).await)
}

async fn command(State(app): State<Arc<App>>, Json(message): Json<Command>) -> Json<Value> {
    let id = message.id;
    let result = if message.v == 1 && message.kind == "command" {
        execute(&app, &message).await
    } else {
        Err(("PROTOCOL", "O host do laboratório usa o protocolo JSON v1."))
    };
    Json(match result {
        Ok(result) => json!({"v": 1, "kind": "response", "id": id, "ok": true, "result": result}),
        Err((code, message)) => {
            json!({"v": 1, "kind": "response", "id": id, "ok": false, "error": {"code": code, "message": message}})
        }
    })
}

async fn execute(app: &App, message: &Command) -> Result<Value, (&'static str, &'static str)> {
    let operation = operations::Operation::read(&message.args)?;
    if message.cmd == "session.cancel" {
        let operation = operation.ok_or(("INVALID_ARGUMENT", "Informe a operação a cancelar."))?;
        return Ok(json!({"status": app.operations.cancel(operation)}));
    }
    let work = async {
        tokio::time::timeout(std::time::Duration::from_millis(lab::timeouts().core_ms), dispatch(app, message))
            .await.unwrap_or(Err(("CORE_TIMEOUT", "Core: o comando excedeu o tempo de processamento.")))
    };
    match operation {
        Some(operation) => app.operations.run(operation, work).await,
        None => work.await,
    }
}

async fn dispatch(app: &App, message: &Command) -> Result<Value, (&'static str, &'static str)> {
    let test_session = message.args["testSession"].as_str();
    if message.cmd.starts_with("test.") || test_session.is_some() {
        return dispatch_test(&app.test_server, message, test_session);
    }
    let profile_id = message.args["profileId"].as_str();
    match message.cmd.as_str() {
        "offline.launch" => app.offline.launch(
            required_profile(profile_id)?,
            message.args["ticket"].as_str().unwrap_or_default(),
            app.profiles.read(required_profile(profile_id)?)?,
        ),
        "offline.launchDesktop" => app.offline.launch_desktop(
            required_profile(profile_id)?,
            message.args["ticket"].as_str().unwrap_or_default(),
            app.profiles.read(required_profile(profile_id)?)?,
        ),
        "offline.status" => app.offline.status(required_profile(profile_id)?),
        "offline.pendingSettings" => {
            let id = required_profile(profile_id)?;
            app.profiles.read(id)?;
            app.offline.pending_settings(id)
        }
        "offline.periodicShortcuts" => {
            let id = required_profile(profile_id)?;
            app.profiles.read(id)?;
            app.offline.periodic_shortcuts(id, message.args.get("rules"))
        }
        "offline.autoSale" => {
            let id = required_profile(profile_id)?;
            app.profiles.read(id)?;
            app.offline.auto_sale(id, message.args.get("rule"))
        }
        "offline.sellNow" => app.offline.sell_now(required_profile(profile_id)?, &app.portals),
        "offline.strategies" => {
            let id = required_profile(profile_id)?;
            app.profiles.read(id)?;
            app.offline.strategies(id, message.args.get("rules"))
        }
        "offline.returnToHuntMap" => app.offline.return_to_hunting_map(required_profile(profile_id)?),
        "offline.goToTown" => {
            let slot = message.args["slot"].as_u64().filter(|slot| *slot < 9)
                .ok_or(("INVALID_ARGUMENT", "Selecione um atalho de F1 a F9."))?;
            let map = message.args["map"].as_str()
                .filter(|map| app.maps.as_ref().is_some_and(|maps| maps.contains(*map)))
                .ok_or(("INVALID_ARGUMENT", "Informe o código da cidade no catálogo de mapas."))?;
            app.offline.go_to_town(required_profile(profile_id)?, slot, map)
        }
        "offline.mapRules" => {
            let id = required_profile(profile_id)?;
            app.profiles.read(id)?;
            let change = if let Some(rules) = message.args.get("rules") {
                let map = message.args["map"].as_str()
                    .filter(|map| app.maps.as_ref().is_some_and(|maps| maps.contains(*map)))
                    .ok_or(("INVALID_ARGUMENT", "Selecione um mapa do catálogo."))?;
                Some((map, rules))
            } else {
                None
            };
            app.offline.map_rules(id, change)
        }
        "offline.healing" => {
            let id = required_profile(profile_id)?;
            app.profiles.read(id)?;
            app.offline.healing(id, message.args.get("rule"))
        }
        "offline.emptyShortcut" => {
            let id = required_profile(profile_id)?;
            app.profiles.read(id)?;
            app.offline.empty_shortcut(id, message.args.get("rule"))
        }
        "offline.reconnect" => {
            let id = required_profile(profile_id)?;
            app.profiles.read(id)?;
            app.offline.reconnect(id)
        }
        "offline.deathRecovery" => {
            let id = required_profile(profile_id)?;
            app.profiles.read(id)?;
            app.offline.death_recovery(id, message.args.get("rule"))
        }
        "offline.recovery" => {
            let id = required_profile(profile_id)?;
            app.profiles.read(id)?;
            app.offline.recovery(id, message.args.get("rule"))
        }
        "offline.events" => app.offline.events(required_profile(profile_id)?, message.args["after"].as_u64().unwrap_or(0)),
        "offline.attack" => app.offline.attack(required_profile(profile_id)?),
        "offline.walkTo" => app.offline.walk_to(required_profile(profile_id)?, &message.args),
        "offline.walk" => app.offline.walk(required_profile(profile_id)?, &message.args["direction"]),
        "offline.huntDestination" => {
            let id = required_profile(profile_id)?;
            app.profiles.read(id)?;
            let destination = message.args.get("map");
            if destination.is_some_and(|map| !map.is_null() && !map.as_str().is_some_and(|name| app.maps.as_ref().is_some_and(|maps| maps.contains(name)))) {
                return Err(("INVALID_ARGUMENT", "Selecione um mapa do laboratorio."));
            }
            app.offline.hunt_destination(id, destination)
        }
        "offline.hunt" => app.offline.hunt(required_profile(profile_id)?, &message.args["enabled"], &app.portals),
        "profiles.list" => app.profiles.list(),
        "profiles.create" => {
            let profile = Profile::deserialize(&message.args)
                .map_err(|_| ("INVALID_ARGUMENT", "Perfil inválido."))?;
            app.profiles.create(profile)
        }
        "profiles.launch" => {
            app.profiles
                .launch(&app.lab, required_profile(profile_id)?)
                .await
        }
        "profiles.status" => {
            app.profiles
                .status(&app.lab, required_profile(profile_id)?)
                .await
        }
        "session.hello" if message.args["protocol"] == 1 => Ok(json!({
            "protocol": 1, "core": "crowerro-rust/lab", "mode": CAPABILITIES,
            "snapshot": snapshot(app, profile_id).await?,
        })),
        "session.hello" => Err(("PROTOCOL", "Informe a versão 1 no handshake.")),
        "state.snapshot" => snapshot(app, profile_id).await,
        "session.poll" => {
            let after = message.args["after"].as_u64().ok_or(("INVALID_ARGUMENT", "Informe a última sequência recebida."))?;
            observe(app, profile_id, Some(after)).await
        }
        "lab.poringTrial" => {
            let queued = app
                .lab
                .request_poring_trial()
                .await
                .map_err(|message| ("LAB_UNAVAILABLE", message))?;
            if queued {
                Ok(json!({"status": "queued"}))
            } else {
                Err((
                    "TRIAL_UNAVAILABLE",
                    "Entre com Aprendiz Lab no campo prt_fild08 e aguarde a tentativa anterior, se houver.",
                ))
            }
        }
        "world.source" => Ok(app.world["source"].clone()),
        "world.listMaps" => Ok(Value::Array(
            app.maps
                .as_ref()
                .ok_or((
                    "LAB_UNAVAILABLE",
                    "Configuração de mapas do rAthena indisponível.",
                ))?
                .iter()
                .map(|map| {
                    let monster_count = app.world["spawns"][map].as_array().map_or(0, Vec::len);
                    json!({"id": map, "name": map, "monsterCount": monster_count})
                })
                .collect(),
        )),
        "world.mapMonsters" => {
            let map = message.args["map"]
                .as_str()
                .ok_or(("INVALID_ARGUMENT", "Informe o mapa."))?;
            if !app.maps.as_ref().is_some_and(|maps| maps.contains(map)) {
                return Err(("NOT_FOUND", "Mapa fora da configuração do laboratório."));
            }
            let Some(spawns) = app.world["spawns"][map].as_array() else {
                return Ok(json!({"map": map, "monsters": []}));
            };
            let monsters: Vec<_> = spawns
                .iter()
                .filter_map(|spawn| {
                    let id = spawn["id"].as_u64()?.to_string();
                    let mut monster = app.world["monsters"].get(id)?.clone();
                    monster["count"] = spawn["count"].clone();
                    monster["boss"] = spawn["boss"].clone();
                    Some(monster)
                })
                .collect();
            Ok(json!({"map": map, "monsters": monsters}))
        }
        "sequence.start" | "sequence.pause" | "sequence.stop" | "system.reset"
        | "strategy.apply" | "monsters.apply" => Err((
            "READ_ONLY",
            "O laboratório está aberto para consulta dos dados salvos.",
        )),
        _ => Err(("UNKNOWN_COMMAND", "Comando desconhecido.")),
    }
}

fn dispatch_test(
    server: &TestServer,
    message: &Command,
    session: Option<&str>,
) -> Result<Value, (&'static str, &'static str)> {
    let session = || {
        session.ok_or((
            "TEST_SESSION_NOT_FOUND",
            "Abra uma sessão no servidor de teste.",
        ))
    };
    match message.cmd.as_str() {
        "test.fixture" => Ok(server.fixture()),
        "test.login" => server.login(&message.args),
        "test.pin" => server.pin(session()?, &message.args),
        "test.character" => server.character(session()?, &message.args),
        "test.enterMap" => server.enter_map(session()?),
        "test.attack" => server.attack(session()?),
        "sequence.start" => server.sequence(session()?, &message.args),
        "session.hello" if message.args["protocol"] == 1 => Ok(json!({
            "protocol": 1, "core": "crowerro-rust/test-server", "mode": "test",
            "snapshot": server.snapshot(session()?)?,
        })),
        "state.snapshot" => server.snapshot(session()?),
        "world.listMaps" => Ok(server.maps()),
        "world.mapMonsters" => server.monsters(&message.args),
        "world.source" => Ok(json!({"repo": "Servidor de teste Rust"})),
        _ => Err((
            "TEST_UNAVAILABLE",
            "Comando indisponível no servidor de teste.",
        )),
    }
}

fn required_profile(profile: Option<&str>) -> Result<&str, (&'static str, &'static str)> {
    profile.ok_or(("INVALID_ARGUMENT", "Escolha um perfil."))
}

#[cfg(test)]
fn test_app(lab: Lab) -> Arc<App> {
    Arc::new(App {
        lab,
        profiles: Profiles::new(PathBuf::new(), PathBuf::new()),
        offline: offline::Offline::new(PathBuf::new()),
        test_server: TestServer::default(),
        world: Value::Null,
        maps: None,
        portals: maps::Portals::default(),
        observations: Mutex::default(),
        operations: operations::Operations::default(),
    })
}

#[cfg(test)]
#[tokio::test]
async fn cancelled_attack_preserves_test_server_state() {
    let app = test_app(Lab::new(PathBuf::new()));
    let fixture = app.test_server.fixture();
    let login = app.test_server.login(&fixture).unwrap();
    let session = login["sessionId"].as_str().unwrap();
    app.test_server.pin(session, &fixture).unwrap();
    app.test_server.character(session, &json!({"mode":"slot","character":1})).unwrap();
    app.test_server.enter_map(session).unwrap();

    let issue = |id, cmd: &str, args| command(State(app.clone()), Json(Command {
        v: 1, kind: "command".into(), id, cmd: cmd.into(), args,
    }));
    let deadline = now_ms() + 2000;
    let operation = "01234567-0123-0123-0123-0123456789ab";
    let Json(cancel) = issue(1, "session.cancel", json!({
        "operationId": operation, "deadlineMs": deadline,
    })).await;
    assert_eq!(cancel["result"]["status"], "cancelled");
    let Json(attack) = issue(2, "test.attack", json!({
        "testSession": session, "operationId": operation, "deadlineMs": deadline,
    })).await;
    assert_eq!(attack["error"]["code"], "CANCELLED");
    let Json(hello) = issue(3, "session.hello", json!({"testSession": session, "protocol":1})).await;
    assert_eq!(hello["result"]["snapshot"]["state"]["combat"]["hp"], 24);
    let Json(attack) = issue(4, "test.attack", json!({"testSession":session})).await;
    assert_eq!(attack["result"]["snapshot"]["state"]["combat"]["hp"], 16);
}

async fn snapshot(
    app: &App,
    profile_id: Option<&str>,
) -> Result<Value, (&'static str, &'static str)> {
    observe(app, profile_id, None).await
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

async fn observe(
    app: &App, profile_id: Option<&str>, after: Option<u64>,
) -> Result<Value, (&'static str, &'static str)> {
    if let Some(id) = profile_id { app.profiles.read(id)?; }
    let stream = app.observation(profile_id)?;
    let mut stream = stream.lock().await;
    let result = app.refresh_observation(profile_id, &mut stream).await;
    if let Some(after) = after {
        let error = result.err().map(|(code, message)| json!({"code":code,"message":message}));
        return Ok(json!({"events":stream.events_after(after),"error":error}));
    }
    result.map(|_| stream.snapshot())
}

impl App {
    fn observation(&self, id: Option<&str>) -> Result<ObservationStream, (&'static str, &'static str)> {
        Ok(self.observations.lock().map_err(|_| ("CORE_UNAVAILABLE", "Core: registro de eventos indisponível."))?
            .entry(id.map(str::to_owned))
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(observation::Observation::new(now_ms()))))
            .clone())
    }

    async fn refresh_observation(&self, id: Option<&str>, stream: &mut observation::Observation) -> Result<Value, (&'static str, &'static str)> {
        let result = match id {
            Some(id) => self.profiles.character(&self.lab, id).await,
            None => self.lab.character().await.map_err(|message| ("LAB_UNAVAILABLE", message)),
        };
        stream.observe(&result, now_ms());
        result
    }
}
