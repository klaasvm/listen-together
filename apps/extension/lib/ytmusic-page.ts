/**
 * Runs in the page's own JavaScript world on music.youtube.com (Chrome/Edge:
 * a MAIN-world content script; Firefox: injected by ytmusic.content.ts), because the YouTube player API (#movie_player) and
 * ytcfg are not reachable from the isolated content-script world.
 *
 * Talks to the content script with window.postMessage.
 * NOTE: YouTube Music has no official API. Everything here relies on the
 * page's internals and may need updating when YouTube changes them.
 */
import type { YtCandidate, YtReport } from '@/lib/messages';

interface YtPlayer extends HTMLElement {
  getVideoData(): { video_id: string; title: string; author: string };
  getCurrentTime(): number;
  getDuration(): number;
  getPlayerState(): number;
  playVideo(): void;
  pauseVideo(): void;
  seekTo(seconds: number, allowSeekAhead: boolean): void;
  loadVideoById(arg: { videoId: string; startSeconds?: number }): void;
}

type BridgeRequest = { source: 'lt-content'; id: number; cmd: string; [k: string]: unknown };

export function runYtMusicBridge(): void {
  const player = () => document.querySelector<YtPlayer>('#movie_player');
  const post = (data: Record<string, unknown>) => window.postMessage({ source: 'lt-bridge', ...data }, location.origin);

  function splitArtists(s: string): string[] {
    return s
      .split(/\s*(?:,|&|\band\b|\ben\b|×|\bx\b)\s*/i)
      .map((a) => a.trim())
      .filter(Boolean);
  }

  function report(): YtReport | null {
    const p = player();
    if (!p?.getVideoData) return null;
    const vd = p.getVideoData();
    if (!vd?.video_id) return { trackId: null, positionMs: 0, playing: false, at: Date.now(), ad: false };
    const state = p.getPlayerState(); // 1 playing, 2 paused, 3 buffering, 0 ended, -1 unstarted, 5 cued
    const meta = navigator.mediaSession?.metadata;
    const durationMs = Math.round((p.getDuration() || 0) * 1000);
    const artists = splitArtists(meta?.artist || vd.author || '');
    return {
      trackId: vd.video_id,
      track: {
        key: `ytmusic:${vd.video_id}`,
        title: meta?.title || vd.title,
        artists: artists.length ? artists : [vd.author],
        album: meta?.album || undefined,
        durationMs,
        artwork: meta?.artwork?.at(-1)?.src,
        ids: { ytmusic: vd.video_id },
      },
      positionMs: Math.round((p.getCurrentTime() || 0) * 1000),
      playing: state === 1 || state === 3,
      at: Date.now(),
      ad: p.classList.contains('ad-showing') || p.classList.contains('ad-interrupting'),
    };
  }

  function sendReport() {
    const r = report();
    if (r) post({ type: 'report', report: r });
  }

  // ---- search via the internal "innertube" API used by the page itself
  type Json = Record<string, unknown>;
  const get = (o: unknown, path: (string | number)[]): unknown =>
    path.reduce<unknown>((acc, k) => (acc && typeof acc === 'object' ? (acc as Json)[k as string] : undefined), o);

  function findAll(o: unknown, key: string, out: Json[] = []): Json[] {
    if (Array.isArray(o)) for (const v of o) findAll(v, key, out);
    else if (o && typeof o === 'object') {
      for (const [k, v] of Object.entries(o)) {
        if (k === key) out.push(v as Json);
        else findAll(v, key, out);
      }
    }
    return out;
  }

  function parseDuration(s: string): number | undefined {
    if (!/^\d+(:\d{2}){1,2}$/.test(s)) return undefined;
    return s.split(':').reduce((acc, n) => acc * 60 + Number(n), 0) * 1000;
  }

  function parseItem(r: Json): YtCandidate | null {
    const id =
      (get(r, ['playlistItemData', 'videoId']) as string) ||
      (get(r, ['overlay', 'musicItemThumbnailOverlayRenderer', 'content', 'musicPlayButtonRenderer', 'playNavigationEndpoint', 'watchEndpoint', 'videoId']) as string);
    if (!id) return null;
    const cols = (r.flexColumns as Json[]) ?? [];
    const runs = (i: number) => (get(cols[i], ['musicResponsiveListItemFlexColumnRenderer', 'text', 'runs']) as Json[]) ?? [];
    const title = runs(0).map((x) => x.text).join('');
    const artists: string[] = [];
    let album: string | undefined;
    let durationMs: number | undefined;
    const meta = [...runs(1), ...runs(2)];
    for (const run of meta) {
      const text = String(run.text ?? '').trim();
      const pageType = get(run, ['navigationEndpoint', 'browseEndpoint', 'browseEndpointContextSupportedConfigs', 'browseEndpointContextMusicConfig', 'pageType']);
      if (pageType === 'MUSIC_PAGE_TYPE_ARTIST' || pageType === 'MUSIC_PAGE_TYPE_USER_CHANNEL') artists.push(text);
      else if (pageType === 'MUSIC_PAGE_TYPE_ALBUM') album = text;
      else durationMs ??= parseDuration(text);
    }
    // Songs without linked artists: first plain run is the artist.
    if (!artists.length) {
      const first = meta.find((x) => String(x.text ?? '').trim() && String(x.text) !== ' • ');
      if (first && !parseDuration(String(first.text))) artists.push(String(first.text).trim());
    }
    const thumbs = get(r, ['thumbnail', 'musicThumbnailRenderer', 'thumbnail', 'thumbnails']) as { url: string }[] | undefined;
    return { id, title, artists, album, durationMs, artwork: thumbs?.at(-1)?.url };
  }

  function innertube() {
    const ytcfg = (window as unknown as { ytcfg?: { get(k: string): unknown } }).ytcfg;
    if (!ytcfg) throw new Error('ytmusic-not-ready');
    return { key: ytcfg.get('INNERTUBE_API_KEY'), context: ytcfg.get('INNERTUBE_CONTEXT') };
  }

  /** Title/artist/duration of one video, for songs queued from YT Music's own menus. */
  async function lookup(videoId: string): Promise<YtCandidate> {
    const { key, context } = innertube();
    const res = await fetch(`/youtubei/v1/player?key=${key}&prettyPrint=false`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ context, videoId }),
    });
    const d = (await res.json()) as { videoDetails?: { title?: string; author?: string; lengthSeconds?: string; thumbnail?: { thumbnails?: { url: string }[] } } };
    const v = d.videoDetails ?? {};
    const author = (v.author ?? '').replace(/\s+-\s+Topic$/, '');
    return {
      id: videoId,
      title: v.title ?? videoId,
      artists: author ? splitArtists(author) : [],
      durationMs: v.lengthSeconds ? Number(v.lengthSeconds) * 1000 : undefined,
      artwork: v.thumbnail?.thumbnails?.at(-1)?.url,
    };
  }

  async function search(query: string): Promise<YtCandidate[]> {
    const { key, context } = innertube();
    const run = async (params?: string) => {
      const res = await fetch(`/youtubei/v1/search?key=${key}&prettyPrint=false`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ context, query, ...(params ? { params } : {}) }),
      });
      if (!res.ok) throw new Error(`ytmusic-search-${res.status}`);
      return findAll(await res.json(), 'musicResponsiveListItemRenderer')
        .map(parseItem)
        .filter((x): x is YtCandidate => !!x && !!x.title);
    };
    // "Songs" filter first (official audio, no music-video intros), then unfiltered.
    const songs = await run('EgWKAQIIAWoMEA4QChADEAQQCRAF').catch(() => []);
    const list = songs.length ? songs : await run();
    const seen = new Set<string>();
    return list.filter((c) => !seen.has(c.id) && seen.add(c.id)).slice(0, 15);
  }

  // ---- commands
  /** Waits until the player shows `id`; false after `ms`. */
  async function waitForVideo(id: string, ms: number): Promise<boolean> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (player()?.getVideoData?.()?.video_id === id) return true;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  }

  /**
   * Asks the YT Music app itself to play the song, as if the user clicked it,
   * so its player bar, "Up next" list and media session show the right song.
   */
  function appNavigate(id: string): boolean {
    const app = document.querySelector('ytmusic-app');
    if (!app) return false;
    app.dispatchEvent(
      new CustomEvent('yt-navigate', { bubbles: true, composed: true, detail: { endpoint: { watchEndpoint: { videoId: id } } } }),
    );
    return true;
  }

  async function load(id: string, positionMs: number, playing: boolean) {
    const p = player();
    if (!p) throw new Error('ytmusic-no-player');
    const started = Date.now();
    let ok = appNavigate(id) && (await waitForVideo(id, 3000));
    if (!ok) {
      // The app ignored the request: drive the player directly (the UI may then lag behind).
      p.loadVideoById({ videoId: id, startSeconds: positionMs / 1000 });
      ok = await waitForVideo(id, 4000);
    }
    if (!ok) {
      // Last resort: navigate (reloads the page).
      location.href = `/watch?v=${encodeURIComponent(id)}&t=${Math.floor(positionMs / 1000)}`;
      return;
    }
    const target = positionMs + (playing ? Date.now() - started : 0);
    const q = player()!;
    if (Math.abs(q.getCurrentTime() * 1000 - target) > 1000) q.seekTo(target / 1000, true);
    if (playing) q.playVideo();
    else q.pauseVideo();
  }

  // ---- while in a jam: route YT Music's own queue menu and next/prev buttons to the jam
  let jam = { inJam: false, queueLength: 0 };

  function closeMenus() {
    document.querySelectorAll('tp-yt-iron-dropdown').forEach((d) => (d as unknown as { close?: () => void }).close?.());
  }

  type Intercept = { kind: 'queue'; videoId: string; next: boolean } | { kind: 'next' } | { kind: 'prev' };

  function interceptFor(ev: Event): Intercept | null {
    if (!jam.inJam) return null;
    for (const node of ev.composedPath()) {
      const el = node as HTMLElement & { data?: Json };
      const tag = el.tagName?.toLowerCase();
      if (tag === 'ytmusic-menu-service-item-renderer' || tag === 'ytmusic-toggle-menu-service-item-renderer') {
        const ep = get(el.data, ['serviceEndpoint', 'queueAddEndpoint']) as Json | undefined;
        const videoId = get(ep, ['queueTarget', 'videoId']) as string | undefined;
        if (!videoId) return null; // albums/playlists: leave to YT Music
        return { kind: 'queue', videoId, next: ep?.queueInsertPosition === 'INSERT_AFTER_CURRENT_VIDEO' };
      }
      if (el.classList?.contains('next-button') && el.closest?.('ytmusic-player-bar')) {
        // Empty jam queue: let YT Music pick the next song (it then becomes the jam's song).
        return jam.queueLength > 0 ? { kind: 'next' } : null;
      }
      if (el.classList?.contains('previous-button') && el.closest?.('ytmusic-player-bar')) return { kind: 'prev' };
    }
    return null;
  }

  // Swallow the whole gesture so YT Music does not act on it as well.
  for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'touchstart', 'touchend', 'tap']) {
    document.addEventListener(type, (ev) => interceptFor(ev) && ev.stopImmediatePropagation(), true);
  }
  document.addEventListener(
    'click',
    (ev) => {
      const hit = interceptFor(ev);
      if (!hit) return;
      ev.preventDefault();
      ev.stopImmediatePropagation();
      if (hit.kind === 'queue') {
        closeMenus();
        void lookup(hit.videoId).then(
          (c) => post({ type: 'native', action: 'queueAdd', next: hit.next, candidate: c }),
          () => post({ type: 'native', action: 'queueAdd', next: hit.next, candidate: { id: hit.videoId, title: hit.videoId, artists: [] } }),
        );
      } else post({ type: 'native', action: hit.kind });
    },
    true,
  );

  window.addEventListener('message', (ev) => {
    if (ev.source !== window || (ev.data as BridgeRequest)?.source !== 'lt-content') return;
    const req = ev.data as BridgeRequest;
    if (req.cmd === 'jamState') {
      jam = { inJam: Boolean(req.inJam), queueLength: Number(req.queueLength) || 0 };
      return;
    }
    const reply = (result: unknown, error?: string) => post({ type: 'reply', id: req.id, result, error });
    void (async () => {
      try {
        const p = player();
        switch (req.cmd) {
          case 'load':
            await load(String(req.id_), Number(req.positionMs), Boolean(req.playing));
            break;
          case 'play':
            p?.playVideo();
            break;
          case 'pause':
            p?.pauseVideo();
            break;
          case 'seek':
            p?.seekTo(Number(req.positionMs) / 1000, true);
            break;
          case 'search':
            return reply(await search(String(req.query)));
        }
        setTimeout(sendReport, 300);
        reply(true);
      } catch (e) {
        reply(null, e instanceof Error ? e.message : String(e));
      }
    })();
  });

  // Periodic reports + instant ones on media events.
  setInterval(sendReport, 1000);
  document.addEventListener(
    'play',
    () => setTimeout(sendReport, 50),
    true,
  );
  for (const ev of ['pause', 'seeked', 'loadedmetadata']) document.addEventListener(ev, () => setTimeout(sendReport, 50), true);
  post({ type: 'ready' });
}
