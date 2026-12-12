/**
 * A player that lives in a browser tab (music.youtube.com, open.spotify.com):
 * engine-side proxy for the content script there. The real work happens in
 * the page (see lib/ytmusic-page.ts and lib/spotify-page.ts).
 */
import { bestMatch, searchQuery, type Platform, type PlayerAdapter, type PlayerStatus, type Track } from '@lt/core';
import type { BgCall } from '../engine-host';
import type { TabRequest, Without, YtCandidate, YtReport } from '../messages';

const STALE_MS = 5000;
const LOAD_LATENCY_MS = 400;

function toTrack(platform: Platform, c: YtCandidate): Track {
  return {
    key: `${platform}:${c.id}`,
    title: c.title,
    artists: c.artists,
    album: c.album,
    durationMs: c.durationMs ?? 0,
    artwork: c.artwork,
    isrc: c.isrc,
    ids: { [platform]: c.id },
  };
}

export class TabAdapter implements PlayerAdapter {
  /** The one YT Music tab the jam plays in. Other tabs are left alone. */
  private tabId: number | null = null;
  private lastSeen = 0;
  private boundPlaying = false;
  /** Last known playing state per tab, to spot the user starting music in another tab. */
  private tabPlaying = new Map<number, boolean>();
  private ad = false;
  private watchdog?: ReturnType<typeof setInterval>;
  private lastStatus: PlayerStatus = 'no-player';

  constructor(
    readonly platform: Platform,
    /** TabRequest type the content script of this site listens to. */
    private kind: 'yt' | 'sp',
    private bg: BgCall,
    private onStatus: () => void,
    /** Used for search/resolve when the page can't (e.g. no token captured yet). */
    private fallback: () => PlayerAdapter | null = () => null,
  ) {}

  start(): void {
    clearInterval(this.watchdog);
    this.watchdog = setInterval(() => this.checkStatus(), 1000);
  }

  stop(): void {
    clearInterval(this.watchdog);
  }

  private checkStatus() {
    const s = this.status();
    if (s !== this.lastStatus) {
      this.lastStatus = s;
      this.onStatus();
    }
  }

  /**
   * Called with every report from a YT Music tab. Returns true if the report
   * should reach the engine. The jam sticks to one tab; another tab only takes
   * over when the jam's tab is gone, or when the user starts music in it while
   * the jam's tab is paused.
   */
  accept(report: YtReport, tabId?: number): boolean {
    if (tabId == null) return false;
    const now = Date.now();
    const wasPlaying = this.tabPlaying.get(tabId);
    this.tabPlaying.set(tabId, report.playing);
    if (tabId !== this.tabId) {
      const alive = this.tabId != null && now - this.lastSeen <= STALE_MS;
      const startedHere = wasPlaying === false && report.playing && !report.ad && !this.boundPlaying;
      if (alive && !startedHere) return false;
      this.tabId = tabId;
      this.lastStatus = 'no-player'; // force a view update: the jam's tab changed
    }
    this.lastSeen = now;
    this.ad = report.ad;
    this.boundPlaying = report.playing;
    this.checkStatus();
    return !report.ad;
  }

  /** The user picked this tab for the jam. Returns the previous jam tab, if any. */
  claim(tabId: number): number | null {
    const old = this.tabId;
    this.tabId = tabId;
    this.lastSeen = Date.now();
    this.boundPlaying = false;
    this.lastStatus = 'no-player';
    this.checkStatus();
    return old != null && old !== tabId ? old : null;
  }

  /** The tab the jam plays in, or null if there is none right now. */
  get playerTab(): number | null {
    return this.status() === 'no-player' ? null : this.tabId;
  }

  status(): PlayerStatus {
    if (!this.tabId || Date.now() - this.lastSeen > STALE_MS) return 'no-player';
    return this.ad ? 'busy' : 'ready';
  }

  private async cmd<T = unknown>(msg: Without<TabRequest, 'to' | 'type'>): Promise<T> {
    if (this.tabId == null) throw new Error(`${this.platform}-no-tab`);
    const res = await this.bg<T | { error: string }>({ to: 'bg', type: 'toTab', tabId: this.tabId, msg: { to: 'tab', type: this.kind, ...msg } as TabRequest });
    if (res && typeof res === 'object' && 'error' in res) throw new Error(res.error);
    return res as T;
  }

  async load(id: string, positionMs: number, playing: boolean): Promise<void> {
    await this.cmd({ cmd: 'load', id, positionMs: positionMs + (playing ? LOAD_LATENCY_MS : 0), playing });
  }

  async play(): Promise<void> {
    await this.cmd({ cmd: 'play' });
  }

  async pause(): Promise<void> {
    await this.cmd({ cmd: 'pause' });
  }

  async seek(positionMs: number): Promise<void> {
    await this.cmd({ cmd: 'seek', positionMs });
  }

  async search(query: string): Promise<Track[]> {
    try {
      return await this.searchHere(query);
    } catch (e) {
      const f = this.fallback();
      if (f) return f.search(query);
      throw e;
    }
  }

  private async searchHere(query: string): Promise<Track[]> {
    const res = await this.cmd<YtCandidate[]>({ cmd: 'search', query });
    return (res ?? []).map((c) => toTrack(this.platform, c));
  }

  async resolve(track: Track): Promise<string | null> {
    try {
      return await this.resolveHere(track);
    } catch (e) {
      const f = this.fallback();
      if (f) return f.resolve(track);
      throw e;
    }
  }

  private async resolveHere(track: Track): Promise<string | null> {
    const cands = await this.cmd<YtCandidate[]>({ cmd: 'search', query: `${track.title} ${track.artists[0] ?? ''}` });
    let hit = bestMatch(track, cands ?? []);
    if (!hit) hit = bestMatch(track, (await this.cmd<YtCandidate[]>({ cmd: 'search', query: searchQuery(track) })) ?? []);
    return hit?.id ?? null;
  }
}

export class YtMusicAdapter extends TabAdapter {
  constructor(bg: BgCall, onStatus: () => void) {
    super('ytmusic', 'yt', bg, onStatus);
  }
}

/** The Spotify web player (open.spotify.com), driven from inside the page: no developer app, works without Premium. */
export class SpotifyWebAdapter extends TabAdapter {
  constructor(bg: BgCall, onStatus: () => void, fallback: () => PlayerAdapter | null) {
    super('spotify', 'sp', bg, onStatus, fallback);
  }
}
