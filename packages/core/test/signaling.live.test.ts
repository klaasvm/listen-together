import { expect, it } from 'vitest';
import { NostrSignaling, deriveRoomKeys, newSecret, type SignalMessage } from '../src';

it('two peers exchange messages via public relays', async () => {
  const keys = await deriveRoomKeys(newSecret());
  const got: SignalMessage[] = [];
  const a = new NostrSignaling({ keys, peerId: 'A', onMessage: (m) => got.push(m) });
  const b = new NostrSignaling({ keys, peerId: 'B', onMessage: () => {} });
  a.start();
  b.start();
  await new Promise((r) => setTimeout(r, 2500));
  console.log('relays connected', a.connectedRelays, b.connectedRelays);
  await b.send({ type: 'hello' });
  await new Promise((r) => setTimeout(r, 2500));
  a.stop();
  b.stop();
  expect(got.some((m) => m.type === 'hello' && m.from === 'B')).toBe(true);
}, 15_000);
