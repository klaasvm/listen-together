/**
 * End-to-end: two engines find each other via real Nostr relays, connect over
 * WebRTC (node-datachannel polyfill) and sync a mixed Spotify/YT Music jam.
 * Run with: LIVE=1 npx vitest run test/engine.live.test.ts
 */
import { RTCPeerConnection } from 'node-datachannel/polyfill';
import { afterAll, expect, it } from 'vitest';
import { JamEngine, positionAt, type EngineView, type Platform, type PlayerAdapter, type Track } from '../src';

(globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection ??= RTCPeerConnection;

class FakePlayer implements PlayerAdapter {
  loads: { id: string; positionMs: number; playing: boolean }[] = [];
  /** Like Spotify without Premium: can be watched, not controlled. */
  ro = false;
  constructor(readonly platform: Platform) {}
  readOnly() {
    return this.ro;
  }
  status() {
    return 'ready' as const;
  }
  async load(id: string, positionMs: number, playing: boolean) {
    this.loads.push({ id, positionMs, playing });
  }
  async play() {}
  async pause() {}
  async seek() {}
  async resolve(t: Track) {
    return `${this.platform}-of-${t.key}`;
  }
  async search() {
    return [];
  }
}

function engine(name: string, platform: Platform, player: FakePlayer) {
  let view: EngineView | null = null;
  const e = new JamEngine({
    profile: () => ({ name, platform }),
    adapter: () => player,
    onChange: (v) => (view = v),
  });
  return { e, view: () => view! };
}

async function until(cond: () => boolean, ms = 30_000) {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 100));
  }
}

const hostPlayer = new FakePlayer('spotify');
const guestPlayer = new FakePlayer('ytmusic');
const host = engine('Host', 'spotify', hostPlayer);
const guest = engine('Guest', 'ytmusic', guestPlayer);

afterAll(() => {
  host.e.leave();
  guest.e.leave();
});

it('host and guest sync a mixed jam over real relays + WebRTC', async () => {
  const secret = await host.e.host();
  const t0 = Date.now();
  await guest.e.join(secret);
  await until(() => guest.view().phase === 'connected' && host.view().state!.members.length === 2);
  console.log(`connected in ${Date.now() - t0} ms, rtt ${guest.view().rtt} ms`);

  // Host plays a Spotify track; the YT Music guest resolves it and loads it.
  const track: Track = { key: 'spotify:abc', title: 'Song', artists: ['Artist'], durationMs: 180_000, ids: { spotify: 'abc' } };
  host.e.dispatch({ type: 'playNow', track });
  await until(() => guestPlayer.loads.some((l) => l.id === 'ytmusic-of-spotify:abc'));
  expect(host.view().state!.playback.track!.ids.ytmusic).toBe('ytmusic-of-spotify:abc');
  expect(hostPlayer.loads[0]?.id).toBe('abc');

  // Restrict skipping to the host: the guest is refused.
  host.e.dispatch({ type: 'setPermissions', permissions: { skip: 'host' } });
  await until(() => guest.view().state!.permissions.skip === 'host');
  guest.e.dispatch({ type: 'next' });
  await until(() => guest.view().error === 'not-allowed');

  // Host opens up skipping; now the guest can.
  host.e.dispatch({ type: 'setPermissions', permissions: { skip: 'everyone' } });
  await until(() => guest.view().state!.permissions.skip === 'everyone');
  guest.e.dispatch({ type: 'next' });
  await until(() => host.view().state!.playback.track === null);

  // Mirroring: the guest pauses in their own player -> paused for everyone.
  const t2: Track = { key: 'spotify:def', title: 'Song 2', artists: ['Artist'], durationMs: 180_000, ids: { spotify: 'def' } };
  host.e.dispatch({ type: 'playNow', track: t2 });
  await until(() => guestPlayer.loads.some((l) => l.id === 'ytmusic-of-spotify:def'));
  const report = (playing: boolean) => {
    const v = guest.view();
    const pos = positionAt(v.state!.playback, Date.now() + v.clockOffset);
    guest.e.handleReport({ trackId: 'ytmusic-of-spotify:def', positionMs: pos, playing, at: Date.now() });
  };
  for (let i = 0; i < 9; i++) {
    report(true); // in sync, past the grace period after our own load
    await new Promise((r) => setTimeout(r, 500));
  }
  report(false);
  await until(() => host.view().state!.playback.playing === false);

  // The guest queues a song in their own player -> it lands in the host's queue (once).
  const t3: Track = { key: 'ytmusic:xyz', title: 'Song 3', artists: ['B'], durationMs: 200_000, ids: { ytmusic: 'xyz' } };
  guest.e.userQueued(t3);
  await until(() => host.view().state!.queue.some((q) => q.track.key === 'ytmusic:xyz'));
  guest.e.userQueued(t3);
  await new Promise((r) => setTimeout(r, 500));
  expect(host.view().state!.queue.filter((q) => q.track.key === 'ytmusic:xyz')).toHaveLength(1);

  // Host without Premium: their player becomes the jam, guests only listen along.
  hostPlayer.ro = true;
  const loadsBefore = hostPlayer.loads.length;
  const t4: Track = { key: 'spotify:free', title: 'Free Song', artists: ['C'], durationMs: 150_000, ids: { spotify: 'free' } };
  host.e.handleReport({ trackId: 'free', track: t4, positionMs: 20_000, playing: true, at: Date.now() });
  await until(() => guest.view().state!.playback.track?.key === 'spotify:free');
  const gs = guest.view().state!;
  expect(gs.hostReadOnly).toBe(true);
  expect(gs.permissions.playPause).toBe('host');
  expect(Math.abs(positionAt(gs.playback, Date.now() + guest.view().clockOffset) - 20_000)).toBeLessThan(2000);
  await until(() => guestPlayer.loads.some((l) => l.id === 'ytmusic-of-spotify:free'));
  host.e.handleReport({ trackId: 'free', track: t4, positionMs: 21_000, playing: false, at: Date.now() });
  await until(() => guest.view().state!.playback.playing === false);
  guest.e.dispatch({ type: 'play' });
  await until(() => guest.view().error === 'not-allowed');
  host.e.dispatch({ type: 'next' });
  expect(host.view().error).toBe('host-readonly');
  await new Promise((r) => setTimeout(r, 1500));
  expect(hostPlayer.loads.length).toBe(loadsBefore); // never commanded

  // Host ends the jam.
  host.e.leave();
  await until(() => guest.view().phase === 'ended');
  expect(guest.view().endReason).toBe('ended');
}, 60_000);
