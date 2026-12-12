/**
 * Shared by the player-site content scripts (music.youtube.com,
 * open.spotify.com): the request/reply channel to the page-world bridge, and
 * the in-page panel with the full extension UI.
 */
import { browser } from 'wxt/browser';
import { mount, unmount } from 'svelte';
import type { ContentScriptContext } from 'wxt/utils/content-script-context';
import type { EngineView, Platform } from '@lt/core';
import type { TabRequest } from './messages';
import { toBg } from './rpc';
import { createShadowRootUi } from 'wxt/utils/content-script-ui/shadow-root';
import Panel from './ui/Panel.svelte';

export interface BridgeMessage {
  type: string;
  id?: number;
  result?: unknown;
  error?: string;
  [k: string]: unknown;
}

/**
 * Talks to the page-world bridge over window.postMessage. Messages from the
 * bridge that are not replies go to `onMessage`. Commands from the engine
 * (TabRequest of `kind`) are forwarded to the bridge.
 */
export function connectBridge(kind: 'yt' | 'sp', onMessage: (d: BridgeMessage) => void) {
  let nextId = 1;
  const waiting = new Map<number, (v: { result: unknown; error?: string }) => void>();

  window.addEventListener('message', (ev) => {
    if (ev.source !== window || ev.data?.source !== 'lt-bridge') return;
    const d = ev.data as BridgeMessage;
    if (d.type === 'reply' && d.id != null) {
      waiting.get(d.id)?.({ result: d.result, error: d.error });
      waiting.delete(d.id);
    } else onMessage(d);
  });

  function call(cmd: string, args: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<unknown> {
    const id = nextId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        waiting.delete(id);
        resolve({ error: `${kind}-timeout` });
      }, timeoutMs);
      waiting.set(id, ({ result, error }) => {
        clearTimeout(timer);
        resolve(error ? { error } : result);
      });
      window.postMessage({ source: 'lt-content', id, cmd, ...args }, location.origin);
    });
  }

  /** Fire-and-forget message to the bridge (no reply). */
  function tell(cmd: string, args: Record<string, unknown> = {}) {
    window.postMessage({ source: 'lt-content', id: 0, cmd, ...args }, location.origin);
  }

  browser.runtime.onMessage.addListener((msg: unknown, _sender, sendResponse) => {
    const m = msg as TabRequest;
    if (m?.to !== 'tab' || m.type !== kind) return false;
    const { cmd, to: _to, type: _type, ...rest } = m as TabRequest & Record<string, unknown>;
    // `id` is the bridge's request id, so the track id travels as `id_`.
    const { id: trackId, ...args } = rest as Record<string, unknown>;
    if (trackId !== undefined) args.id_ = trackId;
    void call(cmd, args).then(sendResponse);
    return true;
  });

  return { call, tell };
}

export interface PanelHandle {
  refresh(): Promise<void>;
  toast(text: string): void;
}

/** Mounts the extension UI at the bottom right of the page. */
export async function mountPanel(
  ctx: ContentScriptContext,
  platform: Platform,
  onView: (view: EngineView | null, inJam: boolean) => void,
): Promise<PanelHandle> {
  const myTab = (await toBg<number | null>({ type: 'myTabId' })) ?? null;
  while (!document.body) await new Promise((r) => setTimeout(r, 50));
  let panel: PanelHandle | undefined;
  const ui = await createShadowRootUi(ctx, {
    name: 'listen-together-panel',
    position: 'inline',
    anchor: 'body',
    append: 'last',
    isolateEvents: true, // typing in our inputs must not trigger the site's shortcuts
    onMount: (container) => {
      const app = mount(Panel, { target: container, props: { myTab, platform, onView } });
      panel = app as unknown as PanelHandle;
      return app;
    },
    onRemove: (app) => app && void unmount(app),
  });
  ui.mount();
  return {
    refresh: () => panel?.refresh() ?? Promise.resolve(),
    toast: (text) => panel?.toast(text),
  };
}
