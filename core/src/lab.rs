use serde_json::{json, Value};
use sqlx::{
    mysql::{MySqlConnectOptions, MySqlPoolOptions},
    Executor, MySqlPool, Row,
};
use std::fmt::Write;
use std::{path::PathBuf, sync::OnceLock, time::Duration};
use tokio::{
    sync::OnceCell,
    time::{timeout_at, Instant},
};

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Timeouts {
    database_connect_seconds: u64,
    database_ms: u64,
    pub core_ms: u64,
    pub bridge_ms: u64,
}

pub(crate) fn timeouts() -> &'static Timeouts {
    static TIMEOUTS: OnceLock<Timeouts> = OnceLock::new();
    TIMEOUTS.get_or_init(|| {
        serde_json::from_str(include_str!("../../data/command-timeouts.json"))
            .expect("Configuração de timeouts inválida")
    })
}

const QUERY_TIMEOUT: &str = "Banco: a consulta excedeu o tempo de resposta.";
const QUERY_FAILED: &str = "Banco: não foi possível consultar o MariaDB local. Confira o laboratório e o perfil de leitura.";

const CHARACTER_QUERY: &str = "
SELECT JSON_OBJECT(
    'name', name, 'slot', slot, 'classId', class_id,
    'baseLevel', base_level, 'jobLevel', job_level,
    'hp', hp, 'hpMax', max_hp, 'sp', sp, 'spMax', max_sp,
    'zeny', zeny, 'map', last_map, 'x', last_x, 'y', last_y
)
FROM crowerro_character_snapshot";

const PROFILE_QUERY: &str = "
SELECT JSON_OBJECT(
    'name', name, 'slot', slot, 'classId', class_id, 'characterId', char_id,
    'online', online, 'baseLevel', base_level, 'jobLevel', job_level,
    'hp', hp, 'hpMax', max_hp, 'sp', sp, 'spMax', max_sp,
    'zeny', zeny, 'map', COALESCE(live_map, last_map), 'x', last_x, 'y', last_y
) FROM crowerro_profile_characters";

pub struct Lab {
    options: PathBuf,
    pool: OnceCell<MySqlPool>,
}

impl Lab {
    pub fn new(options: PathBuf) -> Self {
        Self {
            options,
            pool: OnceCell::new(),
        }
    }

    pub async fn character(&self) -> Result<Value, &'static str> {
        self.read_character(CHARACTER_QUERY).await
    }

    pub async fn profile_character(
        &self,
        login: &str,
        name: Option<&str>,
        slot: Option<u8>,
    ) -> Result<Value, &'static str> {
        let selection = if let Some(name) = name {
            format!("BINARY name = {}", sql_text(name))
        } else {
            format!("slot = {}", slot.unwrap_or_default())
        };
        self.read_character(&format!(
            "{PROFILE_QUERY} WHERE login_name = {} AND {selection}",
            sql_text(login)
        ))
        .await
    }

    pub async fn character_by_id(&self, id: u64) -> Result<Value, &'static str> {
        self.read_character(&format!("{PROFILE_QUERY} WHERE char_id = {id}"))
            .await
    }

    pub async fn map_presence(&self, id: u64) -> Result<Option<String>, &'static str> {
        let output = self.query(&format!("SELECT live_map FROM crowerro_profile_characters WHERE char_id = {id} AND live_map IS NOT NULL")).await?;
        let map = output.trim_ascii();
        Ok((!map.is_empty()).then(|| map.to_owned()))
    }

    async fn read_character(&self, sql: &str) -> Result<Value, &'static str> {
        let output = self.query(sql).await?;
        let mut character: Value = serde_json::from_str(&output)
            .map_err(|_| "O personagem de teste não foi encontrado no laboratório.")?;
        if character["classId"] == 0 {
            character["className"] = json!("Aprendiz");
        }
        character["source"] = json!("lab-saved");
        Ok(character)
    }

    pub async fn request_poring_trial(&self) -> Result<bool, &'static str> {
        let output = self.query("CALL crowerro_request_poring()").await?;
        match output.trim_ascii() {
            "queued" => Ok(true),
            "unavailable" => Ok(false),
            _ => Err("O laboratório retornou uma resposta inesperada."),
        }
    }

    async fn query(&self, sql: &str) -> Result<String, &'static str> {
        let deadline = Instant::now() + Duration::from_millis(timeouts().database_ms);
        let pool = self
            .pool
            .get_or_try_init(|| async {
                let profile = tokio::fs::read_to_string(&self.options)
                    .await
                    .map_err(|_| "Banco: não foi possível ler o perfil crowerro-readonly.cnf.")?;
                Ok::<_, &'static str>(
                    MySqlPoolOptions::new()
                        .max_connections(4)
                        .acquire_timeout(Duration::from_secs(timeouts().database_connect_seconds))
                        .connect_lazy_with(connect_options(&profile)?),
                )
            })
            .await?;
        let mut connection = timeout_at(deadline, pool.acquire())
            .await
            .map_err(|_| QUERY_TIMEOUT)?
            .map_err(|_| QUERY_FAILED)?;
        // The original SQL is executed as text, including CALL and its final result.
        let rows = match timeout_at(deadline, connection.fetch_all(sql)).await {
            Ok(result) => result.map_err(|_| QUERY_FAILED)?,
            Err(_) => {
                connection.close_on_drop();
                return Err(QUERY_TIMEOUT);
            }
        };
        rows.iter()
            .map(|row| row.try_get::<String, _>(0).map_err(|_| QUERY_FAILED))
            .collect::<Result<Vec<_>, _>>()
            .map(|rows| rows.join("\n"))
    }
}

fn connect_options(profile: &str) -> Result<MySqlConnectOptions, &'static str> {
    const INVALID: &str = "Banco: perfil crowerro-readonly.cnf inválido.";
    let mut client_section = false;
    let (mut host, mut port, mut user, mut password) = (None, None, None, None);
    for line in profile
        .trim_start_matches('\u{feff}')
        .lines()
        .map(str::trim)
    {
        if line.starts_with('[') {
            client_section = line.eq_ignore_ascii_case("[client]");
            continue;
        }
        if !client_section || line.starts_with(['#', ';']) {
            continue;
        }
        let Some((key, raw)) = line.split_once('=') else {
            continue;
        };
        let raw = raw.trim();
        let value = raw
            .strip_prefix('"')
            .and_then(|rest| rest.strip_suffix('"'))
            .or_else(|| {
                raw.strip_prefix('\'')
                    .and_then(|rest| rest.strip_suffix('\''))
            })
            .unwrap_or(raw);
        match key.trim() {
            "host" => host = Some(value),
            "port" => port = Some(value.parse().map_err(|_| INVALID)?),
            "user" => user = Some(value),
            "password" => password = Some(value),
            "protocol" if !value.eq_ignore_ascii_case("tcp") => return Err(INVALID),
            _ => {}
        }
    }
    Ok(MySqlConnectOptions::new()
        .host(host.ok_or(INVALID)?)
        .port(port.ok_or(INVALID)?)
        .username(user.filter(|user| !user.is_empty()).ok_or(INVALID)?)
        .password(password.ok_or(INVALID)?)
        .database("ragnarok")
        .charset("utf8mb4"))
}

fn sql_text(text: &str) -> String {
    let mut value = String::from("CONVERT(0x");
    for byte in text.bytes() {
        let _ = write!(value, "{byte:02x}");
    }
    value.push_str(" USING utf8mb4)");
    value
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    #[ignore = "precisa do MariaDB local e do perfil de leitura do laboratório"]
    async fn reports_forced_database_delay() {
        let root = std::env::var_os("CROWERRO_LAB_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../work/rathena-lab")
            });
        let lab = Lab::new(root.join("crowerro-readonly.cnf"));
        let connection_id = "SELECT CAST(CONNECTION_ID() AS CHAR)";
        let mut connections = std::collections::HashSet::new();
        for _ in 0..12 {
            connections.insert(lab.query(connection_id).await.unwrap());
        }
        assert!(connections.len() <= 4);
        assert_eq!(lab.character().await.unwrap()["source"], "lab-saved");
        println!("Doze consultas usaram {} conexões.", connections.len());
        let start = std::time::Instant::now();
        let error = lab.query("SELECT SLEEP(5)").await.unwrap_err();
        println!("{} ms · {error}", start.elapsed().as_millis());
        assert_eq!(error, "Banco: a consulta excedeu o tempo de resposta.");
        assert_eq!(lab.query("SELECT 'ready'").await.unwrap(), "ready");
        println!("O pool voltou a consultar após o timeout.");
    }
}
