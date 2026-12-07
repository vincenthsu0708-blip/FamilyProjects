package com.familyprojects.taigipodcast

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.View
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewClientCompat
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

class MainActivity : AppCompatActivity() {

    private lateinit var webView: WebView
    private val fetchExecutor = Executors.newFixedThreadPool(4)
    @Volatile
    private var isCurrentlyPlaying = false

    companion object {
        private const val ASSET_HOST = "appassets.androidplatform.net"
        private const val START_URL = "https://$ASSET_HOST/assets/www/index.html"
        private const val REQ_POST_NOTIFICATIONS = 1001
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        requestNotificationPermissionIfNeeded()

        val assetLoader = WebViewAssetLoader.Builder()
            .setDomain(ASSET_HOST)
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        webView = WebView(this).apply {
            setBackgroundColor(0xFFF8F3EA.toInt())
            overScrollMode = View.OVER_SCROLL_NEVER
            isHorizontalScrollBarEnabled = false
        }

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
            useWideViewPort = true
            loadWithOverviewMode = true
            allowFileAccess = false
            allowContentAccess = false
            builtInZoomControls = false
            displayZoomControls = false
            setSupportZoom(false)
            cacheMode = WebSettings.LOAD_DEFAULT
            textZoom = 100
        }

        webView.webChromeClient = WebChromeClient()
        webView.webViewClient = object : WebViewClientCompat() {
            override fun shouldInterceptRequest(
                view: WebView,
                request: WebResourceRequest
            ): WebResourceResponse? {
                if (request.url.host == ASSET_HOST) {
                    return assetLoader.shouldInterceptRequest(request.url)
                }
                return super.shouldInterceptRequest(view, request)
            }

            override fun shouldOverrideUrlLoading(
                view: WebView,
                request: WebResourceRequest
            ): Boolean {
                val url = request.url ?: return true
                if (url.host == ASSET_HOST) return false
                openInExternalBrowser(url.toString())
                return true
            }
        }

        webView.addJavascriptInterface(AndroidBridge(), "AndroidBridge")
        setContentView(webView)

        // Respect system status bar & navigation bar insets on Android 15 (e.g. Samsung S24+ One UI 7)
        ViewCompat.setOnApplyWindowInsetsListener(webView) { view, insets ->
            val sysBars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            view.setPadding(sysBars.left, sysBars.top, sysBars.right, sysBars.bottom)
            insets
        }

        // Route Quick Settings / Lock Screen / Bluetooth media controls straight to WebView JS
        AudioKeepAliveService.mediaActionListener = { action, seekSec ->
            val safeAction = JSONObject.quote(action)
            runOnUiThread {
                if (!isDestroyed) {
                    webView.evaluateJavascript(
                        "window.__onAndroidMediaAction && window.__onAndroidMediaAction($safeAction, $seekSec);",
                        null
                    )
                }
            }
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                webView.evaluateJavascript(
                    "(function(){ return (typeof window.onAndroidBack === 'function') ? window.onAndroidBack() : 'exit'; })()"
                ) { result ->
                    if (result != null && result.contains("exit")) {
                        if (isCurrentlyPlaying) {
                            moveTaskToBack(true)
                        } else {
                            finish()
                        }
                    }
                }
            }
        })

        webView.loadUrl(START_URL)
    }

    private fun requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val granted = ContextCompat.checkSelfPermission(
                this,
                Manifest.permission.POST_NOTIFICATIONS
            ) == PackageManager.PERMISSION_GRANTED
            if (!granted) {
                ActivityCompat.requestPermissions(
                    this,
                    arrayOf(Manifest.permission.POST_NOTIFICATIONS),
                    REQ_POST_NOTIFICATIONS
                )
            }
        }
    }

    // Intentionally do NOT call webView.onPause() so audio keeps playing with screen off!
    override fun onDestroy() {
        AudioKeepAliveService.mediaActionListener = null
        stopKeepAliveService()
        fetchExecutor.shutdownNow()
        webView.destroy()
        super.onDestroy()
    }

    private fun openInExternalBrowser(url: String) {
        try {
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url))
            startActivity(intent)
        } catch (_: Exception) {
        }
    }

    private fun dispatchMediaServiceUpdate(
        isPlaying: Boolean,
        title: String,
        showName: String,
        artworkUrl: String,
        posMs: Long,
        durMs: Long,
        rate: Float
    ) {
        val intent = Intent(this, AudioKeepAliveService::class.java).apply {
            action = AudioKeepAliveService.ACTION_UPDATE
            putExtra(AudioKeepAliveService.EXTRA_IS_PLAYING, isPlaying)
            putExtra(AudioKeepAliveService.EXTRA_TITLE, title)
            putExtra(AudioKeepAliveService.EXTRA_SHOW, showName)
            putExtra(AudioKeepAliveService.EXTRA_ARTWORK_URL, artworkUrl)
            putExtra(AudioKeepAliveService.EXTRA_POS_MS, posMs)
            putExtra(AudioKeepAliveService.EXTRA_DUR_MS, durMs)
            putExtra(AudioKeepAliveService.EXTRA_RATE, rate)
        }
        try {
            if (isPlaying && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                ContextCompat.startForegroundService(this, intent)
            } else {
                startService(intent)
            }
        } catch (_: Exception) {
        }
    }

    private fun stopKeepAliveService() {
        try {
            stopService(Intent(this, AudioKeepAliveService::class.java))
        } catch (_: Exception) {
        }
    }

    private fun fetchUrlFollowingRedirects(rawUrl: String): String {
        var currentUrl = rawUrl
        var redirects = 0
        while (redirects < 5) {
            val conn = (URL(currentUrl).openConnection() as HttpURLConnection).apply {
                instanceFollowRedirects = true
                connectTimeout = 15000
                readTimeout = 20000
                requestMethod = "GET"
                setRequestProperty("User-Agent", "FamilyProjects-TaigiPodcast-Android/1.1")
                setRequestProperty("Accept", "application/rss+xml, application/xml, application/json, text/xml, */*")
            }
            val code = conn.responseCode
            if (code in 301..308) {
                val loc = conn.getHeaderField("Location")
                conn.disconnect()
                if (loc.isNullOrBlank()) throw IllegalStateException("Redirect without location")
                currentUrl = URL(URL(currentUrl), loc).toString()
                redirects++
                continue
            }
            if (code !in 200..299) {
                conn.disconnect()
                throw IllegalStateException("HTTP $code")
            }
            val sb = StringBuilder()
            BufferedReader(InputStreamReader(conn.inputStream, Charsets.UTF_8)).use { reader ->
                val buf = CharArray(8192)
                var n: Int
                while (reader.read(buf).also { n = it } != -1) {
                    sb.append(buf, 0, n)
                }
            }
            conn.disconnect()
            return sb.toString()
        }
        throw IllegalStateException("Too many redirects")
    }

    inner class AndroidBridge {

        @JavascriptInterface
        fun fetchUrlAsync(url: String, reqId: String) {
            fetchExecutor.execute {
                try {
                    val body = fetchUrlFollowingRedirects(url)
                    val safeId = JSONObject.quote(reqId)
                    val safeBody = JSONObject.quote(body)
                    runOnUiThread {
                        webView.evaluateJavascript(
                            "window.__onAndroidFetchResult && window.__onAndroidFetchResult($safeId, true, $safeBody);",
                            null
                        )
                    }
                } catch (e: Exception) {
                    val safeId = JSONObject.quote(reqId)
                    val safeErr = JSONObject.quote(e.message ?: "Network error")
                    runOnUiThread {
                        webView.evaluateJavascript(
                            "window.__onAndroidFetchResult && window.__onAndroidFetchResult($safeId, false, $safeErr);",
                            null
                        )
                    }
                }
            }
        }

        @JavascriptInterface
        fun updateMediaState(
            isPlaying: Boolean,
            title: String,
            showName: String,
            artworkUrl: String,
            posMs: Long,
            durMs: Long,
            rate: Float
        ) {
            isCurrentlyPlaying = isPlaying
            runOnUiThread {
                dispatchMediaServiceUpdate(isPlaying, title, showName, artworkUrl, posMs, durMs, rate)
            }
        }

        @JavascriptInterface
        fun onPlaybackStateChanged(isPlaying: Boolean, title: String, showName: String) {
            updateMediaState(isPlaying, title, showName, "", 0L, 0L, 1.0f)
        }

        @JavascriptInterface
        fun setSleepTimer(minutes: Int) {
            runOnUiThread {
                val intent = Intent(this@MainActivity, AudioKeepAliveService::class.java).apply {
                    action = AudioKeepAliveService.ACTION_SET_SLEEP_TIMER
                    putExtra(AudioKeepAliveService.EXTRA_SLEEP_MINUTES, minutes)
                }
                try {
                    startService(intent)
                } catch (_: Exception) {
                }
            }
        }

        @JavascriptInterface
        fun openExternalUrl(url: String) {
            runOnUiThread {
                openInExternalBrowser(url)
            }
        }
    }
}
