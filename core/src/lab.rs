use serde_json::{Value, json};
use std::fmt::Write;
use std::{path::PathBuf, time::Duration};
use tokio::{process::Command, time::timeout};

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
    client: PathBuf,
    options: PathBuf,
}

impl Lab {
    pub fn new(client: PathBuf, options: PathBuf) -> Self {
        Self { client, options }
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
        let map = std::str::from_utf8(output.trim_ascii())
            .map_err(|_| "Mapa inválido no laboratório.")?;
        Ok((!map.is_empty()).then(|| map.to_owned()))
    }

    async fn read_character(&self, sql: &str) -> Result<Value, &'static str> {
        let output = self.query(sql).await?;
        let mut character: Value = serde_json::from_slice(&output)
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
            b"queued" => Ok(true),
            b"unavailable" => Ok(false),
            _ => Err("O laboratório retornou uma resposta inesperada."),
        }
    }

    async fn query(&self, sql: &str) -> Result<Vec<u8>, &'static str> {
        let mut options = std::ffi::OsString::from("--defaults-file=");
        options.push(&self.options);
        let mut command = Command::new(&self.client);
        command
            .arg(options)
            .args([
                "--batch",
                "--raw",
                "--skip-column-names",
                "--default-character-set=utf8mb4",
                "--connect-timeout=2",
                "ragnarok",
                "--execute",
                sql,
            ])
            .kill_on_drop(true);
        #[cfg(windows)]
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW

        let output = timeout(Duration::from_secs(3), command.output())
            .await
            .map_err(|_| "O banco do laboratório excedeu o tempo de resposta.")?
            .map_err(|_| "O cliente do MariaDB não pôde ser iniciado.")?;
        if !output.status.success() {
            return Err(
                "Não foi possível consultar o banco local. Confira o laboratório e o perfil de leitura.",
            );
        }
        Ok(output.stdout)
    }
}

fn sql_text(text: &str) -> String {
    let mut value = String::from("CONVERT(0x");
    for byte in text.bytes() {
        let _ = write!(value, "{byte:02x}");
    }
    value.push_str(" USING utf8mb4)");
    value
}
