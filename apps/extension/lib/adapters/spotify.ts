/**
 * Spotify via the Web API: controls whatever Spotify device the user has
 * active (desktop app, phone, web player). Controlling it requires Spotify
 * Premium; without it we can still watch what plays (read-only).
 */
import { bestMatch, searchQuery, type Candidate, type PlayerAdapter, type PlayerReport, type PlayerStatus, type Track } from '@lt/core';
import type { BgCall } from '../engine-host';
import type { SpotifyInfo } from '../spotify-auth';

/** Spotify takes a moment to start playback; start that much further in. */
const LOAD_LATENCY_MS = 600;
const SEEK_LATENCY_MS = 250;
// Only used for Spotify on another device (no Spotify tab): the API is the only way to see it there.
const POLL_MS = 3000;
const QUEUE_POLL_MS = 10_000;

interface SpTrack {
  id: string;
  name: string;
  duration_ms: number;
  artists: { name: string }[];
  album?: { name: string; images?: { url: string }[] };
  external_ids?: { isrc?: string };
  type?: string;
}

function toTrack(t: SpTrack): Track {
  return {
    key: `spotify:${t.id}`,
    title: t.name,
    artists: t.artists.map((a) => a.name),
    album: t.album?.name,
    durationMs: t.duration_ms,
    isrc: t.external_ids?.isrc,
    artwork: t.album?.images?.at(-2)?.url ?? t.album?.images?.[0]?.url,
    ids: { spotify: t.id },
  };
}

export class SpotifyAdapter implements PlayerAdapter {
  readonly platform = 'spotify' as const;
  private _status: PlayerStatus = 'needs-login';
  private timer?: ReturnType<typeof setInterval>;
  private deviceId: string | null = null;
  private stopped = false;
  private queueTimer?: ReturnType<typeof setInterval>;
  /** Ids in the user's own Spotify queue at the last poll (null = no baseline yet). */
  private queueIds: string[] | null = null;
  /** null = unknown yet. Learned from the account, or from a PREMIUM_REQUIRED answer. */
  private premium: boolean | null = null;

  constructor(
    private bg: BgCall,
    private onReport: (r: PlayerReport) => void,
    private onStatus: () => void,
    /** The user added a song to their own Spotify queue (in any Spotify app). */
    private onUserQueued: (track: Track) => void = () => {},
    /** Only poll while this adapter is the player in use (not when a Spotify tab is). */
    private inUse: () => boolean = () => true,
  ) {}

  readOnly(): boolean {
    return this.premium === false;
  }

  /** The account may have changed (new login): forget what we knew. */
  async refreshAccount(): Promise<void> {
    const info = await this.bg<SpotifyInfo>({ to: 'bg', type: 'spotifyInfo' });
    const premium = info?.account ? info.account.premium : null;
    if (premium !== this.premium) {
      this.premium = premium;
      this.onStatus();
    }
  }

  start(): void {
    this.stopped = false;
    void this.refreshAccount();
    void this.poll();
    this.timer = setInterval(() => void this.poll(), POLL_MS);
    this.queueTimer = setInterval(() => void this.pollQueue(), QUEUE_POLL_MS);
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
    clearInterval(this.queueTimer);
    this.queueIds = null;
  }

  /**
   * Spotify's API cannot tell songs a user queued apart from what the
   * playlist/autoplay will play next. Heuristic: a user adds one or a few
   * songs at a time and the queue grows by that much; refills come in bulk.
   */
  private async pollQueue() {
    // Without Premium the jam follows the host's own Spotify queue anyway.
    if (this.stopped || this._status !== 'ready' || this.readOnly() || !this.inUse()) return;
    try {
      const { data } = await this.api<{ queue: SpTrack[] }>('GET', '/me/player/queue');
      const items = (data?.queue ?? []).filter((t) => t?.id && t.type !== 'episode');
      const ids = items.map((t) => t.id);
      if (this.queueIds) {
        const prev = new Set(this.queueIds);
        const added = items.filter((t) => !prev.has(t.id));
        const grew = ids.length - this.queueIds.length;
        if (added.length >= 1 && added.length <= 3 && grew >= 1 && grew <= 3) {
          for (const t of added) this.onUserQueued(toTrack(t));
        }
      }
      this.queueIds = ids;
    } catch {
      /* ignore */
    }
  }

  status(): PlayerStatus {
    return this._status;
  }

  private setStatus(s: PlayerStatus) {
    if (s !== this._status) {
      this._status = s;
      this.onStatus();
    }
  }

  private async api<T = unknown>(method: string, path: string, body?: unknown): Promise<{ status: number; data: T | null }> {
    const token = await this.bg<string | null>({ to: 'bg', type: 'spotifyToken' });
    if (!token) {
      this.setStatus('needs-login');
      throw new Error('spotify-not-connected');
    }
    const res = await fetch(`https://api.spotify.com/v1${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 401) this.setStatus('needs-login');
    if (res.status === 403) {
      const j = await res.json().catch(() => null);
      if (j?.error?.reason === 'PREMIUM_REQUIRED') {
        if (this.premium !== false) {
          this.premium = false;
          this.onStatus();
        }
        throw new Error('spotify-premium-required');
      }
      throw new Error('spotify-forbidden');
    }
    const text = await res.text();
    const data = text ? (JSON.parse(text) as T) : null;
    if (!res.ok) throw new Error((data as { error?: { message?: string } })?.error?.message ?? `spotify-${res.status}`);
    return { status: res.status, data };
  }

  private async poll() {
    if (this.stopped || !this.inUse()) return;
    try {
      const { status, data } = await this.api<{
        device?: { id: string };
        is_playing: boolean;
        progress_ms: number | null;
        item: SpTrack | null;
      }>('GET', '/me/player?additional_types=track');
      if (status === 204 || !data) {
        // Nothing active: is there any device we could start on?
        const devs = await this.api<{ devices: { id: string; is_active: boolean }[] }>('GET', '/me/player/devices');
        this.deviceId = devs.data?.devices[0]?.id ?? null;
        this.setStatus(this.deviceId ? 'ready' : 'no-player');
        this.onReport({ trackId: null, positionMs: 0, playing: false, at: Date.now() });
        return;
      }
      this.deviceId = data.device?.id ?? this.deviceId;
      this.setStatus('ready');
      const item = data.item && data.item.type !== 'episode' ? data.item : null;
      this.onReport({
        trackId: item?.id ?? null,
        track: item ? toTrack(item) : undefined,
        positionMs: data.progress_ms ?? 0,
        playing: data.is_playing,
        at: Date.now(),
      });
    } catch {
      if (this._status === 'ready') this.setStatus('error');
    }
  }

  private q() {
    return this.deviceId ? `?device_id=${encodeURIComponent(this.deviceId)}` : '';
  }

  async load(id: string, positionMs: number, playing: boolean): Promise<void> {
    const startAt = Math.max(0, Math.round(positionMs + (playing ? LOAD_LATENCY_MS : 0)));
    if (this.queueIds?.[0] === id) {
      // It is next in the user's own Spotify queue: skip to it, so it isn't played twice.
      await this.api('POST', `/me/player/next${this.q()}`);
      if (startAt > 2000) await this.seek(positionMs);
    } else {
      await this.api('PUT', `/me/player/play${this.q()}`, { uris: [`spotify:track:${id}`], position_ms: startAt });
    }
    this.queueIds = null; // our own change: take a fresh baseline
    if (!playing) await this.api('PUT', `/me/player/pause${this.q()}`);
    setTimeout(() => void this.poll(), 700);
  }

  async play(): Promise<void> {
    await this.api('PUT', `/me/player/play${this.q()}`);
    setTimeout(() => void this.poll(), 500);
  }

  async pause(): Promise<void> {
    await this.api('PUT', `/me/player/pause${this.q()}`);
    setTimeout(() => void this.poll(), 500);
  }

  async seek(positionMs: number): Promise<void> {
    const sep = this.deviceId ? '&' : '?';
    await this.api('PUT', `/me/player/seek${this.q()}${sep}position_ms=${Math.round(positionMs + SEEK_LATENCY_MS)}`);
    setTimeout(() => void this.poll(), 500);
  }

  private async searchRaw(q: string, limit = 10): Promise<SpTrack[]> {
    const { data } = await this.api<{ tracks: { items: SpTrack[] } }>(
      'GET',
      `/search?type=track&limit=${limit}&q=${encodeURIComponent(q)}`,
    );
    return data?.tracks.items ?? [];
  }

  async search(query: string): Promise<Track[]> {
    return (await this.searchRaw(query)).map(toTrack);
  }

  async resolve(track: Track): Promise<string | null> {
    const cand = (items: SpTrack[]): Candidate[] =>
      items.map((t) => ({ id: t.id, title: t.name, artists: t.artists.map((a) => a.name), durationMs: t.duration_ms, isrc: t.external_ids?.isrc }));
    if (track.isrc) {
      const hit = bestMatch(track, cand(await this.searchRaw(`isrc:${track.isrc}`, 5)));
      if (hit) return hit.id;
    }
    const artist = track.artists[0] ? ` artist:${track.artists[0]}` : '';
    const strict = bestMatch(track, cand(await this.searchRaw(`track:${track.title}${artist}`, 10)));
    if (strict) return strict.id;
    return bestMatch(track, cand(await this.searchRaw(searchQuery(track), 10)))?.id ?? null;
  }
}
