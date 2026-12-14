# Security Policy

PaheFlow runs a local HTTP server and handles Cloudflare cookies, download
paths, and file operations, so security reports are taken seriously.

## Supported Versions

Only the latest release is supported with security fixes.

| Version | Supported |
| ------- | --------- |
| 2.1.x   | ✅        |
| < 2.1   | ❌        |

If you are on an older release, update first and check whether the issue still
occurs.

## Reporting a Vulnerability

**Do not open a public issue for a security problem.**

Use GitHub's private vulnerability reporting:

1. Go to <https://github.com/sumon317/paheflow/security/advisories/new>
   (or the repository's **Security** tab → **Report a vulnerability**).
2. Describe the issue and include as much of the following as you can:
   - PaheFlow version and platform (Android / Windows / Linux)
   - Steps to reproduce, or a proof-of-concept
   - Impact: what an attacker could do
   - Relevant logs, with **`cf_clearance`, `X-App-Token`, and other secrets
     redacted**

If private reporting is unavailable, contact the maintainer
([@sumon317](https://github.com/sumon317)) privately rather than filing a
public issue.

You can expect an acknowledgment and a decision on the report as soon as
practically possible. This is a volunteer project, so there is no bug bounty
and no guaranteed fix timeline, but valid reports will be fixed and credited in
the release notes unless you prefer to stay anonymous.

## Scope

In scope, for example:

- Bypassing the local API's session token, `Host` header checks, or
  loopback-only binding
- Path traversal or unsafe file deletion in the library / download folder
  handling
- Command injection or unsafe process spawning in the Rust core or scripts
- Android WebView bridge or storage-permission issues
- Vulnerabilities in dependencies that are exploitable in PaheFlow

Out of scope:

- Issues that require a malicious local user with full device/filesystem access
- AnimePahe / Cloudflare account or cookie sharing problems (cookies are
  credentials: keep them private)
- "Harmful app blocked" warnings from Play Protect for sideloaded APKs with no
  verdict history
- Reports against abandoned or unsupported versions

## Handling Secrets

`config.json`, `cf_clearance` cookies, and app tokens are local credentials.
Never paste them into an issue, PR, or advisory. PaheFlow's config is written
with restricted permissions, and CI runs a secret scan, but public disclosure is
still the fastest way to leak a credential.
