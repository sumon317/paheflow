//! Embedded minified and pre-gzipped frontend assets (`static/`) and catalog
//! (`anime.list`), generated at compile time by `build.rs`.

use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use std::io::{Read, Write};

include!(concat!(env!("OUT_DIR"), "/asset_stats.rs"));

pub const INDEX_HTML_MIN: &str = include_str!(concat!(env!("OUT_DIR"), "/index.html.min"));
pub const STYLES_CSS_MIN: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/styles.css.min"));
pub const STYLES_CSS_GZ: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/styles.css.gz"));
pub const APP_JS_MIN: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/app.js.min"));
pub const APP_JS_GZ: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/app.js.gz"));
pub const ICON_SVG_MIN: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/icon.svg.min"));
pub const ICON_SVG_GZ: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/icon.svg.gz"));
pub const ANIME_LIST_GZ: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/anime.list.gz"));

pub struct EmbeddedAsset {
    pub content_type: &'static str,
    pub raw: &'static [u8],
    pub gzip: &'static [u8],
    pub etag: String,
}

pub fn lookup_static(path: &str) -> Option<EmbeddedAsset> {
    let clean = path.trim_start_matches(['/', '\\']);
    let (content_type, raw, gzip) = match clean {
        "styles.css" => ("text/css; charset=utf-8", STYLES_CSS_MIN, STYLES_CSS_GZ),
        "app.js" => (
            "application/javascript; charset=utf-8",
            APP_JS_MIN,
            APP_JS_GZ,
        ),
        "icon.svg" => ("image/svg+xml", ICON_SVG_MIN, ICON_SVG_GZ),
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
    fn embedded_frontend_is_under_100kb_gzipped() {
        const {
            assert!(FRONTEND_GZ_BYTES < 100_000);
            assert!(FRONTEND_MIN_BYTES > 0);
        }
        assert!(INDEX_HTML_MIN.contains("__APP_TOKEN__"));
        assert!(!INDEX_HTML_MIN.contains("icon.png"));
    }

    #[test]
    fn embedded_assets_roundtrip_gzip() {
        for name in ["styles.css", "app.js", "icon.svg"] {
            let asset = lookup_static(name).expect("embedded asset missing");
            let mut dec = GzDecoder::new(asset.gzip);
            let mut restored = Vec::new();
            dec.read_to_end(&mut restored).unwrap();
            assert_eq!(restored, asset.raw, "gzip mismatch for {}", name);
        }
        assert!(lookup_static("../secret.txt").is_none());
    }

    #[test]
    fn embedded_catalog_decompresses_cleanly() {
        let catalog = decompress_embedded_catalog().expect("catalog should decompress");
        assert!(!catalog.is_empty());
        let text = String::from_utf8(catalog).expect("anime.list must be valid UTF-8");
        assert!(text.contains('['));
    }
}
