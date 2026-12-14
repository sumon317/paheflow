# Contributing to PaheFlow

Thanks for wanting to help! PaheFlow is a Rust core + React UI app packaged with
Tauri, with a TypeScript/Express server kept in API parity with the Rust
backend. Contributions of all sizes are welcome: bug reports, docs, UI tweaks,
Rust or TypeScript code.

By participating, you agree to follow our
[Code of Conduct](CODE_OF_CONDUCT.md).

## Ways to Contribute

- **Report a bug** with the [bug report template](https://github.com/sumon317/paheflow/issues/new?template=bug_report.yml).
  Include the app version, platform, and logs (redact cookies and tokens).
- **Request a feature** with the [feature request template](https://github.com/sumon317/paheflow/issues/new?template=feature_request.yml).
- **Improve docs** such as the README, the website under `docs/`, or in-app text.
- **Send code** via a pull request.

## Before You Start

- Search [existing issues](https://github.com/sumon317/paheflow/issues) and
  pull requests to avoid duplicates.
- For anything larger than a small fix, open an issue first so the approach can
  be discussed before you invest time.
- Do not include `config.json`, `queue.json`, `cache/`, or any personal
  download paths in a contribution.

## Development Setup

Prerequisites:

- **Node.js 22+** and npm
- **Rust stable** (`rustup`)
- Tauri v2 system dependencies for your platform (on Linux:
  `libwebkit2gtk-4.1-dev`, `libgtk-3-dev`, `libayatana-appindicator3-dev`,
  `librsvg2-dev`, `libssl-dev`, `pkg-config`)
- For Android: Java 17, Android SDK 35, NDK 26.3, and the
  `aarch64-linux-android` Rust target

```bash
npm ci

# Browser UI + TypeScript backend on http://localhost:3000
npm run dev

# Native Tauri desktop shell (Rust backend)
npm run tauri:dev
```

Windows helpers are in `requirements.ps1` (dependency check) and
`paheflow.ps1` (build + launch).

## Project Layout

| Path | What lives there |
| --- | --- |
| `src/` | React 19 + Vite + Tailwind frontend |
| `server.ts` | Express backend used for browser development |
| `src-tauri/` | Rust core (Axum/Tokio), Tauri shell, Android glue |
| `android/`, `app/` | Android project pieces |
| `shared/` | Code shared between frontend and server |
| `tests/` | API parity tests |
| `scripts/` | Build and platform setup scripts |
| `docs/` | Website and screenshots |

## Keeping the Two Backends in Parity

The TypeScript server (`server.ts`) and the Rust backend (`src-tauri/`) expose
the same API. If you change an endpoint, a response shape, or an error format,
mirror the change in both backends and update the parity tests in `tests/`.

## Testing Before You Submit

```bash
npm run lint        # TypeScript type-check
npm run build       # frontend build + type-check
npm run test:parity # TS/Rust API parity suite

# Rust checks (when touching src-tauri)
cargo check --manifest-path src-tauri/Cargo.toml --all-targets
cargo test --manifest-path src-tauri/Cargo.toml --lib
```

If your change affects the UI or a platform-specific path, say which platforms
you actually tested (Android, Windows, Linux, or browser dev server).

## Style

- Match the existing structure, naming, and formatting of the surrounding code.
- TypeScript is strict: keep `npm run lint` clean.
- Rust: run `cargo fmt` and keep new code warning-free.
- Commit messages follow the existing convention, e.g.
  `feat(settings): ...`, `fix(android): ...`, `chore: ...`.

## Pull Requests

Use the [PR template](.github/PULL_REQUEST_TEMPLATE.md) and:

1. Link the issue it fixes (`Closes #123`).
2. Keep the PR focused: one change per PR when possible.
3. Describe what changed, why, and how you tested it.
4. Add screenshots or a short recording for UI changes.
5. Make sure CI passes; fix or explain any failure.

Maintainers may ask for changes, squash commits, or close a PR that does not fit
the project's direction. Reviews are best-effort on a volunteer schedule.

## Security

Do **not** report vulnerabilities in a public issue. See
[SECURITY.md](SECURITY.md).

## License

By contributing, you agree that your contributions are licensed under the
project's license, the **GNU General Public License v3.0** (see
[LICENSE](LICENSE)).
