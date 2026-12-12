// Chrome/Edge: page-world bridge for the Spotify web player, as a MAIN-world
// content script at document_start (so it sees the player's first requests).
import { runSpotifyBridge } from '@/lib/spotify-page';

export default defineContentScript({
  matches: ['https://open.spotify.com/*'],
  runAt: 'document_start',
  world: 'MAIN',
  include: ['chrome', 'edge'],
  main: () => runSpotifyBridge(),
});
