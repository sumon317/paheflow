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
 * 4. Restricts native libraries to `arm64-v8a` and enables R8 code shrinking +
 *    resource shrinking in release builds with explicit keep rules in
 *    `proguard-paheflow.pro` for the Tauri v2 JNI bridge and WebView bridge.
 * 5. Writes the hardened in-app `WebViewSolverActivity.kt` (Android System
 *    WebView + CookieManager) and `MainActivity.kt` (`AndroidBridge`).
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
const ICON_SOURCE = path.join(ROOT, 'src-tauri', 'icons', 'icon.png');
const TAURI_CONF_PATH = path.join(ROOT, 'src-tauri', 'tauri.conf.json');

const TARGET_ABI = 'arm64-v8a';
const PROGUARD_RULES_PATH = path.join(APP_DIR, 'proguard-paheflow.pro');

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
// 3. Write native Kotlin WebViewSolverActivity.kt & MainActivity.kt
// ---------------------------------------------------------------------------
function writeKotlinSources() {
  const legacyExtDir = path.join(ASSETS_DIR, 'gecko-cf-ext');
  if (fs.existsSync(legacyExtDir)) {
    fs.rmSync(legacyExtDir, { recursive: true, force: true });
  }

  const pkgRel = APP_PACKAGE.split('.').join(path.sep);
  const javaDir = path.join(MAIN_DIR, 'java', pkgRel);
  fs.mkdirSync(javaDir, { recursive: true });

  const mainActivityKt = `package ${APP_PACKAGE}

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.Settings
import android.view.View
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import java.io.File

class MainActivity : TauriActivity() {

    private var appWebView: WebView? = null

    companion object {
        private const val REQUEST_STORAGE = 1001
        private const val REQUEST_NOTIFICATIONS = 1002
    }

    private val solverLauncher = registerForActivityResult(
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
        DownloadNotifier.ensureChannel(this)
        requestNotificationPermissionIfNeeded()
        applySystemBarInsets()
    }

    private fun requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            requestPermissions(
                arrayOf(Manifest.permission.POST_NOTIFICATIONS),
                REQUEST_NOTIFICATIONS
            )
        }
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

    internal fun launchCloudflareSolver(apiBaseArg: String?, appTokenArg: String?) {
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

            if ((resolvedBase.isNotEmpty() && explicitToken.isNotEmpty()) || wv == null) {
                startSolverActivity(resolvedBase, explicitToken)
            } else {
                wv.evaluateJavascript(
                    "(function(){var t=(document.querySelector('meta[name=app-token]')||{}).content||'';var o=(window.location&&window.location.origin)||'';return JSON.stringify({origin:o,token:t});})()"
                ) { raw ->
                    var finalBase = resolvedBase
                    var finalToken = explicitToken
                    try {
                        val cleaned = (raw ?: "").trim()
                        if (cleaned.startsWith('"') && cleaned.endsWith('"') && cleaned.length >= 2) {
                            val unescaped = org.json.JSONTokener(cleaned).nextValue()?.toString().orEmpty()
                            val obj = org.json.JSONObject(unescaped)
                            if (finalBase.isEmpty()) {
                                val origin = obj.optString("origin", "").trim()
                                if (origin.startsWith("http://") || origin.startsWith("https://")) {
                                    finalBase = origin
                                }
                            }
                            if (finalToken.isEmpty()) {
                                finalToken = obj.optString("token", "").trim()
                            }
                        }
                    } catch (_err: Throwable) {
                    }
                    startSolverActivity(finalBase, finalToken)
                }
            }
        }
    }

    private fun startSolverActivity(apiBase: String, appToken: String) {
        val intent = Intent(this, WebViewSolverActivity::class.java).apply {
            putExtra(WebViewSolverActivity.EXTRA_API_BASE, apiBase)
            putExtra(WebViewSolverActivity.EXTRA_APP_TOKEN, appToken)
        }
        solverLauncher.launch(intent)
    }

    fun hasAllFilesAccess(): Boolean =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            Environment.isExternalStorageManager()
        } else {
            checkSelfPermission(android.Manifest.permission.WRITE_EXTERNAL_STORAGE) ==
                PackageManager.PERMISSION_GRANTED
        }

    fun requestAllFilesAccess() {
        runOnUiThread {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                try {
                    startActivity(
                        Intent(
                            Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
                            Uri.parse("package:$packageName")
                        )
                    )
                } catch (_err: Throwable) {
                    try {
                        startActivity(Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION))
                    } catch (_ignored: Throwable) {
                    }
                }
            } else {
                requestPermissions(
                    arrayOf(android.Manifest.permission.WRITE_EXTERNAL_STORAGE),
                    REQUEST_STORAGE
                )
            }
        }
    }

    fun pickDownloadFolder(current: String?) {
        runOnUiThread {
            val publicRoot = Environment.getExternalStorageDirectory()
            val downloads = File(publicRoot, "Download")
            val requested = current?.trim().orEmpty()
                .takeIf { it.isNotEmpty() }
                ?.let { File(it) }
            val start = when {
                requested != null && requested.isDirectory -> requested
                downloads.isDirectory -> downloads
                else -> publicRoot
            }
            showFolderChooser(start)
        }
    }

    private fun deliverPickedFolder(path: String) {
        appWebView?.evaluateJavascript(
            "window.__paheflowFolderPicked && window.__paheflowFolderPicked(" +
                org.json.JSONObject.quote(path) + ");",
            null
        )
    }

    fun openFile(rawPath: String?) {
        val path = rawPath?.trim().orEmpty()
        if (path.isEmpty()) return
        runOnUiThread {
            try {
                val file = File(path)
                if (!file.isFile) return@runOnUiThread
                val uri = FileProvider.getUriForFile(this, "$packageName.fileprovider", file)
                val mime = when (file.extension.lowercase()) {
                    "mp4", "m4v", "mkv", "webm" -> "video/*"
                    else -> "*/*"
                }
                val intent = Intent(Intent.ACTION_VIEW).apply {
                    setDataAndType(uri, mime)
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                }
                startActivity(Intent.createChooser(intent, "Open with"))
            } catch (_err: Throwable) {
            }
        }
    }

    private fun showFolderChooser(dir: File) {
        val current = dir.absoluteFile
        val children = current.listFiles()
            ?.filter { it.isDirectory && it.canRead() }
            ?.sortedBy { it.name.lowercase() }
            .orEmpty()
        val labels = ArrayList<String>()
        val hasParent = current.parentFile != null
        if (hasParent) labels.add(".. (parent folder)")
        children.forEach { labels.add("[folder]  " + it.name) }
        labels.add(">> Use this folder: " + current.name)
        android.app.AlertDialog.Builder(this)
            .setTitle(current.absolutePath)
            .setItems(labels.toTypedArray()) { _, which ->
                val offset = if (hasParent) 1 else 0
                when {
                    hasParent && which == 0 -> showFolderChooser(current.parentFile!!)
                    which == labels.size - 1 -> deliverPickedFolder(current.absolutePath)
                    else -> showFolderChooser(children[which - offset])
                }
            }
            .setNegativeButton("Cancel", null)
            .show()
    }

    class AndroidBridgeInterface(private val activity: MainActivity) {
        @JavascriptInterface
        fun solverEngine(): String = "webview"

        @JavascriptInterface
        fun hasAllFilesAccess(): Boolean = activity.hasAllFilesAccess()

        @JavascriptInterface
        fun requestAllFilesAccess() {
            activity.requestAllFilesAccess()
        }

        @JavascriptInterface
        fun pickDownloadFolder(current: String?) {
            activity.pickDownloadFolder(current)
        }

        @JavascriptInterface
        fun openFile(path: String?) {
            activity.openFile(path)
        }

        @JavascriptInterface
        fun openCloudflareSolver() {
            activity.launchCloudflareSolver(null, null)
        }

        @JavascriptInterface
        fun openCloudflareSolverWithAuth(apiBase: String, appToken: String) {
            activity.launchCloudflareSolver(apiBase, appToken)
        }

        @JavascriptInterface
        fun updateDownloadNotification(payload: String?) {
            if (payload.isNullOrEmpty()) {
                DownloadService.stop(activity)
            } else {
                DownloadService.update(activity, payload)
            }
        }

        @JavascriptInterface
        fun cancelDownloadNotification() {
            DownloadService.stop(activity)
        }
    }
}
`;

  const webViewSolverKt = `package ${APP_PACKAGE}

import android.annotation.SuppressLint
import android.app.Activity
import android.graphics.Bitmap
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
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebStorage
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
import java.util.Collections
import java.util.LinkedHashSet
import java.util.concurrent.atomic.AtomicBoolean

class WebViewSolverActivity : AppCompatActivity() {

    companion object {
        private const val TAG = "PaheFlowWebView"
        const val EXTRA_API_BASE = "api_base"
        const val EXTRA_APP_TOKEN = "app_token"
        private const val TARGET_URL = "https://animepahe.pw/"
        private const val MIN_CF_CLEARANCE_LEN = 16
        private val COOKIE_URLS = listOf(
            "https://animepahe.pw/",
            "https://www.animepahe.pw/",
            "https://animepahe.si/",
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
    private val sessionReady = AtomicBoolean(false)
    private val handler = Handler(Looper.getMainLooper())
    private var pollRunnable: Runnable? = null
    private val observedUrls = Collections.synchronizedSet(LinkedHashSet<String>())
    private var lastFailedCookie: String = ""
    private var lastFailedAt: Long = 0L
    private var lastFailedHard: Boolean = false
    private var pollTicks: Int = 0
    private var autoReloadCount: Int = 0
    private var lastAutoReloadAt: Long = 0L
    private var pendingReloadRunnable: Runnable? = null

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
            text = "Preparing clean Cloudflare session…"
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
                checkForClearance(webView.url)
                if (!synced.get()) {
                    statusView.text = "Reloading animepahe.pw…"
                    webView.loadUrl(TARGET_URL)
                }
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

        webView.webChromeClient = WebChromeClient()
        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(
                view: WebView?,
                request: WebResourceRequest?
            ): Boolean {
                val url = request?.url?.toString()
                recordObservedUrl(url)
                return false
            }

            override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
                super.onPageStarted(view, url, favicon)
                pendingReloadRunnable?.let { handler.removeCallbacks(it) }
                pendingReloadRunnable = null
                recordObservedUrl(url)
                checkForClearance(url)
            }

            override fun onPageCommitVisible(view: WebView?, url: String?) {
                super.onPageCommitVisible(view, url)
                recordObservedUrl(url)
                checkForClearance(url)
            }

            override fun onLoadResource(view: WebView?, url: String?) {
                super.onLoadResource(view, url)
                if (!url.isNullOrEmpty() && (url.contains("animepahe", ignoreCase = true) || url.contains("cdn-cgi", ignoreCase = true))) {
                    recordObservedUrl(url)
                    checkForClearance(view?.url ?: url)
                }
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                recordObservedUrl(url)
                try {
                    CookieManager.getInstance().flush()
                } catch (_err: Throwable) {
                }
                checkForClearance(url)
                if (!synced.get()) {
                    scheduleAutoReloadIfSettled(url)
                }
            }

            override fun shouldInterceptRequest(
                view: WebView?,
                request: WebResourceRequest?
            ): WebResourceResponse? {
                val reqUrl = request?.url?.toString()
                if (!reqUrl.isNullOrEmpty() && reqUrl.contains("animepahe", ignoreCase = true)) {
                    recordObservedUrl(reqUrl)
                    handler.post { checkForClearance(reqUrl) }
                }
                return super.shouldInterceptRequest(view, request)
            }
        }

        root.addView(header)
        root.addView(webView)
        setContentView(root)

        clearSessionAndLoad()
    }

    private fun recordObservedUrl(url: String?) {
        if (url.isNullOrEmpty()) return
        if (!url.startsWith("https://") && !url.startsWith("http://")) return
        if (url.contains("animepahe", ignoreCase = true)) {
            observedUrls.add(url)
        }
    }

    private fun clearSessionAndLoad() {
        val cm = CookieManager.getInstance()
        try {
            webView.clearCache(true)
            WebStorage.getInstance().deleteAllData()
        } catch (_err: Throwable) {
        }

        val beginLoading = {
            if (!isFinishing && !isDestroyed) {
                sessionReady.set(true)
                statusView.text = "Complete the Cloudflare check below — closes automatically once verified."
                webView.loadUrl(TARGET_URL)
                startCookiePoller()
            }
        }

        try {
            cm.removeSessionCookies(null)
            cm.removeAllCookies { _ ->
                try {
                    cm.flush()
                } catch (_err: Throwable) {
                }
                initialCookie = ""
                handler.post { beginLoading() }
            }
        } catch (err: Throwable) {
            Log.w(TAG, "removeAllCookies failed, expiring target cookies directly", err)
            for (u in COOKIE_URLS) {
                try {
                    cm.setCookie(u, "cf_clearance=; Max-Age=0; Path=/; Secure")
                    cm.setCookie(u, "__cf_bm=; Max-Age=0; Path=/; Secure")
                } catch (_e: Throwable) {
                }
            }
            try {
                cm.flush()
            } catch (_e: Throwable) {
            }
            initialCookie = readCfClearanceCookie(null).orEmpty()
            beginLoading()
        }
    }

    private fun readCfClearanceCookie(currentUrl: String?): String? {
        val cm = CookieManager.getInstance()
        // Priority order matters: the Rust client only talks to animepahe.pw, so a
        // clearance captured for www./another mirror must never win over the target's.
        val urls = LinkedHashSet<String>()
        urls.add(TARGET_URL)
        if (!currentUrl.isNullOrEmpty() && (currentUrl.startsWith("https://") || currentUrl.startsWith("http://"))) {
            urls.add(currentUrl)
        }
        synchronized(observedUrls) {
            urls.addAll(observedUrls)
        }
        urls.addAll(COOKIE_URLS)

        for (url in urls) {
            val raw = try {
                cm.getCookie(url)
            } catch (_err: Throwable) {
                null
            } ?: continue
            var candidate: String? = null
            for (part in raw.split(";")) {
                val trimmed = part.trim()
                if (trimmed.startsWith("cf_clearance=")) {
                    val value = trimmed.substringAfter("cf_clearance=").trim().trim('"')
                    if (value.length >= MIN_CF_CLEARANCE_LEN && value != initialCookie) {
                        candidate = value
                    }
                }
            }
            if (!candidate.isNullOrEmpty()) return candidate
        }
        return null
    }

    private fun checkForClearance(currentUrl: String? = null) {
        if (!sessionReady.get() || synced.get() || isFinishing || isDestroyed) return
        val found = readCfClearanceCookie(currentUrl ?: webView.url)
        if (!found.isNullOrEmpty() && found != initialCookie) {
            // Don't retest the same rejected clearance more than once every 5s;
            // Cloudflare may rotate it or only make it valid once the challenge
            // has fully settled. Unknown/in-flight results retry much sooner.
            val waitMs = if (lastFailedHard) 5000L else 1500L
            if (found == lastFailedCookie && System.currentTimeMillis() - lastFailedAt < waitMs) return
            try {
                CookieManager.getInstance().flush()
            } catch (_err: Throwable) {
            }
            syncAndFinish(found, cleanUserAgent)
        }
    }

    private fun startCookiePoller() {
        pollRunnable?.let { handler.removeCallbacks(it) }
        pollTicks = 0
        val task = object : Runnable {
            override fun run() {
                if (synced.get() || isFinishing || isDestroyed) return
                pollTicks += 1
                if (pollTicks % 4 == 0) {
                    try {
                        CookieManager.getInstance().flush()
                    } catch (_err: Throwable) {
                    }
                }
                checkForClearance(webView.url)
                handler.postDelayed(this, 300L)
            }
        }
        pollRunnable = task
        handler.postDelayed(task, 400L)
    }

    private fun scheduleAutoReloadIfSettled(url: String?) {
        if (!sessionReady.get() || synced.get() || isFinishing || isDestroyed) return
        val current = url ?: webView.url ?: return
        if (!current.contains("animepahe", ignoreCase = true)) return
        if (autoReloadCount >= 3) return
        val now = System.currentTimeMillis()
        if (now - lastAutoReloadAt < 2500L) return

        webView.evaluateJavascript(
            "(function(){var t=(document.title||'').toLowerCase();var b=(document.body&&document.body.innerText||'').slice(0,400).toLowerCase();var isChl=t.indexOf('just a moment')!==-1||t.indexOf('attention required')!==-1||b.indexOf('checking your browser')!==-1||b.indexOf('verify you are human')!==-1;return isChl?'challenge':'settled';})()"
        ) { raw ->
            if (synced.get() || isFinishing || isDestroyed) return@evaluateJavascript
            val state = (raw ?: "").trim().trim('"')
            if (state != "settled") return@evaluateJavascript

            // Page already passed the Cloudflare challenge UI; flush CookieManager and
            // check once more, then auto-reload once if WebView still hasn't exposed cf_clearance.
            pendingReloadRunnable?.let { handler.removeCallbacks(it) }
            val r = Runnable {
                if (synced.get() || isFinishing || isDestroyed) return@Runnable
                try {
                    CookieManager.getInstance().flush()
                } catch (_err: Throwable) {
                }
                checkForClearance(webView.url)
                if (!synced.get() && autoReloadCount < 3) {
                    autoReloadCount += 1
                    lastAutoReloadAt = System.currentTimeMillis()
                    statusView.text = "Syncing Cloudflare clearance (auto-reloading…)"
                    webView.loadUrl(TARGET_URL)
                }
            }
            pendingReloadRunnable = r
            handler.postDelayed(r, 900L)
        }
    }

    private fun syncAndFinish(cf: String, ua: String) {
        if (!synced.compareAndSet(false, true)) return
        runOnUiThread {
            statusView.text = "Cloudflare verified! Checking session…"
        }

        if (apiBase.isEmpty()) {
            Log.e(TAG, "Cannot sync cf_clearance: local apiBase is empty")
            runOnUiThread {
                synced.set(false)
                statusView.text = "Captured cookie, but local server address was missing. Close and try again."
            }
            return
        }

        injectWebViewStatusCheck(0, cf, ua)
    }

    private fun injectWebViewStatusCheck(attempt: Int, cf: String, ua: String) {
        runOnUiThread {
            if (isFinishing || isDestroyed) return@runOnUiThread
            webView.evaluateJavascript(
                "(function(){window.__pfStatus=-2;fetch('https://animepahe.pw/api?m=search&q=test',{credentials:'include'}).then(function(r){window.__pfStatus=r.status;}).catch(function(){window.__pfStatus=-1;});return 0;})()"
            ) { _ ->
                readWebViewStatus(attempt, cf, ua)
            }
        }
    }

    private fun readWebViewStatus(attempt: Int, cf: String, ua: String) {
        handler.postDelayed({
            if (isFinishing || isDestroyed) return@postDelayed
            webView.evaluateJavascript(
                "(function(){if(typeof window.__pfStatus==='undefined')return -3;var s=window.__pfStatus;return (typeof s==='number')?s:-2;})()"
            ) { raw ->
                val wvStatus = (raw ?: "").trim().trim('"').toIntOrNull() ?: -3
                if (wvStatus == -3 && attempt < 8) {
                    // Challenge redirect navigated the page and cleared window.__pfStatus;
                    // re-inject the check immediately on the settled document.
                    injectWebViewStatusCheck(attempt + 1, cf, ua)
                } else if (wvStatus == -2 && attempt < 8) {
                    // Fetch still in flight - keep waiting.
                    readWebViewStatus(attempt + 1, cf, ua)
                } else if (wvStatus in 200..299) {
                    persistClearance(cf, ua, wvStatus)
                } else {
                    lastFailedCookie = cf
                    lastFailedAt = System.currentTimeMillis()
                    lastFailedHard = wvStatus != -2 && wvStatus != -3
                    synced.set(false)
                    statusView.text = if (wvStatus == -2 || wvStatus == -3) {
                        "Page still settling - retrying verification…"
                    } else {
                        "Cloudflare API still returned $wvStatus - waiting for a fresh clearance…"
                    }
                    if ((wvStatus == -2 || wvStatus == -3) && autoReloadCount < 3) {
                        autoReloadCount += 1
                        lastAutoReloadAt = System.currentTimeMillis()
                        webView.loadUrl(TARGET_URL)
                    }
                }
            }
        }, 550L)
    }

    private fun persistClearance(cf: String, ua: String, wvStatus: Int) {
        Thread {
            var ok = false
            val payload = JSONObject().apply {
                put("cf", cf)
                if (ua.isNotEmpty()) put("ua", ua)
                put("wv", wvStatus)
            }.toString()

            for (attempt in 1..4) {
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
                    OutputStreamWriter(conn.outputStream, Charsets.UTF_8).use { writer ->
                        writer.write(payload)
                        writer.flush()
                    }
                    ok = conn.responseCode in 200..299
                    conn.disconnect()
                    if (ok) break
                } catch (err: Throwable) {
                    Log.e(TAG, "Failed syncing cf_clearance to local backend (attempt $attempt/4)", err)
                }
                if (attempt < 4) {
                    try {
                        Thread.sleep(250L * attempt)
                    } catch (_ie: InterruptedException) {
                        break
                    }
                }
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
        pendingReloadRunnable?.let { handler.removeCallbacks(it) }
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

  const downloadNotifierKt = `package ${APP_PACKAGE}

import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import org.json.JSONObject

/**
 * Download progress notification: overall progress, queued/completed counts and
 * pause/resume controls for the queue, the active series and the active episode.
 * Driven from the web UI through AndroidBridge.updateDownloadNotification(json).
 */
object DownloadNotifier {
    const val CHANNEL_ID = "paheflow_downloads"
    const val EXTRA_ACTION = "pf_action"
    const val EXTRA_QUEUE_ID = "pf_queue_id"
    const val EXTRA_EP_ID = "pf_ep_id"
    private const val NOTIFICATION_ID = 4210

    fun ensureChannel(context: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (manager.getNotificationChannel(CHANNEL_ID) != null) return
        val channel = NotificationChannel(
            CHANNEL_ID,
            "Downloads",
            NotificationManager.IMPORTANCE_LOW
        ).apply {
            description = "Download progress and queue controls"
            setShowBadge(false)
            setSound(null, null)
            enableVibration(false)
        }
        manager.createNotificationChannel(channel)
    }

    private fun actionIntent(
        context: Context,
        requestCode: Int,
        action: String,
        queueId: Int,
        epId: String
    ): PendingIntent {
        val intent = Intent(context, DownloadService::class.java).apply {
            setAction(DownloadService.ACTION_BUTTON)
            putExtra(EXTRA_ACTION, action)
            putExtra(EXTRA_QUEUE_ID, queueId)
            putExtra(EXTRA_EP_ID, epId)
        }
        return PendingIntent.getService(
            context,
            requestCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
    }

    private fun action(
        context: Context,
        requestCode: Int,
        action: String,
        label: String,
        icon: Int,
        queueId: Int,
        epId: String
    ): NotificationCompat.Action {
        return NotificationCompat.Action(
            icon,
            label,
            actionIntent(context, requestCode, action, queueId, epId)
        )
    }

    @SuppressLint("MissingPermission")
    fun update(context: Context, payloadRaw: String) {
        val notification = build(context, payloadRaw) ?: return
        try {
            NotificationManagerCompat.from(context).notify(NOTIFICATION_ID, notification)
        } catch (_err: Throwable) {
            // POST_NOTIFICATIONS not granted (Android 13+) or notifications disabled.
        }
    }

    @SuppressLint("MissingPermission")
    fun build(context: Context, payloadRaw: String): Notification? {
        val payload = try {
            JSONObject(payloadRaw)
        } catch (_err: Throwable) {
            return null
        }
        ensureChannel(context)

        val percentRaw = payload.optDouble("percent", -1.0)
        val hasPercent = !percentRaw.isNaN() && percentRaw >= 0.0
        val percent = if (hasPercent) percentRaw.coerceIn(0.0, 100.0).toInt() else 0
        val running = payload.optBoolean("running", false)
        val title = payload.optString("title", "").ifBlank { "PaheFlow" }
        val episode = payload.optString("episode", "")
        val speed = payload.optString("speed", "")
        val eta = payload.optString("eta", "")
        val queuedSeries = payload.optInt("queuedSeries", 0)
        val queuedEpisodes = payload.optInt("queuedEpisodes", 0)
        val completedEpisodes = payload.optInt("completedEpisodes", 0)
        val failedEpisodes = payload.optInt("failedEpisodes", 0)
        val queueId = payload.optInt("queueId", -1)
        val epId = payload.optString("epId", "")
        val canResumeQueue = payload.optBoolean("canResumeQueue", false)
        val canResumeGroup = payload.optBoolean("canResumeGroup", false)
        val canResumeEp = payload.optBoolean("canResumeEp", false)

        val contentTitle = if (episode.isNotEmpty()) "$title · EP $episode" else title
        val contentText = buildString {
            if (hasPercent) {
                append("$percent%")
            } else {
                append(if (running) "Starting…" else "Idle")
            }
            if (speed.isNotEmpty()) append(" · $speed")
            if (eta.isNotEmpty()) append(" · ETA $eta")
        }
        val details = buildString {
            append("Queued: $queuedSeries series · $queuedEpisodes episodes\\n")
            append("Completed: $completedEpisodes episodes")
            if (failedEpisodes > 0) append(" · Failed: $failedEpisodes")
        }

        val openIntent = PendingIntent.getActivity(
            context,
            0,
            Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val builder = NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_paheflow)
            .setContentTitle(contentTitle)
            .setContentText(contentText)
            .setStyle(NotificationCompat.BigTextStyle().bigText(contentText + "\\n" + details))
            .setContentIntent(openIntent)
            .setOngoing(running || queuedEpisodes > 0)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setProgress(100, percent, running && !hasPercent)

        if (queueId >= 0) {
            builder.addAction(
                action(
                    context, 1,
                    if (canResumeQueue) "queue:resume" else "queue:pause",
                    if (canResumeQueue) "Resume queue" else "Pause queue",
                    if (canResumeQueue) android.R.drawable.ic_media_play else android.R.drawable.ic_media_pause,
                    queueId, epId
                )
            )
            builder.addAction(
                action(
                    context, 2,
                    if (canResumeGroup) "group:resume" else "group:pause",
                    if (canResumeGroup) "Resume series" else "Pause series",
                    if (canResumeGroup) android.R.drawable.ic_media_play else android.R.drawable.ic_media_pause,
                    queueId, epId
                )
            )
            if (epId.isNotEmpty()) {
                builder.addAction(
                    action(
                        context, 3,
                        if (canResumeEp) "ep:resume" else "ep:pause",
                        if (canResumeEp) "Resume episode" else "Pause episode",
                        if (canResumeEp) android.R.drawable.ic_media_play else android.R.drawable.ic_media_pause,
                        queueId, epId
                    )
                )
            }
        }

        return builder.build()
    }

    fun cancel(context: Context) {
        try {
            NotificationManagerCompat.from(context).cancel(NOTIFICATION_ID)
        } catch (_err: Throwable) {
        }
    }
}
`;

  const downloadServiceKt = `package ${APP_PACKAGE}

import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.ServiceCompat
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

/**
 * Foreground service that owns the download notification. Staying in the
 * foreground keeps the process (Rust downloader + WebView) alive while
 * downloads run in the background, and it refreshes the notification itself by
 * polling the local API, so progress stays live even if the WebView is frozen.
 * Notification buttons are handled natively here as well.
 */
class DownloadService : Service() {

    companion object {
        const val ACTION_UPDATE = "${APP_PACKAGE}.DOWNLOAD_SERVICE_UPDATE"
        const val ACTION_BUTTON = "${APP_PACKAGE}.DOWNLOAD_SERVICE_BUTTON"
        const val ACTION_STOP = "${APP_PACKAGE}.DOWNLOAD_SERVICE_STOP"
        const val EXTRA_PAYLOAD = "pf_payload"
        private const val NOTIFICATION_ID = 4210
        private const val POLL_INTERVAL_MS = 2500L

        fun update(context: Context, payload: String) {
            val intent = Intent(context, DownloadService::class.java).apply {
                action = ACTION_UPDATE
                putExtra(EXTRA_PAYLOAD, payload)
            }
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    context.startForegroundService(intent)
                } else {
                    context.startService(intent)
                }
            } catch (_err: Throwable) {
                // Background start not allowed: fall back to a plain notification.
                DownloadNotifier.update(context, payload)
            }
        }

        fun stop(context: Context) {
            try {
                context.stopService(Intent(context, DownloadService::class.java))
            } catch (_err: Throwable) {
            }
            DownloadNotifier.cancel(context)
        }
    }

    private var inForeground = false
    private var apiBase: String? = null
    private var appToken: String = ""
    private var polling = false
    private val pollHandler = Handler(Looper.getMainLooper())
    private val pollRunnable = object : Runnable {
        override fun run() {
            if (!polling) return
            Thread { refreshFromApi() }.start()
            pollHandler.postDelayed(this, POLL_INTERVAL_MS)
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        DownloadNotifier.ensureChannel(this)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_UPDATE -> {
                val payload = try {
                    JSONObject(intent.getStringExtra(EXTRA_PAYLOAD).orEmpty())
                } catch (_err: Throwable) {
                    stopSelf()
                    return START_NOT_STICKY
                }
                val base = payload.optString("apiBase").trim().trimEnd('/')
                if (base.isNotEmpty()) apiBase = base
                val token = payload.optString("appToken")
                if (token.isNotEmpty()) appToken = token
                applyUpdate(payload.toString())
                if (payload.optBoolean("running", false)) startPolling() else stopPolling()
            }
            ACTION_BUTTON -> handleButton(intent)
            ACTION_STOP -> stopSelf()
        }
        return START_NOT_STICKY
    }

    private fun applyUpdate(payloadRaw: String) {
        val notification = DownloadNotifier.build(this, payloadRaw) ?: return
        if (!inForeground) {
            val fgsType = if (Build.VERSION.SDK_INT >= 34) {
                ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
            } else {
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
            }
            ServiceCompat.startForeground(
                this,
                NOTIFICATION_ID,
                notification,
                fgsType
            )
            inForeground = true
        } else {
            NotificationManagerCompat.from(this).notify(NOTIFICATION_ID, notification)
        }
        if (shouldStop(payloadRaw)) {
            stopPolling()
            stopSelf()
        }
    }

    private fun startPolling() {
        if (polling || apiBase == null) return
        polling = true
        pollHandler.postDelayed(pollRunnable, POLL_INTERVAL_MS)
    }

    private fun stopPolling() {
        polling = false
        pollHandler.removeCallbacks(pollRunnable)
    }

    private fun refreshFromApi() {
        val base = apiBase ?: return
        val job = httpJson("GET", "$base/api/state", null)?.optJSONObject("job") ?: return
        val payload = payloadFromJob(job).toString()
        pollHandler.post { applyUpdate(payload) }
    }

    private fun handleButton(intent: Intent) {
        val action = intent.getStringExtra(DownloadNotifier.EXTRA_ACTION) ?: return
        val queueId = intent.getIntExtra(DownloadNotifier.EXTRA_QUEUE_ID, -1)
        val epId = intent.getStringExtra(DownloadNotifier.EXTRA_EP_ID).orEmpty()
        val base = apiBase ?: return
        Thread {
            val path: String
            val body: String
            when (action) {
                "queue:pause" -> { path = "/api/queue/pause"; body = "{}" }
                "queue:resume" -> { path = "/api/queue/resume"; body = "{}" }
                "group:pause" -> {
                    path = "/api/queue/group/pause"
                    body = JSONObject().put("queueId", queueId).toString()
                }
                "group:resume" -> {
                    path = "/api/queue/group/resume"
                    body = JSONObject().put("queueId", queueId).toString()
                }
                "ep:pause" -> {
                    path = "/api/queue/ep/pause"
                    body = JSONObject().put("queueId", queueId).put("epId", epId).toString()
                }
                "ep:resume" -> {
                    path = "/api/queue/ep/resume"
                    body = JSONObject().put("queueId", queueId).put("epId", epId).toString()
                }
                else -> return@Thread
            }
            val job = httpJson("POST", "$base$path", body)?.optJSONObject("job")
            if (job != null) {
                val payload = payloadFromJob(job).toString()
                pollHandler.post {
                    applyUpdate(payload)
                    if (job.optBoolean("running", false)) startPolling() else stopPolling()
                }
            }
        }.start()
    }

    private fun httpJson(method: String, url: String, body: String?): JSONObject? {
        val connection = try {
            URL(url).openConnection() as HttpURLConnection
        } catch (_err: Throwable) {
            return null
        }
        return try {
            connection.requestMethod = method
            connection.connectTimeout = 5000
            connection.readTimeout = 5000
            connection.setRequestProperty("Accept", "application/json")
            if (appToken.isNotEmpty()) {
                connection.setRequestProperty("X-App-Token", appToken)
            }
            if (body != null) {
                connection.doOutput = true
                connection.setRequestProperty("Content-Type", "application/json")
                connection.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
            }
            if (connection.responseCode in 200..299) {
                val text = connection.inputStream.bufferedReader().use { it.readText() }
                JSONObject(text)
            } else {
                null
            }
        } catch (_err: Throwable) {
            null
        } finally {
            connection.disconnect()
        }
    }

    private fun payloadFromJob(job: JSONObject): JSONObject {
        val queue = job.optJSONArray("queue") ?: JSONArray()
        val entries = (0 until queue.length()).mapNotNull { queue.optJSONObject(it) }

        fun episodes(entry: JSONObject?): List<JSONObject> {
            val arr = entry?.optJSONArray("episodeItems") ?: return emptyList()
            return (0 until arr.length()).mapNotNull { arr.optJSONObject(it) }
        }

        val allEpisodes = entries.flatMap { episodes(it) }
        val activeEntry =
            entries.firstOrNull { e -> episodes(e).any { it.optString("status") == "downloading" } }
                ?: entries.firstOrNull { e ->
                    e.optString("status") == "paused" ||
                        episodes(e).any { it.optString("status") == "paused" }
                }
                ?: entries.firstOrNull()
        val activeEp =
            episodes(activeEntry).firstOrNull { it.optString("status") == "downloading" }
                ?: episodes(activeEntry).firstOrNull { it.optString("status") == "paused" }
                ?: episodes(activeEntry).firstOrNull { it.optString("status") == "queued" }

        val progress = job.optJSONObject("progress") ?: JSONObject()
        val episodesState = job.optJSONObject("episodes") ?: JSONObject()
        val anime = job.optJSONObject("anime") ?: JSONObject()
        val queueHold = job.optBoolean("queueHold", false)

        val hasRunnableQueued = entries.any { e ->
            e.optString("status") == "downloading" ||
                (e.optString("status") == "queued" &&
                    (episodes(e).isEmpty() || episodes(e).any { it.optString("status") == "queued" }))
        }
        val hasPaused = entries.any { e ->
            e.optString("status") == "paused" ||
                episodes(e).any { it.optString("status") == "paused" }
        }
        val hasFailed = entries.any { e ->
            e.optString("status") == "failed" ||
                episodes(e).any { it.optString("status") == "failed" }
        }
        val canResumeQueue = queueHold || (!hasRunnableQueued && (hasPaused || hasFailed))

        val canResumeGroup = activeEntry?.let { e ->
            val eps = episodes(e)
            e.optString("status") == "paused" ||
                e.optString("status") == "failed" ||
                (queueHold && e.optString("status") == "queued") ||
                (e.optString("status") == "queued" && eps.isNotEmpty() &&
                    eps.none {
                        it.optString("status") == "queued" ||
                            it.optString("status") == "downloading"
                    } &&
                    eps.any {
                        it.optString("status") == "paused" ||
                            it.optString("status") == "failed"
                    })
        } ?: false

        val canResumeEp = activeEp?.let { ep ->
            val status = ep.optString("status")
            status == "paused" || status == "failed" || (queueHold && status == "queued")
        } ?: false

        val percent = if (progress.has("percent") && !progress.isNull("percent")) {
            progress.optDouble("percent", -1.0)
        } else {
            activeEp?.optDouble("percent", -1.0) ?: -1.0
        }

        return JSONObject()
            .put("running", job.optBoolean("running", false))
            .put("queueHold", queueHold)
            .put(
                "title",
                anime.optString("title").ifBlank {
                    activeEntry?.optString("title").orEmpty().ifBlank { "PaheFlow" }
                }
            )
            .put(
                "episode",
                episodesState.optString("current").ifBlank {
                    activeEp?.optString("label").orEmpty()
                }
            )
            .put("percent", percent)
            .put(
                "speed",
                progress.optString("speed").ifBlank { activeEp?.optString("speed").orEmpty() }
            )
            .put("eta", progress.optString("eta").ifBlank { activeEp?.optString("eta").orEmpty() })
            .put("queuedSeries", entries.size)
            .put("queuedEpisodes", allEpisodes.count { it.optString("status") == "queued" })
            .put("downloadingEpisodes", allEpisodes.count { it.optString("status") == "downloading" })
            .put(
                "completedEpisodes",
                allEpisodes.count {
                    it.optString("status") == "done" || it.optString("status") == "skipped"
                }
            )
            .put("failedEpisodes", allEpisodes.count { it.optString("status") == "failed" })
            .put("queueId", activeEntry?.optInt("id", -1) ?: -1)
            .put("epId", activeEp?.optString("epId").orEmpty())
            .put("canResumeQueue", canResumeQueue)
            .put("canResumeGroup", canResumeGroup)
            .put("canResumeEp", canResumeEp)
    }

    private fun shouldStop(payloadRaw: String): Boolean {
        return try {
            val payload = JSONObject(payloadRaw)
            !payload.optBoolean("running", false) &&
                payload.optInt("queuedEpisodes", 0) == 0 &&
                payload.optInt("downloadingEpisodes", 0) == 0 &&
                payload.optInt("failedEpisodes", 0) == 0 &&
                !payload.optBoolean("canResumeQueue", false)
        } catch (_err: Throwable) {
            false
        }
    }

    override fun onTimeout(startId: Int) {
        // Android 15+ time limit for dataSync foreground services.
        stopSelf()
    }

    override fun onDestroy() {
        stopPolling()
        if (inForeground) {
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
            inForeground = false
        }
        super.onDestroy()
    }
}
`;

  const legacyGeckoPath = path.join(javaDir, 'GeckoSolverActivity.kt');
  if (fs.existsSync(legacyGeckoPath)) {
    fs.unlinkSync(legacyGeckoPath);
  }
  fs.writeFileSync(path.join(javaDir, 'WebViewSolverActivity.kt'), webViewSolverKt, 'utf8');
  fs.writeFileSync(path.join(javaDir, 'MainActivity.kt'), mainActivityKt, 'utf8');
  fs.writeFileSync(path.join(javaDir, 'DownloadNotifier.kt'), downloadNotifierKt, 'utf8');
  fs.writeFileSync(path.join(javaDir, 'DownloadService.kt'), downloadServiceKt, 'utf8');

  const drawableDir = path.join(RES_DIR, 'drawable');
  fs.mkdirSync(drawableDir, { recursive: true });
  fs.writeFileSync(
    path.join(drawableDir, 'ic_stat_paheflow.xml'),
    `<?xml version="1.0" encoding="utf-8"?>
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="24dp"
    android:height="24dp"
    android:viewportWidth="24"
    android:viewportHeight="24">
    <path
        android:fillColor="#FFFFFFFF"
        android:pathData="M19,9h-4V3H9v6H5l7,7 7,-7zM5,18v2h14v-2H5z" />
</vector>
`,
    'utf8',
  );
  console.log(
    `[android-config] Wrote WebViewSolverActivity.kt, MainActivity.kt, DownloadNotifier.kt & DownloadService.kt in ${path.relative(ROOT, javaDir)}`,
  );
}

// ---------------------------------------------------------------------------
// 4. Patch AndroidManifest.xml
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
  // Download progress notification (Android 13+ runtime permission).
  manifest = ensurePermission(manifest, 'android.permission.POST_NOTIFICATIONS');
  // Foreground service that keeps downloads (and the notification) alive.
  manifest = ensurePermission(manifest, 'android.permission.FOREGROUND_SERVICE');
  manifest = ensurePermission(manifest, 'android.permission.FOREGROUND_SERVICE_DATA_SYNC');
  manifest = ensurePermission(manifest, 'android.permission.FOREGROUND_SERVICE_SPECIAL_USE');
  // "All files access" so the download folder can be any location the user picks.
  manifest = ensurePermission(manifest, 'android.permission.MANAGE_EXTERNAL_STORAGE');
  // Legacy storage permissions for Android 10 and below.
  manifest = ensurePermission(manifest, 'android.permission.READ_EXTERNAL_STORAGE');
  manifest = ensurePermission(manifest, 'android.permission.WRITE_EXTERNAL_STORAGE');
  manifest = ensureApplicationAttr(manifest, 'android:usesCleartextTraffic', 'true');
  manifest = ensureApplicationAttr(
    manifest,
    'android:networkSecurityConfig',
    '@xml/network_security_config',
  );
  manifest = ensureApplicationAttr(manifest, 'android:extractNativeLibs', 'true');

  // Remove any stale solver activity declaration before writing WebViewSolverActivity
  manifest = manifest.replace(
    /\s*<activity\b[^>]*android:name="\.(?:GeckoSolverActivity|WebViewSolverActivity)"[\s\S]*?\/>/g,
    '',
  );
  manifest = manifest.replace(
    /\s*<service\b[^>]*android:name="\.DownloadService"[^>]*\/>/g,
    '',
  );
  manifest = manifest.replace(
    /\s*<service\b[^>]*android:name="\.DownloadService"[\s\S]*?<\/service>/g,
    '',
  );

  const activityDecl = `        <activity
            android:name=".WebViewSolverActivity"
            android:exported="false"
            android:theme="@style/Theme.AppCompat.NoActionBar"
            android:configChanges="orientation|screenSize|keyboardHidden" />
        <service
            android:name=".DownloadService"
            android:exported="false"
            android:stopWithTask="false"
            android:foregroundServiceType="dataSync|specialUse">
            <property
                android:name="android.app.PROPERTY_SPECIAL_USE_FGS_SUBTYPE"
                android:value="Continues user-initiated anime episode downloads from the queue in the background." />
        </service>
        <provider
            android:name="androidx.core.content.FileProvider"
            android:authorities="${APP_PACKAGE}.fileprovider"
            android:exported="false"
            android:grantUriPermissions="true">
            <meta-data
                android:name="android.support.FILE_PROVIDER_PATHS"
                android:resource="@xml/file_paths" />
        </provider>
    </application>`;
  manifest = manifest.replace(/<\/application>/, activityDecl);

  const xmlDir = path.join(RES_DIR, 'xml');
  fs.mkdirSync(xmlDir, { recursive: true });
  fs.writeFileSync(
    path.join(xmlDir, 'file_paths.xml'),
    `<?xml version="1.0" encoding="utf-8"?>
<paths xmlns:android="http://schemas.android.com/apk/res/android">
    <external-path name="external" path="." />
    <external-files-path name="external_files" path="." />
    <files-path name="files" path="." />
    <cache-path name="cache" path="." />
    <root-path name="root" path="." />
</paths>
`,
    'utf8',
  );

  fs.writeFileSync(MANIFEST_PATH, manifest, 'utf8');
  console.log(`[android-config] Patched ${path.relative(ROOT, MANIFEST_PATH)} (.WebViewSolverActivity)`);
}

// ---------------------------------------------------------------------------
// 5. Write proguard-paheflow.pro keep rules for R8 + resource shrinking
// ---------------------------------------------------------------------------
function writeProguardRules() {
  const rules = `# PaheFlow R8 / ProGuard keep rules
# Keeps Tauri v2 JNI bridge and WebView @JavascriptInterface intact
# while allowing R8 code shrinking and resource shrinking on release APKs.

-keepattributes JavascriptInterface, *Annotation*, Signature, InnerClasses, EnclosingMethod, SourceFile, LineNumberTable

# Keep PaheFlow activities and AndroidBridgeInterface
-keep class ${APP_PACKAGE}.** { *; }

# Keep all WebView @JavascriptInterface methods
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}

# Keep Tauri v2 Android runtime & Rust JNI bridge classes
-keep class app.tauri.** { *; }
-dontwarn app.tauri.**

# Keep all native JNI method declarations
-keepclasseswithmembernames,includedescriptorclasses class * {
    native <methods>;
}
`;
  fs.writeFileSync(PROGUARD_RULES_PATH, rules, 'utf8');
  console.log(`[android-config] Wrote R8 keep rules to ${path.relative(ROOT, PROGUARD_RULES_PATH)}`);
}

// ---------------------------------------------------------------------------
// 6. Patch Gradle files (arm64-v8a + R8 + resource shrinking + packaging)
// ---------------------------------------------------------------------------
function patchBuildGradle() {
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

  // Ensure Java 17 compatibility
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
  if (/JvmTarget\.JVM_1_8\b|jvmTarget\s*=\s*"1\.8"/.test(gradle)) {
    throw new Error('Failed to normalize Kotlin jvmTarget to 17');
  }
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

  // Strip any legacy GeckoView dependency if present and ensure androidx.webkit is present
  gradle = gradle.replace(/\n?\s*implementation\("org\.mozilla\.geckoview:[^"]+"\)/g, '');
  if (!gradle.includes('androidx.webkit:webkit')) {
    gradle = gradle.replace(
      /dependencies\s*\{/,
      'dependencies {\n    implementation("androidx.webkit:webkit:1.12.1")',
    );
  }

  fs.writeFileSync(APP_GRADLE_PATH, gradle, 'utf8');
  console.log(
    `[android-config] Patched ${path.relative(ROOT, APP_GRADLE_PATH)} (WebView solver, abi=${TARGET_ABI}, R8 + resource shrinking)`,
  );
}

configureAndroidIcons();
writeNetworkSecurityConfig();
writeKotlinSources();
patchAndroidManifest();
writeProguardRules();
patchBuildGradle();
console.log(
  `[android-config] Android project configuration complete (WebView solver, abi=${TARGET_ABI}, R8 shrinking enabled).`,
);
