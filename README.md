# Listen Together

Jam with friends across **Spotify** and **YouTube Music**, in sync, peer-to-peer.
No account and no server: the jam lives in a short, encrypted link.

```
https://klaasvm.github.io/listen-together/#k7Qp2xVfL9mWz3RtYb8NcA
```

- Mixed jams: the host can play on Spotify while a guest listens along on YouTube Music.
- The host decides who may play/pause, skip, seek, add to the queue, and so on.
- WebRTC peer-to-peer. Signaling runs over public Nostr relays and is end-to-end encrypted with the key in the link.

See [PLAN.txt](PLAN.txt) for the roadmap and [docs/protocol.md](docs/protocol.md) for the protocol.

## Repo layout

```
packages/core      shared TypeScript: link/crypto, Nostr signaling, WebRTC, jam state, sync engine, matching
apps/extension     browser extension (Chrome, Edge, Firefox) built with WXT + Svelte
pages/             the GitHub Pages join page (it only hands the link to the extension)
docs/              protocol spec
```

## Development

```bash
npm install
npm test              # core unit tests
LIVE=1 npm test       # also the test against real Nostr relays
npm run check         # type checking
npm run dev           # extension dev mode (Chrome, auto-reload)
npm run dev:firefox
npm run build         # production builds -> apps/extension/.output/
```

### Loading the extension by hand

- **Chrome / Edge**: open `chrome://extensions` (or `edge://extensions`), enable *Developer mode*, choose *Load unpacked*, and pick `apps/extension/.output/chrome-mv3` (or `edge-mv3`).
- **Firefox**: open `about:debugging#/runtime/this-firefox`, choose *Load Temporary Add-on*, and pick `apps/extension/.output/firefox-mv2/manifest.json`.

### Spotify setup (developers / testers)

1. Create an app on <https://developer.spotify.com/dashboard> and select **Web API**.
2. In the extension, open ⚙️ Settings and copy the **Redirect URI**. Add it to the Spotify app.
3. Paste the app's **Client ID** in Settings and click *Connect Spotify*.

You need Spotify Premium to control playback. While the Spotify app is in *Development Mode*, every user must be added in the dashboard.
The redirect URI depends on the extension ID. For an unpacked extension that ID stays the same as long as you load it from the same folder.

### YouTube Music

Keep a `music.youtube.com` tab open (a free or Premium account both work). YouTube Music has no official API, so the extension controls the player in that tab.

## License

[MIT](LICENSE)
