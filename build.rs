//! Build script that minifies the web UI (`static/`) and pre-compresses
//! static assets + `anime.list` into `OUT_DIR` so binaries work standalone
//! with a sub-100 KB web payload.

use std::env;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use flate2::write::GzEncoder;
use flate2::Compression;

fn main() {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let out_dir = PathBuf::from(env::var("OUT_DIR").unwrap());

    let static_dir = manifest_dir.join("static");
    let index_path = static_dir.join("index.html");
    let styles_path = static_dir.join("styles.css");
    let app_js_path = static_dir.join("app.js");
    let icon_svg_path = static_dir.join("icon.svg");
    let catalog_path = manifest_dir.join("anime.list");

    for p in [
        &index_path,
        &styles_path,
        &app_js_path,
        &icon_svg_path,
        &catalog_path,
    ] {
        println!("cargo:rerun-if-changed={}", p.display());
    }

    let index_raw = fs::read_to_string(&index_path).expect("missing static/index.html");
    let styles_raw = fs::read_to_string(&styles_path).expect("missing static/styles.css");
    let app_js_raw = fs::read_to_string(&app_js_path).expect("missing static/app.js");
    let icon_svg_raw = fs::read(&icon_svg_path).expect("missing static/icon.svg");
    let catalog_raw = fs::read(&catalog_path).expect("missing anime.list");

    let index_min = minify_html(&index_raw);
    let styles_min = minify_css(&styles_raw);
    let app_js_min = minify_js(&app_js_raw);

    let index_gz = gzip_bytes(index_min.as_bytes());
    let styles_gz = gzip_bytes(styles_min.as_bytes());
    let app_js_gz = gzip_bytes(app_js_min.as_bytes());
    let icon_svg_gz = gzip_bytes(&icon_svg_raw);
    let catalog_gz = gzip_bytes(&catalog_raw);

    write_out(&out_dir, "index.html.min", index_min.as_bytes());
    write_out(&out_dir, "index.html.gz", &index_gz);
    write_out(&out_dir, "styles.css.min", styles_min.as_bytes());
    write_out(&out_dir, "styles.css.gz", &styles_gz);
    write_out(&out_dir, "app.js.min", app_js_min.as_bytes());
    write_out(&out_dir, "app.js.gz", &app_js_gz);
    write_out(&out_dir, "icon.svg.min", &icon_svg_raw);
    write_out(&out_dir, "icon.svg.gz", &icon_svg_gz);
    write_out(&out_dir, "anime.list.gz", &catalog_gz);

    let raw_total = index_min.len() + styles_min.len() + app_js_min.len() + icon_svg_raw.len();
    let gz_total = index_gz.len() + styles_gz.len() + app_js_gz.len() + icon_svg_gz.len();
    let stats = format!(
        "pub const FRONTEND_MIN_BYTES: usize = {};\npub const FRONTEND_GZ_BYTES: usize = {};\n",
        raw_total, gz_total
    );
    write_out(&out_dir, "asset_stats.rs", stats.as_bytes());
}

fn write_out(dir: &Path, name: &str, data: &[u8]) {
    fs::write(dir.join(name), data).expect("failed writing generated asset");
}

fn gzip_bytes(input: &[u8]) -> Vec<u8> {
    let mut enc = GzEncoder::new(Vec::new(), Compression::best());
    enc.write_all(input).expect("gzip write failed");
    enc.finish().expect("gzip finish failed")
}

fn minify_html(input: &str) -> String {
    let mut no_comments = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(start) = rest.find("<!--") {
        no_comments.push_str(&rest[..start]);
        let after = &rest[start + 4..];
        if let Some(end) = after.find("-->") {
            rest = &after[end + 3..];
        } else {
            rest = "";
            break;
        }
    }
    no_comments.push_str(rest);

    let mut out = String::with_capacity(no_comments.len());
    for line in no_comments.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if !out.is_empty() {
            out.push('\n');
        }
        out.push_str(trimmed);
    }
    out
}

fn minify_css(input: &str) -> String {
    let b = input.as_bytes();
    let mut stripped = Vec::with_capacity(b.len());
    let mut i = 0usize;

    while i < b.len() {
        if b[i] == b'"' || b[i] == b'\'' {
            let quote = b[i];
            stripped.push(quote);
            i += 1;
            while i < b.len() {
                let ch = b[i];
                stripped.push(ch);
                i += 1;
                if ch == b'\\' && i < b.len() {
                    stripped.push(b[i]);
                    i += 1;
                } else if ch == quote {
                    break;
                }
            }
            continue;
        }
        if i + 1 < b.len() && b[i] == b'/' && b[i + 1] == b'*' {
            i += 2;
            while i + 1 < b.len() && !(b[i] == b'*' && b[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(b.len());
            continue;
        }
        if b[i].is_ascii_whitespace() {
            while i < b.len() && b[i].is_ascii_whitespace() {
                i += 1;
            }
            if !stripped.is_empty() && !matches!(stripped.last(), Some(b' ')) {
                stripped.push(b' ');
            }
            continue;
        }
        stripped.push(b[i]);
        i += 1;
    }

    // Remove spaces directly adjacent to structural CSS punctuation without
    // touching spaces inside expressions like `calc(100% - 10px)` or `@media (...) and (...)`.
    let text = String::from_utf8_lossy(&stripped);
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut in_quote: Option<u8> = None;
    let mut j = 0usize;

    while j < bytes.len() {
        let ch = bytes[j];
        if let Some(q) = in_quote {
            out.push(ch);
            if ch == b'\\' && j + 1 < bytes.len() {
                j += 1;
                out.push(bytes[j]);
            } else if ch == q {
                in_quote = None;
            }
            j += 1;
            continue;
        }
        if ch == b'"' || ch == b'\'' {
            in_quote = Some(ch);
            out.push(ch);
            j += 1;
            continue;
        }
        if ch == b' ' {
            let prev = out.last().copied();
            let next = bytes.get(j + 1).copied();
            let drop_before_punct = matches!(next, Some(b'{' | b'}' | b';' | b','));
            let drop_after_punct = matches!(prev, Some(b'{' | b'}' | b';' | b',' | b':'));
            if drop_before_punct || drop_after_punct {
                j += 1;
                continue;
            }
        }
        out.push(ch);
        j += 1;
    }

    String::from_utf8_lossy(&out).trim().to_string()
}

fn is_ident_char(ch: u8) -> bool {
    ch.is_ascii_alphanumeric() || ch == b'_' || ch == b'$'
}

fn can_precede_regex(prev_sig: Option<u8>, last_ident: &str) -> bool {
    if matches!(
        last_ident,
        "return"
            | "throw"
            | "case"
            | "in"
            | "of"
            | "typeof"
            | "void"
            | "delete"
            | "await"
            | "yield"
            | "else"
            | "do"
            | "new"
    ) {
        return true;
    }
    match prev_sig {
        None => true,
        Some(c) => matches!(
            c,
            b'=' | b'('
                | b'['
                | b','
                | b':'
                | b';'
                | b'!'
                | b'&'
                | b'|'
                | b'?'
                | b'{'
                | b'}'
                | b'~'
                | b'+'
                | b'-'
                | b'*'
                | b'%'
                | b'^'
                | b'<'
                | b'>'
                | b'\n'
        ),
    }
}

/// Strips JS comments and leading/blank-line whitespace while preserving
/// newlines (ASI-safe) and respecting strings, template literals, and regexes.
fn minify_js(input: &str) -> String {
    let b = input.as_bytes();
    let mut stripped = Vec::with_capacity(b.len());
    let mut i = 0usize;
    let mut prev_sig: Option<u8> = None;
    let mut cur_ident = String::new();
    let mut last_ident = String::new();
    // Stack of template-literal brace depths (`Some(depth)` while inside `${...}`).
    let mut template_expr_depths: Vec<usize> = Vec::new();
    let mut brace_depth = 0usize;

    let flush_ident = |cur: &mut String, last: &mut String| {
        if !cur.is_empty() {
            *last = std::mem::take(cur);
        }
    };

    while i < b.len() {
        let ch = b[i];

        // Resume template literal if closing `}` matches active `${...}` depth.
        if ch == b'}' && template_expr_depths.last().copied() == Some(brace_depth) {
            template_expr_depths.pop();
            brace_depth -= 1;
            stripped.push(b'}');
            i += 1;
            while i < b.len() {
                let tc = b[i];
                if tc == b'\\' && i + 1 < b.len() {
                    stripped.push(tc);
                    stripped.push(b[i + 1]);
                    i += 2;
                } else if tc == b'$' && i + 1 < b.len() && b[i + 1] == b'{' {
                    stripped.extend_from_slice(b"${");
                    i += 2;
                    brace_depth += 1;
                    template_expr_depths.push(brace_depth);
                    prev_sig = Some(b'{');
                    last_ident.clear();
                    break;
                } else if tc == b'`' {
                    stripped.push(b'`');
                    i += 1;
                    prev_sig = Some(b'`');
                    last_ident.clear();
                    break;
                } else {
                    stripped.push(tc);
                    i += 1;
                }
            }
            continue;
        }

        // String literal (' or ")
        if ch == b'\'' || ch == b'"' {
            flush_ident(&mut cur_ident, &mut last_ident);
            last_ident.clear();
            let q = ch;
            stripped.push(q);
            i += 1;
            while i < b.len() {
                let sc = b[i];
                stripped.push(sc);
                i += 1;
                if sc == b'\\' && i < b.len() {
                    stripped.push(b[i]);
                    i += 1;
                } else if sc == q {
                    break;
                }
            }
            prev_sig = Some(q);
            continue;
        }

        // Template literal (`...`)
        if ch == b'`' {
            flush_ident(&mut cur_ident, &mut last_ident);
            last_ident.clear();
            stripped.push(b'`');
            i += 1;
            while i < b.len() {
                let tc = b[i];
                if tc == b'\\' && i + 1 < b.len() {
                    stripped.push(tc);
                    stripped.push(b[i + 1]);
                    i += 2;
                } else if tc == b'$' && i + 1 < b.len() && b[i + 1] == b'{' {
                    stripped.extend_from_slice(b"${");
                    i += 2;
                    brace_depth += 1;
                    template_expr_depths.push(brace_depth);
                    prev_sig = Some(b'{');
                    break;
                } else if tc == b'`' {
                    stripped.push(b'`');
                    i += 1;
                    prev_sig = Some(b'`');
                    break;
                } else {
                    stripped.push(tc);
                    i += 1;
                }
            }
            continue;
        }

        // Line comment //
        if ch == b'/' && i + 1 < b.len() && b[i + 1] == b'/' {
            flush_ident(&mut cur_ident, &mut last_ident);
            i += 2;
            while i < b.len() && b[i] != b'\n' {
                i += 1;
            }
            continue;
        }

        // Block comment /* ... */
        if ch == b'/' && i + 1 < b.len() && b[i + 1] == b'*' {
            flush_ident(&mut cur_ident, &mut last_ident);
            i += 2;
            let mut saw_newline = false;
            while i + 1 < b.len() && !(b[i] == b'*' && b[i + 1] == b'/') {
                if b[i] == b'\n' {
                    saw_newline = true;
                }
                i += 1;
            }
            i = (i + 2).min(b.len());
            stripped.push(if saw_newline { b'\n' } else { b' ' });
            if saw_newline {
                prev_sig = Some(b'\n');
            }
            continue;
        }

        // Regex literal /pattern/flags
        if ch == b'/' && can_precede_regex(prev_sig, &last_ident) {
            flush_ident(&mut cur_ident, &mut last_ident);
            last_ident.clear();
            stripped.push(b'/');
            i += 1;
            let mut in_class = false;
            while i < b.len() {
                let rc = b[i];
                stripped.push(rc);
                i += 1;
                if rc == b'\\' && i < b.len() {
                    stripped.push(b[i]);
                    i += 1;
                } else if rc == b'[' {
                    in_class = true;
                } else if rc == b']' {
                    in_class = false;
                } else if (rc == b'/' && !in_class) || rc == b'\n' {
                    break;
                }
            }
            while i < b.len() && b[i].is_ascii_alphabetic() {
                stripped.push(b[i]);
                i += 1;
            }
            prev_sig = Some(b'/');
            continue;
        }

        if is_ident_char(ch) {
            cur_ident.push(ch as char);
            last_ident.clear();
            prev_sig = Some(ch);
        } else {
            flush_ident(&mut cur_ident, &mut last_ident);
            if ch == b'{' {
                brace_depth += 1;
                last_ident.clear();
                prev_sig = Some(ch);
            } else if ch == b'}' {
                brace_depth = brace_depth.saturating_sub(1);
                last_ident.clear();
                prev_sig = Some(ch);
            } else if ch == b'\n' {
                prev_sig = Some(b'\n');
            } else if !ch.is_ascii_whitespace() {
                last_ident.clear();
                prev_sig = Some(ch);
            }
        }

        stripped.push(ch);
        i += 1;
    }

    // Trim leading/trailing whitespace on each line and omit blank lines while
    // preserving `\n` so ASI behavior never changes.
    let text = String::from_utf8_lossy(&stripped);
    let mut out = String::with_capacity(text.len());
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if !out.is_empty() {
            out.push('\n');
        }
        out.push_str(trimmed);
    }
    out
}
