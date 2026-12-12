/**
 * Runs in the page world of open.spotify.com (Chrome/Edge: MAIN-world content
 * script; Firefox: injected by spotify.content.ts) and drives the Spotify web
 * player like a user would: it reads the player bar and clicks its buttons.
 * That needs no developer app and works for free accounts too.
 *
 * Spotify has no public API for its web player, so this relies on the page's
 * markup (data-testid attributes) and may need updating when Spotify changes
 * it. Search and track details use the Web API with the page's own token.
 */
import type { YtCandidate, YtReport } from '@/lib/messages';

type BridgeRequest = { source: 'lt-content'; id: number; cmd: string; [k: string]: unknown };

interface SpTrack {
  id: string;
  name: string;
  duration_ms: number;
  artists: { name: string }[];
  album?: { name: string; images?: { url: string }[] };
  external_ids?: { isrc?: string };
}

const TRACK_ID = /track[:/]([A-Za-z0-9]{22})/;

/** Depth-first search for the first value under `key`. */
function findKey(o: unknown, key: string, depth = 0): unknown {
  if (!o || typeof o !== 'object' || depth > 8) return undefined;
  if (key in (o as Record<string, unknown>)) return (o as Record<string, unknown>)[key];
  for (const v of Object.values(o as Record<string, unknown>)) {
    const hit = findKey(v, key, depth + 1);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

/** Track id in a link, also when it is URL-encoded (?highlight=spotify%3Atrack%3A…). */
function trackIdIn(href: string): string | null {
  let s = href;
  try {
    s = decodeURIComponent(href);
  } catch {
    /* keep raw */
  }
  return s.match(TRACK_ID)?.[1] ?? null;
}

export function runSpotifyBridge(): void {
  const post = (data: Record<string, unknown>) => window.postMessage({ source: 'lt-bridge', ...data }, location.origin);
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const q = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector<T>(sel);

  // ---- hooks, installed as early as possible
  // The page's own access token (it sends it with its API calls).
  let token: string | null = null;
  const grab = (value: string | null | undefined) => {
    if (value && /^Bearer\s+\S/i.test(value)) token = value.replace(/^Bearer\s+/i, '');
  };
  const origFetch = window.fetch.bind(window);
  window.fetch = function (input: RequestInfo | URL, init?: RequestInit) {
    let url = '';
    try {
      url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const h = init?.headers ?? (input instanceof Request ? input.headers : undefined);
      if (h instanceof Headers) grab(h.get('authorization'));
      else if (Array.isArray(h)) grab(h.find(([k]) => k.toLowerCase() === 'authorization')?.[1]);
      else if (h) grab((h as Record<string, string>).authorization ?? (h as Record<string, string>).Authorization);
    } catch {
      /* never break the page */
    }
    const res = origFetch(input, init);
    // The web player gets its token from /api/token (older: /get_access_token).
    if (/open\.spotify\.com\/(api\/token|get_access_token)|^\/(api\/token|get_access_token)/.test(url)) {
      res.then((r) => r.clone().json()).then(
        (j: { accessToken?: string }) => j?.accessToken && (token = j.accessToken),
        () => {},
      );
    }
    return res;
  };

  // The player's realtime connection ("dealer") carries the token in its URL
  // and pushes the player state (current track, position, paused).
  let dealer: { trackId: string | null; at: number } = { trackId: null, at: 0 };
  const OrigWS = window.WebSocket;
  const onDealerMessage = (data: unknown) => {
    if (typeof data !== 'string' || !data.includes('player_state')) return;
    try {
      const ps = findKey(JSON.parse(data), 'player_state') as { track?: { uri?: string } } | undefined;
      const m = ps?.track?.uri?.match(/^spotify:track:([A-Za-z0-9]{22})$/);
      if (m) dealer = { trackId: m[1]!, at: Date.now() };
    } catch {
      /* not JSON */
    }
  };
  window.WebSocket = new Proxy(OrigWS, {
    construct(target, args: [string | URL, (string | string[])?]) {
      const ws = new target(...args);
      try {
        const u = new URL(String(args[0]));
        if (/dealer/.test(u.hostname)) {
          const t = u.searchParams.get('access_token');
          if (t) token = t;
          ws.addEventListener('message', (e) => onDealerMessage(e.data));
        }
      } catch {
        /* ignore */
      }
      return ws;
    },
  });
  const origSetHeader = XMLHttpRequest.prototype.setRequestHeader;
  XMLHttpRequest.prototype.setRequestHeader = function (name: string, value: string) {
    if (name.toLowerCase() === 'authorization') grab(value);
    return origSetHeader.call(this, name, value);
  };

  // The media element that plays (for exact position and play state).
  let media: HTMLMediaElement | null = null;
  const origPlay = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    media = this;
    return origPlay.call(this);
  };
  for (const ev of ['play', 'pause', 'seeked', 'loadedmetadata']) {
    document.addEventListener(ev, (e) => {
      if (e.target instanceof HTMLMediaElement) media = e.target;
      setTimeout(sendReport, 50);
    }, true);
  }

  // Spotify's media session handlers: a language-independent way to seek.
  const handlers: Partial<Record<MediaSessionAction, MediaSessionActionHandler | null>> = {};
  try {
    const ms = navigator.mediaSession;
    const orig = ms.setActionHandler.bind(ms);
    ms.setActionHandler = (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
      handlers[action] = handler;
      orig(action, handler);
    };
  } catch {
    /* no media session */
  }

  // ---- Web API with the page's token
  // Used sparingly: once per new song (details) and for searches. Playback
  // state and timing always come from the page itself.
  let apiPausedUntil = 0;
  async function api<T>(path: string): Promise<T> {
    if (!token) throw new Error('spotify-web-no-token');
    if (Date.now() < apiPausedUntil) throw new Error('spotify-rate-limited');
    const res = await origFetch(`https://api.spotify.com/v1${path}`, { headers: { Authorization: `Bearer ${token}` } });
    if (res.status === 401) token = null;
    if (res.status === 429) {
      // Too many requests: back off as long as Spotify asks (at least 30 s).
      const wait = Number(res.headers.get('retry-after')) || 30;
      apiPausedUntil = Date.now() + Math.max(30, wait) * 1000;
    }
    if (!res.ok) throw new Error(`spotify-${res.status}`);
    return (await res.json()) as T;
  }

  /** Songs the jam told us to play: the jam already knows them, no details needed. */
  const jamLoaded = new Set<string>();

  /** Details (ISRC, exact duration) per song: one request per song, never retried in a loop. */
  const details = new Map<string, SpTrack | 'pending' | { failedAt: number }>();
  function trackDetails(id: string): SpTrack | null {
    if (jamLoaded.has(id)) return null;
    const d = details.get(id);
    const retry = d && typeof d === 'object' && 'failedAt' in d && Date.now() - d.failedAt > 120_000;
    if ((!d || retry) && token && Date.now() >= apiPausedUntil) {
      details.set(id, 'pending');
      api<SpTrack>(`/tracks/${id}`).then(
        (t) => details.set(id, t),
        () => details.set(id, { failedAt: Date.now() }),
      );
    }
    return d && typeof d === 'object' && 'id' in d ? d : null;
  }

  /** When the player bar doesn't link the track: ask the API, once per title. */
  let playingLookup: { title: string; id: string | null; at: number } = { title: '', id: null, at: 0 };
  function idFromApi(title: string): string | null {
    // Last resort only (no link in the player bar, nothing from the realtime connection): once per song, retried at most every 30 s.
    if (playingLookup.title === title && (playingLookup.id || Date.now() - playingLookup.at < 30_000)) return playingLookup.id;
    playingLookup = { title, id: null, at: Date.now() };
    if (token && Date.now() >= apiPausedUntil) {
      api<{ item?: { id: string; name: string } }>('/me/player/currently-playing').then(
        (r) => {
          if (r.item?.name === title || playingLookup.title === title) playingLookup.id = r.item?.id ?? null;
        },
        () => {},
      );
    }
    return null;
  }

  // ---- reading the player bar
  const widget = () => q('[data-testid="now-playing-widget"]') ?? q('footer') ?? document.body;

  function parseTime(s: string | null | undefined): number | undefined {
    const parts = (s ?? '').trim().split(':').map(Number);
    if (!parts.length || parts.some(Number.isNaN)) return undefined;
    return parts.reduce((acc, n) => acc * 60 + n, 0) * 1000;
  }

  let idSource = '';
  function nowTrackId(): string | null {
    // 1. A link to the track in the player bar.
    for (const root of [q('[data-testid="now-playing-widget"]'), q('[data-testid="now-playing-bar"]'), q('footer')]) {
      if (!root) continue;
      for (const a of root.querySelectorAll('a[href]')) {
        const id = trackIdIn(a.getAttribute('href') ?? '');
        if (id) return (idSource = 'dom'), id;
      }
    }
    // 2. The player state pushed over the realtime connection.
    if (dealer.trackId) return (idSource = 'dealer'), dealer.trackId;
    // 3. Ask the Web API what is playing.
    const title = nowTitle();
    const id = title ? idFromApi(title) : null;
    idSource = id ? 'api' : 'none';
    return id;
  }

  function nowTitle(): string {
    const w = widget();
    return (
      q('[data-testid="context-item-info-title"]', w)?.textContent?.trim() ||
      navigator.mediaSession?.metadata?.title ||
      ''
    );
  }

  function isAd(): boolean {
    const w = q('[data-testid="now-playing-widget"]');
    if (w && [...w.querySelectorAll('a[href]')].some((a) => /^\/ad\b|adclick|\/ads?\//.test(a.getAttribute('href') ?? ''))) return true;
    return /^(advertisement|advertentie|spotify)$/i.test(navigator.mediaSession?.metadata?.title ?? '');
  }

  function durationMs(): number {
    const range = q<HTMLInputElement>('[data-testid="playback-progressbar"] input[type="range"]');
    const fromRange = range ? Number(range.max) : NaN;
    if (fromRange > 1000) return fromRange;
    return parseTime(q('[data-testid="playback-duration"]')?.textContent) ?? 0;
  }

  /** Position shown in the player bar, in whole seconds. */
  const shownMs = () => parseTime(q('[data-testid="playback-position"]')?.textContent);

  /**
   * The media element, but only when it agrees with what the player bar shows
   * (it may be another element, e.g. a preloaded next song).
   */
  function mediaOk(dur: number) {
    if (!media || !Number.isFinite(media.duration) || media.duration <= 0 || Math.abs(media.duration * 1000 - dur) > 2500) return false;
    const shown = shownMs();
    return shown != null && Math.abs(media.currentTime * 1000 - (shown + 500)) < 1500;
  }

  // The player bar shows whole seconds (and its range input rounds to 5 s
  // steps). Sampling it often and noting the moment the second ticks over
  // gives the real position to ~0.2 s: `anchor` is a known position at a
  // known time.
  let anchor: { pos: number; at: number; running: boolean } | null = null;
  let lastShown: number | undefined;
  const estimate = () => (anchor ? anchor.pos + (anchor.running ? Date.now() - anchor.at : 0) : undefined);

  function trackClock(playing: boolean) {
    const shown = shownMs();
    const now = Date.now();
    if (shown == null) {
      anchor = null;
      lastShown = undefined;
      return;
    }
    const est = estimate();
    const ticked = lastShown != null && shown === lastShown + 1000;
    lastShown = shown;
    if (ticked && playing) anchor = { pos: shown, at: now, running: true }; // just ticked over: exact
    else if (est != null && est >= shown - 200 && est < shown + 1200) anchor = { pos: est, at: now, running: playing }; // still consistent
    else anchor = { pos: shown + (playing ? 500 : 0), at: now, running: playing }; // jumped (seek, new song): middle of the second
  }

  function positionMs(dur: number): number {
    if (mediaOk(dur)) return Math.round(media!.currentTime * 1000);
    const est = estimate();
    if (est != null) return Math.round(est);
    const range = q<HTMLInputElement>('[data-testid="playback-progressbar"] input[type="range"]');
    return range && Number(range.max) > 1000 ? Number(range.value) : 0;
  }

  const playButton = () => q<HTMLButtonElement>('[data-testid="control-button-playpause"]');

  function isPlaying(dur: number): boolean {
    if (mediaOk(dur)) return !media!.paused;
    if (navigator.mediaSession?.playbackState === 'playing') return true;
    if (navigator.mediaSession?.playbackState === 'paused') return false;
    // The button offers "Pause" while playing (Pause, Pauzeren, Pausa, Pausieren…).
    return /paus/i.test(playButton()?.getAttribute('aria-label') ?? '');
  }

  function report(): YtReport | null {
    if (!playButton()) return null; // player bar not there (yet)
    const dur = durationMs();
    const playing = isPlaying(dur);
    const id = nowTrackId();
    if (!id) return { trackId: null, positionMs: 0, playing, at: Date.now(), ad: playing && isAd() };
    const w = widget();
    const d = trackDetails(id);
    const artistLinks = [...w.querySelectorAll('[data-testid="context-item-info-subtitles"] a, [data-testid="context-item-info-artist"]')]
      .map((a) => a.textContent?.trim() ?? '')
      .filter(Boolean);
    const artists = d?.artists.map((a) => a.name) ?? (artistLinks.length ? [...new Set(artistLinks)] : [navigator.mediaSession?.metadata?.artist ?? '']);
    return {
      trackId: id,
      track: {
        key: `spotify:${id}`,
        title: d?.name ?? nowTitle(),
        artists,
        album: d?.album?.name ?? (navigator.mediaSession?.metadata?.album || undefined),
        durationMs: d?.duration_ms ?? dur,
        isrc: d?.external_ids?.isrc,
        artwork: d?.album?.images?.at(-2)?.url ?? q<HTMLImageElement>('img', w)?.src ?? navigator.mediaSession?.metadata?.artwork?.at(-1)?.src,
        ids: { spotify: id },
      },
      positionMs: positionMs(dur),
      playing,
      at: Date.now(),
      ad: false,
    };
  }

  let lastDiag = '';
  function sendReport() {
    const r = report();
    if (r) post({ type: 'report', report: r });
    // Diagnostics for bug reports (F12 → Console), only when something changes.
    const diag = JSON.stringify({
      playerBar: !!playButton(),
      track: r?.trackId ?? null,
      via: idSource,
      title: nowTitle(),
      playing: r?.playing,
      token: !!token,
      media: !!media,
      links: [...(q('[data-testid="now-playing-widget"]') ?? q('footer') ?? document.createElement('i')).querySelectorAll('a[href]')]
        .map((a) => a.getAttribute('href'))
        .slice(0, 4),
    });
    if (diag !== lastDiag) {
      lastDiag = diag;
      console.info('[Listen Together] Spotify', diag);
    }
  }

  // ---- controlling the player
  async function setPlaying(on: boolean) {
    if (isPlaying(durationMs()) === on) return;
    playButton()?.click();
    for (let i = 0; i < 15 && isPlaying(durationMs()) !== on; i++) await sleep(100);
  }

  async function seek(ms: number) {
    const near = () => Math.abs(positionMs(durationMs()) - ms) < 2500;
    const seekto = handlers.seekto;
    if (seekto) {
      seekto({ action: 'seekto', seekTime: ms / 1000 });
      await sleep(400);
      if (near()) return;
    }
    // The progress bar's (visually hidden) range input.
    const range = q<HTMLInputElement>('[data-testid="playback-progressbar"] input[type="range"]');
    if (range) {
      // Its step (5 s) would round the value: lift it for the moment.
      const step = range.getAttribute('step');
      range.setAttribute('step', 'any');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(range, String(Math.round(ms)));
      range.dispatchEvent(new Event('input', { bubbles: true }));
      range.dispatchEvent(new Event('change', { bubbles: true }));
      if (step != null) range.setAttribute('step', step);
      await sleep(400);
      if (near()) return;
    }
    // Last resort: click the bar at the right spot.
    const bar = q('[data-testid="progress-bar"]') ?? q('[data-testid="playback-progressbar"]');
    const dur = durationMs();
    if (bar && dur) {
      const r = bar.getBoundingClientRect();
      const x = r.left + (Math.min(ms, dur) / dur) * r.width;
      const y = r.top + r.height / 2;
      const opts = { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, pointerId: 1, isPrimary: true };
      bar.dispatchEvent(new PointerEvent('pointerdown', opts));
      bar.dispatchEvent(new MouseEvent('mousedown', opts));
      bar.dispatchEvent(new PointerEvent('pointerup', opts));
      bar.dispatchEvent(new MouseEvent('mouseup', opts));
      bar.dispatchEvent(new MouseEvent('click', opts));
    }
  }

  /** The big green play button of the page in the main view. */
  const pagePlayButton = () =>
    q<HTMLButtonElement>('[data-testid="action-bar-row"] [data-testid="play-button"]') ??
    q<HTMLButtonElement>('main [data-testid="play-button"]');

  /** Navigates the single-page app without reloading it. */
  function spaNavigate(path: string) {
    history.pushState({}, '', path);
    window.dispatchEvent(new PopStateEvent('popstate', { state: {} }));
  }

  async function waitFor(cond: () => boolean, ms: number): Promise<boolean> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (cond()) return true;
      await sleep(100);
    }
    return cond();
  }

  async function load(id: string, startMs: number, playing: boolean) {
    const started = Date.now();
    jamLoaded.add(id);
    if (nowTrackId() !== id) {
      const before = pagePlayButton();
      spaNavigate(`/track/${id}`);
      // Wait for the track page (a new play button), then press play.
      await waitFor(() => location.pathname === `/track/${id}` && !!pagePlayButton() && pagePlayButton() !== before, 6000);
      await sleep(300);
      for (let attempt = 0; attempt < 2 && nowTrackId() !== id; attempt++) {
        pagePlayButton()?.click();
        await waitFor(() => nowTrackId() === id, 5000);
      }
      if (nowTrackId() !== id) throw new Error('spotify-web-load-failed');
    }
    const target = startMs + (playing ? Date.now() - started : 0);
    if (Math.abs(positionMs(durationMs()) - target) > 2000) await seek(target);
    await setPlaying(playing);
  }

  async function search(query: string): Promise<YtCandidate[]> {
    const r = await api<{ tracks: { items: SpTrack[] } }>(`/search?type=track&limit=10&q=${encodeURIComponent(query)}`);
    return r.tracks.items.map((t) => ({
      id: t.id,
      title: t.name,
      artists: t.artists.map((a) => a.name),
      album: t.album?.name,
      durationMs: t.duration_ms,
      artwork: t.album?.images?.at(-2)?.url ?? t.album?.images?.[0]?.url,
      isrc: t.external_ids?.isrc,
    }));
  }

  // ---- requests from the content script
  window.addEventListener('message', (ev) => {
    if (ev.source !== window || (ev.data as BridgeRequest)?.source !== 'lt-content') return;
    const req = ev.data as BridgeRequest;
    if (!req.id) return; // fire-and-forget messages are not for us
    const reply = (result: unknown, error?: string) => post({ type: 'reply', id: req.id, result, error });
    void (async () => {
      try {
        switch (req.cmd) {
          case 'load':
            await load(String(req.id_), Number(req.positionMs), Boolean(req.playing));
            break;
          case 'play':
            await setPlaying(true);
            break;
          case 'pause':
            await setPlaying(false);
            break;
          case 'seek':
            await seek(Number(req.positionMs));
            break;
          case 'search':
            return reply(await search(String(req.query)));
        }
        setTimeout(sendReport, 200);
        reply(true);
      } catch (e) {
        reply(null, e instanceof Error ? e.message : String(e));
      }
    })();
  });

  setInterval(() => playButton() && trackClock(isPlaying(durationMs())), 150);
  setInterval(sendReport, 1000);
}
