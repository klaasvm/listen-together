/**
 * JamEngine: runs one jam (as host or guest) and keeps the local player in
 * sync with the jam state. Platform-agnostic: talks to the music service
 * through a PlayerAdapter.
 *
 * Model: the host owns the JamState. Every client's player *follows* the
 * state. When the local user does something on their own player (pause,
 * seek, pick another song) and it was not caused by us, that becomes an
 * action, if the user is allowed to do it. Otherwise the player snaps back.
 */
import { ClockSync } from './clock';
import { deriveRoomKeys, linkFor, newSecret, randomId } from './link';
import { PeerLink, Room } from './peer';
import { addMember, advance, applyAction, can, createJam, memberOf, PERMISSION_PRESETS, positionAt, removeMember } from './state';
import type { Action, JamState, Platform, Role, Track, WireMessage } from './types';
import { PROTOCOL_VERSION } from './types';

export interface PlayerReport {
  /** Id of what is loaded in the player, on the adapter's platform. */
  trackId: string | null;
  /** Metadata of what is loaded (used when the user picks a song themselves). */
  track?: Track;
  positionMs: number;
  playing: boolean;
  /** Local time of the measurement. */
  at: number;
}

/** busy: e.g. an ad is playing, leave the player alone. */
export type PlayerStatus = 'ready' | 'busy' | 'no-player' | 'needs-login' | 'error';

export interface PlayerAdapter {
  readonly platform: Platform;
  status(): PlayerStatus;
  load(id: string, positionMs: number, playing: boolean): Promise<void>;
  play(): Promise<void>;
  pause(): Promise<void>;
  seek(positionMs: number): Promise<void>;
  /** Find this track on the adapter's platform. */
  resolve(track: Track): Promise<string | null>;
  search(query: string): Promise<Track[]>;
  /**
   * True when the player can only be watched, not controlled (e.g. Spotify
   * without Premium). The engine then never sends it commands.
   */
  readOnly?(): boolean;
}

export type Phase = 'idle' | 'starting' | 'connecting' | 'connected' | 'reconnecting' | 'ended';
export type EndReason = 'left' | 'ended' | 'kicked' | 'error';

export interface EngineView {
  phase: Phase;
  role: 'host' | 'guest' | null;
  myId: string;
  link: string | null;
  state: JamState | null;
  relays: number;
  /** hostNow = Date.now() + clockOffset */
  clockOffset: number;
  rtt: number;
  endReason?: EndReason;
  error?: string;
  player: { platform: Platform; status: PlayerStatus; notFound: boolean; readOnly: boolean };
  /** Recent connection diagnostics, newest last. */
  log: string[];
}

export interface EngineOptions {
  profile: () => { name: string; platform: Platform };
  adapter: () => PlayerAdapter | null;
  onChange: (view: EngineView) => void;
  relays?: string[];
  iceServers?: RTCIceServer[];
}

/** Commands we send to the player are ignored as "user actions" for this long. */
const GRACE_MS = 3500;
const SEEK_TOLERANCE_MS = 1500;
const USER_SEEK_THRESHOLD_MS = 4000;
const NEAR_END_MS = 6000;
const AUTOPLAY_WAIT_MS = 5000;
const RECONNECT_GIVE_UP_MS = 120_000;
/** A song the platform's designated resolver hasn't matched after this long: others step in. */
const RESOLVE_FALLBACK_MS = 5000;
/** After a successful lookup, wait this long for the jam state to carry it before trying again. */
const RESOLVE_SETTLE_MS = 10_000;
/** A read-only host's player is the jam: follow it when it drifts this far. */
const READONLY_SEEK_TOLERANCE_MS = 2500;
/** What a read-only host cannot do: these would need to control their player. */
const PLAYER_ACTIONS = new Set<Action['type']>(['play', 'pause', 'seek', 'next', 'prev', 'playNow', 'queueAdd', 'queueRemove', 'queueMove', 'setPermissions']);

export class JamEngine {
  private phase: Phase = 'idle';
  private role: 'host' | 'guest' | null = null;
  private myId = randomId();
  private secret: string | null = null;
  private state: JamState | null = null;
  private room: Room | null = null;
  private peers = new Map<string, PeerLink>();
  private hostLink: PeerLink | null = null;
  private clock = new ClockSync();
  private report: PlayerReport | null = null;
  private lastCmdAt = 0;
  /** Lookups in flight (track key|platform). One at a time. */
  private resolving = new Set<string>();
  /** Per track key|platform: when we may try again after failures. */
  private resolveRetry = new Map<string, { at: number; fails: number }>();
  /** Per track key|platform: when we sent our match (the state may not carry it yet). */
  private resolvedAt = new Map<string, number>();
  /** Per track key: since when we see it unmatched for our platform. */
  private unresolvedSince = new Map<string, number>();
  private endedAt = 0;
  private departedRoles = new Map<string, Exclude<Role, 'host'>>();
  private timers: ReturnType<typeof setInterval>[] = [];
  private endReason?: EndReason;
  private error?: string;
  private pingId = 0;
  private notFound = false;
  private logLines: string[] = [];

  constructor(private opts: EngineOptions) {}

  // ---------------------------------------------------------------- public

  view(): EngineView {
    const a = this.opts.adapter();
    const platform = a?.platform ?? this.opts.profile().platform;
    return {
      phase: this.phase,
      role: this.role,
      myId: this.myId,
      link: this.secret ? linkFor(this.secret) : null,
      state: this.state,
      relays: this.room?.relays ?? 0,
      clockOffset: this.role === 'host' ? 0 : this.clock.offset,
      rtt: this.clock.rtt,
      endReason: this.endReason,
      error: this.error,
      player: { platform, status: a?.status() ?? 'no-player', notFound: this.notFound, readOnly: !!a?.readOnly?.() },
      log: [...this.logLines],
    };
  }

  async host(): Promise<string> {
    this.reset();
    this.role = 'host';
    this.phase = 'starting';
    this.secret = newSecret();
    const profile = this.opts.profile();
    this.state = createJam({ id: this.myId, ...profile }, Date.now());
    await this.openRoom();
    this.phase = 'connected';
    this.startTimers();
    this.emit();
    return this.secret;
  }

  async join(secret: string): Promise<void> {
    if (this.secret === secret && this.phase !== 'idle' && this.phase !== 'ended') return;
    this.reset();
    this.role = 'guest';
    this.phase = 'connecting';
    this.secret = secret;
    this.emit();
    await this.openRoom();
    this.startTimers();
  }

  leave(): void {
    if (this.role === 'host') this.broadcast({ t: 'bye', reason: 'ended' });
    else this.hostLink?.send({ t: 'bye', reason: 'left' });
    // Give the data channels a moment to deliver the bye before closing.
    this.finish('left', 300);
  }

  dispatch(action: Action): void {
    if (!this.state) return;
    if (this.role === 'host' && this.state.hostReadOnly && PLAYER_ACTIONS.has(action.type)) {
      this.error = 'host-readonly';
      this.emit();
      return;
    }
    if (this.role === 'host') this.applyAsHost(this.myId, action);
    else this.hostLink?.send({ t: 'action', action });
  }

  /** The profile (name/platform) changed: tell the host. */
  profileChanged(): void {
    const p = this.opts.profile();
    if (this.role === 'guest') this.hostLink?.send({ t: 'profile', ...p });
    else if (this.role === 'host' && this.state) {
      this.setState(addMember(this.state, { id: this.myId, ...p }, Date.now()));
    }
    this.report = null;
    this.notFound = false;
    void this.syncPlayer();
  }

  /**
   * The user queued a song in their own player (YT Music menu, Spotify app):
   * put it in the jam queue instead.
   */
  userQueued(track: Track, next = false): void {
    if (!this.state || this.phase !== 'connected') return;
    const platform = this.opts.adapter()?.platform;
    const id = platform ? track.ids[platform] : undefined;
    const dup = this.state.queue.some((q) => q.track.key === track.key || (!!id && q.track.ids[platform!] === id));
    if (!dup) this.dispatch({ type: 'queueAdd', track, next });
  }

  /**
   * The platform layer switched to another player instance (another tab, on
   * purpose): forget the old one's reports and bring the new one in step with
   * the jam right away.
   */
  playerChanged(): void {
    this.report = null;
    this.lastCmdAt = 0;
    void this.syncPlayer();
  }

  /** Called by the platform layer with fresh player state. */
  handleReport(r: PlayerReport): void {
    const prev = this.report;
    this.report = r;
    if (!this.state || this.phase !== 'connected') return;
    const a = this.opts.adapter();
    if (!a) return;
    if (a.readOnly?.()) {
      if (this.role === 'host') this.mirrorHostPlayer(r, a.platform);
      return;
    }
    if (Date.now() - this.lastCmdAt < GRACE_MS) return;
    const p = this.state.playback;
    const myTrackId = p.track?.ids[a.platform] ?? null;
    const hostNow = this.hostNow();
    const expected = positionAt(p, hostNow);
    const nearEnd = !!p.track && p.track.durationMs - expected < NEAR_END_MS;

    if (r.trackId && r.trackId !== myTrackId) {
      if (!r.track) return;
      // The player moved on to the jam's next song (native "next" button, or its
      // own queue): that is a skip for everyone.
      const head = this.state.queue[0]?.track;
      if (head && head.ids[a.platform] === r.trackId) {
        if (this.role === 'host' || (!nearEnd && this.can('skip'))) this.dispatch({ type: 'next' });
        return;
      }
      if (this.role === 'host') {
        // Host's own player moved on. At the natural end with a queue we play
        // the queue instead of the player's autoplay.
        if (nearEnd && this.state.queue.length) return;
        this.dispatch({ type: 'playNow', track: r.track, positionMs: r.positionMs, playing: r.playing });
      } else if (!nearEnd && this.can('skip')) {
        this.dispatch({ type: 'playNow', track: r.track, positionMs: r.positionMs, playing: r.playing });
      }
      return;
    }
    if (!prev || r.trackId !== myTrackId || !p.track) return;

    // The player was in step with the jam and now flipped play/pause on its own: the user did that.
    if (r.playing !== p.playing && prev.playing === p.playing && !nearEnd) {
      if (this.can('playPause')) this.dispatch({ type: r.playing ? 'play' : 'pause' });
      return;
    }
    // A jump between two reports (not slow drift or a stuck player) far from the jam position: a user seek.
    const predicted = prev.positionMs + (prev.playing ? r.at - prev.at : 0);
    const jumped = Math.abs(r.positionMs - predicted) > USER_SEEK_THRESHOLD_MS;
    if (jumped && Math.abs(r.positionMs - expected) > USER_SEEK_THRESHOLD_MS && !nearEnd && this.can('seek')) {
      this.dispatch({ type: 'seek', positionMs: r.positionMs });
    }
  }

  // ------------------------------------------------------------- internals

  /** Read-only host: their player *is* the jam. Copy whatever it does. */
  private mirrorHostPlayer(r: PlayerReport, platform: Platform) {
    this.setHostReadOnly(true);
    if (!r.trackId || !r.track || !this.state) return; // nothing playing, or an ad
    const p = this.state.playback;
    const apply = (action: Action) => this.applyAsHost(this.myId, action);
    if (r.trackId !== p.track?.ids[platform]) {
      apply({ type: 'playNow', track: r.track, positionMs: r.positionMs, playing: r.playing });
      return;
    }
    if (r.playing !== p.playing) {
      apply({ type: r.playing ? 'play' : 'pause' });
      return;
    }
    const actual = r.positionMs + (r.playing ? Date.now() - r.at : 0);
    if (Math.abs(actual - positionAt(p, this.hostNow())) > READONLY_SEEK_TOLERANCE_MS) apply({ type: 'seek', positionMs: actual });
  }

  private savedPermissions: JamState['permissions'] | null = null;

  /** Locks the jam to "listen only" while the host's player can't be controlled, and back. */
  private setHostReadOnly(on: boolean) {
    const s = this.state;
    if (this.role !== 'host' || !s || !!s.hostReadOnly === on) return;
    if (on) {
      this.savedPermissions = s.permissions;
      if (this.error === 'spotify-premium-required') this.error = undefined;
      this.log('host player is read-only: guests listen along');
      this.setState({ ...s, hostReadOnly: true, permissions: { ...PERMISSION_PRESETS.listen }, version: s.version + 1 });
    } else {
      const permissions = this.savedPermissions ?? { ...PERMISSION_PRESETS.together };
      this.savedPermissions = null;
      this.setState({ ...s, hostReadOnly: false, permissions, version: s.version + 1 });
    }
  }

  private can(key: Parameters<typeof can>[2]): boolean {
    return !!this.state && can(this.state, this.myId, key);
  }

  private hostNow(): number {
    return this.role === 'host' ? Date.now() : this.clock.hostNow();
  }

  private log(line: string) {
    const t = new Date();
    const ts = `${String(t.getMinutes()).padStart(2, '0')}:${String(t.getSeconds()).padStart(2, '0')}`;
    this.logLines.push(`${ts} ${line}`);
    if (this.logLines.length > 40) this.logLines.shift();
    this.emit();
  }

  private emit() {
    this.opts.onChange(this.view());
  }

  private reset() {
    this.room?.stop();
    this.room = null;
    for (const p of this.peers.values()) p.close();
    this.peers.clear();
    this.hostLink?.close();
    this.hostLink = null;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.state = null;
    this.clock.reset();
    this.resolving.clear();
    this.resolveRetry.clear();
    this.resolvedAt.clear();
    this.unresolvedSince.clear();
    this.departedRoles.clear();
    this.endReason = undefined;
    this.error = undefined;
    this.report = null;
    this.notFound = false;
    this.logLines = [];
    this.myId = randomId();
  }

  private finish(reason: EndReason, closeDelayMs = 0) {
    const keepSecret = this.secret;
    if (closeDelayMs) {
      // Detach now (so nothing reacts any more), close the links a bit later.
      const links = [...this.peers.values(), ...(this.hostLink ? [this.hostLink] : [])];
      for (const l of links) {
        l.onMessage = () => {};
        l.onClose = () => {};
      }
      this.peers.clear();
      this.hostLink = null;
      setTimeout(() => links.forEach((l) => l.close()), closeDelayMs);
    }
    this.reset();
    this.role = null;
    this.secret = reason === 'error' ? keepSecret : null;
    this.phase = 'ended';
    this.endReason = reason;
    void this.opts.adapter()?.pause().catch(() => {});
    this.emit();
  }

  private async openRoom() {
    const keys = await deriveRoomKeys(this.secret!);
    this.room = new Room({
      keys,
      peerId: this.myId,
      role: this.role!,
      relays: this.opts.relays,
      iceServers: this.opts.iceServers,
      onPeer: (link) => (this.role === 'host' ? this.onGuestLink(link) : this.onHostLink(link)),
      onRelayStatus: () => this.emit(),
      onLog: (l) => this.log(l),
    });
    this.room.start();
  }

  private startTimers() {
    this.timers.push(setInterval(() => void this.syncPlayer(), 1000));
    if (this.role === 'host') {
      this.timers.push(setInterval(() => this.hostTick(), 500));
      // Heartbeat so late/lossy guests converge.
      this.timers.push(setInterval(() => this.broadcastState(), 5000));
    } else {
      this.timers.push(setInterval(() => this.ping(), 3000));
    }
  }

  // ---- host side

  private onGuestLink(link: PeerLink) {
    link.onMessage = (msg) => this.onGuestMessage(link, msg);
    link.onClose = () => {
      if (this.peers.get(link.remoteId) !== link) return;
      this.peers.delete(link.remoteId);
      if (this.state) {
        const m = memberOf(this.state, link.remoteId);
        if (m && m.role !== 'host') this.departedRoles.set(m.id, m.role);
        this.setState(removeMember(this.state, link.remoteId));
      }
    };
  }

  private onGuestMessage(link: PeerLink, msg: WireMessage) {
    if (!this.state) return;
    switch (msg.t) {
      case 'hello': {
        if (msg.version !== PROTOCOL_VERSION) {
          link.send({ t: 'error', message: 'version-mismatch' });
          return;
        }
        this.peers.get(link.remoteId)?.close();
        this.peers.set(link.remoteId, link);
        let s = addMember(this.state, { id: link.remoteId, name: String(msg.name).slice(0, 40), platform: msg.platform }, Date.now());
        const role = this.departedRoles.get(link.remoteId);
        if (role) s = applyAction(s, this.myId, { type: 'setRole', memberId: link.remoteId, role }, Date.now()).state;
        this.state = s;
        link.send({ t: 'welcome', youId: link.remoteId, state: s });
        this.broadcastState();
        this.emit();
        break;
      }
      case 'ping':
        link.send({ t: 'pong', id: msg.id, t0: msg.t0, t1: Date.now() });
        break;
      case 'action':
        if (!this.peers.has(link.remoteId)) return;
        this.applyAsHost(link.remoteId, msg.action, link);
        break;
      case 'profile':
        if (!this.peers.has(link.remoteId)) return;
        this.setState(addMember(this.state, { id: link.remoteId, name: String(msg.name).slice(0, 40), platform: msg.platform }, Date.now()));
        break;
      case 'bye':
        link.close();
        break;
    }
  }

  private applyAsHost(actorId: string, action: Action, from?: PeerLink) {
    if (!this.state) return;
    const res = applyAction(this.state, actorId, action, Date.now());
    if (res.error) {
      from?.send({ t: 'error', message: res.error });
      if (!from) {
        this.error = res.error;
        this.emit();
      }
      return;
    }
    if (res.kicked) {
      const l = this.peers.get(res.kicked);
      l?.send({ t: 'bye', reason: 'kicked' });
      this.peers.delete(res.kicked);
      setTimeout(() => l?.close(), 300);
    }
    if (res.state.playback.track?.key !== this.state.playback.track?.key) this.endedAt = 0;
    this.setState(res.state);
  }

  private setState(s: JamState) {
    this.state = s;
    if (this.role === 'host') this.broadcastState();
    this.emit();
    void this.syncPlayer();
  }

  private broadcast(msg: WireMessage) {
    for (const l of this.peers.values()) l.send(msg);
  }

  private broadcastState() {
    if (this.state) this.broadcast({ t: 'state', state: this.state });
  }

  private hostTick() {
    const s = this.state;
    if (s?.hostReadOnly) return; // the host's own player decides what comes next
    if (!s?.playback.track || !s.playback.playing) return;
    const pos = positionAt(s.playback, Date.now());
    if (pos < s.playback.track.durationMs - 300) return;
    if (s.queue.length) {
      this.endedAt = 0;
      this.setState(advance(s, Date.now()));
    } else {
      // Give the host's own player a moment to autoplay something.
      if (!this.endedAt) this.endedAt = Date.now();
      else if (Date.now() - this.endedAt > AUTOPLAY_WAIT_MS) {
        this.endedAt = 0;
        this.setState(advance(s, Date.now()));
      }
    }
  }

  // ---- guest side

  private onHostLink(link: PeerLink) {
    this.hostLink = link;
    link.onMessage = (msg) => this.onHostMessage(msg);
    link.onClose = () => {
      if (this.hostLink !== link || this.phase === 'ended') return;
      this.hostLink = null;
      this.phase = 'reconnecting';
      this.emit();
      this.room?.reconnect();
      const since = Date.now();
      const giveUp = setInterval(() => {
        if (this.phase !== 'reconnecting') clearInterval(giveUp);
        else if (Date.now() - since > RECONNECT_GIVE_UP_MS) {
          clearInterval(giveUp);
          this.finish('ended');
        }
      }, 1000);
      this.timers.push(giveUp);
    };
    const p = this.opts.profile();
    link.send({ t: 'hello', name: p.name, platform: p.platform, version: PROTOCOL_VERSION });
    for (let i = 0; i < 5; i++) setTimeout(() => this.ping(), i * 200);
  }

  private onHostMessage(msg: WireMessage) {
    switch (msg.t) {
      case 'welcome':
        this.phase = 'connected';
        this.error = undefined;
        this.setState(msg.state);
        break;
      case 'state':
        if (!this.state || msg.state.version >= this.state.version || msg.state.hostId !== this.state.hostId) {
          this.setState(msg.state);
        }
        break;
      case 'pong':
        this.clock.addSample(msg.t0, msg.t1, Date.now());
        break;
      case 'error':
        this.error = msg.message;
        this.emit();
        break;
      case 'bye':
        this.finish(msg.reason === 'kicked' ? 'kicked' : 'ended');
        break;
    }
  }

  private ping() {
    this.hostLink?.send({ t: 'ping', id: ++this.pingId, t0: Date.now() });
  }

  // ---- player following

  /**
   * One member per platform looks songs up for the whole jam (the result is
   * shared through the state): the host if it is on that platform, otherwise
   * whoever has been in the jam longest. Keeps API use independent of the
   * number of listeners.
   */
  private isResolver(platform: Platform): boolean {
    const on = this.state?.members.filter((m) => m.platform === platform) ?? [];
    if (!on.length) return false;
    const pick =
      on.find((m) => m.role === 'host') ??
      on.reduce((a, b) => (b.joinedAt < a.joinedAt || (b.joinedAt === a.joinedAt && b.id < a.id) ? b : a));
    return pick.id === this.myId;
  }

  /**
   * Matches songs to our platform ahead of time. The resolver does the current
   * song and the whole queue (so the next song is ready before it starts, and
   * queue changes are picked up right away); the others only step in for the
   * current or next song when it stays unmatched.
   */
  private resolveAhead(a: PlayerAdapter) {
    const s = this.state;
    if (!s) return;
    const now = Date.now();
    const key = (t: Track) => `${t.key}|${a.platform}`;
    const need = (t: Track | null | undefined): t is Track =>
      !!t && !t.ids[a.platform] && !t.notFound?.includes(a.platform) && now - (this.resolvedAt.get(key(t)) ?? 0) > RESOLVE_SETTLE_MS;

    let todo: Track[];
    if (this.isResolver(a.platform)) {
      todo = [s.playback.track, ...s.queue.map((q) => q.track)].filter(need);
    } else {
      todo = [];
      for (const t of [s.playback.track, s.queue[0]?.track]) {
        if (!need(t)) continue;
        const since = this.unresolvedSince.get(t.key) ?? now;
        this.unresolvedSince.set(t.key, since);
        if (now - since > RESOLVE_FALLBACK_MS) todo.push(t);
      }
    }
    if (this.resolving.size) return;
    const next = todo.find((t) => (this.resolveRetry.get(key(t))?.at ?? 0) <= now);
    if (next) void this.resolveTrack(next, a.platform, a);
  }

  private async resolveTrack(track: Track, platform: Platform, a: PlayerAdapter) {
    const k = `${track.key}|${platform}`;
    if (this.resolving.has(k)) return;
    this.resolving.add(k);
    try {
      const id = await a.resolve(track);
      this.resolveRetry.delete(k);
      this.resolvedAt.set(k, Date.now());
      this.dispatch({ type: 'resolve', trackKey: track.key, platform, id });
    } catch {
      // Back off: 5 s, 10 s, 20 s… up to a minute (rate limits, page not ready).
      const fails = (this.resolveRetry.get(k)?.fails ?? 0) + 1;
      this.resolveRetry.set(k, { fails, at: Date.now() + Math.min(60_000, 5000 * 2 ** (fails - 1)) });
    } finally {
      this.resolving.delete(k);
      // Next one soon (the queue may hold more), spaced out to stay gentle on rate limits.
      if (this.phase === 'connected') setTimeout(() => this.opts.adapter() && this.resolveAhead(this.opts.adapter()!), 1000);
    }
  }

  private async cmd(fn: () => Promise<void>) {
    this.lastCmdAt = Date.now();
    try {
      await fn();
    } catch (e) {
      this.error = e instanceof Error ? e.message : String(e);
      this.emit();
    }
    this.lastCmdAt = Date.now();
  }

  private async syncPlayer() {
    const a = this.opts.adapter();
    const s = this.state;
    if (!a || !s || this.phase !== 'connected' || a.status() !== 'ready') return;
    this.resolveAhead(a);
    const readOnly = !!a.readOnly?.();
    if (this.role === 'host') this.setHostReadOnly(readOnly);
    if (readOnly) return; // we can't control this player: never send it commands
    const p = s.playback;
    const r = this.report && Date.now() - this.report.at < 6000 ? this.report : null;

    if (!p.track) {
      if (r?.playing && Date.now() - this.lastCmdAt > GRACE_MS && this.role !== 'host') await this.cmd(() => a.pause());
      return;
    }
    const id = p.track.ids[a.platform];
    const wasNotFound = this.notFound;
    this.notFound = !id && !!p.track.notFound?.includes(a.platform);
    if (wasNotFound !== this.notFound) this.emit();
    if (!id) {
      // resolveAhead() is looking it up; meanwhile keep quiet if it can't be found.
      if (this.notFound && r?.playing && Date.now() - this.lastCmdAt > GRACE_MS) await this.cmd(() => a.pause());
      return;
    }
    if (Date.now() - this.lastCmdAt < 1500) return;

    const expected = positionAt(p, this.hostNow());
    if (!r || r.trackId !== id) {
      if (Date.now() - this.lastCmdAt > GRACE_MS) await this.cmd(() => a.load(id, expected, p.playing));
      return;
    }
    if (r.playing !== p.playing) {
      await this.cmd(() => (p.playing ? a.play() : a.pause()));
      return;
    }
    const actual = r.positionMs + (r.playing ? Date.now() - r.at : 0);
    const tolerance = p.playing ? SEEK_TOLERANCE_MS : 3000;
    if (Math.abs(actual - expected) > tolerance && p.track.durationMs - expected > 2000) {
      // The host's player is the reference: when it drifts (buffering), move
      // the jam to it instead of yanking the music back and forth.
      if (this.role === 'host') this.applyAsHost(this.myId, { type: 'seek', positionMs: actual });
      else await this.cmd(() => a.seek(expected));
    }
  }
}
