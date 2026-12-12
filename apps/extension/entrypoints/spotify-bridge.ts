// Firefox: page-world bridge for the Spotify web player, injected by spotify.content.ts.
import { runSpotifyBridge } from '@/lib/spotify-page';

export default defineUnlistedScript({
  include: ['firefox'],
  main: () => runSpotifyBridge(),
});
