package dev.everythingyouneed.listentogether;

import android.app.Notification;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.drawable.Icon;
import android.media.MediaMetadata;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.os.SystemClock;
import com.getcapacitor.JSObject;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * The song of the jam for Android: a media session. That gives the player in the notifications and on the lock screen, and
 * makes the buttons of headphones, a watch and a car work. A button does not touch a player: it goes to the app, which asks
 * the jam, so whoever may not skip does not skip here either.
 */
final class NowPlaying {
    static final String BUTTON = "button";

    private final Context c;
    private final Runnable changed;
    private final MediaSession session;
    private static final ExecutorService web = Executors.newSingleThreadExecutor();
    private String title = "", artist = "", art = "", have = "";
    private Bitmap cover;
    private long position, duration, at;
    private boolean playing, mayPlay, maySkip, maySeek;

    NowPlaying(Context c, Runnable changed) {
        this.c = c;
        this.changed = changed;
        session = new MediaSession(c, "Listen Together");
        session.setSessionActivity(open(c));
        session.setCallback(new MediaSession.Callback() {
            @Override public void onPlay() { LtNativePlugin.media("play", -1); }
            @Override public void onPause() { LtNativePlugin.media("pause", -1); }
            @Override public void onStop() { LtNativePlugin.media("pause", -1); }
            @Override public void onSkipToNext() { LtNativePlugin.media("next", -1); }
            @Override public void onSkipToPrevious() { LtNativePlugin.media("prev", -1); }
            @Override public void onSeekTo(long ms) { LtNativePlugin.media("seek", ms); }
        });
    }
    static PendingIntent open(Context c) {
        Intent i = new Intent(c, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_REORDER_TO_FRONT);
        return PendingIntent.getActivity(c, 0, i, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    /** Nothing plays any more: the plain notification of the jam comes back. */
    boolean set(JSObject o) {
        title = o == null ? "" : o.getString("title", "");
        if (title == null || title.isEmpty()) { session.setActive(false); return false; }
        artist = o.getString("artist", "");
        art = o.getString("artwork", "");
        position = o.optLong("position"); duration = o.optLong("duration"); at = SystemClock.elapsedRealtime();
        playing = o.optBoolean("playing"); mayPlay = o.optBoolean("mayPlay"); maySkip = o.optBoolean("maySkip"); maySeek = o.optBoolean("maySeek") && duration > 0;
        if (!art.equals(have)) { cover = null; have = art; fetch(art); }
        tell();
        session.setActive(true);
        return true;
    }
    private void tell() {
        MediaMetadata.Builder m = new MediaMetadata.Builder()
            .putString(MediaMetadata.METADATA_KEY_TITLE, title)
            .putString(MediaMetadata.METADATA_KEY_ARTIST, artist)
            .putLong(MediaMetadata.METADATA_KEY_DURATION, duration > 0 ? duration : -1);
        if (cover != null) m.putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, cover);
        session.setMetadata(m.build());
        long can = (mayPlay ? PlaybackState.ACTION_PLAY | PlaybackState.ACTION_PAUSE | PlaybackState.ACTION_PLAY_PAUSE | PlaybackState.ACTION_STOP : 0)
            | (maySkip ? PlaybackState.ACTION_SKIP_TO_NEXT | PlaybackState.ACTION_SKIP_TO_PREVIOUS : 0) | (maySeek ? PlaybackState.ACTION_SEEK_TO : 0);
        session.setPlaybackState(new PlaybackState.Builder().setActions(can)
            .setState(playing ? PlaybackState.STATE_PLAYING : PlaybackState.STATE_PAUSED, position, playing ? 1f : 0f, at).build());
    }
    private void fetch(String url) {
        if (!url.startsWith("https://")) return;
        web.execute(() -> {
            Bitmap got = null;
            try {
                HttpURLConnection h = (HttpURLConnection) new URL(url).openConnection();
                h.setConnectTimeout(8000); h.setReadTimeout(8000);
                try (InputStream in = h.getInputStream(); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
                    byte[] buf = new byte[16384];
                    for (int n; (n = in.read(buf)) > 0 && out.size() < 4_000_000; ) out.write(buf, 0, n);
                    byte[] all = out.toByteArray();
                    BitmapFactory.Options size = new BitmapFactory.Options();
                    size.inJustDecodeBounds = true; BitmapFactory.decodeByteArray(all, 0, all.length, size);
                    size.inSampleSize = Math.max(1, Math.min(size.outWidth, size.outHeight) / 480); size.inJustDecodeBounds = false;
                    Bitmap b = BitmapFactory.decodeByteArray(all, 0, all.length, size);
                    // The covers of YouTube are wide, with bars at the side: the square in the middle is the cover.
                    if (b != null) { int s = Math.min(b.getWidth(), b.getHeight()); got = Bitmap.createBitmap(b, (b.getWidth() - s) / 2, (b.getHeight() - s) / 2, s, s); }
                } finally { h.disconnect(); }
            } catch (Exception | OutOfMemoryError e) { /* without a cover then */ }
            Bitmap b = got;
            new android.os.Handler(android.os.Looper.getMainLooper()).post(() -> { if (b == null || !url.equals(have) || title.isEmpty()) return; cover = b; tell(); changed.run(); });
        });
    }
    private Notification.Action button(int icon, int name, String what) {
        // Android 13 and newer draw the buttons from the session itself. Older ones use these.
        PendingIntent p = PendingIntent.getService(c, what.hashCode(), new Intent(c, JamService.class).putExtra(BUTTON, what), PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        return new Notification.Action.Builder(Icon.createWithResource(c, icon), c.getString(name), p).build();
    }
    Notification notification(String channel) {
        Notification.Builder n = new Notification.Builder(c, channel).setSmallIcon(R.drawable.ic_stat_jam).setContentTitle(title).setContentText(artist).setContentIntent(open(c))
            .setVisibility(Notification.VISIBILITY_PUBLIC).setOnlyAlertOnce(true).setOngoing(true).setShowWhen(false).setCategory(Notification.CATEGORY_TRANSPORT);
        if (cover != null) n.setLargeIcon(cover);
        java.util.List<Integer> small = new java.util.ArrayList<>();
        int i = 0;
        if (maySkip) { n.addAction(button(android.R.drawable.ic_media_previous, R.string.media_prev, "prev")); small.add(i++); }
        if (mayPlay) { n.addAction(playing ? button(android.R.drawable.ic_media_pause, R.string.media_pause, "pause") : button(android.R.drawable.ic_media_play, R.string.media_play, "play")); small.add(i++); }
        if (maySkip) { n.addAction(button(android.R.drawable.ic_media_next, R.string.media_next, "next")); small.add(i); }
        n.setStyle(new Notification.MediaStyle().setMediaSession(session.getSessionToken()).setShowActionsInCompactView(small.stream().mapToInt(Integer::intValue).toArray()));
        if (android.os.Build.VERSION.SDK_INT >= 31) n.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE);
        return n.build();
    }
    void release() { session.setActive(false); session.release(); title = ""; }
}
