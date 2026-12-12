/**
 * WebRTC data-channel link between two peers, plus the room logic that pairs
 * peers via signaling. Star topology: guests only connect to the host.
 *
 * We use non-trickle ICE (wait for candidate gathering, then send one SDP),
 * which keeps signaling down to a single offer and answer.
 */
import { NostrSignaling, type SignalMessage } from './signaling';
import { randomId, type RoomKeys } from './link';
import type { WireMessage } from './types';

export const DEFAULT_ICE: RTCIceServer[] = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
  { urls: 'stun:stun.cloudflare.com:3478' },
];
const GATHER_TIMEOUT_MS = 3000;
const CONNECT_TIMEOUT_MS = 20_000;

async function gathered(pc: RTCPeerConnection): Promise<string> {
  if (pc.iceGatheringState !== 'complete') {
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, GATHER_TIMEOUT_MS);
      pc.addEventListener('icegatheringstatechange', () => {
        if (pc.iceGatheringState === 'complete') {
          clearTimeout(t);
          resolve();
        }
      });
    });
  }
  return pc.localDescription!.sdp;
}

export class PeerLink {
  onMessage: (msg: WireMessage) => void = () => {};
  onOpen: () => void = () => {};
  onClose: () => void = () => {};
  private dc: RTCDataChannel | null = null;
  private closed = false;

  /** Diagnostics hook (ICE/connection state changes). */
  onLog: (line: string) => void = () => {};

  private constructor(public readonly remoteId: string, private pc: RTCPeerConnection) {
    pc.addEventListener('iceconnectionstatechange', () => this.onLog(`ICE: ${pc.iceConnectionState}`));
    pc.addEventListener('connectionstatechange', () => {
      this.onLog(`connection: ${pc.connectionState}`);
      if (['failed', 'closed', 'disconnected'].includes(pc.connectionState)) {
        // 'disconnected' can recover; give it a moment.
        if (pc.connectionState === 'disconnected') {
          setTimeout(() => pc.connectionState === 'disconnected' && this.close(), 5000);
        } else this.close();
      }
    });
  }

  private attach(dc: RTCDataChannel) {
    this.dc = dc;
    dc.onopen = () => this.onOpen();
    dc.onclose = () => this.close();
    dc.onmessage = (ev) => {
      try {
        this.onMessage(JSON.parse(String(ev.data)) as WireMessage);
      } catch {
        /* ignore malformed */
      }
    };
  }

  static async offer(remoteId: string, iceServers: RTCIceServer[]): Promise<{ link: PeerLink; sdp: string }> {
    const pc = new RTCPeerConnection({ iceServers });
    const link = new PeerLink(remoteId, pc);
    link.attach(pc.createDataChannel('jam', { ordered: true }));
    await pc.setLocalDescription(await pc.createOffer());
    return { link, sdp: await gathered(pc) };
  }

  static async answer(remoteId: string, offerSdp: string, iceServers: RTCIceServer[]): Promise<{ link: PeerLink; sdp: string }> {
    const pc = new RTCPeerConnection({ iceServers });
    const link = new PeerLink(remoteId, pc);
    pc.ondatachannel = (ev) => link.attach(ev.channel);
    await pc.setRemoteDescription({ type: 'offer', sdp: offerSdp });
    await pc.setLocalDescription(await pc.createAnswer());
    return { link, sdp: await gathered(pc) };
  }

  async accept(answerSdp: string): Promise<void> {
    await this.pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });
  }

  get open(): boolean {
    return this.dc?.readyState === 'open';
  }

  send(msg: WireMessage): void {
    if (this.open) this.dc!.send(JSON.stringify(msg));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.dc?.close();
      this.pc.close();
    } catch {
      /* already closed */
    }
    this.onClose();
  }
}

export interface RoomOptions {
  keys: RoomKeys;
  peerId: string;
  role: 'host' | 'guest';
  relays?: string[];
  iceServers?: RTCIceServer[];
  /** A data channel to a peer is open. */
  onPeer: (link: PeerLink) => void;
  /** Diagnostics: what is happening during connection setup. */
  onLog?: (line: string) => void;
  onRelayStatus?: (connected: number) => void;
}

/**
 * Host: answers every `hello` with an offer.
 * Guest: sends `hello` until the host's offer arrives and the channel opens.
 */
export class Room {
  private signaling: NostrSignaling;
  /** One negotiation per remote peer; `link` is null while the offer/answer is being prepared. */
  private pending = new Map<string, { sid: string; link: PeerLink | null; at: number }>();
  private hellosSent = 0;
  private relaysUp = 0;
  private helloTimer?: ReturnType<typeof setInterval>;
  private connected = false;

  constructor(private opts: RoomOptions) {
    this.signaling = new NostrSignaling({
      keys: opts.keys,
      peerId: opts.peerId,
      relays: opts.relays,
      onMessage: (m) => void this.onSignal(m),
      onStatus: (n) => {
        // Guest: say hello as soon as the first relay is up instead of waiting for the next tick.
        if (n > 0 && this.relaysUp === 0 && this.opts.role === 'guest' && !this.connected && this.helloTimer) {
          void this.signaling.send({ type: 'hello' });
        }
        this.relaysUp = n;
        opts.onRelayStatus?.(n);
      },
    });
  }

  get relays(): number {
    return this.signaling.connectedRelays;
  }

  start(): void {
    this.signaling.start();
    if (this.opts.role === 'guest') this.startHello();
  }

  stop(): void {
    clearInterval(this.helloTimer);
    this.signaling.stop();
    for (const p of this.pending.values()) p.link?.close();
    this.pending.clear();
  }

  /** Guest: call when the link to the host dropped, to look for it again. */
  reconnect(): void {
    this.connected = false;
    this.signaling.start();
    this.startHello();
  }

  private startHello() {
    clearInterval(this.helloTimer);
    const hello = () => {
      if (this.connected) return;
      if (this.hellosSent++ % 5 === 0) this.log(`hello sent (${this.hellosSent}) via ${this.signaling.connectedRelays} relays`);
      void this.signaling.send({ type: 'hello' });
    };
    hello();
    this.helloTimer = setInterval(hello, 3000);
  }

  private log(line: string) {
    this.opts.onLog?.(line);
  }

  private get ice() {
    return this.opts.iceServers ?? DEFAULT_ICE;
  }

  private track(link: PeerLink, sid: string) {
    this.pending.set(link.remoteId, { sid, link, at: Date.now() });
    const short = link.remoteId.slice(0, 4);
    link.onLog = (l) => this.log(`[${short}] ${l}`);
    const timeout = setTimeout(() => {
      if (!link.open) {
        this.log(`[${short}] timed out`);
        link.close();
      }
    }, CONNECT_TIMEOUT_MS);
    link.onOpen = () => {
      clearTimeout(timeout);
      this.log(`[${short}] channel open`);
      this.pending.delete(link.remoteId);
      if (this.opts.role === 'guest') {
        this.connected = true;
        clearInterval(this.helloTimer);
        // The host link is up; stop talking to relays until we need them again.
        this.signaling.stop();
      }
      this.opts.onPeer(link);
    };
    const prevClose = link.onClose;
    link.onClose = () => {
      clearTimeout(timeout);
      if (this.pending.get(link.remoteId)?.link === link) this.pending.delete(link.remoteId);
      prevClose();
    };
  }

  private async onSignal(m: SignalMessage) {
    const short = m.from.slice(0, 4);
    if (this.opts.role === 'host') {
      if (m.type === 'hello') {
        const p = this.pending.get(m.from);
        if (p && Date.now() - p.at < CONNECT_TIMEOUT_MS) return; // already negotiating
        p?.link?.close();
        // Reserve before the (slow) ICE gathering, so repeated hellos don't start a second offer.
        const sid = randomId(6);
        this.pending.set(m.from, { sid, link: null, at: Date.now() });
        this.log(`[${short}] hello received, preparing offer`);
        const { link, sdp } = await PeerLink.offer(m.from, this.ice);
        if (this.pending.get(m.from)?.sid !== sid) return link.close();
        this.track(link, sid);
        this.log(`[${short}] offer sent (${describeCandidates(sdp)})`);
        await this.signaling.send({ type: 'offer', to: m.from, sid, sdp });
      } else if (m.type === 'answer') {
        const p = this.pending.get(m.from);
        if (!p?.link || p.sid !== m.sid) return; // stale answer
        this.log(`[${short}] answer received (${describeCandidates(m.sdp)})`);
        await p.link.accept(m.sdp).catch((e) => {
          this.log(`[${short}] answer rejected: ${e}`);
          p.link?.close();
        });
      }
    } else if (m.type === 'offer' && !this.connected) {
      const old = this.pending.get(m.from);
      if (old?.sid === m.sid) return; // duplicate
      old?.link?.close();
      this.pending.set(m.from, { sid: m.sid, link: null, at: Date.now() });
      this.log(`[${short}] offer received (${describeCandidates(m.sdp)})`);
      const { link, sdp } = await PeerLink.answer(m.from, m.sdp, this.ice);
      if (this.pending.get(m.from)?.sid !== m.sid) return link.close();
      this.track(link, m.sid);
      this.log(`[${short}] answer sent (${describeCandidates(sdp)})`);
      await this.signaling.send({ type: 'answer', to: m.from, sid: m.sid, sdp });
    }
  }
}

/** "2 host (mDNS), 1 srflx" - which ICE candidates an SDP carries. */
export function describeCandidates(sdp: string): string {
  const counts: Record<string, number> = {};
  let mdns = 0;
  for (const line of sdp.split(/\r?\n/)) {
    const m = /^a=candidate:\S+ \d+ \S+ \d+ (\S+) \d+ typ (\w+)/.exec(line);
    if (!m) continue;
    counts[m[2]!] = (counts[m[2]!] ?? 0) + 1;
    if (m[1]!.endsWith('.local')) mdns++;
  }
  const parts = Object.entries(counts).map(([k, v]) => `${v} ${k}`);
  if (mdns) parts.push(`${mdns} mDNS`);
  return parts.join(', ') || 'no candidates';
}
