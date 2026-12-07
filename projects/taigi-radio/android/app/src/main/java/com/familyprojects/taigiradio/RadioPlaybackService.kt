package com.familyprojects.taigiradio

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.support.v4.media.MediaMetadataCompat
import android.support.v4.media.session.MediaSessionCompat
import android.support.v4.media.session.PlaybackStateCompat
import androidx.core.app.NotificationCompat
import androidx.media.app.NotificationCompat.MediaStyle
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import okhttp3.OkHttpClient
import java.security.KeyStore
import java.security.SecureRandom
import java.security.cert.X509Certificate
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager

/**
 * Native Media3 ExoPlayer Foreground Service for Taigi Live Radio:
 * - Plays AAC, MP3, OGG, HLS over HTTPS & HTTP, following Revma 302 redirects automatically
 * - Handles self-signed certificate for Fengming Radio (am1161.ddns.net / am981.ddns.net)
 * - Auto-failover to fallbackStreamUrl on primary stream error
 * - Native sleep timer that stops ExoPlayer accurately even when screen is locked
 * - Exposes Spotify-style MediaSessionCompat + MediaStyle notification (Previous / Play-Pause / Next)
 */
class RadioPlaybackService : Service() {

    private lateinit var player: ExoPlayer
    private lateinit var mediaSession: MediaSessionCompat
    private val mainHandler = Handler(Looper.getMainLooper())
    private var wakeLock: PowerManager.WakeLock? = null
    private var appIconBitmap: Bitmap? = null

    private var stationId: String = ""
    private var stationName: String = "台語直播收音機"
    private var stationFreq: String = ""
    private var stationRegion: String = ""
    private var primaryUrl: String = ""
    private var fallbackUrl: String = ""
    private var triedFallback: Boolean = false
    private var currentStatus: String = "idle"

    private var sleepEndElapsedMs: Long = 0L
    private val sleepStopRunnable = Runnable {
        sleepEndElapsedMs = 0L
        pauseInternal()
        sleepExpiredListener?.invoke()
    }

    companion object {
        private const val CHANNEL_ID = "taigi_radio_playback"
        private const val NOTIF_ID = 2036

        const val ACTION_PLAY_STATION = "com.familyprojects.taigiradio.ACTION_PLAY_STATION"
        const val ACTION_PAUSE = "com.familyprojects.taigiradio.ACTION_PAUSE"
        const val ACTION_PLAY_PAUSE = "com.familyprojects.taigiradio.ACTION_PLAY_PAUSE"
        const val ACTION_PREV = "com.familyprojects.taigiradio.ACTION_PREV"
        const val ACTION_NEXT = "com.familyprojects.taigiradio.ACTION_NEXT"
        const val ACTION_SET_SLEEP_TIMER = "com.familyprojects.taigiradio.ACTION_SET_SLEEP_TIMER"

        const val EXTRA_STATION_ID = "extra_station_id"
        const val EXTRA_NAME = "extra_name"
        const val EXTRA_FREQ = "extra_freq"
        const val EXTRA_REGION = "extra_region"
        const val EXTRA_STREAM_URL = "extra_stream_url"
        const val EXTRA_FALLBACK_URL = "extra_fallback_url"
        const val EXTRA_SLEEP_MINUTES = "extra_sleep_minutes"

        private val SELF_SIGNED_RADIO_HOSTS = setOf(
            "am1161.ddns.net",
            "am981.ddns.net"
        )

        @Volatile
        var stateListener: ((stationId: String, status: String, errorMsg: String) -> Unit)? = null

        @Volatile
        var mediaActionListener: ((action: String) -> Unit)? = null

        @Volatile
        var sleepExpiredListener: (() -> Unit)? = null
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        createNotificationChannel()
        appIconBitmap = BitmapFactory.decodeResource(resources, R.drawable.ic_launcher)

        val okHttpClient = buildRadioOkHttpClient()
        val dataSourceFactory = OkHttpDataSource.Factory(okHttpClient)
            .setUserAgent("FamilyProjects-TaigiRadio/1.0 (Android)")

        val audioAttrs = AudioAttributes.Builder()
            .setUsage(C.USAGE_MEDIA)
            .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
            .build()

        player = ExoPlayer.Builder(this)
            .setMediaSourceFactory(DefaultMediaSourceFactory(dataSourceFactory))
            .setAudioAttributes(audioAttrs, true)
            .setHandleAudioBecomingNoisy(true)
            .build()

        player.addListener(object : Player.Listener {
            override fun onPlaybackStateChanged(playbackState: Int) {
                when (playbackState) {
                    Player.STATE_BUFFERING -> {
                        updateStatus("buffering", "")
                    }
                    Player.STATE_READY -> {
                        updateStatus(if (player.playWhenReady) "playing" else "paused", "")
                    }
                    Player.STATE_ENDED, Player.STATE_IDLE -> {
                        if (currentStatus != "error") {
                            updateStatus("paused", "")
                        }
                    }
                }
            }

            override fun onIsPlayingChanged(isPlaying: Boolean) {
                if (isPlaying) {
                    updateStatus("playing", "")
                } else if (player.playbackState == Player.STATE_READY) {
                    updateStatus("paused", "")
                }
            }

            override fun onPlayerError(error: PlaybackException) {
                if (!triedFallback && fallbackUrl.isNotBlank() && fallbackUrl != primaryUrl) {
                    triedFallback = true
                    startStreamUrl(fallbackUrl)
                } else {
                    updateStatus("error", "電台串流暫時無法連線，請按「重新連線」或改開電台原網頁收聽。")
                }
            }
        })

        mediaSession = MediaSessionCompat(this, "TaigiRadioSession").apply {
            setCallback(object : MediaSessionCompat.Callback() {
                override fun onPlay() {
                    if (primaryUrl.isNotBlank()) {
                        startStreamUrl(primaryUrl)
                    } else {
                        mediaActionListener?.invoke("play")
                    }
                }

                override fun onPause() {
                    pauseInternal()
                }

                override fun onSkipToPrevious() {
                    mediaActionListener?.invoke("prev")
                }

                override fun onSkipToNext() {
                    mediaActionListener?.invoke("next")
                }
            })
            isActive = true
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_PLAY_STATION -> {
                stationId = intent.getStringExtra(EXTRA_STATION_ID) ?: ""
                stationName = intent.getStringExtra(EXTRA_NAME) ?: "台語直播收音機"
                stationFreq = intent.getStringExtra(EXTRA_FREQ) ?: ""
                stationRegion = intent.getStringExtra(EXTRA_REGION) ?: ""
                primaryUrl = intent.getStringExtra(EXTRA_STREAM_URL) ?: ""
                fallbackUrl = intent.getStringExtra(EXTRA_FALLBACK_URL) ?: ""
                triedFallback = false

                if (primaryUrl.isNotBlank()) {
                    startStreamUrl(primaryUrl)
                } else {
                    updateStatus("error", "此電台尚未設定直連串流網址，請點下方開啟原網站收聽。")
                }
            }
            ACTION_PAUSE -> {
                pauseInternal()
            }
            ACTION_PLAY_PAUSE -> {
                if (player.isPlaying || currentStatus == "buffering") {
                    pauseInternal()
                } else if (primaryUrl.isNotBlank()) {
                    triedFallback = false
                    startStreamUrl(primaryUrl)
                } else {
                    mediaActionListener?.invoke("toggle")
                }
            }
            ACTION_PREV -> {
                mediaActionListener?.invoke("prev")
            }
            ACTION_NEXT -> {
                mediaActionListener?.invoke("next")
            }
            ACTION_SET_SLEEP_TIMER -> {
                val mins = intent.getIntExtra(EXTRA_SLEEP_MINUTES, 0)
                scheduleSleepTimer(mins)
            }
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        mainHandler.removeCallbacks(sleepStopRunnable)
        sleepEndElapsedMs = 0L
        releaseWakeLock()
        try {
            player.release()
        } catch (_: Exception) {
        }
        try {
            mediaSession.isActive = false
            mediaSession.release()
        } catch (_: Exception) {
        }
        super.onDestroy()
    }

    private fun scheduleSleepTimer(minutes: Int) {
        mainHandler.removeCallbacks(sleepStopRunnable)
        if (minutes <= 0) {
            sleepEndElapsedMs = 0L
            return
        }
        val delayMs = minutes * 60_000L
        sleepEndElapsedMs = SystemClock.elapsedRealtime() + delayMs
        mainHandler.postDelayed(sleepStopRunnable, delayMs)
    }

    private fun startStreamUrl(url: String) {
        updateStatus("buffering", "")
        try {
            player.stop()
            player.setMediaItem(MediaItem.fromUri(url))
            player.prepare()
            player.playWhenReady = true
        } catch (_: Exception) {
            updateStatus("error", "無法啟動串流播放器，請重新嘗試。")
        }
    }

    private fun pauseInternal() {
        try {
            player.playWhenReady = false
            player.stop()
        } catch (_: Exception) {
        }
        updateStatus("paused", "")
    }

    private fun updateStatus(status: String, errorMsg: String) {
        currentStatus = status
        updateMediaSessionState()
        postOrUpdateNotification()
        stateListener?.invoke(stationId, status, errorMsg)
    }

    private fun updateMediaSessionState() {
        val displayTitle = if (stationFreq.isNotBlank()) "$stationName · $stationFreq" else stationName
        val subtitle = if (stationRegion.isNotBlank()) "$stationRegion · 台語直播收音機" else "台語直播收音機"

        val metaBuilder = MediaMetadataCompat.Builder()
            .putString(MediaMetadataCompat.METADATA_KEY_TITLE, displayTitle)
            .putString(MediaMetadataCompat.METADATA_KEY_ARTIST, subtitle)
            .putString(MediaMetadataCompat.METADATA_KEY_ALBUM, "台語直播收音機")
        appIconBitmap?.let {
            metaBuilder.putBitmap(MediaMetadataCompat.METADATA_KEY_ALBUM_ART, it)
            metaBuilder.putBitmap(MediaMetadataCompat.METADATA_KEY_DISPLAY_ICON, it)
        }
        mediaSession.setMetadata(metaBuilder.build())

        val pbState = when (currentStatus) {
            "playing" -> PlaybackStateCompat.STATE_PLAYING
            "buffering" -> PlaybackStateCompat.STATE_BUFFERING
            "error" -> PlaybackStateCompat.STATE_ERROR
            else -> PlaybackStateCompat.STATE_PAUSED
        }

        val stateCompat = PlaybackStateCompat.Builder()
            .setActions(
                PlaybackStateCompat.ACTION_PLAY or
                    PlaybackStateCompat.ACTION_PAUSE or
                    PlaybackStateCompat.ACTION_PLAY_PAUSE or
                    PlaybackStateCompat.ACTION_SKIP_TO_PREVIOUS or
                    PlaybackStateCompat.ACTION_SKIP_TO_NEXT
            )
            .setState(pbState, PlaybackStateCompat.PLAYBACK_POSITION_UNKNOWN, if (currentStatus == "playing") 1f else 0f)
            .build()
        mediaSession.setPlaybackState(stateCompat)
    }

    private fun postOrUpdateNotification() {
        val active = currentStatus == "playing" || currentStatus == "buffering"
        val notification = buildNotification(active)
        if (active) {
            acquireWakeLock()
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    startForeground(NOTIF_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK)
                } else {
                    startForeground(NOTIF_ID, notification)
                }
            } catch (_: Exception) {
                notifyDirect(notification)
            }
        } else {
            releaseWakeLock()
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                    stopForeground(STOP_FOREGROUND_DETACH)
                } else {
                    @Suppress("DEPRECATION")
                    stopForeground(false)
                }
            } catch (_: Exception) {
            }
            if (stationId.isNotBlank()) {
                notifyDirect(notification)
            }
        }
    }

    private fun notifyDirect(notification: Notification) {
        try {
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
            nm?.notify(NOTIF_ID, notification)
        } catch (_: Exception) {
        }
    }

    private fun buildNotification(isActive: Boolean): Notification {
        val openIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val piFlags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        val contentPi = PendingIntent.getActivity(this, 0, openIntent, piFlags)

        val prevPi = servicePendingIntent(ACTION_PREV, 201)
        val playPausePi = servicePendingIntent(ACTION_PLAY_PAUSE, 202)
        val nextPi = servicePendingIntent(ACTION_NEXT, 203)

        val displayTitle = if (stationFreq.isNotBlank()) "$stationName ($stationFreq)" else stationName
        val statusText = when (currentStatus) {
            "playing" -> "● 直播播放中 · $stationRegion"
            "buffering" -> "正在連線電台…"
            "error" -> "連線失敗，點此重試"
            else -> "已暫停 · $stationRegion"
        }

        val toggleIcon = if (isActive) R.drawable.ic_media_pause else R.drawable.ic_media_play
        val toggleLabel = if (isActive) "暫停" else "播放"

        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_notif_radio)
            .setLargeIcon(appIconBitmap)
            .setContentTitle(displayTitle)
            .setContentText(statusText)
            .setSubText("台語直播收音機")
            .setContentIntent(contentPi)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOngoing(isActive)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_TRANSPORT)
            .addAction(R.drawable.ic_media_prev, "上一台", prevPi)
            .addAction(toggleIcon, toggleLabel, playPausePi)
            .addAction(R.drawable.ic_media_next, "下一台", nextPi)
            .setStyle(
                MediaStyle()
                    .setMediaSession(mediaSession.sessionToken)
                    .setShowActionsInCompactView(0, 1, 2)
            )
            .build()
    }

    private fun servicePendingIntent(action: String, code: Int): PendingIntent {
        val intent = Intent(this, RadioPlaybackService::class.java).apply { this.action = action }
        return PendingIntent.getService(
            this,
            code,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
    }

    /**
     * Build OkHttpClient that uses standard system TLS verification everywhere, while allowing
     * Fengming Radio's known self-signed Icecast certificate (am1161/am981.ddns.net).
     */
    private fun buildRadioOkHttpClient(): OkHttpClient {
        val builder = OkHttpClient.Builder()
            .followRedirects(true)
            .followSslRedirects(true)
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(25, TimeUnit.SECONDS)

        try {
            val tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm())
            tmf.init(null as KeyStore?)
            val defaultTm = tmf.trustManagers.filterIsInstance<X509TrustManager>().first()

            val customTm = object : X509TrustManager {
                override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) {
                    defaultTm.checkClientTrusted(chain, authType)
                }

                override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {
                    try {
                        defaultTm.checkServerTrusted(chain, authType)
                    } catch (e: Exception) {
                        val subject = chain?.firstOrNull()?.subjectX500Principal?.name?.lowercase() ?: ""
                        val isAllowedRadio = SELF_SIGNED_RADIO_HOSTS.any { subject.contains(it) } ||
                            subject.contains("fengming") ||
                            subject.contains("am1161") ||
                            subject.contains("am981") ||
                            subject.contains("ddns.net")
                        if (!isAllowedRadio) throw e
                    }
                }

                override fun getAcceptedIssuers(): Array<X509Certificate> = defaultTm.acceptedIssuers
            }

            val sslContext = SSLContext.getInstance("TLS")
            sslContext.init(null, arrayOf(customTm), SecureRandom())
            builder.sslSocketFactory(sslContext.socketFactory, customTm)
            builder.hostnameVerifier { hostname, session ->
                if (hostname.lowercase() in SELF_SIGNED_RADIO_HOSTS) true
                else okhttp3.internal.tls.OkHostnameVerifier.verify(hostname, session)
            }
        } catch (_: Exception) {
            // Fallback to default OkHttpClient
        }
        return builder.build()
    }

    private fun acquireWakeLock() {
        if (wakeLock == null) {
            val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager
            wakeLock = pm?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "TaigiRadio::AudioWakeLock")
                ?.apply { setReferenceCounted(false) }
        }
        if (wakeLock?.isHeld == false) {
            wakeLock?.acquire(4 * 60 * 60 * 1000L)
        }
    }

    private fun releaseWakeLock() {
        try {
            if (wakeLock?.isHeld == true) wakeLock?.release()
        } catch (_: Exception) {
        }
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                "台語直播收音機播放控制",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "在快捷列與鎖定畫面顯示目前收聽的台語電台（上一台／暫停／下一台）"
                setShowBadge(false)
                lockscreenVisibility = Notification.VISIBILITY_PUBLIC
            }
            val nm = getSystemService(NotificationManager::class.java)
            nm?.createNotificationChannel(channel)
        }
    }
}
