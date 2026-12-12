/**
 * Hosts the JamEngine and the player adapters. Runs in the offscreen
 * document (Chrome/Edge, because MV3 service workers cannot use WebRTC) or in
 * the background page (Firefox). It cannot read storage itself (offscreen
 * documents only get chrome.runtime), so it asks the background for settings.
 *
 * Players: YouTube Music always plays in a music.youtube.com tab. Spotify
 * prefers an open.spotify.com tab (driven in the page: no developer app, no
 * Premium needed) and otherwise uses the Web API on any device (Premium).
 */
import { JamEngine, type EngineView, type PlayerAdapter } from '@lt/core';
import { SpotifyAdapter } from './adapters/spotify';
import { SpotifyWebAdapter, YtMusicAdapter } from './adapters/tab';
import type { BgRequest, EngineRequest, EngineSettings, HostView, SearchResult } from './messages';
import { send } from './rpc';

export type BgCall = <T = unknown>(msg: BgRequest) => Promise<T | undefined>;

export function createEngineHost(bg: BgCall) {
  let settings: EngineSettings | null = null;
  let adaptersRunning = false;
  let openedTab = false;

  const emit = () => engine && broadcast(engine.view());
  const spotifyApi: SpotifyAdapter = new SpotifyAdapter(
    bg,
    (r) => adapter() === spotifyApi && engine.handleReport(r),
    emit,
    (track) => adapter() === spotifyApi && engine.userQueued(track),
    () => adapter() === spotifyApi,
  );
  const apiUsable = () => !!settings?.spotifyConnected;
  const spWeb = new SpotifyWebAdapter(bg, emit, () => (apiUsable() ? spotifyApi : null));
  const yt = new YtMusicAdapter(bg, emit);

  function adapter(): PlayerAdapter {
    if (settings?.platform !== 'spotify') return yt;
    if (spWeb.playerTab != null) return spWeb;
    return apiUsable() ? spotifyApi : spWeb;
  }

  const engine: JamEngine = new JamEngine({
    profile: () => ({ name: settings?.name ?? 'Listener', platform: settings?.platform ?? 'ytmusic' }),
    adapter,
    onChange,
  });

  const hostView = (): HostView => ({ ...engine.view(), ytTab: yt.playerTab, spTab: spWeb.playerTab });

  function broadcast(view: EngineView) {
    void send({ to: 'ui', type: 'view', view });
  }

  function syncApiAdapter() {
    const want = adaptersRunning && settings?.platform === 'spotify' && apiUsable();
    spotifyApi.stop();
    if (want) spotifyApi.start();
  }

  function startAdapters() {
    adaptersRunning = true;
    yt.start();
    spWeb.start();
    syncApiAdapter();
  }

  function stopAdapters() {
    adaptersRunning = false;
    yt.stop();
    spWeb.stop();
    spotifyApi.stop();
  }

  function onChange(view: EngineView) {
    const active = view.phase !== 'idle' && view.phase !== 'ended';
    if (active && !adaptersRunning) startAdapters();
    else if (!active && adaptersRunning) stopAdapters();

    // Joined without a player tab: open one, once.
    if (view.phase === 'connected' && view.player.status === 'no-player' && !openedTab) {
      const track = view.state?.playback.track;
      if (settings?.platform === 'ytmusic') {
        openedTab = true;
        void bg({ to: 'bg', type: 'openYtMusic', videoId: track?.ids.ytmusic });
      } else if (settings?.platform === 'spotify' && adapter() === spWeb) {
        openedTab = true;
        void bg({ to: 'bg', type: 'openSpotify', trackId: track?.ids.spotify });
      }
    }
    broadcast(view);
  }

  function applySettings(next: EngineSettings) {
    const prev = settings;
    settings = next;
    if (adaptersRunning && (prev?.platform !== next.platform || prev?.spotifyConnected !== next.spotifyConnected)) syncApiAdapter();
    // Also called when the Spotify login changes: re-check Premium.
    else if (adaptersRunning && apiUsable()) void spotifyApi.refreshAccount();
    if (prev && (prev.platform !== next.platform || prev.name !== next.name)) engine.profileChanged();
    emit();
  }

  const ready = bg<EngineSettings>({ to: 'bg', type: 'getEngineSettings' }).then((s) => {
    if (s && !settings) settings = s;
  });

  async function handle(msg: EngineRequest): Promise<unknown> {
    await ready;
    switch (msg.type) {
      case 'ping':
        return 'pong';
      case 'getView':
        return hostView();
      case 'claimTab': {
        const a = msg.platform === 'spotify' ? spWeb : yt;
        const old = a.claim(msg.tabId);
        if (old != null) void bg({ to: 'bg', type: 'toTab', tabId: old, msg: { to: 'tab', type: msg.platform === 'spotify' ? 'sp' : 'yt', cmd: 'pause' } });
        if (adapter() === a) engine.playerChanged();
        return hostView();
      }
      case 'host':
        openedTab = false;
        await engine.host();
        return hostView();
      case 'join':
        openedTab = false;
        await engine.join(msg.secret);
        return hostView();
      case 'leave':
        engine.leave();
        return hostView();
      case 'dispatch':
        engine.dispatch(msg.action);
        return hostView();
      case 'settings':
        applySettings(msg.settings);
        return hostView();
      case 'search': {
        const a = adapter();
        if (a.status() === 'no-player' && a.platform === 'ytmusic') return { ok: false, error: 'ytmusic-no-tab' } satisfies SearchResult;
        try {
          return { ok: true, tracks: await a.search(msg.query) } satisfies SearchResult;
        } catch (e) {
          return { ok: false, error: e instanceof Error ? e.message : String(e) } satisfies SearchResult;
        }
      }
      case 'userQueued':
        engine.userQueued(msg.track, msg.next);
        return hostView();
      case 'ytReport':
        if (yt.accept(msg.report, msg.tabId) && adapter() === yt) engine.handleReport(msg.report);
        return null;
      case 'spReport':
        if (spWeb.accept(msg.report, msg.tabId) && adapter() === spWeb) engine.handleReport(msg.report);
        return null;
    }
  }

  return { handle, engine };
}
