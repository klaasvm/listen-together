import type {
  Action,
  Allowed,
  JamState,
  Member,
  PermissionKey,
  Permissions,
  Platform,
  Playback,
  Track,
} from './types';
import { PERMISSION_KEYS } from './types';
import { randomId } from './link';

export const PERMISSION_PRESETS: Record<'listen' | 'shared' | 'together', Permissions> = {
  /** Guests only listen along. */
  listen: {
    playPause: 'host',
    seek: 'host',
    skip: 'host',
    queueAdd: 'host',
    queueManage: 'host',
    manageMembers: 'host',
  },
  /** Everyone can add to the queue, the host keeps control. */
  shared: {
    playPause: 'cohosts',
    seek: 'cohosts',
    skip: 'cohosts',
    queueAdd: 'everyone',
    queueManage: 'cohosts',
    manageMembers: 'cohosts',
  },
  /** Everything is mirrored: everyone controls playback and the queue (default). Kicking stays with the host. */
  together: {
    playPause: 'everyone',
    seek: 'everyone',
    skip: 'everyone',
    queueAdd: 'everyone',
    queueManage: 'everyone',
    manageMembers: 'host',
  },
};

const HISTORY_LIMIT = 30;
const QUEUE_LIMIT = 200;

export function createJam(host: { id: string; name: string; platform: Platform }, now: number): JamState {
  return {
    name: `${host.name}'s jam`,
    hostId: host.id,
    members: [{ ...host, role: 'host', joinedAt: now }],
    playback: { track: null, playing: false, positionMs: 0, updatedAt: now },
    queue: [],
    history: [],
    permissions: { ...PERMISSION_PRESETS.together },
    version: 1,
  };
}

export function memberOf(state: JamState, id: string): Member | undefined {
  return state.members.find((m) => m.id === id);
}

function allowedFor(allowed: Allowed, member: Member): boolean {
  if (member.role === 'host') return true;
  if (allowed === 'everyone') return true;
  if (allowed === 'cohosts') return member.role === 'cohost';
  return false;
}

export function can(state: JamState, memberId: string, key: PermissionKey): boolean {
  const m = memberOf(state, memberId);
  return !!m && allowedFor(state.permissions[key], m);
}

/** Expected playback position at a moment in host time. */
export function positionAt(p: Playback, hostNow: number): number {
  if (!p.track) return 0;
  const pos = p.playing ? p.positionMs + Math.max(0, hostNow - p.updatedAt) : p.positionMs;
  return Math.min(pos, p.track.durationMs || pos);
}

export type ApplyResult = { state: JamState; error?: string; kicked?: string };

const clone = <T>(v: T): T => structuredClone(v);

function setTrack(s: JamState, track: Track | null, now: number, playing = true) {
  if (s.playback.track) {
    s.history.unshift(s.playback.track);
    s.history.length = Math.min(s.history.length, HISTORY_LIMIT);
  }
  s.playback = { track, playing: !!track && playing, positionMs: 0, updatedAt: now };
}

function mergeTrackId(t: Track, key: string, platform: Platform, id: string | null) {
  if (t.key !== key) return;
  if (id) {
    t.ids[platform] = id;
    t.notFound = t.notFound?.filter((p) => p !== platform);
  } else if (!t.ids[platform]) {
    t.notFound = Array.from(new Set([...(t.notFound ?? []), platform]));
  }
}

/** Validates and applies an action. Pure: returns a new state object. */
export function applyAction(state: JamState, actorId: string, action: Action, now: number): ApplyResult {
  const actor = memberOf(state, actorId);
  if (!actor) return { state, error: 'not-a-member' };
  const deny = (): ApplyResult => ({ state, error: 'not-allowed' });
  const need = (k: PermissionKey) => can(state, actorId, k);
  const s = clone(state);
  const p = s.playback;
  let kicked: string | undefined;

  switch (action.type) {
    case 'play':
    case 'pause': {
      if (!need('playPause')) return deny();
      if (!p.track) return { state };
      p.positionMs = positionAt(p, now);
      p.playing = action.type === 'play';
      p.updatedAt = now;
      break;
    }
    case 'seek': {
      if (!need('seek')) return deny();
      if (!p.track) return { state };
      p.positionMs = Math.max(0, Math.min(action.positionMs, p.track.durationMs || action.positionMs));
      p.updatedAt = now;
      break;
    }
    case 'next': {
      if (!need('skip')) return deny();
      const nextItem = s.queue.shift();
      setTrack(s, nextItem?.track ?? null, now);
      break;
    }
    case 'prev': {
      if (!need('skip')) return deny();
      if (p.track && positionAt(p, now) > 5000) {
        p.positionMs = 0;
        p.updatedAt = now;
        break;
      }
      const prev = s.history.shift();
      if (!prev) {
        p.positionMs = 0;
        p.updatedAt = now;
        break;
      }
      if (p.track) s.queue.unshift({ id: randomId(), track: p.track, addedBy: actorId });
      s.playback = { track: prev, playing: true, positionMs: 0, updatedAt: now };
      break;
    }
    case 'playNow': {
      if (!need('skip')) return deny();
      setTrack(s, clone(action.track), now, action.playing ?? true);
      s.playback.positionMs = Math.max(0, Math.min(action.positionMs ?? 0, action.track.durationMs || Infinity));
      break;
    }
    case 'queueAdd': {
      if (!need('queueAdd')) return deny();
      if (s.queue.length >= QUEUE_LIMIT) return { state, error: 'queue-full' };
      const item = { id: randomId(), track: clone(action.track), addedBy: actorId };
      if (action.next) s.queue.unshift(item);
      else s.queue.push(item);
      // Nothing playing yet: start right away.
      if (!p.track) setTrack(s, s.queue.shift()!.track, now);
      break;
    }
    case 'queueRemove': {
      const item = s.queue.find((q) => q.id === action.itemId);
      if (!item) return { state };
      // Everyone may remove what they added themselves.
      if (item.addedBy !== actorId && !need('queueManage')) return deny();
      s.queue = s.queue.filter((q) => q.id !== action.itemId);
      break;
    }
    case 'queueMove': {
      if (!need('queueManage')) return deny();
      const from = s.queue.findIndex((q) => q.id === action.itemId);
      if (from < 0) return { state };
      const [item] = s.queue.splice(from, 1);
      const to = Math.max(0, Math.min(action.toIndex, s.queue.length));
      s.queue.splice(to, 0, item!);
      break;
    }
    case 'setPermissions': {
      if (actor.role !== 'host') return deny();
      if (s.hostReadOnly) return { state, error: 'host-readonly' };
      for (const k of PERMISSION_KEYS) {
        const v = action.permissions[k];
        if (v === 'everyone' || v === 'cohosts' || v === 'host') s.permissions[k] = v;
      }
      break;
    }
    case 'setRole': {
      if (actor.role !== 'host') return deny();
      const m = s.members.find((x) => x.id === action.memberId);
      if (!m || m.role === 'host') return { state };
      m.role = action.role;
      break;
    }
    case 'kick': {
      if (!need('manageMembers')) return deny();
      const m = s.members.find((x) => x.id === action.memberId);
      if (!m || m.role === 'host') return deny();
      if (m.role === 'cohost' && actor.role !== 'host') return deny();
      s.members = s.members.filter((x) => x.id !== m.id);
      kicked = m.id;
      break;
    }
    case 'rename': {
      if (actor.role !== 'host') return deny();
      s.name = action.name.slice(0, 60) || s.name;
      break;
    }
    case 'resolve': {
      // Anyone may contribute a cross-platform match.
      const all = [p.track, ...s.queue.map((q) => q.track), ...s.history].filter(Boolean) as Track[];
      for (const t of all) mergeTrackId(t, action.trackKey, action.platform, action.id);
      break;
    }
  }
  s.version++;
  return { state: s, kicked };
}

export function addMember(state: JamState, m: Omit<Member, 'role' | 'joinedAt'>, now: number): JamState {
  const s = clone(state);
  const existing = s.members.find((x) => x.id === m.id);
  if (existing) Object.assign(existing, { name: m.name, platform: m.platform });
  else s.members.push({ ...m, role: 'guest', joinedAt: now });
  s.version++;
  return s;
}

export function removeMember(state: JamState, id: string): JamState {
  const s = clone(state);
  s.members = s.members.filter((x) => x.id !== id);
  s.version++;
  return s;
}

/** Host-only: the playing track reached its end. */
export function advance(state: JamState, now: number): JamState {
  const s = clone(state);
  const nextItem = s.queue.shift();
  if (nextItem) setTrack(s, nextItem.track, now);
  else {
    s.playback.positionMs = s.playback.track?.durationMs ?? 0;
    s.playback.playing = false;
    s.playback.updatedAt = now;
  }
  s.version++;
  return s;
}
