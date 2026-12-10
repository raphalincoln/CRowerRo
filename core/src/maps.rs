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

#[derive(Default)]
pub struct Portals(std::collections::HashMap<String, Vec<Portal>>);

struct Portal {
    destination: String,
    position: [u16; 2],
    radius: [u16; 2],
}

impl Portals {
    pub fn areas(&self, map: &str) -> impl Iterator<Item = [u16; 4]> + '_ {
        self.0.get(map).into_iter().flatten().map(|portal| {
            let [x, y] = portal.position;
            let [rx, ry] = portal.radius;
            [x, y, rx, ry]
        })
    }

    pub fn load(server: &Path, maps: &BTreeSet<String>) -> io::Result<Self> {
        let mut portals = Self::default();
        for config in ["npc/scripts_warps.conf", "npc/re/scripts_warps.conf"] {
            for line in fs::read_to_string(server.join(config))?.lines() {
                let Some(path) = line.trim().strip_prefix("npc:") else {
                    continue;
                };
                let script = fs::read(server.join(path.trim()))?;
                for line in String::from_utf8_lossy(&script).lines() {
                    let fields: Vec<_> = line
                        .split("//")
                        .next()
                        .unwrap_or_default()
                        .trim()
                        .split('\t')
                        .filter(|s| !s.is_empty())
                        .collect();
                    let [origin, "warp", _, target] = fields.as_slice() else {
                        continue;
                    };
                    let mut origin = origin.split(',');
                    let (Some(from), Some(x), Some(y)) =
                        (origin.next(), origin.next(), origin.next())
                    else {
                        continue;
                    };
                    let mut target = target.split(',');
                    let (Some(rx), Some(ry), Some(to)) =
                        (target.next(), target.next(), target.next())
                    else {
                        continue;
                    };
                    if maps.contains(from) {
                        if let (Ok(x), Ok(y), Ok(rx), Ok(ry)) =
                            (x.parse(), y.parse(), rx.parse(), ry.parse())
                        {
                            portals.0.entry(from.into()).or_default().push(Portal {
                                destination: if maps.contains(to) {
                                    to.into()
                                } else {
                                    String::new()
                                },
                                position: [x, y],
                                radius: [rx, ry],
                            });
                        }
                    }
                }
            }
        }
        Ok(portals)
    }

    pub fn route(
        &self,
        from: &str,
        to: &str,
    ) -> Option<std::collections::HashMap<String, [u16; 2]>> {
        use std::collections::{HashMap, VecDeque};
        let mut queue = VecDeque::from([from]);
        let mut previous: HashMap<&str, (&str, [u16; 2])> = HashMap::new();
        while let Some(map) = queue.pop_front() {
            if map == to {
                let mut steps = HashMap::new();
                let mut at = map;
                while at != from {
                    let (parent, position) = previous[at];
                    steps.insert(parent.to_owned(), position);
                    at = parent;
                }
                return Some(steps);
            }
            for portal in self.0.get(map).into_iter().flatten() {
                let next = &portal.destination;
                if !next.is_empty() && next != from && !previous.contains_key(next.as_str()) {
                    previous.insert(next.as_str(), (map, portal.position));
                    queue.push_back(next);
                }
            }
        }
        None
    }
}
