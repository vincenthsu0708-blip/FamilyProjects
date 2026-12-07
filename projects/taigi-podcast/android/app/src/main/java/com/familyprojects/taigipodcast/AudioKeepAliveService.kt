package com.familyprojects.taigipodcast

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
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.support.v4.media.MediaMetadataCompat
import android.support.v4.media.session.MediaSessionCompat
import android.support.v4.media.session.PlaybackStateCompat
import androidx.core.app.NotificationCompat
import androidx.media.app.NotificationCompat.MediaStyle
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

/**
 * Spotify-style Foreground Media Playback Service:
 * - Exposes a real MediaSessionCompat + MediaStyle notification in Android Quick Settings & Lock Screen
 * - Shows podcast cover art, episode title, show name, live progress scrubber, and Previous / Play-Pause / Next controls
 * - Native sleep timer that stops audio accurately even when screen is off
 * - Keeps WebView audio alive when the screen is turned off
 */
class AudioKeepAliveService : Service() {

    private var wakeLock: PowerManager.WakeLock? = null
    private lateinit var mediaSession: MediaSessionCompat
    private val mainHandler = Handler(Looper.getMainLooper())
    private val artworkExecutor = Executors.newSingleThreadExecutor()

    private var currentTitle: String = "台語好聲電台"
    private var currentShow: String = "台語 Podcast"
    private var currentArtworkUrl: String = ""
    private var currentBitmap: Bitmap? = null
    private var currentIsPlaying: Boolean = false
    private var currentPosMs: Long = 0L
    private var currentDurMs: Long = 0L
    private var currentRate: Float = 1.0f

    private val sleepStopRunnable = Runnable {
        mediaActionListener?.invoke("sleep_stop", 0.0)
        forcePauseViaAudioFocus()
        currentIsPlaying = false
        updateMediaSessionState()
        postOrUpdateNotification()
    }

    companion object {
        private const val CHANNEL_ID = "taigi_podcast_playback"
        private const val NOTIF_ID = 2026

        const val ACTION_UPDATE = "com.familyprojects.taigipodcast.ACTION_UPDATE"
        const val ACTION_PREV = "com.familyprojects.taigipodcast.ACTION_PREV"
        const val ACTION_PLAY_PAUSE = "com.familyprojects.taigipodcast.ACTION_PLAY_PAUSE"
        const val ACTION_NEXT = "com.familyprojects.taigipodcast.ACTION_NEXT"
        const val ACTION_SET_SLEEP_TIMER = "com.familyprojects.taigipodcast.ACTION_SET_SLEEP_TIMER"

        const val EXTRA_IS_PLAYING = "extra_is_playing"
        const val EXTRA_TITLE = "extra_title"
        const val EXTRA_SHOW = "extra_show"
        const val EXTRA_ARTWORK_URL = "extra_artwork_url"
        const val EXTRA_POS_MS = "extra_pos_ms"
        const val EXTRA_DUR_MS = "extra_dur_ms"
        const val EXTRA_RATE = "extra_rate"
        const val EXTRA_SLEEP_MINUTES = "extra_sleep_minutes"

        @Volatile
        var mediaActionListener: ((action: String, seekSec: Double) -> Unit)? = null
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        createNotificationChannel()
        currentBitmap = BitmapFactory.decodeResource(resources, R.drawable.ic_launcher)

        mediaSession = MediaSessionCompat(this, "TaigiPodcastSession").apply {
            setCallback(object : MediaSessionCompat.Callback() {
                override fun onPlay() {
                    mediaActionListener?.invoke("play", 0.0)
                }

                override fun onPause() {
                    mediaActionListener?.invoke("pause", 0.0)
                }

                override fun onSkipToPrevious() {
                    mediaActionListener?.invoke("prev", 0.0)
                }

                override fun onSkipToNext() {
                    mediaActionListener?.invoke("next", 0.0)
                }

                override fun onRewind() {
                    mediaActionListener?.invoke("rewind", 0.0)
                }

                override fun onFastForward() {
                    mediaActionListener?.invoke("forward", 0.0)
                }

                override fun onSeekTo(pos: Long) {
                    mediaActionListener?.invoke("seek", pos / 1000.0)
                }
            })
            isActive = true
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_PREV -> {
                mediaActionListener?.invoke("prev", 0.0)
                return START_NOT_STICKY
            }
            ACTION_PLAY_PAUSE -> {
                mediaActionListener?.invoke("toggle", 0.0)
                return START_NOT_STICKY
            }
            ACTION_NEXT -> {
                mediaActionListener?.invoke("next", 0.0)
                return START_NOT_STICKY
            }
            ACTION_SET_SLEEP_TIMER -> {
                val mins = intent.getIntExtra(EXTRA_SLEEP_MINUTES, 0)
                mainHandler.removeCallbacks(sleepStopRunnable)
                if (mins > 0) {
                    mainHandler.postDelayed(sleepStopRunnable, mins * 60_000L)
                }
                return START_NOT_STICKY
            }
        }

        if (intent != null) {
            currentIsPlaying = intent.getBooleanExtra(EXTRA_IS_PLAYING, currentIsPlaying)
            currentTitle = intent.getStringExtra(EXTRA_TITLE)?.takeIf { it.isNotBlank() } ?: currentTitle
            currentShow = intent.getStringExtra(EXTRA_SHOW)?.takeIf { it.isNotBlank() } ?: currentShow
            currentPosMs = intent.getLongExtra(EXTRA_POS_MS, currentPosMs).coerceAtLeast(0L)
            currentDurMs = intent.getLongExtra(EXTRA_DUR_MS, currentDurMs).coerceAtLeast(0L)
            currentRate = intent.getFloatExtra(EXTRA_RATE, currentRate).coerceAtLeast(0.5f)

            val newArt = intent.getStringExtra(EXTRA_ARTWORK_URL) ?: ""
            if (newArt.isNotBlank() && newArt != currentArtworkUrl) {
                currentArtworkUrl = newArt
                loadArtworkAsync(newArt)
            }
        }

        updateMediaSessionState()
        postOrUpdateNotification()

        return START_NOT_STICKY
    }

    override fun onDestroy() {
        mainHandler.removeCallbacks(sleepStopRunnable)
        releaseWakeLock()
        artworkExecutor.shutdownNow()
        try {
            mediaSession.isActive = false
            mediaSession.release()
        } catch (_: Exception) {
        }
        super.onDestroy()
    }

    private fun forcePauseViaAudioFocus() {
        try {
            val am = getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                val req = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                    .setAudioAttributes(
                        AudioAttributes.Builder()
                            .setUsage(AudioAttributes.USAGE_MEDIA)
                            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                            .build()
                    )
                    .setOnAudioFocusChangeListener { }
                    .build()
                am.requestAudioFocus(req)
                mainHandler.postDelayed({
                    try { am.abandonAudioFocusRequest(req) } catch (_: Exception) {}
                }, 350L)
            } else {
                @Suppress("DEPRECATION")
                val listener = AudioManager.OnAudioFocusChangeListener { }
                @Suppress("DEPRECATION")
                am.requestAudioFocus(listener, AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN)
                mainHandler.postDelayed({
                    @Suppress("DEPRECATION")
                    try { am.abandonAudioFocus(listener) } catch (_: Exception) {}
                }, 350L)
            }
        } catch (_: Exception) {
        }
    }

    private fun loadArtworkAsync(urlStr: String) {
        artworkExecutor.execute {
            try {
                val conn = (URL(urlStr).openConnection() as HttpURLConnection).apply {
                    connectTimeout = 8000
                    readTimeout = 8000
                    instanceFollowRedirects = true
                }
                if (conn.responseCode in 200..299) {
                    val bmp = BitmapFactory.decodeStream(conn.inputStream)
                    if (bmp != null && urlStr == currentArtworkUrl) {
                        currentBitmap = bmp
                        updateMediaSessionState()
                        postOrUpdateNotification()
                    }
                }
                conn.disconnect()
            } catch (_: Exception) {
                // Keep default app icon bitmap
            }
        }
    }

    private fun updateMediaSessionState() {
        val metaBuilder = MediaMetadataCompat.Builder()
            .putString(MediaMetadataCompat.METADATA_KEY_TITLE, currentTitle)
            .putString(MediaMetadataCompat.METADATA_KEY_ARTIST, currentShow)
            .putString(MediaMetadataCompat.METADATA_KEY_ALBUM, "台語好聲電台")
            .putLong(MediaMetadataCompat.METADATA_KEY_DURATION, currentDurMs)

        currentBitmap?.let {
            metaBuilder.putBitmap(MediaMetadataCompat.METADATA_KEY_ALBUM_ART, it)
            metaBuilder.putBitmap(MediaMetadataCompat.METADATA_KEY_DISPLAY_ICON, it)
        }
        mediaSession.setMetadata(metaBuilder.build())

        val stateCode = if (currentIsPlaying) {
            PlaybackStateCompat.STATE_PLAYING
        } else {
            PlaybackStateCompat.STATE_PAUSED
        }
        val speed = if (currentIsPlaying) currentRate else 0f

        val playbackState = PlaybackStateCompat.Builder()
            .setActions(
                PlaybackStateCompat.ACTION_PLAY or
                    PlaybackStateCompat.ACTION_PAUSE or
                    PlaybackStateCompat.ACTION_PLAY_PAUSE or
                    PlaybackStateCompat.ACTION_SKIP_TO_PREVIOUS or
                    PlaybackStateCompat.ACTION_SKIP_TO_NEXT or
                    PlaybackStateCompat.ACTION_SEEK_TO or
                    PlaybackStateCompat.ACTION_REWIND or
                    PlaybackStateCompat.ACTION_FAST_FORWARD
            )
            .setState(stateCode, currentPosMs, speed)
            .build()

        mediaSession.setPlaybackState(playbackState)
    }

    private fun postOrUpdateNotification() {
        val notification = buildMediaNotification()
        if (currentIsPlaying) {
            acquireWakeLock()
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    startForeground(
                        NOTIF_ID,
                        notification,
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
                    )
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
            notifyDirect(notification)
        }
    }

    private fun notifyDirect(notification: Notification) {
        try {
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
            nm?.notify(NOTIF_ID, notification)
        } catch (_: Exception) {
        }
    }

    private fun buildMediaNotification(): Notification {
        val openIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val piFlags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        val contentPendingIntent = PendingIntent.getActivity(this, 0, openIntent, piFlags)

        val prevPending = serviceActionPendingIntent(ACTION_PREV, 101)
        val playPausePending = serviceActionPendingIntent(ACTION_PLAY_PAUSE, 102)
        val nextPending = serviceActionPendingIntent(ACTION_NEXT, 103)

        val playPauseIcon = if (currentIsPlaying) R.drawable.ic_media_pause else R.drawable.ic_media_play
        val playPauseLabel = if (currentIsPlaying) "暫停" else "播放"

        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_notif_radio)
            .setLargeIcon(currentBitmap)
            .setContentTitle(currentTitle)
            .setContentText(currentShow)
            .setSubText("台語好聲電台")
            .setContentIntent(contentPendingIntent)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOngoing(currentIsPlaying)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_TRANSPORT)
            .addAction(R.drawable.ic_media_prev, "上一集", prevPending)
            .addAction(playPauseIcon, playPauseLabel, playPausePending)
            .addAction(R.drawable.ic_media_next, "下一集", nextPending)
            .setStyle(
                MediaStyle()
                    .setMediaSession(mediaSession.sessionToken)
                    .setShowActionsInCompactView(0, 1, 2)
            )
            .build()
    }

    private fun serviceActionPendingIntent(action: String, requestCode: Int): PendingIntent {
        val intent = Intent(this, AudioKeepAliveService::class.java).apply {
            this.action = action
        }
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        return PendingIntent.getService(this, requestCode, intent, flags)
    }

    private fun acquireWakeLock() {
        if (wakeLock == null) {
            val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager
            wakeLock = pm?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "TaigiPodcast::AudioWakeLock")
                ?.apply { setReferenceCounted(false) }
        }
        if (wakeLock?.isHeld == false) {
            wakeLock?.acquire(3 * 60 * 60 * 1000L)
        }
    }

    private fun releaseWakeLock() {
        try {
            if (wakeLock?.isHeld == true) {
                wakeLock?.release()
            }
        } catch (_: Exception) {
        }
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                "台語好聲電台播放器",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "在快捷列與鎖定畫面顯示播放控制（暫停／播放、上一集、下一集）"
                setShowBadge(false)
                lockscreenVisibility = Notification.VISIBILITY_PUBLIC
            }
            val nm = getSystemService(NotificationManager::class.java)
            nm?.createNotificationChannel(channel)
        }
    }
}
