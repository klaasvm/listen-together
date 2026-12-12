/**
 * Runs on the GitHub Pages join page. Reads the secret from the URL fragment,
 * hands it to the extension and reports progress back to the page.
 */
import { parseLink, type EngineView } from '@lt/core';
import { toBg, toEngine } from '@/lib/rpc';

export default defineContentScript({
  matches: ['https://klaasvm.github.io/listen-together/*'],
  runAt: 'document_end',
  main() {
    const post = (data: Record<string, unknown>) => window.postMessage({ source: 'lt-extension', ...data }, location.origin);
    document.documentElement.dataset.ltExtension = '1';
    post({ type: 'present' });

    let poll: ReturnType<typeof setInterval> | undefined;

    async function report() {
      const v = await toEngine<EngineView>({ type: 'getView' });
      if (!v) return;
      const host = v.state?.members.find((m) => m.role === 'host');
      post({
        type: 'view',
        view: {
          phase: v.phase,
          role: v.role,
          jamName: v.state?.name,
          hostName: host?.name,
          members: v.state?.members.length ?? 0,
          platform: v.player.platform,
          playerStatus: v.player.status,
          endReason: v.endReason,
        },
      });
    }

    async function join() {
      const secret = parseLink(location.hash);
      if (!secret) return post({ type: 'view', view: { phase: 'invalid' } });
      post({ type: 'view', view: { phase: 'connecting' } });
      await toBg({ type: 'join', secret });
      clearInterval(poll);
      poll = setInterval(() => void report(), 1000);
      void report();
    }

    window.addEventListener('hashchange', () => void join());
    void join();
  },
});
