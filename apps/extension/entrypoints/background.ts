import { browser } from 'wxt/browser';
import { createEngineHost, type BgCall } from '@/lib/engine-host';
import type { EngineView } from '@lt/core';
import type { AnyMessage, BgRequest, EngineRequest, EngineSettings } from '@/lib/messages';
import { listen, send } from '@/lib/rpc';
import { loadSettings, SETTINGS_KEY } from '@/lib/settings';
import { SPOTIFY_SETUP_KEY, SPOTIFY_TOKEN_KEY, spotifyConnected, spotifyInfo, spotifyLogin, spotifyLogout, spotifyToken } from '@/lib/spotify-auth';

export default defineBackground(() => {
  // Chrome/Edge MV3: the service worker cannot do WebRTC, so the engine lives
  // in an offscreen document. Firefox: the background page can host it.
  const useOffscreen = !import.meta.env.FIREFOX;
  let local: ReturnType<typeof createEngineHost> | null = null;
  let creating: Promise<void> | null = null;

  async function engineSettings(): Promise<EngineSettings> {
    return { ...(await loadSettings()), spotifyConnected: await spotifyConnected() };
  }

  async function offscreenOpen(): Promise<boolean> {
    const contexts = await browser.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT' as Browser.runtime.ContextType] });
    return contexts.length > 0;
  }

  async function ensureEngine(): Promise<void> {
    if (!useOffscreen || (await offscreenOpen())) return;
    creating ??= browser.offscreen
      .createDocument({
        url: browser.runtime.getURL('/offscreen.html'),
        reasons: ['WEB_RTC' as Browser.offscreen.Reason],
        justification: 'Keeps the peer-to-peer connection of your jam alive.',
      })
      .catch((e: unknown) => {
        if (!String(e).includes('single offscreen')) throw e;
      })
      .finally(() => (creating = null));
    await creating;
  }

  async function engineCall<T = unknown>(msg: EngineRequest): Promise<T | undefined> {
    if (local) return (await local.handle(msg)) as T;
    await ensureEngine();
    // The offscreen document may need a moment to register its listener.
    for (let i = 0; i < 10; i++) {
      const res = await send<T>(msg);
      if (res !== undefined) return res;
      await new Promise((r) => setTimeout(r, 100));
    }
    return undefined;
  }

  async function handle(msg: BgRequest): Promise<unknown> {
    switch (msg.type) {
      case 'myTabId':
        return null; // answered in the listener, which knows the sender
      case 'ensureEngine':
        await ensureEngine();
        return true;
      case 'getEngineSettings':
        return engineSettings();
      case 'engine':
        return engineCall(msg.msg);
      case 'join':
        return engineCall({ to: 'engine', type: 'join', secret: msg.secret });
      case 'toTab':
        try {
          return (await browser.tabs.sendMessage(msg.tabId, msg.msg)) ?? null;
        } catch (e) {
          return { error: String(e) };
        }
      case 'spotifyToken':
        return spotifyToken();
      case 'spotifyLogin':
        try {
          await spotifyLogin();
          return { ok: true };
        } catch (e) {
          return { ok: false, error: e instanceof Error ? e.message : String(e) };
        }
      case 'spotifyLogout':
        await spotifyLogout();
        return { ok: true };
      case 'openSpotify': {
        const tabs = await browser.tabs.query({ url: 'https://open.spotify.com/*' });
        if (tabs.length) return true;
        const url = msg.trackId ? `https://open.spotify.com/track/${msg.trackId}` : 'https://open.spotify.com/';
        await browser.tabs.create({ url, active: true });
        return true;
      }
      case 'spotifyInfo':
        return spotifyInfo();
      case 'spotifySetupStart':
        await browser.storage.local.set({ [SPOTIFY_SETUP_KEY]: Date.now() });
        await browser.tabs.create({ url: 'https://developer.spotify.com/dashboard/create', active: true });
        return true;
      case 'openYtMusic': {
        const tabs = await browser.tabs.query({ url: 'https://music.youtube.com/*' });
        if (tabs.length) return true;
        const url = msg.videoId ? `https://music.youtube.com/watch?v=${msg.videoId}` : 'https://music.youtube.com/';
        await browser.tabs.create({ url, active: true });
        return true;
      }
    }
  }

  const bgCall: BgCall = async <T,>(msg: BgRequest) => (await handle(msg)) as T;

  if (!useOffscreen) {
    local = createEngineHost(bgCall);
    listen<EngineRequest>('engine', (m, sender) =>
    local!.handle(m.type === 'ytReport' || m.type === 'spReport' ? { ...m, tabId: sender.tab?.id } : m),
  );
  }
  listen<BgRequest>('bg', (m, sender) => (m.type === 'myTabId' ? (sender.tab?.id ?? null) : handle(m)));

  // Keep the engine's copy of the settings up to date.
  browser.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !(SETTINGS_KEY in changes || SPOTIFY_TOKEN_KEY in changes)) return;
    void (async () => {
      if (useOffscreen && !(await offscreenOpen())) return;
      await engineCall({ to: 'engine', type: 'settings', settings: await engineSettings() });
    })();
  });

  // Updates: by default the browser restarts the extension as soon as a new
  // version is downloaded, which would drop a running jam. Listening to
  // onUpdateAvailable postpones that; we reload once no jam is active.
  const jamPhase = (view: EngineView | undefined) => !!view && view.phase !== 'idle' && view.phase !== 'ended';
  let updatePending = false;

  async function applyUpdateWhenIdle(): Promise<void> {
    if (!updatePending) return;
    if (useOffscreen && !(await offscreenOpen())) return browser.runtime.reload();
    if (!jamPhase(await engineCall<EngineView>({ to: 'engine', type: 'getView' }))) browser.runtime.reload();
  }

  browser.runtime.onUpdateAvailable.addListener(() => {
    updatePending = true;
    void applyUpdateWhenIdle();
  });
  // The offscreen engine (Chrome/Edge) broadcasts every view change: react as soon as a jam ends.
  browser.runtime.onMessage.addListener((msg: unknown) => {
    const m = msg as AnyMessage;
    if (updatePending && m?.to === 'ui' && m.type === 'view' && !jamPhase(m.view)) void applyUpdateWhenIdle();
    return false;
  });
  setInterval(() => void applyUpdateWhenIdle(), 60_000);
});
