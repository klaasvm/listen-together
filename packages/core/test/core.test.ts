import { describe, expect, it } from 'vitest';
import {
  ClockSync,
  PERMISSION_PRESETS,
  applyAction,
  addMember,
  advance,
  bestMatch,
  can,
  createJam,
  decrypt,
  deriveRoomKeys,
  encrypt,
  linkFor,
  newSecret,
  normalize,
  parseLink,
  positionAt,
  type Track,
} from '../src';

const track = (key: string, durationMs = 200_000): Track => ({ key, title: key, artists: ['A'], durationMs, ids: { spotify: key } });

describe('link & crypto', () => {
  it('round-trips links', () => {
    const s = newSecret();
    expect(s).toHaveLength(22);
    expect(parseLink(linkFor(s))).toBe(s);
    expect(parseLink(s)).toBe(s);
    expect(parseLink('https://x/#nope')).toBeNull();
  });

  it('derives the same keys from the same secret', async () => {
    const s = newSecret();
    const a = await deriveRoomKeys(s);
    const b = await deriveRoomKeys(s);
    expect(a.topic).toBe(b.topic);
    const ct = await encrypt(a.key, { hi: 1 });
    expect(await decrypt(b.key, ct)).toEqual({ hi: 1 });
    const other = await deriveRoomKeys(newSecret());
    expect(other.topic).not.toBe(a.topic);
    expect(await decrypt(other.key, ct)).toBeNull();
  });
});

describe('state & permissions', () => {
  const base = () => addMember(createJam({ id: 'h', name: 'Host', platform: 'spotify' }, 0), { id: 'g', name: 'Guest', platform: 'ytmusic' }, 0);

  it('default preset mirrors everything except kicking', () => {
    const s = base();
    expect(can(s, 'g', 'queueAdd')).toBe(true);
    expect(can(s, 'g', 'skip')).toBe(true);
    expect(can(s, 'g', 'playPause')).toBe(true);
    expect(can(s, 'g', 'manageMembers')).toBe(false);
  });

  it('"shared" preset: guests can add but not skip', () => {
    const s = applyAction(base(), 'h', { type: 'setPermissions', permissions: PERMISSION_PRESETS.shared }, 0).state;
    expect(applyAction(s, 'g', { type: 'next' }, 0).error).toBe('not-allowed');
  });

  it('play next goes to the front of the queue', () => {
    let s = applyAction(base(), 'h', { type: 'playNow', track: track('t1') }, 0).state;
    s = applyAction(s, 'g', { type: 'queueAdd', track: track('t2') }, 0).state;
    s = applyAction(s, 'g', { type: 'queueAdd', track: track('t3'), next: true }, 0).state;
    expect(s.queue.map((q) => q.track.key)).toEqual(['t3', 't2']);
  });

  it('first queued track starts playing', () => {
    const s = applyAction(base(), 'g', { type: 'queueAdd', track: track('t1') }, 1000).state;
    expect(s.playback.track?.key).toBe('t1');
    expect(s.playback.playing).toBe(true);
    expect(s.queue).toHaveLength(0);
  });

  it('host can promote and only host changes permissions', () => {
    let s = applyAction(base(), 'h', { type: 'setPermissions', permissions: PERMISSION_PRESETS.shared }, 0).state;
    expect(applyAction(s, 'g', { type: 'setPermissions', permissions: { skip: 'everyone' } }, 0).error).toBe('not-allowed');
    s = applyAction(s, 'h', { type: 'setRole', memberId: 'g', role: 'cohost' }, 0).state;
    expect(can(s, 'g', 'skip')).toBe(true);
  });

  it('pause freezes the position', () => {
    let s = applyAction(base(), 'h', { type: 'playNow', track: track('t1') }, 0).state;
    expect(positionAt(s.playback, 10_000)).toBe(10_000);
    s = applyAction(s, 'h', { type: 'pause' }, 10_000).state;
    expect(positionAt(s.playback, 50_000)).toBe(10_000);
  });

  it('next / prev / advance use queue and history', () => {
    let s = applyAction(base(), 'h', { type: 'playNow', track: track('t1') }, 0).state;
    s = applyAction(s, 'h', { type: 'queueAdd', track: track('t2') }, 0).state;
    s = advance(s, 1);
    expect(s.playback.track?.key).toBe('t2');
    s = applyAction(s, 'h', { type: 'prev' }, 2).state;
    expect(s.playback.track?.key).toBe('t1');
    expect(s.queue[0]?.track.key).toBe('t2');
  });

  it('resolve merges ids everywhere', () => {
    let s = applyAction(base(), 'h', { type: 'playNow', track: track('t1') }, 0).state;
    s = applyAction(s, 'g', { type: 'resolve', trackKey: 't1', platform: 'ytmusic', id: 'yt1' }, 0).state;
    expect(s.playback.track?.ids.ytmusic).toBe('yt1');
  });

  it('guests can remove their own queue items', () => {
    let s = applyAction(base(), 'h', { type: 'playNow', track: track('t1') }, 0).state;
    s = applyAction(s, 'g', { type: 'queueAdd', track: track('t2') }, 0).state;
    const id = s.queue[0]!.id;
    expect(applyAction(s, 'g', { type: 'queueRemove', itemId: id }, 0).state.queue).toHaveLength(0);
  });
});

describe('clock', () => {
  it('estimates offset', () => {
    const c = new ClockSync();
    // host is 5000ms ahead, 100ms rtt
    c.addSample(1000, 6050, 1100);
    c.addSample(2000, 7080, 2160);
    expect(Math.round(c.offset)).toBe(5000);
  });
});

describe('matching', () => {
  it('normalizes noise', () => {
    expect(normalize('Song Title (Official Music Video)')).toBe('song title');
    expect(normalize('Song - Remastered 2011')).toBe('song');
    expect(normalize('Song (feat. X)')).toBe('song');
  });

  it('picks the right candidate', () => {
    const ref = { title: 'Bohemian Rhapsody - Remastered 2011', artists: ['Queen'], durationMs: 354_000 };
    const m = bestMatch(ref, [
      { id: 'a', title: 'Bohemian Rhapsody (Live)', artists: ['Some Cover Band'], durationMs: 400_000 },
      { id: 'b', title: 'Bohemian Rhapsody', artists: ['Queen'], durationMs: 355_000 },
    ]);
    expect(m?.id).toBe('b');
    expect(bestMatch(ref, [{ id: 'c', title: 'Other', artists: ['X'], durationMs: 100_000 }])).toBeNull();
  });
});
