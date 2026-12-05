use std::{
    collections::BTreeSet,
    fs, io,
    path::{Path, PathBuf},
};

pub fn configured_maps(server: &Path) -> io::Result<BTreeSet<String>> {
    let root = server.canonicalize()?;
    let mut maps = BTreeSet::new();
    read_config(
        &root,
        Path::new("conf/map_athena.conf"),
        &mut Vec::new(),
        &mut maps,
    )?;
    Ok(maps)
}

fn read_config(
    root: &Path,
    path: &Path,
    imports: &mut Vec<PathBuf>,
    maps: &mut BTreeSet<String>,
) -> io::Result<()> {
    let path = root.join(path).canonicalize()?;
    if !path.starts_with(root) || imports.contains(&path) || imports.len() >= 32 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Importação inválida na configuração de mapas.",
        ));
    }
    let source = fs::read(&path)?;
    let source = String::from_utf8_lossy(&source);
    imports.push(path);
    for line in source.lines() {
        let line = line.split("//").next().unwrap_or_default().trim();
        let Some((key, value)) = line.split_once(':') else {
            continue;
        };
        let value = value.trim();
        match key.trim().to_ascii_lowercase().as_str() {
            "import" => read_config(root, Path::new(value), imports, maps)?,
            "map" if value.eq_ignore_ascii_case("clear") => maps.clear(),
            "delmap" if value.eq_ignore_ascii_case("all") => maps.clear(),
            "map" | "delmap" => {
                let name = value.strip_suffix(".gat").unwrap_or(value);
                if !name.is_empty()
                    && name
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-' || c == b'@')
                {
                    if key.trim().eq_ignore_ascii_case("map") {
                        maps.insert(name.into());
                    } else {
                        maps.remove(name);
                    }
                }
            }
            _ => {}
        }
    }
    imports.pop();
    Ok(())
}
