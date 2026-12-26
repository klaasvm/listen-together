package dev.everythingyouneed.listentogether;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import androidx.core.app.NotificationCompat;
import androidx.core.app.ServiceCompat;

/**
 * Runs while a jam is active: a foreground service (with its notification)
 * keeps the app process, the WebRTC connection and the players alive when the
 * app is in the background or the screen is off.
 */
public class JamService extends Service {

    private static final String CHANNEL = "jam";
    private static final int NOTIFICATION_ID = 1;
    static final String EXTRA_TEXT = "text";

    private PowerManager.WakeLock wakeLock;
    private WifiManager.WifiLock wifiLock;
    /** The song that plays, with its buttons. Kept outside the service, because it can come in first. */
    private static com.getcapacitor.JSObject song;
    private NowPlaying now;
    private boolean music;
    private String text = "";
    /** The running service, if any (one process, main thread only). */
    private static JamService running;

    /**
     * Starts the service, or only updates its notification when it runs
     * already: Android does not allow starting a foreground service while the
     * app is in the background, which is exactly when the song changes most.
     * Returns false when Android refused to start it.
     */
    static boolean start(Context ctx, String text) {
        if (running != null) {
            running.show(text);
            return true;
        }
        Intent i = new Intent(ctx, JamService.class).putExtra(EXTRA_TEXT, text);
        try {
            androidx.core.content.ContextCompat.startForegroundService(ctx, i);
            return true;
        } catch (RuntimeException e) {
            // ForegroundServiceStartNotAllowedException (Android 12+), app in the background.
            return false;
        }
    }

    /** null: nothing plays. */
    static void play(com.getcapacitor.JSObject o) {
        song = o;
        if (running != null) running.refresh();
    }
    private void refresh() {
        if (now == null) now = new NowPlaying(this, () -> show(text));
        music = now.set(song);
        show(text);
    }

    static void stop(Context ctx) {
        song = null;
        ctx.stopService(new Intent(ctx, JamService.class));
    }

    private void show(String text) {
        if (text != null) this.text = text;
        getSystemService(NotificationManager.class).notify(NOTIFICATION_ID, notification(text));
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String button = intent != null ? intent.getStringExtra(NowPlaying.BUTTON) : null;
        if (button != null && running != null) { LtNativePlugin.media(button, -1); return START_NOT_STICKY; }
        String text = intent != null ? intent.getStringExtra(EXTRA_TEXT) : null;
        if (text != null) this.text = text;
        if (now == null) now = new NowPlaying(this, () -> show(this.text));
        music = now.set(song);
        int type = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q ? ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK : 0;
        ServiceCompat.startForeground(this, NOTIFICATION_ID, notification(text), type);
        running = this;
        acquireLocks();
        return START_NOT_STICKY;
    }

    private Notification notification(String text) {
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && nm.getNotificationChannel(CHANNEL) == null) {
            NotificationChannel ch = new NotificationChannel(CHANNEL, getString(R.string.jam_channel), NotificationManager.IMPORTANCE_LOW);
            ch.setShowBadge(false);
            nm.createNotificationChannel(ch);
        }
        if (music) return now.notification(CHANNEL);
        Intent open = new Intent(this, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_REORDER_TO_FRONT);
        PendingIntent pi = PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        return new NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_jam)
            .setContentTitle(getString(R.string.jam_running))
            .setContentText(text != null && !text.isEmpty() ? text : getString(R.string.app_name))
            .setContentIntent(pi)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .build();
    }

    @SuppressWarnings("deprecation")
    private void acquireLocks() {
        if (wakeLock == null) {
            PowerManager pm = getSystemService(PowerManager.class);
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "ListenTogether:jam");
            wakeLock.setReferenceCounted(false);
            wakeLock.acquire();
        }
        if (wifiLock == null) {
            WifiManager wm = (WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            int mode = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q ? WifiManager.WIFI_MODE_FULL_LOW_LATENCY : WifiManager.WIFI_MODE_FULL_HIGH_PERF;
            wifiLock = wm.createWifiLock(mode, "ListenTogether:jam");
            wifiLock.setReferenceCounted(false);
            wifiLock.acquire();
        }
    }

    @Override
    public void onDestroy() {
        if (running == this) running = null;
        if (now != null) now.release();
        now = null;
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        if (wifiLock != null && wifiLock.isHeld()) wifiLock.release();
        wakeLock = null;
        wifiLock = null;
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
