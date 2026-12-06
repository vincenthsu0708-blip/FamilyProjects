package com.familyprojects.taigipodcast

import android.annotation.SuppressLint
import android.content.Intent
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
import androidx.core.content.ContextCompat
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
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val assetLoader = WebViewAssetLoader.Builder()
            .setDomain(ASSET_HOST)
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        webView = WebView(this).apply {
            setBackgroundColor(0xFFF8F3EA.toInt())
            overScrollMode = View.OVER_SCROLL_NEVER
        }

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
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

    // Intentionally do NOT call webView.onPause() so audio keeps playing with screen off!
    override fun onDestroy() {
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

    private fun startKeepAliveService(title: String, showName: String) {
        val intent = Intent(this, AudioKeepAliveService::class.java).apply {
            putExtra(AudioKeepAliveService.EXTRA_TITLE, title)
            putExtra(AudioKeepAliveService.EXTRA_SHOW, showName)
        }
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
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
                setRequestProperty("User-Agent", "FamilyProjects-TaigiPodcast-Android/1.0")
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
        fun onPlaybackStateChanged(isPlaying: Boolean, title: String, showName: String) {
            isCurrentlyPlaying = isPlaying
            runOnUiThread {
                if (isPlaying) {
                    startKeepAliveService(title, showName)
                } else {
                    stopKeepAliveService()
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
