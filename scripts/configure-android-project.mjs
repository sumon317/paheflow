#!/usr/bin/env node
/**
 * Configures the generated Tauri v2 Android project (`src-tauri/gen/android`)
 * immediately after `tauri android init`:
 *
 * 1. Applies PaheFlow's real launcher icon (`src-tauri/icons/icon.png`) to all
 *    Android `mipmap-*` folders (instead of Tauri's default placeholder icon).
 * 2. Enables cleartext HTTP for the in-process Rust loopback server
 *    (`http://127.0.0.1:<port>/`) in release builds via both
 *    `network_security_config.xml` and `usesCleartextTraffic="true"`.
 * 3. Enables legacy native library packaging (`useLegacyPackaging = true` and
 *    `android:extractNativeLibs="true"`) so `libpaheflow_core.so` loads cleanly
 *    on Android 15+ devices (16 KB page-size compatibility with NDK 26).
 * 4. Disables R8 minification in release builds so Kotlin/JNI bridge classes
 *    used by Tauri v2 are never stripped on startup.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const ANDROID_DIR = path.join(ROOT, 'src-tauri', 'gen', 'android');
const APP_DIR = path.join(ANDROID_DIR, 'app');
const MAIN_DIR = path.join(APP_DIR, 'src', 'main');
const RES_DIR = path.join(MAIN_DIR, 'res');
const MANIFEST_PATH = path.join(MAIN_DIR, 'AndroidManifest.xml');
const GRADLE_PATH = path.join(APP_DIR, 'build.gradle.kts');
const ICON_SOURCE = path.join(ROOT, 'src-tauri', 'icons', 'icon.png');

if (!fs.existsSync(ANDROID_DIR)) {
  console.error(`[android-config] Missing ${ANDROID_DIR}. Run 'tauri android init' first.`);
  process.exit(1);
}

// ---------------------------------------------------------------------------
// 1. Apply PaheFlow launcher icon to Android mipmap-* resources
// ---------------------------------------------------------------------------
function configureAndroidIcons() {
  if (!fs.existsSync(ICON_SOURCE)) {
    console.warn(`[android-config] Source icon not found at ${ICON_SOURCE}; skipping icon generation.`);
    return;
  }

  const checkIcon = path.join(RES_DIR, 'mipmap-xxxhdpi', 'ic_launcher.png');
  const beforeBytes = fs.existsSync(checkIcon) ? fs.readFileSync(checkIcon) : null;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paheflow-android-icon-'));
  const tmpInput = path.join(tmpDir, 'icon.png');
  const tmpManifest = path.join(tmpDir, 'icon-manifest.json');
  const tmpDesktopOut = path.join(tmpDir, 'desktop-out');
  fs.copyFileSync(ICON_SOURCE, tmpInput);
  fs.mkdirSync(tmpDesktopOut, { recursive: true });
  fs.writeFileSync(
    tmpManifest,
    JSON.stringify(
      {
        default: tmpInput,
        bg_color: '#16122B',
        android_fg_scale: 85,
      },
      null,
      2,
    ),
    'utf8',
  );

  const npxCmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  try {
    console.log('[android-config] Generating Android launcher icons from src-tauri/icons/icon.png...');
    execFileSync(npxCmd, ['tauri', 'icon', tmpManifest, '-o', tmpDesktopOut], {
      cwd: ROOT,
      stdio: 'inherit',
    });

    const afterBytes = fs.existsSync(checkIcon) ? fs.readFileSync(checkIcon) : null;
    const unchanged =
      beforeBytes && afterBytes && beforeBytes.length === afterBytes.length && beforeBytes.equals(afterBytes);

    if (!afterBytes || unchanged) {
      // Fallback: run without -o so Tauri writes directly into src-tauri/gen/android/app/src/main/res
      console.log('[android-config] Re-running tauri icon targeting project resources directly...');
      execFileSync(npxCmd, ['tauri', 'icon', tmpManifest], {
        cwd: ROOT,
        stdio: 'inherit',
      });
    }

    if (!fs.existsSync(checkIcon)) {
      throw new Error(`Expected Android launcher icon at ${checkIcon} was not generated.`);
    }
    console.log('[android-config] Android launcher icons updated.');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 2. Write network_security_config.xml allowing loopback HTTP in release APK
// ---------------------------------------------------------------------------
function writeNetworkSecurityConfig() {
  const xmlDir = path.join(RES_DIR, 'xml');
  fs.mkdirSync(xmlDir, { recursive: true });
  const xmlPath = path.join(xmlDir, 'network_security_config.xml');
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
    <base-config cleartextTrafficPermitted="true" />
    <domain-config cleartextTrafficPermitted="true">
        <domain includeSubdomains="true">127.0.0.1</domain>
        <domain includeSubdomains="true">localhost</domain>
    </domain-config>
</network-security-config>
`;
  fs.writeFileSync(xmlPath, xml, 'utf8');
  console.log(`[android-config] Wrote ${path.relative(ROOT, xmlPath)}`);
}

// ---------------------------------------------------------------------------
// 3. Patch AndroidManifest.xml
// ---------------------------------------------------------------------------
function ensureApplicationAttr(manifest, attrName, attrValue) {
  const appOpenRe = /<application\b([^>]*)>/;
  const match = manifest.match(appOpenRe);
  if (!match) {
    throw new Error('Could not find <application ...> tag in AndroidManifest.xml');
  }
  const attrs = match[1];
  const attrRe = new RegExp(`\\b${attrName.replace(':', '\\:')}\\s*=\\s*"[^"]*"`);
  const updatedAttrs = attrRe.test(attrs)
    ? attrs.replace(attrRe, `${attrName}="${attrValue}"`)
    : `${attrs}\n        ${attrName}="${attrValue}"`;
  return manifest.replace(appOpenRe, `<application${updatedAttrs}>`);
}

function ensurePermission(manifest, permission) {
  if (manifest.includes(permission)) return manifest;
  return manifest.replace(
    /<application\b/,
    `    <uses-permission android:name="${permission}" />\n    <application`,
  );
}

function patchAndroidManifest() {
  if (!fs.existsSync(MANIFEST_PATH)) {
    throw new Error(`Missing ${MANIFEST_PATH}`);
  }
  let manifest = fs.readFileSync(MANIFEST_PATH, 'utf8');
  manifest = ensurePermission(manifest, 'android.permission.INTERNET');
  manifest = ensurePermission(manifest, 'android.permission.ACCESS_NETWORK_STATE');
  manifest = ensureApplicationAttr(manifest, 'android:usesCleartextTraffic', 'true');
  manifest = ensureApplicationAttr(
    manifest,
    'android:networkSecurityConfig',
    '@xml/network_security_config',
  );
  manifest = ensureApplicationAttr(manifest, 'android:extractNativeLibs', 'true');
  fs.writeFileSync(MANIFEST_PATH, manifest, 'utf8');
  console.log(`[android-config] Patched ${path.relative(ROOT, MANIFEST_PATH)}`);
}

// ---------------------------------------------------------------------------
// 4. Patch app/build.gradle.kts
// ---------------------------------------------------------------------------
function patchBuildGradle() {
  if (!fs.existsSync(GRADLE_PATH)) {
    throw new Error(`Missing ${GRADLE_PATH}`);
  }
  let gradle = fs.readFileSync(GRADLE_PATH, 'utf8');

  // Ensure cleartext traffic placeholder is always "true" (even in release builds)
  gradle = gradle.replace(
    /manifestPlaceholders\["usesCleartextTraffic"\]\s*=\s*"false"/g,
    'manifestPlaceholders["usesCleartextTraffic"] = "true"',
  );

  // If defaultConfig does not set usesCleartextTraffic, add it
  if (!gradle.includes('manifestPlaceholders["usesCleartextTraffic"]')) {
    gradle = gradle.replace(
      /defaultConfig\s*\{/,
      'defaultConfig {\n        manifestPlaceholders["usesCleartextTraffic"] = "true"',
    );
  }

  // Disable R8 minification in release so Tauri Kotlin/JNI bridge classes are preserved
  gradle = gradle.replace(/isMinifyEnabled\s*=\s*true/g, 'isMinifyEnabled = false');

  // Enable legacy JNI packaging for Android 15+ 16KB page compatibility with NDK 26
  if (!gradle.includes('useLegacyPackaging')) {
    gradle = gradle.replace(
      /android\s*\{/,
      `android {\n    packaging {\n        jniLibs {\n            useLegacyPackaging = true\n        }\n    }`,
    );
  }

  fs.writeFileSync(GRADLE_PATH, gradle, 'utf8');
  console.log(`[android-config] Patched ${path.relative(ROOT, GRADLE_PATH)}`);
}

configureAndroidIcons();
writeNetworkSecurityConfig();
patchAndroidManifest();
patchBuildGradle();
console.log('[android-config] Android project configuration complete.');
