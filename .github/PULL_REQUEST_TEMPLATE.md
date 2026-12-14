## Summary

<!-- What changed and why? -->

## Related Issue

<!-- e.g. Closes #123 -->

## Type of Change

- [ ] Bug fix
- [ ] New feature
- [ ] Refactor / cleanup
- [ ] Documentation
- [ ] Build / CI / tooling

## Platforms Tested

- [ ] Android
- [ ] Windows
- [ ] Linux
- [ ] Browser dev server (`npm run dev`)

## Checklist

- [ ] `npm run lint` passes
- [ ] `npm run build` passes
- [ ] `npm run test:parity` passes (API changed)
- [ ] `cargo check --manifest-path src-tauri/Cargo.toml --all-targets` passes (Rust changed)
- [ ] `cargo test --manifest-path src-tauri/Cargo.toml --lib` passes (Rust changed)
- [ ] API changes are mirrored in `server.ts` and the Rust backend
- [ ] No secrets, `config.json`, `queue.json`, or `cache/` files included
- [ ] Screenshots attached for UI changes

## Screenshots / Logs

<!-- Optional: drag images here, or paste logs with cookies and tokens redacted. -->
