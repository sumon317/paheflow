use flate2::write::GzEncoder;
use flate2::Compression;
use std::env;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

fn compress_gzip(data: &[u8]) -> Vec<u8> {
    let mut enc = GzEncoder::new(Vec::new(), Compression::best());
    enc.write_all(data).expect("gzip write failed");
    enc.finish().expect("gzip finish failed")
}

fn collect_dist_files(root: &Path, dir: &Path, out: &mut Vec<(String, PathBuf)>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut paths: Vec<PathBuf> = entries
        .filter_map(|e| e.ok().map(|entry| entry.path()))
        .collect();
    paths.sort();
    for path in paths {
        if path.is_dir() {
            collect_dist_files(root, &path, out);
        } else if path.is_file() {
            if let Ok(rel) = path.strip_prefix(root) {
                let rel_norm = rel.to_string_lossy().replace('\\', "/");
                out.push((rel_norm, path));
            }
        }
    }
}

fn main() {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let repo_root = manifest_dir.parent().unwrap_or(&manifest_dir);
    let out_dir = PathBuf::from(env::var("OUT_DIR").unwrap());

    let catalog_path = repo_root.join("anime.list");
    println!("cargo:rerun-if-changed={}", catalog_path.display());
    let catalog_bytes = fs::read(&catalog_path).unwrap_or_default();
    let catalog_gz = compress_gzip(&catalog_bytes);
    fs::write(out_dir.join("anime.list.gz"), &catalog_gz)
        .expect("failed to write embedded anime.list.gz");

    let icon_svg_path = repo_root.join("static").join("icon.svg");
    println!("cargo:rerun-if-changed={}", icon_svg_path.display());
    let icon_svg = fs::read(&icon_svg_path).unwrap_or_default();
    fs::write(out_dir.join("icon.svg"), &icon_svg).expect("failed to write icon.svg");
    fs::write(out_dir.join("icon.svg.gz"), compress_gzip(&icon_svg))
        .expect("failed to write icon.svg.gz");

    // Embed built React client assets (dist/client/*) so Android and desktop
    // builds can serve the UI directly from memory when loose files aren't on disk.
    let dist_dir = repo_root.join("dist").join("client");
    println!("cargo:rerun-if-changed={}", dist_dir.display());
    let mut dist_files = Vec::new();
    collect_dist_files(&dist_dir, &dist_dir, &mut dist_files);

    let mut generated = String::from(
        "pub fn lookup_dist_asset(rel_path: &str) -> Option<&'static [u8]> {\n    match rel_path {\n",
    );
    for (rel, abs) in &dist_files {
        println!("cargo:rerun-if-changed={}", abs.display());
        let abs_escaped = abs
            .to_string_lossy()
            .replace('\\', "\\\\")
            .replace('"', "\\\"");
        let rel_escaped = rel.replace('"', "\\\"");
        generated.push_str(&format!(
            "        \"{}\" => Some(include_bytes!(\"{}\")),\n",
            rel_escaped, abs_escaped
        ));
    }
    generated.push_str("        _ => None,\n    }\n}\n");
    fs::write(out_dir.join("dist_assets.rs"), generated)
        .expect("failed to write embedded dist_assets.rs");

    // Ensure optional Windows-only resource directories exist before Tauri
    // validates `bundle.resources` (empty directories are skipped cleanly by
    // Tauri's directory walker on Linux/Android/macOS CI runners).
    let _ = fs::create_dir_all(manifest_dir.join("bin"));
    let _ = fs::create_dir_all(manifest_dir.join("firefox"));

    tauri_build::build();
}
