/**
 * Android: the LtNative Capacitor plugin (apps/android/android/app/src/main/
 * java/.../LtNativePlugin.java) runs the players in their own WebViews and the
 * foreground service that keeps a jam alive in the background. Logins and web
 * pages open in a Custom Tab (@capacitor/browser).
 *
 * Updates come from the EYN App Manager (everythingyouneed-dev/eyn-app-manager). This app
 * only reads its catalog now and then, tells that there is a newer version and
 * opens the App Manager. A version can be required: see AppUpdate.required.
 */
import { registerPlugin } from '@capacitor/core';
import { App } from '@capacitor/app';
import { Browser } from '@capacitor/browser';
import type { AppUpdate, MediaButton, Native, PlayerEvent, PlayerKind, Rect, Song } from './types';

interface LtNativePlugin {
  openPlayer(o: { kind: PlayerKind; url?: string; script: string }): Promise<void>;
  send(o: { kind: PlayerKind; message: string }): Promise<void>;
  setLayout(o: { kind: PlayerKind | null; rect: Rect | null }): Promise<void>;
  back(o: { kind: PlayerKind }): Promise<{ handled: boolean }>;
  setJamActive(o: { active: boolean; text: string }): Promise<void>;
  nowPlaying(o: { song: Song | null }): Promise<void>;
  addListener(event: 'media', cb: (b: MediaButton) => void): Promise<unknown>;
  openSpotify(o: { trackId?: string }): Promise<void>;
  openPlayers(): Promise<{ kinds: PlayerKind[] }>;
  addListener(event: 'player', cb: (e: { kind: PlayerKind; type: string; data?: string; url?: string }) => void): Promise<unknown>;
  /** The Android version, as an API level. */
  device(): Promise<{ sdk: number }>;
  /** Opens this app's page in the EYN App Manager, or the website when that is not installed. */
  openManager(): Promise<void>;
}

const LtNative = registerPlugin<LtNativePlugin>('LtNative');

const REDIRECT = 'listentogether://spotify';
const CATALOG = 'https://raw.githubusercontent.com/everythingyouneed-dev/eyn-app-manager/main/catalog/catalog.json';
const PACKAGE = 'dev.everythingyouneed.listentogether';
const REQUIRED_KEY = 'lt-required-update';
const UPDATE_EVERY_MS = 6 * 60 * 60 * 1000;

/** a > b for versions like 1.2.3. */
function newer(a: string, b: string): boolean {
  const pa = a.split('-')[0]!.split('.').map(Number);
  const pb = b.split('-')[0]!.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0);
  return false;
}

interface CatalogRelease {
  version: string;
  from: number;
  minSdk?: number;
  forced?: boolean;
}

/** Tells that the EYN App Manager has a newer version. */
function androidUpdates(current: string) {
  let update: AppUpdate | null = null;
  const cbs: ((u: AppUpdate | null) => void)[] = [];
  const emit = (u: AppUpdate | null) => {
    update = u;
    cbs.forEach((cb) => cb(u));
  };

  async function check() {
    try {
      const [{ sdk }, res] = await Promise.all([LtNative.device(), fetch(CATALOG, { cache: 'no-cache' })]);
      if (!res.ok) return;
      const { apps } = (await res.json()) as { apps: { package: string; hidden?: boolean; releases: CatalogRelease[] }[] };
      // A release can be planned: it counts from its date on.
      const next = (apps.find((a) => a.package === PACKAGE && !a.hidden)?.releases ?? []).filter(
        (r) => r.from <= Date.now() && (r.minSdk ?? 0) <= sdk && newer(r.version, current),
      );
      const version = next.reduce((best, r) => (!best || newer(r.version, best) ? r.version : best), '');
      const required = next.some((r) => r.forced);
      if (required) localStorage.setItem(REQUIRED_KEY, version);
      else localStorage.removeItem(REQUIRED_KEY);
      if (version !== (update?.version ?? '') || required !== !!update?.required) {
        emit(version ? { version, state: 'available', required } : null);
      }
    } catch {
      // Offline: next time.
    }
  }
  // Being offline does not lift a required update.
  const known = localStorage.getItem(REQUIRED_KEY) ?? '';
  if (known && newer(known, current)) update = { version: known, state: 'available', required: true };
  setTimeout(() => void check(), 3_000);
  setInterval(() => void check(), UPDATE_EVERY_MS);
  void App.addListener('resume', () => void check());

  return {
    onUpdate(cb: (u: AppUpdate | null) => void) {
      cbs.push(cb);
      if (update) cb(update);
    },
    install: () => void LtNative.openManager().catch(() => {}),
  };
}

export async function androidNative(): Promise<Native> {
  const info = await App.getInfo();
  let script: Promise<string> | null = null;
  const playerScript = () => (script ??= fetch('./player.js').then((r) => r.text()));

  let pendingAuth: ((url: string | null) => void) | null = null;
  const deepLinkCbs: ((url: string) => void)[] = [];
  const launch = await App.getLaunchUrl();
  const updates = androidUpdates(info.version);

  void App.addListener('appUrlOpen', ({ url }) => {
    if (url.startsWith(REDIRECT) && pendingAuth) {
      pendingAuth(url);
      pendingAuth = null;
      void Browser.close().catch(() => {});
      return;
    }
    deepLinkCbs.forEach((cb) => cb(url));
  });
  void Browser.addListener('browserFinished', () => {
    // The user closed the Custom Tab. The redirect may still be on its way, so wait a moment.
    setTimeout(() => {
      pendingAuth?.(null);
      pendingAuth = null;
    }, 1500);
  });

  const native: Native = {
    platform: 'android',
    os: 'android',
    version: info.version,
    redirectUri: REDIRECT,
    hasPlayers: true,
    async init() {
      // Players that run already (the page was reloaded): openPlayer on a running player only reports it as open.
      const { kinds } = await LtNative.openPlayers();
      for (const k of kinds) await native.openPlayer(k);
      if (launch?.url && !launch.url.startsWith(REDIRECT)) setTimeout(() => deepLinkCbs.forEach((cb) => cb(launch.url)), 0);
    },
    async openPlayer(kind, url) {
      await LtNative.openPlayer({ kind, url, script: await playerScript() });
    },
    sendToPlayer(kind, msg) {
      void LtNative.send({ kind, message: JSON.stringify(msg) });
    },
    onPlayerEvent(cb) {
      void LtNative.addListener('player', (e) => {
        let ev: PlayerEvent | null = null;
        if (e.type === 'message') {
          try {
            ev = { type: 'message', data: JSON.parse(e.data ?? 'null') };
          } catch {
            return;
          }
        } else if (e.type === 'opened') ev = { type: 'opened' };
        else if (e.type === 'loaded') ev = { type: 'loaded', url: e.url ?? '' };
        if (ev) cb(e.kind, ev);
      });
    },
    setLayout(kind, rect) {
      void LtNative.setLayout({ kind, rect });
    },
    async playerBack(kind) {
      return (await LtNative.back({ kind })).handled;
    },
    openSpotifyApp(trackId) {
      void LtNative.openSpotify({ trackId });
    },
    openExternal(url) {
      void Browser.open({ url });
    },
    authFlow(url) {
      pendingAuth?.(null);
      return new Promise((resolve) => {
        pendingAuth = resolve;
        void Browser.open({ url, presentationStyle: 'popover' });
      });
    },
    setJamActive(active, text) {
      void LtNative.setJamActive({ active, text });
    },
    nowPlaying(song) {
      void LtNative.nowPlaying({ song }).catch(() => {});
    },
    onMedia(cb) {
      void LtNative.addListener('media', cb);
    },
    onDeepLink(cb) {
      deepLinkCbs.push(cb);
    },
    onBack(cb) {
      void App.addListener('backButton', () => cb());
    },
    minimize() {
      void App.minimizeApp();
    },
    onUpdate: (cb) => updates.onUpdate(cb),
    installUpdate: () => updates.install(),
  };
  return native;
}
