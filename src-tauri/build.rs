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

    // Also rerun when the built React client changes
    let dist_index = repo_root.join("dist").join("client").join("index.html");
    if Path::new(&dist_index).exists() {
        println!("cargo:rerun-if-changed={}", dist_index.display());
    }

    tauri_build::build();
}
