/**
 * What the app needs from the platform it runs on (Electron, Android). The
 * rest of the app only talks to this interface.
 *
 * Players:
 * - 'yt': YouTube Music runs in an embedded browser view that stays alive
 *   (and keeps playing) while hidden.
 * - 'sp': the user's own Spotify app, when the platform can control it
 *   directly (Linux: MPRIS). It speaks the same messages as a page bridge.
 *   Elsewhere Spotify is controlled through the Web API (the extension's
 *   SpotifyAdapter) and 'sp' never opens.
 */
export type PlayerKind = 'yt' | 'sp';

export type PlayerEvent =
  /** A message the page world posted (window.postMessage with source 'lt-bridge'). */
  | { type: 'message'; data: unknown }
  /** The view exists (it was created, or it already existed at startup). */
  | { type: 'opened' }
  /** A page finished loading in the view. */
  | { type: 'loaded'; url: string }
  /** The player is gone (the Spotify app was closed). */
  | { type: 'closed' };

/** CSS pixels, relative to the app's own page. */
export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A newer version of the app. */
export interface AppUpdate {
  version: string;
  /**
   * available: the EYN App Manager has it (Android).
   * downloading: on its way (progress 0..1 when known).
   * ready: downloaded; installUpdate() restarts into it (desktop).
   * failed: the download or install did not work; installUpdate() tries again.
   */
  state: 'available' | 'downloading' | 'ready' | 'failed';
  progress?: number;
  /** Android: this version has to be installed before the app can be used again. */
  required?: boolean;
}

/** The song that plays, for the media player of the system. Android moves the position on by itself. */
export interface Song { title: string; artist: string; artwork: string; position: number; duration: number; playing: boolean; mayPlay: boolean; maySkip: boolean; maySeek: boolean }
export interface MediaButton { action: 'play' | 'pause' | 'next' | 'prev' | 'seek'; positionMs?: number }

export interface Native {
  readonly platform: 'electron' | 'android' | 'web';
  readonly os: 'linux' | 'windows' | 'mac' | 'android' | 'other';
  /** App version, shown in the UI. */
  readonly version: string;
  /** Redirect URI of the Spotify login, which the user adds to their Spotify app. */
  readonly redirectUri: string;
  /** Players can run here (false in a plain browser, for UI development). */
  readonly hasPlayers: boolean;
  /** The app is ready: players that run already report as opened, and a pending jam link is delivered. */
  init(): Promise<void>;
  /** YouTube Music: creates the player view if needed and loads `url` (or the site's home page when it is new). */
  openPlayer(kind: PlayerKind, url?: string): Promise<void>;
  /** Posts a message into the player page (window.postMessage). */
  sendToPlayer(kind: PlayerKind, msg: Record<string, unknown>): void;
  onPlayerEvent(cb: (kind: PlayerKind, ev: PlayerEvent) => void): void;
  /** Shows the player `kind` in `rect`, or hides all players (they keep playing). */
  setLayout(kind: PlayerKind | null, rect: Rect | null): void;
  /** Goes back in the player's history; false when it cannot. */
  playerBack(kind: PlayerKind): Promise<boolean>;
  /** Starts the Spotify app (on this device), at a track when given. */
  openSpotifyApp(trackId?: string): void;
  /** Opens a web page in the user's browser. */
  openExternal(url: string): void;
  /** Runs an OAuth login at `url` and resolves to the redirect URL it ends on (null: cancelled). */
  authFlow(url: string): Promise<string | null>;
  /** A jam is running: keep the app alive in the background (Android: notification; desktop: tray). */
  setJamActive(active: boolean, text: string): void;
  /** Android: the player in the notifications and on the lock screen. null: nothing plays. */
  nowPlaying?(song: Song | null): void;
  /** A button of that player, or of headphones. */
  onMedia?(cb: (b: MediaButton) => void): void;
  /** Jam links opened from elsewhere (listentogether:// or the join page). */
  onDeepLink(cb: (url: string) => void): void;
  /** Android back button. */
  onBack(cb: () => void): void;
  /** Sends the app to the background (Android) instead of closing it, so the jam goes on. */
  minimize(): void;
  /**
   * Desktop only: the browser extension on this computer asks for the Spotify
   * connection ('get') or hands over its own ('put'). See the extension's lib/app-link.ts.
   */
  onShareRequest?(handler: (op: 'get' | 'put', body?: unknown) => Promise<unknown>): void;
  /** Updates of the app itself (desktop: electron-updater; Android: the EYN App Manager). null: there is no update after all. */
  onUpdate?(cb: (update: AppUpdate | null) => void): void;
  /** Desktop: restart into the downloaded version. Android: open the EYN App Manager. */
  installUpdate?(): void;
}
