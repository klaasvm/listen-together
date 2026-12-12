/** Streaming platforms a member can listen on. */
export type Platform = 'spotify' | 'ytmusic';
export const PLATFORMS: Platform[] = ['spotify', 'ytmusic'];

/** A platform-independent track. `ids` holds the per-platform id once known. */
export interface Track {
  /** Stable key for the track inside a jam (does not change when ids get resolved). */
  key: string;
  title: string;
  artists: string[];
  album?: string;
  durationMs: number;
  isrc?: string;
  artwork?: string;
  ids: Partial<Record<Platform, string>>;
  /** Platforms on which a lookup was tried and failed. */
  notFound?: Platform[];
}

export type Role = 'host' | 'cohost' | 'guest';

export interface Member {
  id: string;
  name: string;
  platform: Platform;
  role: Role;
  joinedAt: number;
}

export interface QueueItem {
  id: string;
  track: Track;
  addedBy: string;
}

export interface Playback {
  track: Track | null;
  playing: boolean;
  /** Position at `updatedAt`. */
  positionMs: number;
  /** Host clock (ms since epoch). */
  updatedAt: number;
}

/** Who may do something. */
export type Allowed = 'everyone' | 'cohosts' | 'host';

export const PERMISSION_KEYS = [
  'playPause',
  'seek',
  'skip',
  'queueAdd',
  'queueManage',
  'manageMembers',
] as const;
export type PermissionKey = (typeof PERMISSION_KEYS)[number];
export type Permissions = Record<PermissionKey, Allowed>;

export interface JamState {
  name: string;
  hostId: string;
  members: Member[];
  playback: Playback;
  queue: QueueItem[];
  history: Track[];
  permissions: Permissions;
  /**
   * The host's player can only be watched, not controlled (e.g. Spotify Free):
   * the host picks the music in their own app, guests only listen along.
   */
  hostReadOnly?: boolean;
  version: number;
}

/** Actions a member can request. The host validates and applies them. */
export type Action =
  | { type: 'play' }
  | { type: 'pause' }
  | { type: 'seek'; positionMs: number }
  | { type: 'next' }
  | { type: 'prev' }
  | { type: 'playNow'; track: Track; positionMs?: number; playing?: boolean }
  | { type: 'queueAdd'; track: Track; /** Play next instead of at the end. */ next?: boolean }
  | { type: 'queueRemove'; itemId: string }
  | { type: 'queueMove'; itemId: string; toIndex: number }
  | { type: 'setPermissions'; permissions: Partial<Permissions> }
  | { type: 'setRole'; memberId: string; role: Exclude<Role, 'host'> }
  | { type: 'kick'; memberId: string }
  | { type: 'rename'; name: string }
  | { type: 'resolve'; trackKey: string; platform: Platform; id: string | null };

/** Messages on the WebRTC data channel. */
export type WireMessage =
  | { t: 'hello'; name: string; platform: Platform; version: number }
  | { t: 'welcome'; youId: string; state: JamState }
  | { t: 'state'; state: JamState }
  | { t: 'ping'; id: number; t0: number }
  | { t: 'pong'; id: number; t0: number; t1: number }
  | { t: 'action'; action: Action }
  | { t: 'profile'; name: string; platform: Platform }
  | { t: 'error'; message: string }
  | { t: 'bye'; reason: 'kicked' | 'ended' | 'left' };

export const PROTOCOL_VERSION = 1;
