/**
 * Serverless signaling over public Nostr relays.
 *
 * Every peer uses a throwaway Nostr key. Messages are ephemeral events
 * (kind 25050, relays do not store them) tagged with the room topic, and their
 * content is AES-GCM encrypted with the room key, so relays only see noise.
 * Several relays are used at once; duplicates are dropped by event id.
 */
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { decrypt, encrypt, type RoomKeys } from './link';

export const SIGNAL_KIND = 25050;
export const DEFAULT_RELAYS = [
  'wss://relay.damus.io',
  'wss://nos.lol',
  'wss://relay.primal.net',
  'wss://relay.nostr.band',
  'wss://nostr.mom',
  'wss://relay.snort.social',
];
const MAX_AGE_MS = 60_000;

export type SignalMessage =
  | { type: 'hello'; from: string; ts: number }
  | { type: 'offer'; from: string; to: string; sid: string; sdp: string; ts: number }
  | { type: 'answer'; from: string; to: string; sid: string; sdp: string; ts: number };

type Unsent<T> = T extends unknown ? Omit<T, 'from' | 'ts'> : never;

export interface SignalingOptions {
  keys: RoomKeys;
  peerId: string;
  relays?: string[];
  onMessage: (msg: SignalMessage) => void;
  onStatus?: (connectedRelays: number) => void;
}

interface RelayConn {
  url: string;
  ws: WebSocket | null;
  retry: number;
  timer?: ReturnType<typeof setTimeout>;
}

export class NostrSignaling {
  private sk = generateSecretKey();
  private pk = getPublicKey(this.sk);
  private conns: RelayConn[];
  private seen = new Set<string>();
  private subId = Math.random().toString(36).slice(2, 10);
  private stopped = false;

  constructor(private opts: SignalingOptions) {
    this.conns = (opts.relays ?? DEFAULT_RELAYS).map((url) => ({ url, ws: null, retry: 0 }));
  }

  start(): void {
    this.stopped = false;
    for (const c of this.conns) this.connect(c);
  }

  stop(): void {
    this.stopped = true;
    for (const c of this.conns) {
      clearTimeout(c.timer);
      c.ws?.close();
      c.ws = null;
    }
    this.reportStatus();
  }

  get connectedRelays(): number {
    return this.conns.filter((c) => c.ws?.readyState === WebSocket.OPEN).length;
  }

  async send(msg: Unsent<SignalMessage>): Promise<void> {
    const full = { ...msg, from: this.opts.peerId, ts: Date.now() };
    const content = await encrypt(this.opts.keys.key, full);
    const event = finalizeEvent(
      {
        kind: SIGNAL_KIND,
        created_at: Math.floor(Date.now() / 1000),
        tags: [['t', this.opts.keys.topic]],
        content,
      },
      this.sk,
    );
    const frame = JSON.stringify(['EVENT', event]);
    for (const c of this.conns) {
      if (c.ws?.readyState === WebSocket.OPEN) c.ws.send(frame);
    }
  }

  private reportStatus() {
    this.opts.onStatus?.(this.connectedRelays);
  }

  private connect(c: RelayConn) {
    if (this.stopped) return;
    let ws: WebSocket;
    try {
      ws = new WebSocket(c.url);
    } catch {
      return this.scheduleReconnect(c);
    }
    c.ws = ws;
    ws.onopen = () => {
      c.retry = 0;
      const filter = { kinds: [SIGNAL_KIND], '#t': [this.opts.keys.topic], since: Math.floor(Date.now() / 1000) - 30 };
      ws.send(JSON.stringify(['REQ', this.subId, filter]));
      this.reportStatus();
    };
    ws.onmessage = (ev) => void this.handle(String(ev.data));
    ws.onclose = () => {
      if (c.ws === ws) c.ws = null;
      this.reportStatus();
      this.scheduleReconnect(c);
    };
    ws.onerror = () => ws.close();
  }

  private scheduleReconnect(c: RelayConn) {
    if (this.stopped) return;
    clearTimeout(c.timer);
    const delay = Math.min(30_000, 1000 * 2 ** c.retry++);
    c.timer = setTimeout(() => this.connect(c), delay);
  }

  private async handle(raw: string) {
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch {
      return;
    }
    if (!Array.isArray(data) || data[0] !== 'EVENT') return;
    const event = data[2] as { id?: string; pubkey?: string; kind?: number; content?: string };
    if (!event?.id || event.kind !== SIGNAL_KIND || event.pubkey === this.pk || typeof event.content !== 'string') return;
    if (this.seen.has(event.id)) return;
    this.seen.add(event.id);
    if (this.seen.size > 2000) this.seen = new Set([...this.seen].slice(-1000));
    // Decryption with the room key authenticates the message (AES-GCM).
    const msg = await decrypt<SignalMessage>(this.opts.keys.key, event.content);
    if (!msg || typeof msg.from !== 'string' || msg.from === this.opts.peerId) return;
    if (Math.abs(Date.now() - msg.ts) > MAX_AGE_MS) return;
    if ('to' in msg && msg.to !== this.opts.peerId) return;
    this.opts.onMessage(msg);
  }
}
