import { defineConfig } from 'wxt';

export default defineConfig({
  modules: ['@wxt-dev/module-svelte'],
  // The Firefox sources zip must let AMO reviewers rebuild the extension, so
  // it holds the whole monorepo (packages/core, lockfile), not just this app.
  zip: {
    sourcesRoot: '../..',
    excludeSources: ['pages/**', '.github/**', 'PLAN.txt', '**/.output/**', '**/.wxt/**', '**/node_modules/**'],
  },
  manifest: ({ browser }) => ({
    name: 'Listen Together',
    description: 'Jam together across Spotify and YouTube Music. Peer-to-peer, no account, no server.',
    permissions: ['storage', 'identity', ...(browser === 'firefox' ? [] : ['offscreen'])],
    host_permissions: [
      'https://music.youtube.com/*',
      'https://open.spotify.com/*',
      'https://api.spotify.com/*',
      'https://accounts.spotify.com/*',
    ],
    ...(browser === 'firefox'
      ? {
          web_accessible_resources: [
            { resources: ['ytmusic-bridge.js'], matches: ['https://music.youtube.com/*'] },
            { resources: ['spotify-bridge.js'], matches: ['https://open.spotify.com/*'] },
          ],
        }
      : {}),
    ...(browser === 'firefox'
      ? { browser_specific_settings: { gecko: {
            id: 'listen-together@klaasvm.github.io',
            strict_min_version: '115.0',
            // Required by AMO for new add-ons: we collect no data.
            data_collection_permissions: { required: ['none'] },
          } } }
      : {}),
  }),
});
