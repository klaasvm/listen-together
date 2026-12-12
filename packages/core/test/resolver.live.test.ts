/**
 * One member per platform looks songs up for the whole jam, including the
 * queue ahead of time. Run with: LIVE=1 npx vitest run test/resolver.live.test.ts
 */
import { RTCPeerConnection } from 'node-datachannel/polyfill';
import { afterAll, expect, it } from 'vitest';
import { JamEngine, type EngineView, type Platform, type PlayerAdapter, type Track } from '../src';

(globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection ??= RTCPeerConnection;

class CountingPlayer implements PlayerAdapter {
  lookups: string[] = [];
  constructor(readonly platform: Platform) {}
  status() {
    return 'ready' as const;
  }
  async load() {}
  async play() {}
  async pause() {}
  async seek() {}
  async resolve(t: Track) {
    this.lookups.push(t.key);
    return `${this.platform}-of-${t.key}`;
  }
  async search() {
    return [];
  }
}

function engine(name: string, platform: Platform, player: CountingPlayer) {
  let view: EngineView | null = null;
  const e = new JamEngine({ profile: () => ({ name, platform }), adapter: () => player, onChange: (v) => (view = v) });
  return { e, view: () => view! };
}

async function until(cond: () => boolean, ms = 30_000) {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 100));
  }
}

const hostP = new CountingPlayer('spotify');
const aP = new CountingPlayer('ytmusic');
const bP = new CountingPlayer('ytmusic');
const host = engine('Host', 'spotify', hostP);
const a = engine('A', 'ytmusic', aP);
const b = engine('B', 'ytmusic', bP);

afterAll(() => {
  for (const x of [a, b, host]) x.e.leave();
});

it('only one YT Music listener looks songs up, queue included', async () => {
  const secret = await host.e.host();
  await a.e.join(secret);
  await until(() => a.view().phase === 'connected');
  await new Promise((r) => setTimeout(r, 300)); // A joins first: A is the YT Music resolver
  await b.e.join(secret);
  await until(() => b.view().phase === 'connected' && host.view().state!.members.length === 3);

  const t = (k: string): Track => ({ key: `spotify:${k}`, title: k, artists: ['X'], durationMs: 200_000, ids: { spotify: k } });
  host.e.dispatch({ type: 'playNow', track: t('now') });
  host.e.dispatch({ type: 'queueAdd', track: t('q1') });
  host.e.dispatch({ type: 'queueAdd', track: t('q2') });

  // Everything gets matched for YT Music, queue included, before it plays.
  await until(() => {
    const s = host.view().state!;
    return !!s.playback.track?.ids.ytmusic && s.queue.every((q) => q.track.ids.ytmusic);
  });
  // A change in the queue is picked up too.
  host.e.dispatch({ type: 'queueAdd', track: t('q3') });
  await until(() => host.view().state!.queue.every((q) => q.track.ids.ytmusic));
  await new Promise((r) => setTimeout(r, 1000));

  console.log('A looked up', aP.lookups, 'B looked up', bP.lookups);
  expect(aP.lookups.sort()).toEqual(['spotify:now', 'spotify:q1', 'spotify:q2', 'spotify:q3']);
  expect(bP.lookups).toEqual([]);
}, 60_000);
