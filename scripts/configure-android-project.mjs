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
 *    `android:extractNativeLibs="true"`) so native `.so` libraries load cleanly
 *    on Android 15+ devices (16 KB page-size compatibility with NDK 26).
 * 4. Re-enables R8 code shrinking + resource shrinking in release builds with
 *    explicit keep rules in `proguard-paheflow.pro` for the Tauri v2 JNI bridge,
 *    WebView `@JavascriptInterface`, and (when enabled) Mozilla GeckoView.
 * 5. Supports two Android solver editions selected via `--solver=webview` (default,
 *    lightweight ~12–16 MB APK using Android System WebView + CookieManager) or
 *    `--solver=gecko` (`arm64-v8a` fallback APK bundling Mozilla GeckoView +
 *    built-in WebExtension). Both editions restrict native libs to `arm64-v8a`.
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
const ASSETS_DIR = path.join(MAIN_DIR, 'assets');
const MANIFEST_PATH = path.join(MAIN_DIR, 'AndroidManifest.xml');
const APP_GRADLE_PATH = path.join(APP_DIR, 'build.gradle.kts');
const ROOT_GRADLE_PATH = path.join(ANDROID_DIR, 'build.gradle.kts');
const SETTINGS_GRADLE_PATH = path.join(ANDROID_DIR, 'settings.gradle');
const SETTINGS_GRADLE_KTS_PATH = path.join(ANDROID_DIR, 'settings.gradle.kts');
const ICON_SOURCE = path.join(ROOT, 'src-tauri', 'icons', 'icon.png');
const TAURI_CONF_PATH = path.join(ROOT, 'src-tauri', 'tauri.conf.json');

// Per-ABI arm64-v8a GeckoView release (~81 MB AAR vs ~296 MB 4-ABI geckoview-omni)
const GECKOVIEW_ARTIFACT = 'org.mozilla.geckoview:geckoview-arm64-v8a:137.0.20250414091429';
const TARGET_ABI = 'arm64-v8a';
const PROGUARD_RULES_PATH = path.join(APP_DIR, 'proguard-paheflow.pro');
const MOZILLA_MAVEN_URL = 'https://maven.mozilla.org/maven2/';

function resolveSolverMode() {
  const cliArg = process.argv.find((arg) => arg.startsWith('--solver='));
  const raw = (cliArg ? cliArg.slice('--solver='.length) : process.env.PAHEFLOW_ANDROID_SOLVER || 'webview')
    .trim()
    .toLowerCase();
  if (raw === 'gecko' || raw === 'geckoview') return 'gecko';
  if (raw === 'webview' || raw === 'system') return 'webview';
  throw new Error(`Unsupported Android solver mode "${raw}". Expected "webview" or "gecko".`);
}

const SOLVER_MODE = resolveSolverMode();
const USE_GECKO = SOLVER_MODE === 'gecko';

if (!fs.existsSync(ANDROID_DIR)) {
  console.error(`[android-config] Missing ${ANDROID_DIR}. Run 'tauri android init' first.`);
  process.exit(1);
}

function readAppPackageId() {
  try {
    const conf = JSON.parse(fs.readFileSync(TAURI_CONF_PATH, 'utf8'));
    if (conf?.identifier && typeof conf.identifier === 'string') {
      return conf.identifier.trim();
    }
  } catch {
    // Fallback below
  }
  return 'com.animepahe.paheflow';
}

const APP_PACKAGE = readAppPackageId();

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
// 3. Write (or clean) built-in GeckoView WebExtension
// ---------------------------------------------------------------------------
function writeGeckoWebExtension() {
  const extDir = path.join(ASSETS_DIR, 'gecko-cf-ext');
  if (!USE_GECKO) {
    if (fs.existsSync(extDir)) {
      fs.rmSync(extDir, { recursive: true, force: true });
    }
    return;
  }
  fs.mkdirSync(extDir, { recursive: true });

  const manifest = {
    manifest_version: 2,
    name: 'PaheFlow Cloudflare Sync',
    version: '1.0.0',
    browser_specific_settings: {
      gecko: {
        id: 'paheflow-cf@paheflow.app',
      },
    },
    permissions: ['cookies', 'geckoViewAddons', 'nativeMessaging', '<all_urls>'],
    background: {
      scripts: ['background.js'],
    },
  };

  const backgroundJs = `
(function () {
  var lastSent = "";

  function isAnimePaheDomain(domain) {
    return typeof domain === "string" && domain.toLowerCase().indexOf("animepahe") !== -1;
  }

  function sendClearance(cookie) {
    if (!cookie || !cookie.value || cookie.value === lastSent) return;
    lastSent = cookie.value;
    try {
      browser.runtime.sendNativeMessage("paheflow_cf", {
        cf: cookie.value,
        ua: navigator.userAgent || "",
        domain: cookie.domain || "animepahe.pw"
      }).catch(function () {});
    } catch (_err) {}
  }

  function pollCookies() {
    try {
      browser.cookies.getAll({ name: "cf_clearance" }).then(function (list) {
        if (!Array.isArray(list)) return;
        for (var i = 0; i < list.length; i++) {
          if (isAnimePaheDomain(list[i].domain) && list[i].value) {
            sendClearance(list[i]);
            return;
          }
        }
      }).catch(function () {});
    } catch (_err) {}
  }

  try {
    browser.cookies.onChanged.addListener(function (changeInfo) {
      if (!changeInfo || changeInfo.removed || !changeInfo.cookie) return;
      var c = changeInfo.cookie;
      if (c.name === "cf_clearance" && isAnimePaheDomain(c.domain)) {
        sendClearance(c);
      }
    });
  } catch (_err) {}

  setInterval(pollCookies, 1000);
  pollCookies();
})();
`.trimStart();

  fs.writeFileSync(path.join(extDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  fs.writeFileSync(path.join(extDir, 'background.js'), backgroundJs, 'utf8');
  console.log(`[android-config] Wrote built-in GeckoView extension in ${path.relative(ROOT, extDir)}`);
}

// ---------------------------------------------------------------------------
// 4. Write native Kotlin GeckoSolverActivity.kt & MainActivity.kt (AndroidBridge)
// ---------------------------------------------------------------------------
function writeKotlinSources() {
  const pkgRel = APP_PACKAGE.split('.').join(path.sep);
  const javaDir = path.join(MAIN_DIR, 'java', pkgRel);
  fs.mkdirSync(javaDir, { recursive: true });

  const geckoSolverKt = `package ${APP_PACKAGE}

import android.app.Activity
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.graphics.Color
import android.graphics.Typeface
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.util.TypedValue
import android.view.Gravity
import android.view.ViewGroup
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import org.json.JSONObject
import org.mozilla.geckoview.GeckoResult
import org.mozilla.geckoview.GeckoRuntime
import org.mozilla.geckoview.GeckoRuntimeSettings
import org.mozilla.geckoview.GeckoSession
import org.mozilla.geckoview.GeckoSessionSettings
import org.mozilla.geckoview.GeckoView
import org.mozilla.geckoview.StorageController
import org.mozilla.geckoview.WebExtension
import java.io.File
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.atomic.AtomicBoolean

object GeckoRuntimeHolder {
    @Volatile
    private var runtime: GeckoRuntime? = null

    fun getOrCreate(context: Context): GeckoRuntime {
        return runtime ?: synchronized(this) {
            runtime ?: run {
                val settings = GeckoRuntimeSettings.Builder()
                    .javaScriptEnabled(true)
                    .consoleOutput(false)
                    .build()
                GeckoRuntime.create(context.applicationContext, settings).also {
                    runtime = it
                }
            }
        }
    }
}

class GeckoSolverActivity : AppCompatActivity() {

    companion object {
        private const val TAG = "PaheFlowGecko"
        const val EXTRA_API_BASE = "api_base"
        const val EXTRA_APP_TOKEN = "app_token"
        private const val TARGET_URL = "https://animepahe.pw/"
        private const val EXT_URI = "resource://android/assets/gecko-cf-ext/"
        private const val EXT_ID = "paheflow-cf@paheflow.app"
        private const val NATIVE_APP = "paheflow_cf"
        private const val DEFAULT_GECKO_UA =
            "Mozilla/5.0 (Android 14; Mobile; rv:137.0) Gecko/137.0 Firefox/137.0"
    }

    private lateinit var geckoView: GeckoView
    private lateinit var statusView: TextView
    private var session: GeckoSession? = null
    private var apiBase: String = ""
    private var appToken: String = ""
    private var initialCookie: String = ""
    private val synced = AtomicBoolean(false)
    private val handler = Handler(Looper.getMainLooper())
    private var pollRunnable: Runnable? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        apiBase = intent.getStringExtra(EXTRA_API_BASE)?.trim().orEmpty().trimEnd('/')
        appToken = intent.getStringExtra(EXTRA_APP_TOKEN)?.trim().orEmpty()

        val statusBarBg = Color.parseColor("#16122B")
        window.decorView.setBackgroundColor(statusBarBg)
        @Suppress("DEPRECATION")
        window.statusBarColor = statusBarBg
        @Suppress("DEPRECATION")
        window.navigationBarColor = Color.parseColor("#0F0D1A")
        WindowCompat.getInsetsController(window, window.decorView).apply {
            isAppearanceLightStatusBars = false
            isAppearanceLightNavigationBars = false
        }

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.parseColor("#0F0D1A"))
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        }

        val padH = dp(14)
        val padV = dp(10)
        val header = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(statusBarBg)
            setPadding(padH, padV + statusBarPaddingTop(), padH, padV)
        }

        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
            )
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            header.setPadding(padH + bars.left, padV + bars.top, padH + bars.right, padV)
            view.setPadding(0, 0, 0, maxOf(bars.bottom, ime.bottom))
            WindowInsetsCompat.CONSUMED
        }

        val titleCol = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }

        val titleView = TextView(this).apply {
            text = "PaheFlow · Built-in Gecko Verification"
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
            typeface = Typeface.DEFAULT_BOLD
        }

        statusView = TextView(this).apply {
            text = "Complete the Cloudflare check below — closes automatically once verified."
            setTextColor(Color.parseColor("#B4AFCE"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
        }

        titleCol.addView(titleView)
        titleCol.addView(statusView)

        val reloadBtn = Button(this).apply {
            text = "Reload"
            isAllCaps = false
            setTextColor(Color.WHITE)
            setBackgroundColor(Color.parseColor("#2A2447"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            setPadding(dp(10), dp(4), dp(10), dp(4))
            setOnClickListener {
                statusView.text = "Reloading animepahe.pw…"
                session?.loadUri(TARGET_URL)
            }
        }

        val closeBtn = Button(this).apply {
            text = "Close"
            isAllCaps = false
            setTextColor(Color.WHITE)
            setBackgroundColor(Color.parseColor("#3B2242"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            setPadding(dp(10), dp(4), dp(10), dp(4))
            setOnClickListener {
                setResult(Activity.RESULT_CANCELED)
                finish()
            }
        }

        val btnLp = LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT,
            dp(36)
        ).apply {
            marginStart = dp(8)
        }

        header.addView(titleCol)
        header.addView(reloadBtn, btnLp)
        header.addView(closeBtn, btnLp)

        geckoView = GeckoView(this).apply {
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                0,
                1f
            )
        }

        root.addView(header)
        root.addView(geckoView)
        setContentView(root)

        initialCookie = readCookieFromGeckoSqlite().orEmpty()

        val runtime = GeckoRuntimeHolder.getOrCreate(this)
        try {
            runtime.storageController.clearDataFromHost(
                "animepahe.pw",
                StorageController.ClearFlags.COOKIES
            )
        } catch (err: Throwable) {
            Log.w(TAG, "Could not clear previous animepahe cookies", err)
        }

        val sessionSettings = GeckoSessionSettings.Builder()
            .usePrivateMode(false)
            .build()
        val geckoSession = GeckoSession(sessionSettings)
        geckoSession.open(runtime)
        geckoView.setSession(geckoSession)
        session = geckoSession

        installCookieExtension(runtime)
        geckoSession.loadUri(TARGET_URL)
        startSqliteFallbackPoller()
    }

    private fun installCookieExtension(runtime: GeckoRuntime) {
        runtime.webExtensionController
            .ensureBuiltIn(EXT_URI, EXT_ID)
            .accept(
                { ext ->
                    if (ext != null) {
                        val delegate = object : WebExtension.MessageDelegate {
                            override fun onMessage(
                                nativeApp: String,
                                message: Any,
                                sender: WebExtension.MessageSender
                            ): GeckoResult<Any>? {
                                handleExtensionMessage(message)
                                return null
                            }
                        }
                        ext.setMessageDelegate(delegate, NATIVE_APP)
                    }
                },
                { err ->
                    Log.w(TAG, "Built-in GeckoView extension registration failed", err)
                }
            )
    }

    private fun handleExtensionMessage(message: Any) {
        var cf = ""
        var ua = ""
        when (message) {
            is JSONObject -> {
                cf = message.optString("cf", "").trim()
                ua = message.optString("ua", "").trim()
            }
            is Map<*, *> -> {
                cf = (message["cf"] as? String)?.trim().orEmpty()
                ua = (message["ua"] as? String)?.trim().orEmpty()
            }
        }
        if (cf.isNotEmpty() && cf != initialCookie) {
            syncAndFinish(cf, ua.ifEmpty { DEFAULT_GECKO_UA })
        }
    }

    private fun startSqliteFallbackPoller() {
        val task = object : Runnable {
            override fun run() {
                if (synced.get() || isFinishing || isDestroyed) return
                Thread {
                    val found = readCookieFromGeckoSqlite()
                    if (!found.isNullOrEmpty() && found != initialCookie) {
                        syncAndFinish(found, DEFAULT_GECKO_UA)
                    }
                }.start()
                handler.postDelayed(this, 2000L)
            }
        }
        pollRunnable = task
        handler.postDelayed(task, 2500L)
    }

    private fun readCookieFromGeckoSqlite(): String? {
        val mozillaDir = File(filesDir, "mozilla")
        if (!mozillaDir.exists()) return null
        val candidates = mozillaDir.walkTopDown()
            .maxDepth(3)
            .filter { it.isFile && it.name == "cookies.sqlite" }
            .toList()
        for (dbFile in candidates) {
            var db: SQLiteDatabase? = null
            try {
                db = SQLiteDatabase.openDatabase(
                    dbFile.absolutePath,
                    null,
                    SQLiteDatabase.OPEN_READONLY
                )
                db.rawQuery(
                    "SELECT value FROM moz_cookies WHERE name = 'cf_clearance' AND host LIKE '%animepahe%' ORDER BY lastAccessed DESC LIMIT 1",
                    null
                ).use { cursor ->
                    if (cursor.moveToFirst()) {
                        val value = cursor.getString(0)?.trim().orEmpty()
                        if (value.isNotEmpty()) return value
                    }
                }
            } catch (_err: Throwable) {
                // Profile database may still be initializing or locked
            } finally {
                try {
                    db?.close()
                } catch (_err: Throwable) {
                }
            }
        }
        return null
    }

    private fun syncAndFinish(cf: String, ua: String) {
        if (!synced.compareAndSet(false, true)) return
        runOnUiThread {
            statusView.text = "Cloudflare verified! Saving clearance to PaheFlow…"
        }

        if (apiBase.isEmpty()) {
            runOnUiThread {
                setResult(Activity.RESULT_OK)
                finish()
            }
            return
        }

        Thread {
            var ok = false
            try {
                val url = URL("$apiBase/api/sync-credentials")
                val conn = (url.openConnection() as HttpURLConnection).apply {
                    requestMethod = "POST"
                    connectTimeout = 8000
                    readTimeout = 8000
                    doOutput = true
                    setRequestProperty("Content-Type", "application/json")
                    if (appToken.isNotEmpty()) {
                        setRequestProperty("X-App-Token", appToken)
                    }
                }
                val payload = JSONObject().apply {
                    put("cf", cf)
                    put("ua", ua)
                }.toString()
                OutputStreamWriter(conn.outputStream, Charsets.UTF_8).use { writer ->
                    writer.write(payload)
                    writer.flush()
                }
                ok = conn.responseCode in 200..299
                conn.disconnect()
            } catch (err: Throwable) {
                Log.e(TAG, "Failed syncing cf_clearance to local backend", err)
            }

            runOnUiThread {
                if (ok) {
                    setResult(Activity.RESULT_OK)
                    finish()
                } else {
                    synced.set(false)
                    statusView.text = "Captured cookie, but local sync failed. Tap Reload to retry."
                }
            }
        }.start()
    }

    private fun dp(value: Int): Int {
        return TypedValue.applyDimension(
            TypedValue.COMPLEX_UNIT_DIP,
            value.toFloat(),
            resources.displayMetrics
        ).toInt()
    }

    private fun statusBarPaddingTop(): Int {
        val resId = resources.getIdentifier("status_bar_height", "dimen", "android")
        return if (resId > 0) resources.getDimensionPixelSize(resId) else dp(24)
    }

    override fun onDestroy() {
        pollRunnable?.let { handler.removeCallbacks(it) }
        pollRunnable = null
        try {
            geckoView.releaseSession()
        } catch (_err: Throwable) {
        }
        try {
            session?.close()
        } catch (_err: Throwable) {
        }
        session = null
        super.onDestroy()
    }
}
`;

  const mainActivityKt = `package ${APP_PACKAGE}

import android.app.Activity
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.view.View
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {

    private var appWebView: WebView? = null

    private val geckoSolverLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val eventName = if (result.resultCode == Activity.RESULT_OK) {
            "animepahe-cookie-synced"
        } else {
            "animepahe-solver-closed"
        }
        runOnUiThread {
            appWebView?.evaluateJavascript(
                "window.dispatchEvent(new Event('$eventName'));",
                null
            )
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        applySystemBarInsets()
    }

    private fun applySystemBarInsets() {
        val barColor = Color.parseColor("#090B10")
        window.decorView.setBackgroundColor(barColor)
        @Suppress("DEPRECATION")
        window.statusBarColor = barColor
        @Suppress("DEPRECATION")
        window.navigationBarColor = barColor
        WindowCompat.getInsetsController(window, window.decorView).apply {
            isAppearanceLightStatusBars = false
            isAppearanceLightNavigationBars = false
        }

        val contentRoot = findViewById<View>(android.R.id.content) ?: return
        contentRoot.setBackgroundColor(barColor)
        ViewCompat.setOnApplyWindowInsetsListener(contentRoot) { view, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
            )
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            view.setPadding(bars.left, bars.top, bars.right, maxOf(bars.bottom, ime.bottom))
            WindowInsetsCompat.CONSUMED
        }
        ViewCompat.requestApplyInsets(contentRoot)
    }

    override fun onWebViewCreate(webView: WebView) {
        super.onWebViewCreate(webView)
        appWebView = webView
        webView.addJavascriptInterface(AndroidBridgeInterface(this), "AndroidBridge")
        applySystemBarInsets()
    }

    internal fun launchGeckoSolver(apiBaseArg: String?, appTokenArg: String?) {
        runOnUiThread {
            val wv = appWebView
            val baseFromUrl = try {
                val parsed = Uri.parse(wv?.url ?: "")
                if (!parsed.scheme.isNullOrEmpty() && !parsed.host.isNullOrEmpty()) {
                    val portPart = if (parsed.port > 0) ":\${parsed.port}" else ""
                    "\${parsed.scheme}://\${parsed.host}$portPart"
                } else {
                    ""
                }
            } catch (_err: Throwable) {
                ""
            }
            val resolvedBase = apiBaseArg?.trim().takeIf { !it.isNullOrEmpty() } ?: baseFromUrl
            val explicitToken = appTokenArg?.trim().orEmpty()

            if (explicitToken.isNotEmpty() || wv == null) {
                startSolverActivity(resolvedBase, explicitToken)
            } else {
                wv.evaluateJavascript(
                    "(document.querySelector('meta[name=app-token]')||{}).content||''"
                ) { raw ->
                    val token = (raw ?: "").trim().trim('"')
                    startSolverActivity(resolvedBase, token)
                }
            }
        }
    }

    private fun startSolverActivity(apiBase: String, appToken: String) {
        val intent = Intent(this, ${USE_GECKO ? 'GeckoSolverActivity' : 'WebViewSolverActivity'}::class.java).apply {
            putExtra(${USE_GECKO ? 'GeckoSolverActivity' : 'WebViewSolverActivity'}.EXTRA_API_BASE, apiBase)
            putExtra(${USE_GECKO ? 'GeckoSolverActivity' : 'WebViewSolverActivity'}.EXTRA_APP_TOKEN, appToken)
        }
        geckoSolverLauncher.launch(intent)
    }

    class AndroidBridgeInterface(private val activity: MainActivity) {
        @JavascriptInterface
        fun hasInbuiltGecko(): Boolean = ${USE_GECKO ? 'true' : 'false'}

        @JavascriptInterface
        fun solverEngine(): String = "${SOLVER_MODE}"

        @JavascriptInterface
        fun openGeckoViewSolver() {
            activity.launchGeckoSolver(null, null)
        }

        @JavascriptInterface
        fun openGeckoViewSolverWithAuth(apiBase: String, appToken: String) {
            activity.launchGeckoSolver(apiBase, appToken)
        }

        @JavascriptInterface
        fun openCloudflareSolver() {
            activity.launchGeckoSolver(null, null)
        }

        @JavascriptInterface
        fun openCloudflareSolverWithAuth(apiBase: String, appToken: String) {
            activity.launchGeckoSolver(apiBase, appToken)
        }
    }
}
`;

  const webViewSolverKt = `package ${APP_PACKAGE}

import android.annotation.SuppressLint
import android.app.Activity
import android.graphics.Color
import android.graphics.Typeface
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.util.TypedValue
import android.view.Gravity
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebSettingsCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.atomic.AtomicBoolean

class WebViewSolverActivity : AppCompatActivity() {

    companion object {
        private const val TAG = "PaheFlowWebView"
        const val EXTRA_API_BASE = "api_base"
        const val EXTRA_APP_TOKEN = "app_token"
        private const val TARGET_URL = "https://animepahe.pw/"
        private val COOKIE_URLS = listOf(
            "https://animepahe.pw/",
            "https://animepahe.ru/",
            "https://animepahe.org/",
            "https://animepahe.com/"
        )
    }

    private lateinit var webView: WebView
    private lateinit var statusView: TextView
    private var apiBase: String = ""
    private var appToken: String = ""
    private var initialCookie: String = ""
    private var cleanUserAgent: String = ""
    private val synced = AtomicBoolean(false)
    private val handler = Handler(Looper.getMainLooper())
    private var pollRunnable: Runnable? = null

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        apiBase = intent.getStringExtra(EXTRA_API_BASE)?.trim().orEmpty().trimEnd('/')
        appToken = intent.getStringExtra(EXTRA_APP_TOKEN)?.trim().orEmpty()

        val statusBarBg = Color.parseColor("#16122B")
        window.decorView.setBackgroundColor(statusBarBg)
        @Suppress("DEPRECATION")
        window.statusBarColor = statusBarBg
        @Suppress("DEPRECATION")
        window.navigationBarColor = Color.parseColor("#0F0D1A")
        WindowCompat.getInsetsController(window, window.decorView).apply {
            isAppearanceLightStatusBars = false
            isAppearanceLightNavigationBars = false
        }

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.parseColor("#0F0D1A"))
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        }

        val padH = dp(14)
        val padV = dp(10)
        val header = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(statusBarBg)
            setPadding(padH, padV + statusBarPaddingTop(), padH, padV)
        }

        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
            )
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            header.setPadding(padH + bars.left, padV + bars.top, padH + bars.right, padV)
            view.setPadding(0, 0, 0, maxOf(bars.bottom, ime.bottom))
            WindowInsetsCompat.CONSUMED
        }

        val titleCol = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }

        val titleView = TextView(this).apply {
            text = "PaheFlow · Cloudflare Verification"
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
            typeface = Typeface.DEFAULT_BOLD
        }

        statusView = TextView(this).apply {
            text = "Complete the Cloudflare check below — closes automatically once verified."
            setTextColor(Color.parseColor("#B4AFCE"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
        }

        titleCol.addView(titleView)
        titleCol.addView(statusView)

        val reloadBtn = Button(this).apply {
            text = "Reload"
            isAllCaps = false
            setTextColor(Color.WHITE)
            setBackgroundColor(Color.parseColor("#2A2447"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            setPadding(dp(10), dp(4), dp(10), dp(4))
            setOnClickListener {
                statusView.text = "Reloading animepahe.pw…"
                webView.loadUrl(TARGET_URL)
            }
        }

        val closeBtn = Button(this).apply {
            text = "Close"
            isAllCaps = false
            setTextColor(Color.WHITE)
            setBackgroundColor(Color.parseColor("#3B2242"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            setPadding(dp(10), dp(4), dp(10), dp(4))
            setOnClickListener {
                setResult(Activity.RESULT_CANCELED)
                finish()
            }
        }

        val btnLp = LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT,
            dp(36)
        ).apply {
            marginStart = dp(8)
        }

        header.addView(titleCol)
        header.addView(reloadBtn, btnLp)
        header.addView(closeBtn, btnLp)

        webView = WebView(this).apply {
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                0,
                1f
            )
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.databaseEnabled = true
            settings.useWideViewPort = true
            settings.loadWithOverviewMode = true
            settings.javaScriptCanOpenWindowsAutomatically = true
            val rawUa = settings.userAgentString.orEmpty()
            cleanUserAgent = rawUa
                .replace("; wv)", ")")
                .replace("Version/4.0 ", "")
                .replace(Regex("\\\\s+"), " ")
                .trim()
            if (cleanUserAgent.isNotEmpty()) {
                settings.userAgentString = cleanUserAgent
            }
            try {
                if (WebViewFeature.isFeatureSupported(WebViewFeature.REQUESTED_WITH_HEADER_ALLOW_LIST)) {
                    WebSettingsCompat.setRequestedWithHeaderOriginAllowList(settings, emptySet())
                }
            } catch (err: Throwable) {
                Log.w(TAG, "REQUESTED_WITH_HEADER_ALLOW_LIST unavailable", err)
            }
        }

        val cookieManager = CookieManager.getInstance()
        cookieManager.setAcceptCookie(true)
        cookieManager.setAcceptThirdPartyCookies(webView, true)

        initialCookie = readCfClearanceCookie().orEmpty()
        try {
            cookieManager.setCookie(TARGET_URL, "cf_clearance=; Max-Age=0; Path=/")
            cookieManager.flush()
        } catch (err: Throwable) {
            Log.w(TAG, "Could not expire previous cf_clearance", err)
        }

        webView.webChromeClient = WebChromeClient()
        webView.webViewClient = object : WebViewClient() {
            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                checkForClearance()
            }
        }

        root.addView(header)
        root.addView(webView)
        setContentView(root)

        webView.loadUrl(TARGET_URL)
        startCookiePoller()
    }

    private fun readCfClearanceCookie(): String? {
        val cm = CookieManager.getInstance()
        for (url in COOKIE_URLS) {
            val raw = cm.getCookie(url) ?: continue
            for (part in raw.split(";")) {
                val trimmed = part.trim()
                if (trimmed.startsWith("cf_clearance=")) {
                    val value = trimmed.substringAfter("cf_clearance=").trim()
                    if (value.isNotEmpty()) return value
                }
            }
        }
        return null
    }

    private fun checkForClearance() {
        if (synced.get() || isFinishing || isDestroyed) return
        val found = readCfClearanceCookie()
        if (!found.isNullOrEmpty() && found != initialCookie) {
            try {
                CookieManager.getInstance().flush()
            } catch (_err: Throwable) {
            }
            syncAndFinish(found, cleanUserAgent)
        }
    }

    private fun startCookiePoller() {
        val task = object : Runnable {
            override fun run() {
                if (synced.get() || isFinishing || isDestroyed) return
                checkForClearance()
                handler.postDelayed(this, 1000L)
            }
        }
        pollRunnable = task
        handler.postDelayed(task, 1200L)
    }

    private fun syncAndFinish(cf: String, ua: String) {
        if (!synced.compareAndSet(false, true)) return
        runOnUiThread {
            statusView.text = "Cloudflare verified! Saving clearance to PaheFlow…"
        }

        if (apiBase.isEmpty()) {
            runOnUiThread {
                setResult(Activity.RESULT_OK)
                finish()
            }
            return
        }

        Thread {
            var ok = false
            try {
                val url = URL("$apiBase/api/sync-credentials")
                val conn = (url.openConnection() as HttpURLConnection).apply {
                    requestMethod = "POST"
                    connectTimeout = 8000
                    readTimeout = 8000
                    doOutput = true
                    setRequestProperty("Content-Type", "application/json")
                    if (appToken.isNotEmpty()) {
                        setRequestProperty("X-App-Token", appToken)
                    }
                }
                val payload = JSONObject().apply {
                    put("cf", cf)
                    if (ua.isNotEmpty()) put("ua", ua)
                }.toString()
                OutputStreamWriter(conn.outputStream, Charsets.UTF_8).use { writer ->
                    writer.write(payload)
                    writer.flush()
                }
                ok = conn.responseCode in 200..299
                conn.disconnect()
            } catch (err: Throwable) {
                Log.e(TAG, "Failed syncing cf_clearance to local backend", err)
            }

            runOnUiThread {
                if (ok) {
                    setResult(Activity.RESULT_OK)
                    finish()
                } else {
                    synced.set(false)
                    statusView.text = "Captured cookie, but local sync failed. Tap Reload to retry."
                }
            }
        }.start()
    }

    private fun dp(value: Int): Int {
        return TypedValue.applyDimension(
            TypedValue.COMPLEX_UNIT_DIP,
            value.toFloat(),
            resources.displayMetrics
        ).toInt()
    }

    private fun statusBarPaddingTop(): Int {
        val resId = resources.getIdentifier("status_bar_height", "dimen", "android")
        return if (resId > 0) resources.getDimensionPixelSize(resId) else dp(24)
    }

    override fun onDestroy() {
        pollRunnable?.let { handler.removeCallbacks(it) }
        pollRunnable = null
        try {
            webView.stopLoading()
            webView.destroy()
        } catch (_err: Throwable) {
        }
        super.onDestroy()
    }
}
`;

  const geckoPath = path.join(javaDir, 'GeckoSolverActivity.kt');
  const webViewPath = path.join(javaDir, 'WebViewSolverActivity.kt');
  if (USE_GECKO) {
    fs.writeFileSync(geckoPath, geckoSolverKt, 'utf8');
    if (fs.existsSync(webViewPath)) fs.unlinkSync(webViewPath);
  } else {
    fs.writeFileSync(webViewPath, webViewSolverKt, 'utf8');
    if (fs.existsSync(geckoPath)) fs.unlinkSync(geckoPath);
  }
  fs.writeFileSync(path.join(javaDir, 'MainActivity.kt'), mainActivityKt, 'utf8');
  console.log(
    `[android-config] Wrote ${USE_GECKO ? 'GeckoSolverActivity.kt' : 'WebViewSolverActivity.kt'} & MainActivity.kt in ${path.relative(ROOT, javaDir)}`,
  );
}

// ---------------------------------------------------------------------------
// 5. Patch AndroidManifest.xml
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

  // Remove any stale solver activity declaration before writing the active edition's activity
  manifest = manifest.replace(
    /\s*<activity\b[^>]*android:name="\.(?:GeckoSolverActivity|WebViewSolverActivity)"[\s\S]*?\/>/g,
    '',
  );

  const solverActivityName = USE_GECKO ? '.GeckoSolverActivity' : '.WebViewSolverActivity';
  const activityDecl = `        <activity
            android:name="${solverActivityName}"
            android:exported="false"
            android:theme="@style/Theme.AppCompat.NoActionBar"
            android:configChanges="orientation|screenSize|keyboardHidden" />
    </application>`;
  manifest = manifest.replace(/<\/application>/, activityDecl);

  fs.writeFileSync(MANIFEST_PATH, manifest, 'utf8');
  console.log(`[android-config] Patched ${path.relative(ROOT, MANIFEST_PATH)} (${solverActivityName})`);
}

// ---------------------------------------------------------------------------
// 6. Write proguard-paheflow.pro keep rules for R8 + resource shrinking
// ---------------------------------------------------------------------------
function writeProguardRules() {
  const rules = `# PaheFlow R8 / ProGuard keep rules
# Keeps Tauri v2 JNI bridge, WebView @JavascriptInterface, and Mozilla GeckoView
# intact while allowing R8 code shrinking and resource shrinking on release APKs.

-keepattributes JavascriptInterface, *Annotation*, Signature, InnerClasses, EnclosingMethod, SourceFile, LineNumberTable

# Keep PaheFlow activities, GeckoRuntimeHolder, and AndroidBridgeInterface
-keep class ${APP_PACKAGE}.** { *; }

# Keep all WebView @JavascriptInterface methods
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}

# Keep Tauri v2 Android runtime & Rust JNI bridge classes
-keep class app.tauri.** { *; }
-dontwarn app.tauri.**

# Keep Mozilla GeckoView classes & native JNI bindings called by libxul.so
-keep class org.mozilla.gecko.** { *; }
-keep class org.mozilla.geckoview.** { *; }
-keep class org.mozilla.thirdparty.** { *; }
-dontwarn org.mozilla.gecko.**
-dontwarn org.mozilla.geckoview.**
-dontwarn org.mozilla.thirdparty.**

# GeckoView pulls SnakeYAML in transitively. Its introspection code references
# JDK-only java.beans.* classes that don't exist on Android and are never reached
# at runtime, but R8 in full mode treats them as hard errors.
-dontwarn java.beans.**
-dontwarn org.yaml.snakeyaml.**

# Keep all native JNI method declarations
-keepclasseswithmembernames,includedescriptorclasses class * {
    native <methods>;
}
`;
  fs.writeFileSync(PROGUARD_RULES_PATH, rules, 'utf8');
  console.log(`[android-config] Wrote R8 keep rules to ${path.relative(ROOT, PROGUARD_RULES_PATH)}`);
}

// ---------------------------------------------------------------------------
// 7. Patch Gradle files (Mozilla Maven repo + arm64-v8a GeckoView + R8 + packaging)
// ---------------------------------------------------------------------------
function addMozillaMavenToGradle(filePath, isKts) {
  if (!fs.existsSync(filePath)) return;
  let content = fs.readFileSync(filePath, 'utf8');
  if (content.includes('maven.mozilla.org')) return;
  const mavenLine = isKts
    ? `        maven { url = uri("${MOZILLA_MAVEN_URL}") }`
    : `        maven { url "${MOZILLA_MAVEN_URL}" }`;

  if (content.includes('mavenCentral()')) {
    content = content.replace(/mavenCentral\(\)/g, `mavenCentral()\n${mavenLine}`);
    fs.writeFileSync(filePath, content, 'utf8');
    console.log(`[android-config] Added Mozilla Maven repo to ${path.relative(ROOT, filePath)}`);
  }
}

function patchBuildGradle() {
  if (USE_GECKO) {
    addMozillaMavenToGradle(ROOT_GRADLE_PATH, true);
    addMozillaMavenToGradle(SETTINGS_GRADLE_PATH, false);
    addMozillaMavenToGradle(SETTINGS_GRADLE_KTS_PATH, true);
  }

  if (!fs.existsSync(APP_GRADLE_PATH)) {
    throw new Error(`Missing ${APP_GRADLE_PATH}`);
  }
  let gradle = fs.readFileSync(APP_GRADLE_PATH, 'utf8');

  // Ensure cleartext traffic placeholder is always "true" (even in release builds)
  gradle = gradle.replace(
    /manifestPlaceholders\["usesCleartextTraffic"\]\s*=\s*"false"/g,
    'manifestPlaceholders["usesCleartextTraffic"] = "true"',
  );

  if (!gradle.includes('manifestPlaceholders["usesCleartextTraffic"]')) {
    gradle = gradle.replace(
      /defaultConfig\s*\{/,
      'defaultConfig {\n        manifestPlaceholders["usesCleartextTraffic"] = "true"',
    );
  }

  // Restrict native libraries strictly to arm64-v8a so no other ABI slips into the APK
  if (!gradle.includes('abiFilters')) {
    gradle = gradle.replace(
      /defaultConfig\s*\{/,
      `defaultConfig {\n        ndk {\n            abiFilters += listOf("${TARGET_ABI}")\n        }`,
    );
  }

  // Re-enable R8 code shrinking + resource shrinking in the release buildType
  // (works with both AGP 8.x `isMinifyEnabled` and AGP 9.3+ `optimization { enable = true }`)
  const releaseMatch = /getByName\("release"\)\s*\{/.exec(gradle);
  if (releaseMatch) {
    const openBraceIdx = releaseMatch.index + releaseMatch[0].length - 1;
    let depth = 0;
    let closeBraceIdx = -1;
    for (let i = openBraceIdx; i < gradle.length; i++) {
      if (gradle[i] === '{') depth++;
      else if (gradle[i] === '}') {
        depth--;
        if (depth === 0) {
          closeBraceIdx = i;
          break;
        }
      }
    }
    if (closeBraceIdx > openBraceIdx) {
      let body = gradle.slice(openBraceIdx + 1, closeBraceIdx);
      body = body.replace(/isMinifyEnabled\s*=\s*false/g, 'isMinifyEnabled = true');
      const usesUnifiedOptimization = /optimization\s*\{/.test(body);
      if (usesUnifiedOptimization) {
        body = body.replace(/enable\s*=\s*false/g, 'enable = true');
      } else {
        if (!/isMinifyEnabled\s*=/.test(body)) {
          body = `\n            isMinifyEnabled = true${body}`;
        }
        if (!/isShrinkResources\s*=/.test(body)) {
          body = `\n            isShrinkResources = true${body}`;
        }
      }
      if (!body.includes('proguard-paheflow.pro') && !body.includes('include("**/*.pro")')) {
        body = `${body.trimEnd()}\n            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro", "proguard-paheflow.pro")\n        `;
      }
      gradle = gradle.slice(0, openBraceIdx + 1) + body + gradle.slice(closeBraceIdx);
    }
  }

  // Ensure Java 17 compatibility required by Mozilla GeckoView
  //
  // Tauri v2.13 emits the modern Kotlin Gradle DSL enum-constant spelling
  //   `jvmTarget = JvmTarget.JVM_1_8`
  // (with `import org.jetbrains.kotlin.gradle.dsl.JvmTarget` at the top), not the
  // legacy string-literal `jvmTarget = "1.8"`. Normalize every spelling so Java
  // and Kotlin always agree.
  gradle = gradle.replace(/JavaVersion\.VERSION_1_8/g, 'JavaVersion.VERSION_17');
  gradle = gradle.replace(/JavaVersion\.VERSION_11/g, 'JavaVersion.VERSION_17');
  gradle = gradle.replace(
    /jvmTarget\s*=\s*(?:org\.jetbrains\.kotlin\.gradle\.dsl\.)?JvmTarget\.JVM_1_8\b/g,
    'jvmTarget = JvmTarget.JVM_17',
  );
  gradle = gradle.replace(
    /jvmTarget\s*=\s*(?:org\.jetbrains\.kotlin\.gradle\.dsl\.)?JvmTarget\.JVM_11\b/g,
    'jvmTarget = JvmTarget.JVM_17',
  );
  gradle = gradle.replace(/jvmTarget\s*=\s*"1\.8"/g, 'jvmTarget = "17"');
  gradle = gradle.replace(/jvmTarget\s*=\s*"11"/g, 'jvmTarget = "17"');
  if (!gradle.includes('compileOptions')) {
    gradle = gradle.replace(
      /android\s*\{/,
      `android {\n    compileOptions {\n        sourceCompatibility = JavaVersion.VERSION_17\n        targetCompatibility = JavaVersion.VERSION_17\n    }`,
    );
  }

  // Enable legacy JNI packaging for Android 15+ 16KB page compatibility with NDK 26
  if (!gradle.includes('useLegacyPackaging')) {
    gradle = gradle.replace(
      /android\s*\{/,
      `android {\n    packaging {\n        jniLibs {\n            useLegacyPackaging = true\n        }\n    }`,
    );
  }

  // Add or remove Mozilla GeckoView AAR dependency based on the selected solver mode
  if (USE_GECKO) {
    if (gradle.includes('org.mozilla.geckoview:')) {
      gradle = gradle.replace(
        /implementation\("org\.mozilla\.geckoview:[^"]+"\)/g,
        `implementation("${GECKOVIEW_ARTIFACT}")`,
      );
    } else {
      gradle = gradle.replace(
        /dependencies\s*\{/,
        `dependencies {\n    implementation("${GECKOVIEW_ARTIFACT}")`,
      );
    }
  } else {
    gradle = gradle.replace(/\n?\s*implementation\("org\.mozilla\.geckoview:[^"]+"\)/g, '');
  }

  fs.writeFileSync(APP_GRADLE_PATH, gradle, 'utf8');
  console.log(
    `[android-config] Patched ${path.relative(ROOT, APP_GRADLE_PATH)} (solver=${SOLVER_MODE}, abi=${TARGET_ABI}, R8 + resource shrinking${USE_GECKO ? `, ${GECKOVIEW_ARTIFACT}` : ', no GeckoView'})`,
  );
}

configureAndroidIcons();
writeNetworkSecurityConfig();
writeGeckoWebExtension();
writeKotlinSources();
patchAndroidManifest();
writeProguardRules();
patchBuildGradle();
console.log(
  `[android-config] Android project configuration complete (solver=${SOLVER_MODE}, abi=${TARGET_ABI}, R8 shrinking enabled).`,
);
