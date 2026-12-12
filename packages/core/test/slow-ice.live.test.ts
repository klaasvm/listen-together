/**
 * Regression: when ICE gathering is slow (as in Firefox), repeated guest
 * hellos used to start a second offer and the handshake never finished.
 * An unreachable STUN server makes gathering take the full timeout.
 */
import { RTCPeerConnection } from 'node-datachannel/polyfill';
import { expect, it } from 'vitest';
import { JamEngine, type EngineView } from '../src';

(globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection ??= RTCPeerConnection;

const slowIce = [{ urls: 'stun:10.255.255.1:3478' }];
const make = (name: string) => {
  let view: EngineView | null = null;
  const e = new JamEngine({
    profile: () => ({ name, platform: 'ytmusic' }),
    adapter: () => null,
    onChange: (v) => (view = v),
    iceServers: slowIce,
  });
  return { e, view: () => view! };
};

it('connects even when ICE gathering is slow', async () => {
  const host = make('Host');
  const guest = make('Guest');
  const secret = await host.e.host();
  await guest.e.join(secret);
  const start = Date.now();
  while (guest.view().phase !== 'connected') {
    if (Date.now() - start > 30_000) {
      console.log('host log:\n' + host.view().log.join('\n'));
      console.log('guest log:\n' + guest.view().log.join('\n'));
      throw new Error('timeout');
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  console.log(`connected in ${Date.now() - start} ms\n` + guest.view().log.join('\n'));
  expect(host.view().state!.members).toHaveLength(2);
  host.e.leave();
  guest.e.leave();
}, 45_000);
