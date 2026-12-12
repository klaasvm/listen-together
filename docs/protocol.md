# Listen Together protocol (v1)

Every client (extension, and later the Flutter app) must implement this to join the same jams.
The reference implementation is in [packages/core](../packages/core/src).

## 1. Link and keys

```
https://klaasvm.github.io/listen-together/#<secret>
```

- `secret`: 16 random bytes, base64url without padding (22 characters). It lives in the URL fragment, so browsers never send it to a server.
- The keys come from HKDF-SHA256 with input key = `secret` bytes and salt = UTF-8 `listen-together/v1`:
  - `topic` = `"lt1-" + hex(HKDF(info="topic", 16 bytes))`: the public room id
  - `key` = `HKDF(info="key", 32 bytes)`: the AES-GCM-256 key

## 2. Signaling over Nostr

- Relays (default): `relay.damus.io`, `nos.lol`, `relay.primal.net`, `relay.nostr.band`, `nostr.mom`, `relay.snort.social`. Connect to all of them and drop duplicates by event id.
- Each client generates a throwaway Nostr keypair for each session.
- Subscribe: `["REQ", <sub>, {"kinds":[25050], "#t":[topic], "since": now-30}]`
- Publish: a signed event of kind `25050` (ephemeral) with tags `[["t", topic]]`. The content is `base64url(iv[12] || AES-GCM(key, iv, JSON(message)))`.
- Ignore a message when it fails to decrypt, when it comes from yourself, when it is older than 60 s (`ts`), or when it has a `to` that is not your peer id.

Messages:

| type     | fields                           | sent by                                    |
|----------|----------------------------------|--------------------------------------------|
| `hello`  | `from, ts`                       | guest, every 3 s until it is connected     |
| `offer`  | `from, to, sid, sdp, ts`         | host, in reply to `hello`                  |
| `answer` | `from, to, sid, sdp, ts`         | guest, in reply to `offer`                 |

ICE is non-trickle: wait until candidate gathering completes (at most 3 s), then send the full SDP.
STUN: `stun.l.google.com:19302`, `stun.cloudflare.com:3478`. No TURN.

## 3. Data channel

- One ordered data channel, labelled `jam`. Every message is one JSON object.
- Topology is a star: the host is connected to every guest.
- The message types (`WireMessage` in [types.ts](../packages/core/src/types.ts)) are:

| t         | direction    | meaning                                                                  |
|-----------|--------------|--------------------------------------------------------------------------|
| `hello`   | guest→host   | `name, platform, version`: the first message after the channel opens     |
| `welcome` | host→guest   | `youId, state`                                                           |
| `state`   | host→all     | the full `JamState`. Sent on every change and every 5 s as a heartbeat   |
| `ping`    | guest→host   | `id, t0` (guest clock)                                                   |
| `pong`    | host→guest   | `id, t0, t1` (host clock)                                                |
| `action`  | guest→host   | an `Action`. The host checks permissions before applying it              |
| `profile` | guest→host   | the guest changed `name` or `platform`                                   |
| `error`   | host→guest   | `message` (for example `not-allowed`)                                    |
| `bye`     | both         | `reason`: `kicked`, `ended` or `left`                                    |

## 4. Synchronisation

- `playback = { track, playing, positionMs, updatedAt }`. Here `updatedAt` is on the **host clock**.
- Expected position: `positionMs + (hostNow - updatedAt)` while playing.
- Clock offset (NTP style): `offset = t1 - (t0 + rtt/2)`. Use the median offset of the samples with the lowest RTT.
- A guest corrects its player by seeking when the player drifts more than 1.5 s from the expected position. The host does the opposite: its player is the reference, so when it drifts (for example while buffering) the host moves the jam position to the player.
- When the user changes their own player (and the change was not caused by the client in the last 3.5 s), the client turns it into an action if the user has permission. Otherwise the client snaps the player back.
- **Read-only host** (`state.hostReadOnly = true`, for example Spotify without Premium): the host's player can be watched but not controlled. The host copies whatever its player does into the state (track, play/pause, position). Permissions are locked to "host only", `setPermissions` is refused, and the host does not advance the queue itself. Clients must not offer controls that change the music.

## 5. Tracks and cross-platform matching

- A `Track` carries `ids: { spotify?, ytmusic? }` and a stable `key`.
- A client whose platform id is missing searches for the track and sends `action: resolve {trackKey, platform, id|null}`. Anyone may do this. `null` adds the platform to `notFound`.
- **One resolver per platform.** The host does the lookups if it is on that platform. Otherwise the member on it with the earliest `joinedAt` does them (ties go to the lowest id). The resolver matches the current track and the whole queue ahead of time, one lookup at a time, about 1 s apart. Other members on that platform step in only when the current or next track is still unmatched after 5 s. A failed lookup is retried after 5 s, 10 s, 20 s and so on, at most 60 s apart.
- Matching: first ISRC (Spotify only). After that, a score from normalised title, artist and duration (±3 s). The threshold is 0.7 (see [match.ts](../packages/core/src/match.ts)).
