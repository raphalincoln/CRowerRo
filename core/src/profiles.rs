use crate::lab::Lab;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    fs::{self, OpenOptions},
    io::{self, Write},
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::{
        Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

#[derive(Deserialize)]
pub(crate) struct Profile {
    name: String,
    pub(crate) login: String,
    pub(crate) password: String,
    #[serde(default)]
    pin: String,
    #[serde(flatten)]
    pub(crate) character: CharacterChoice,
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "mode", content = "character", rename_all = "lowercase")]
pub(crate) enum CharacterChoice {
    Name(String),
    Slot(u8),
}

pub type ProfileError = (&'static str, &'static str);

pub struct Profiles {
    root: PathBuf,
    client: PathBuf,
    children: Mutex<HashMap<String, Session>>,
    next_id: AtomicU64,
}

struct Session {
    child: Child,
    login: String,
    char_id: u64,
    started: Instant,
    config: PathBuf,
}

impl Drop for Session {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.config);
    }
}

impl Profiles {
    pub fn new(root: PathBuf, client: PathBuf) -> Self {
        Self {
            root,
            client,
            children: Mutex::default(),
            next_id: AtomicU64::new(0),
        }
    }

    pub fn list(&self) -> Result<Value, ProfileError> {
        fs::create_dir_all(&self.root).map_err(storage)?;
        let mut entries = Vec::new();
        for entry in fs::read_dir(&self.root).map_err(storage)? {
            let entry = entry.map_err(storage)?;
            if !entry.file_type().map_err(storage)?.is_file() {
                continue;
            }
            let name = entry.file_name();
            let Some(id) = name.to_str().and_then(|name| name.strip_suffix(".txt")) else {
                continue;
            };
            if let Ok(profile) = self.read(id) {
                entries.push(json!({"id": id, "name": profile.name, "login": profile.login, "selection": profile.character}));
            }
        }
        entries.sort_by(|left, right| left["name"].as_str().cmp(&right["name"].as_str()));
        Ok(json!(entries))
    }

    pub fn create(&self, profile: Profile) -> Result<Value, ProfileError> {
        profile.validate()?;
        fs::create_dir_all(&self.root).map_err(storage)?;
        let (tag, selection) = match &profile.character {
            CharacterChoice::Name(name) => ("PERSONAGEM", name.clone()),
            CharacterChoice::Slot(slot) => ("SLOT", slot.to_string()),
        };
        let millis = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis();
        let id = format!("{millis}-{}", self.next_id.fetch_add(1, Ordering::Relaxed));
        let path = self.root.join(format!("{id}.txt"));
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .map_err(storage)?;
        if let Err(error) = writeln!(
            file,
            "NOME={}\nUSUARIO={}\nSENHA={}\nPIN={}\n{}={}",
            profile.name, profile.login, profile.password, profile.pin, tag, selection
        ) {
            drop(file);
            let _ = fs::remove_file(path);
            return Err(storage(error));
        }
        Ok(json!({"id": id}))
    }

    pub(crate) fn read(&self, id: &str) -> Result<Profile, ProfileError> {
        if id.is_empty() || id.len() > 40 || !id.bytes().all(|b| b.is_ascii_digit() || b == b'-') {
            return Err(("INVALID_ARGUMENT", "Perfil inválido."));
        }
        let path = self.root.join(format!("{id}.txt"));
        if !fs::symlink_metadata(&path)
            .map_err(storage)?
            .file_type()
            .is_file()
        {
            return Err(("INVALID_ARGUMENT", "O perfil precisa ser um TXT local."));
        }
        let text = fs::read_to_string(path).map_err(storage)?;
        let fields: HashMap<_, _> = text
            .lines()
            .filter_map(|line| line.split_once('='))
            .collect();
        let get = |key| fields.get(key).copied().unwrap_or_default().to_owned();
        let character = match (fields.get("PERSONAGEM"), fields.get("SLOT")) {
            (Some(name), None) => CharacterChoice::Name((*name).to_owned()),
            (None, Some(slot)) => CharacterChoice::Slot(slot.parse().unwrap_or_default()),
            _ => return Err(("INVALID_ARGUMENT", "Informe PERSONAGEM ou SLOT no TXT.")),
        };
        let profile = Profile {
            name: get("NOME"),
            login: get("USUARIO"),
            password: get("SENHA"),
            pin: get("PIN"),
            character,
        };
        profile.validate()?;
        Ok(profile)
    }

    pub async fn launch(&self, lab: &Lab, id: &str) -> Result<Value, ProfileError> {
        let profile = self.read(id)?;
        let character = match &profile.character {
            CharacterChoice::Name(name) => {
                lab.profile_character(&profile.login, Some(name), None)
                    .await
            }
            CharacterChoice::Slot(slot) => {
                lab.profile_character(&profile.login, None, Some(*slot))
                    .await
            }
        }
        .map_err(|message| ("LAB_UNAVAILABLE", message))?;
        let slot = character["slot"]
            .as_u64()
            .filter(|slot| (1..=9).contains(slot))
            .ok_or((
                "INVALID_ARGUMENT",
                "Esse personagem está fora dos slots 1 a 9 aceitos pelo Goro.",
            ))?;
        let char_id = character["characterId"]
            .as_u64()
            .ok_or(("LAB_UNAVAILABLE", "Personagem sem identificador."))?;

        let mut children = self
            .children
            .lock()
            .map_err(|_| ("SESSION_ERROR", "Sessão indisponível."))?;
        children.retain(|_, session| !matches!(session.child.try_wait(), Ok(Some(_))));
        if children
            .values()
            .any(|session| session.login.eq_ignore_ascii_case(&profile.login))
            || character["online"] == 1
        {
            return Err((
                "SESSION_ACTIVE",
                "Já existe uma sessão aberta para essa conta no laboratório.",
            ));
        }
        let runs = self.root.join("sessoes");
        fs::create_dir_all(&runs).map_err(storage)?;
        let config = runs.join(format!("{id}.ini"));
        let client_log = fs::File::create(runs.join(format!("{id}.log"))).map_err(storage)?;
        // O Goro lê as credenciais do INI privado, sem senha na linha de comando.
        fs::write(&config, format!(
            "[window]\ntitle=\"CRowerRo · {}\"\n[packet]\nclient_date=20211103\n[login]\nusername=\"{}\"\npassword=\"{}\"\nautologin=true\nchar_slot={}\n[audio]\nno_audio=true\n",
            profile.name, profile.login, profile.password, slot - 1,
        )).map_err(storage)?;
        let child = Command::new(self.client.join("goro-windows-x86_64.exe"))
            .current_dir(&self.client)
            .arg("--config")
            .arg(&config)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::from(client_log))
            .spawn()
            .map_err(|_| {
                let _ = fs::remove_file(&config);
                ("CLIENT_UNAVAILABLE", "O cliente Goro não abriu no PC.")
            })?;
        children.insert(
            id.to_owned(),
            Session {
                child,
                login: profile.login,
                char_id,
                started: Instant::now(),
                config,
            },
        );
        Ok(json!({"state": "connecting", "character": character["name"], "slot": slot}))
    }

    pub async fn status(&self, lab: &Lab, id: &str) -> Result<Value, ProfileError> {
        let (char_id, elapsed, log_path) = {
            let mut sessions = self
                .children
                .lock()
                .map_err(|_| ("SESSION_ERROR", "Sessão indisponível."))?;
            let Some(session) = sessions.get_mut(id) else {
                return Ok(json!({"state": "closed"}));
            };
            if session
                .child
                .try_wait()
                .map_err(|_| ("SESSION_ERROR", "Não foi possível consultar o cliente."))?
                .is_some()
            {
                sessions.remove(id);
                return Ok(json!({"state": "closed"}));
            }
            (
                session.char_id,
                session.started.elapsed(),
                session.config.with_extension("log"),
            )
        };
        let presence = lab
            .map_presence(char_id)
            .await
            .map_err(|msg| ("LAB_UNAVAILABLE", msg))?;
        if let Some(map) = presence {
            Ok(json!({"state": "in_map", "map": map}))
        } else if fs::read_to_string(log_path).is_ok_and(|log| log.contains("unknown packet id")) {
            Ok(
                json!({"state": "incompatible", "message": "O Goro recebeu um pacote incompatível do servidor. O personagem ainda não entrou no mapa."}),
            )
        } else if elapsed >= Duration::from_secs(15) {
            Ok(
                json!({"state": "waiting", "message": "Entrada no mapa pendente. O Goro atual não envia o PIN exigido pelo laboratório."}),
            )
        } else {
            Ok(json!({"state": "connecting"}))
        }
    }

    pub async fn character(&self, lab: &Lab, id: &str) -> Result<Value, ProfileError> {
        let char_id = self
            .children
            .lock()
            .map_err(|_| ("SESSION_ERROR", "Sessão indisponível."))?
            .get(id)
            .map(|session| session.char_id)
            .ok_or((
                "SESSION_NOT_FOUND",
                "Abra uma sessão pelo seletor de perfis.",
            ))?;
        lab.character_by_id(char_id)
            .await
            .map_err(|msg| ("LAB_UNAVAILABLE", msg))
    }
}

impl Profile {
    fn validate(&self) -> Result<(), ProfileError> {
        let valid = |value: &str, max| {
            !value.is_empty()
                && value.len() <= max
                && value == value.trim()
                && !value.chars().any(char::is_control)
        };
        let valid_selection = match &self.character {
            CharacterChoice::Name(name) => valid(name, 30),
            CharacterChoice::Slot(slot) => (1..=9).contains(slot),
        };
        if valid(&self.name, 60)
            && valid(&self.login, 24)
            && valid(&self.password, 32)
            && (self.pin.is_empty()
                || (self.pin.len() == 4 && self.pin.bytes().all(|b| b.is_ascii_digit())))
            && valid_selection
        {
            Ok(())
        } else {
            Err((
                "INVALID_ARGUMENT",
                "Preencha nome, usuário, senha e personagem válidos. O PIN, quando informado, deve ter quatro dígitos.",
            ))
        }
    }
}

fn storage(_: io::Error) -> ProfileError {
    (
        "PROFILE_STORAGE",
        "Não foi possível ler ou gravar o TXT na pasta local de perfis.",
    )
}
