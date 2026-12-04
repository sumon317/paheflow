//! Embedded catalog (`anime.list`) and static icon helper generated at compile
//! time by `build.rs`.

use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use std::io::{Read, Write};

pub const ICON_SVG_RAW: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/icon.svg"));
pub const ICON_SVG_GZ: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/icon.svg.gz"));
pub const ANIME_LIST_GZ: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/anime.list.gz"));

include!(concat!(env!("OUT_DIR"), "/dist_assets.rs"));

pub struct EmbeddedAsset {
    pub content_type: &'static str,
    pub raw: &'static [u8],
    pub gzip: &'static [u8],
    pub etag: String,
}

pub fn lookup_static(path: &str) -> Option<EmbeddedAsset> {
    let clean = path.trim_start_matches(['/', '\\']);
    let (content_type, raw, gzip) = match clean {
        "icon.svg" if !ICON_SVG_RAW.is_empty() => ("image/svg+xml", ICON_SVG_RAW, ICON_SVG_GZ),
        _ => return None,
    };
    let etag = format!("\"emb-{}-{:x}\"", env!("CARGO_PKG_VERSION"), raw.len());
    Some(EmbeddedAsset {
        content_type,
        raw,
        gzip,
        etag,
    })
}

pub fn gzip_dynamic(input: &[u8]) -> Option<Vec<u8>> {
    let mut enc = GzEncoder::new(Vec::new(), Compression::fast());
    enc.write_all(input).ok()?;
    enc.finish().ok()
}

pub fn decompress_embedded_catalog() -> Result<Vec<u8>, String> {
    let mut dec = GzDecoder::new(ANIME_LIST_GZ);
    let mut out = Vec::with_capacity(512 * 1024);
    dec.read_to_end(&mut out)
        .map_err(|e| format!("Failed decompressing embedded anime.list: {}", e))?;
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embedded_catalog_decompresses_cleanly() {
        let catalog = decompress_embedded_catalog().expect("catalog should decompress");
        assert!(!catalog.is_empty());
        let text = String::from_utf8(catalog).expect("anime.list must be valid UTF-8");
        assert!(text.contains('['));
    }

    #[test]
    fn embedded_icon_roundtrips_gzip() {
        let asset = lookup_static("icon.svg").expect("embedded icon.svg missing");
        let mut dec = GzDecoder::new(asset.gzip);
        let mut restored = Vec::new();
        dec.read_to_end(&mut restored).unwrap();
        assert_eq!(restored, asset.raw);
        assert!(lookup_static("../secret.txt").is_none());
    }
}
