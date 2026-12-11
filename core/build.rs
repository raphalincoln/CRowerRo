use std::{env, fmt::Write as _, fs, path::Path};

fn collect(root: &Path, path: &Path, out: &mut Vec<(String, std::path::PathBuf)>) {
    for entry in fs::read_dir(path).expect("asset directory") {
        let entry = entry.expect("asset entry");
        let kind = entry.file_type().expect("asset file type");
        let path = entry.path();
        if kind.is_dir() {
            collect(root, &path, out);
        } else if kind.is_file() {
            let name = path.strip_prefix(root).expect("asset inside UI root");
            out.push((name.to_string_lossy().replace('\\', "/"), path));
        }
    }
}

fn hash_bytes(hash: &mut u64, bytes: &[u8]) {
    for byte in (bytes.len() as u64).to_le_bytes().iter().chain(bytes) {
        *hash = (*hash ^ u64::from(*byte)).wrapping_mul(0x100000001b3);
    }
}

fn main() {
    let manifest = env::var_os("CARGO_MANIFEST_DIR").expect("manifest directory");
    let root = Path::new(&manifest).parent().expect("UI root");
    let mut assets = Vec::new();
    println!("cargo:rerun-if-changed=../index.html");
    for folder in ["css", "js", "data", "fonts"] {
        if root.join(folder).is_dir() {
            println!("cargo:rerun-if-changed=../{folder}");
            collect(root, &root.join(folder), &mut assets);
        }
    }
    assets.sort_by(|left, right| left.0.cmp(&right.0));
    let mut hash = 0xcbf29ce484222325;
    hash_bytes(
        &mut hash,
        &fs::read(root.join("index.html")).expect("UI entry point"),
    );
    let mut generated = String::from("const ASSETS: &[(&str, &[u8])] = &[\n");
    for (name, path) in assets {
        hash_bytes(&mut hash, name.as_bytes());
        hash_bytes(&mut hash, &fs::read(&path).expect("asset bytes"));
        writeln!(
            generated,
            "({name:?}, include_bytes!({:?})),",
            path.to_string_lossy()
        )
        .unwrap();
    }
    writeln!(generated, "];\npub const VERSION: &str = \"{hash:016x}\";").unwrap();
    let out = env::var_os("OUT_DIR").expect("build output directory");
    fs::write(Path::new(&out).join("ui_assets.rs"), generated).expect("write UI assets");
}
