// Chrome/Edge only: hosts the jam engine (WebRTC needs a DOM context).
import { createEngineHost } from '@/lib/engine-host';
import type { EngineRequest } from '@/lib/messages';
import { listen, send } from '@/lib/rpc';

const host = createEngineHost((msg) => send(msg));
listen<EngineRequest>('engine', (m, sender) =>
    host.handle(m.type === 'ytReport' || m.type === 'spReport' ? { ...m, tabId: sender.tab?.id } : m),
  );
