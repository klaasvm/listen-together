/**
 * open.spotify.com content script: relays between the page bridge (which
 * drives the Spotify web player) and the jam engine, and shows the extension
 * UI in the page.
 */
import type { YtReport } from '@/lib/messages';
import { send } from '@/lib/rpc';
import { connectBridge, mountPanel } from '@/lib/page-ui';
import '@/lib/ui/style.css';
import '@/lib/ui/panel.css';

export default defineContentScript({
  matches: ['https://open.spotify.com/*'],
  // Early, so the Firefox bridge can see the web player's first requests.
  runAt: 'document_start',
  cssInjectionMode: 'ui',
  async main(ctx) {
    if (import.meta.env.FIREFOX) await injectScript('/spotify-bridge.js', { keepInDom: true });
    connectBridge('sp', (d) => {
      if (d.type === 'report' && d.report) void send({ to: 'engine', type: 'spReport', report: d.report as YtReport });
    });
    await mountPanel(ctx, 'spotify', () => {});
  },
});
