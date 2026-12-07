package com.familyprojects.taigiradio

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

class MainActivity : AppCompatActivity() {

    private lateinit var webView: WebView
    @Volatile
    private var isRadioActive = false

    companion object {
        private const val ASSET_HOST = "appassets.androidplatform.net"
        private const val START_URL = "https://$ASSET_HOST/assets/www/index.html"
        private const val REQ_POST_NOTIFICATIONS = 2001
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

        webView.addJavascriptInterface(AndroidRadioBridge(), "AndroidRadioBridge")
        setContentView(webView)

        ViewCompat.setOnApplyWindowInsetsListener(webView) { view, insets ->
            val sysBars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            view.setPadding(sysBars.left, sysBars.top, sysBars.right, sysBars.bottom)
            insets
        }

        RadioPlaybackService.stateListener = { stationId, status, errorMsg ->
            isRadioActive = (status == "playing" || status == "buffering")
            val sId = JSONObject.quote(stationId)
            val sSt = JSONObject.quote(status)
            val sErr = JSONObject.quote(errorMsg)
            runOnUiThread {
                if (!isDestroyed) {
                    webView.evaluateJavascript(
                        "window.__onRadioStateChanged && window.__onRadioStateChanged($sId, $sSt, $sErr);",
                        null
                    )
                }
            }
        }

        RadioPlaybackService.mediaActionListener = { action ->
            val sAct = JSONObject.quote(action)
            runOnUiThread {
                if (!isDestroyed) {
                    webView.evaluateJavascript(
                        "window.__onRadioMediaAction && window.__onRadioMediaAction($sAct);",
                        null
                    )
                }
            }
        }

        RadioPlaybackService.sleepExpiredListener = {
            runOnUiThread {
                if (!isDestroyed) {
                    webView.evaluateJavascript(
                        "window.__onRadioSleepTimerExpired && window.__onRadioSleepTimerExpired();",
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
                        if (isRadioActive) {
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

    override fun onDestroy() {
        RadioPlaybackService.stateListener = null
        RadioPlaybackService.mediaActionListener = null
        RadioPlaybackService.sleepExpiredListener = null
        try {
            stopService(Intent(this, RadioPlaybackService::class.java))
        } catch (_: Exception) {
        }
        webView.destroy()
        super.onDestroy()
    }

    private fun openInExternalBrowser(url: String) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
        } catch (_: Exception) {
        }
    }

    inner class AndroidRadioBridge {

        @JavascriptInterface
        fun playStation(
            stationId: String,
            name: String,
            frequency: String,
            region: String,
            streamUrl: String,
            fallbackStreamUrl: String
        ) {
            runOnUiThread {
                val intent = Intent(this@MainActivity, RadioPlaybackService::class.java).apply {
                    action = RadioPlaybackService.ACTION_PLAY_STATION
                    putExtra(RadioPlaybackService.EXTRA_STATION_ID, stationId)
                    putExtra(RadioPlaybackService.EXTRA_NAME, name)
                    putExtra(RadioPlaybackService.EXTRA_FREQ, frequency)
                    putExtra(RadioPlaybackService.EXTRA_REGION, region)
                    putExtra(RadioPlaybackService.EXTRA_STREAM_URL, streamUrl)
                    putExtra(RadioPlaybackService.EXTRA_FALLBACK_URL, fallbackStreamUrl)
                }
                try {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                        ContextCompat.startForegroundService(this@MainActivity, intent)
                    } else {
                        startService(intent)
                    }
                } catch (_: Exception) {
                }
            }
        }

        @JavascriptInterface
        fun pause() {
            runOnUiThread {
                val intent = Intent(this@MainActivity, RadioPlaybackService::class.java).apply {
                    action = RadioPlaybackService.ACTION_PAUSE
                }
                try {
                    startService(intent)
                } catch (_: Exception) {
                }
            }
        }

        @JavascriptInterface
        fun setSleepTimer(minutes: Int) {
            runOnUiThread {
                val intent = Intent(this@MainActivity, RadioPlaybackService::class.java).apply {
                    action = RadioPlaybackService.ACTION_SET_SLEEP_TIMER
                    putExtra(RadioPlaybackService.EXTRA_SLEEP_MINUTES, minutes)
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
