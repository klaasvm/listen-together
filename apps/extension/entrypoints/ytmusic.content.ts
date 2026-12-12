/**
 * music.youtube.com content script: injects the page bridge, relays between
 * it and the jam engine, and shows the extension UI in the page.
 */
import type { EngineView, Track } from '@lt/core';
import type { YtCandidate, YtReport } from '@/lib/messages';
import { send, toEngine } from '@/lib/rpc';
import { errorText, t } from '@/lib/i18n';
import { connectBridge, mountPanel, type BridgeMessage } from '@/lib/page-ui';
import '@/lib/ui/style.css';
import '@/lib/ui/panel.css';

export default defineContentScript({
  matches: ['https://music.youtube.com/*'],
  runAt: 'document_idle',
  cssInjectionMode: 'ui',
  async main(ctx) {
    if (import.meta.env.FIREFOX) await injectScript('/ytmusic-bridge.js', { keepInDom: true });

    const bridge = connectBridge('yt', (d) => {
      if (d.type === 'report' && d.report) void send({ to: 'engine', type: 'ytReport', report: d.report as YtReport });
      else if (d.type === 'native') void onNative(d);
    });

    let view: EngineView | null = null;
    const panel = await mountPanel(ctx, 'ytmusic', (v, inJam) => {
      view = v;
      // Tell the bridge whether to route YT Music's own queue/next buttons to the jam.
      bridge.tell('jamState', { inJam, queueLength: v?.state?.queue.length ?? 0 });
    });

    async function onNative(d: BridgeMessage) {
      const c = d.candidate as YtCandidate | undefined;
      if (d.action === 'queueAdd' && c) {
        const track: Track = {
          key: `ytmusic:${c.id}`,
          title: c.title,
          artists: c.artists,
          album: c.album,
          durationMs: c.durationMs ?? 0,
          artwork: c.artwork,
          ids: { ytmusic: c.id },
        };
        const before = view?.error;
        const v = await toEngine<EngineView>({ type: 'userQueued', track, next: !!d.next });
        panel.toast(v?.error && v.error !== before ? errorText(v.error) : `${t('addedToJam')}: ${c.title}`);
      } else if (d.action === 'next' || d.action === 'prev') {
        await toEngine({ type: 'dispatch', action: { type: d.action } });
      }
      void panel.refresh();
    }
  },
});
