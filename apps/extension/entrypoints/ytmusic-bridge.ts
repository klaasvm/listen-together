// Firefox: page-world bridge, injected by ytmusic.content.ts.
import { runYtMusicBridge } from '@/lib/ytmusic-page';

export default defineUnlistedScript({
  include: ['firefox'],
  main: () => runYtMusicBridge(),
});
