// Chrome/Edge: page-world bridge as a MAIN-world content script (no script
// injection, so YouTube's CSP / Trusted Types do not get in the way).
import { runYtMusicBridge } from '@/lib/ytmusic-page';

export default defineContentScript({
  matches: ['https://music.youtube.com/*'],
  runAt: 'document_idle',
  world: 'MAIN',
  include: ['chrome', 'edge'],
  main: () => runYtMusicBridge(),
});
