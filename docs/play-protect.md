# Google Play Protect: expected warning & appeal kit

Sideloaded APKs with no Play Protect verdict history are frequently shown a
"Harmful app blocked / This app may be harmful" dialog on first install. This is
a **server-side heuristic verdict**, not a detection we can change from code.
It keys on:

- a signing certificate with no install-base reputation (PaheFlow's current key
  was created 2026-11-11 during the security rotation), and
- the install context (APK transferred via chat/cloud, installed from a file
  manager).

The app itself is low-risk on the usual heuristics: `REQUEST_INSTALL_PACKAGES` is
not pre-granted or requested on startup—it is only requested on demand after
you download an update APK and tap **Install Update** for the first time (see
"Update flow" below).

None of these indicate actual harm; the current release is reproducible and its
signing certificate is fixed (see checksums below).

## Installing anyway (per-device)

1. On the Play Protect dialog, tap **Install anyway** (shown under the warning).
2. If Play Protect later sends a "Harmful app found" notification for the
   installed app, open it and choose **Not harmful / Keep** — do not just
   dismiss it, so the verdict data reflects your choice.
3. Optionally verify the APK before installing (see checksums).

## Update flow (on-demand install permission)

The in-app update option checks for newer releases, verifies the `.sha256`
checksum and signing certificate, and hands the APK to Android's package
installer:

1. The APK is saved to `Downloads/PaheFlow` (via MediaStore on Android 10+, the
   shared Downloads folder on older devices).
2. A dialog pops up with **Install Update** (and **Open with…** as fallback).
3. On Android 8.0+, if you haven't granted *"Install unknown apps"* yet, tapping
   **Install Update** prompts you to allow it in Settings for that update, or
   you can choose **Open with…** manually. You always confirm the install in
   Android's system package installer dialog.
4. The downloaded APK is verified against both the release `.sha256` checksum
   and the installed app's signing certificate — if the key mismatches, the
   dialog warns you to uninstall the old version first.

## Verify the APK you received

Download both `paheflow-vX.Y.Z.apk` and `paheflow-vX.Y.Z.apk.sha256` from the GitHub Release page and verify the checksum:

```bash
sha256sum -c paheflow-vX.Y.Z.apk.sha256
```

Signing certificate (must match across all releases since `2026-11-11` — update installers rely on this):

```
SHA-256: D0:E7:E7:79:B8:C4:AF:D0:C3:FF:3D:6E:AC:5A:E4:58:42:76:89:7C:93:2B:DE:E1:AE:78:CE:72:6B:6D:8B:F3
CN:      PaheFlow Developer
```

## Developer appeal (false positive)

Submit via the **Play Protect Appeals Submission Form**:
https://support.google.com/googleplay/android-developer/contact/protectappeals

Steps:

1. Upload the release APK to <https://www.virustotal.com> first (the form asks for the
   SHA-256 of the file as uploaded there).
2. Fill in the form fields:

| Field | Value |
| --- | --- |
| Email address | your developer email |
| Developer name | PaheFlow Developer |
| Application package name | `com.animepahe.app` |
| SHA256 hash of APK on VirusTotal | SHA-256 from `paheflow-vX.Y.Z.apk.sha256` |

3. Suggested "Additional information" text:

```text
PaheFlow (package com.animepahe.app) is an open-source AnimePahe client whose
source and build instructions are published under GPL-3.0-or-later. It is not
malware. The "may be harmful" verdict is a false positive driven by heuristics:
the app is a sideloaded APK signed with our rotated 2026-11-11 certificate.

The app holds minimal permissions and release artifacts ship with SHA-256
checksums and apksigner-verified V2/V3 signatures. Please re-evaluate the verdict.
```

Notes:

- Appeals are reviewed once; per the form, "all appeal decisions are final and
  you will not receive a response". If the warning persists, it typically fades
  as install-base reputation builds — expect days to weeks.
- Every new release build needs its hash re-checked here (the APK SHA-256
  changes on each build; the signing certificate does not).

## Hardening already applied in this repo

- `android/app/src/main/java/com/animepahe/app/MainActivity.kt`: the updater
  compares the downloaded APK's certificate with the installed app's
  certificate and shows a warning in the hand-off dialog on mismatch.
- Manifest: `allowBackup=false`, cleartext traffic disabled except loopback via
  `network_security_config.xml`, no broad storage permissions, no
  `MANAGE_EXTERNAL_STORAGE`, and `REQUEST_INSTALL_PACKAGES` is only requested
  on demand after downloading an update APK (never on first run).
- CI runs a Betterleaks secret scan on every push/PR so no credentials can
  re-enter the repo.
