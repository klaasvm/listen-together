import { browser } from 'wxt/browser';
import type { AnyMessage, BgRequest, EngineRequest, Without } from './messages';

/** runtime.sendMessage that resolves to undefined instead of throwing when nobody listens. */
export async function send<T = unknown>(msg: AnyMessage): Promise<T | undefined> {
  try {
    return (await browser.runtime.sendMessage(msg)) as T;
  } catch {
    return undefined;
  }
}

export const toBg = <T = unknown>(msg: Without<BgRequest, 'to'>) => send<T>({ to: 'bg', ...msg } as BgRequest);

/** From UI/content: always goes through the background, which makes sure the engine exists. */
export const toEngine = <T = unknown>(msg: Without<EngineRequest, 'to'>) =>
  toBg<T>({ type: 'engine', msg: { to: 'engine', ...msg } as EngineRequest });

type Handler<M> = (msg: M, sender: Browser.runtime.MessageSender) => unknown;

/**
 * Registers a runtime message handler for one recipient. A handler may return
 * a value or a promise; `undefined` means "not handled here" so another
 * context can answer.
 */
export function listen<M extends AnyMessage>(to: M['to'], handler: Handler<M>): void {
  browser.runtime.onMessage.addListener((msg: unknown, sender, sendResponse) => {
    const m = msg as AnyMessage;
    if (!m || m.to !== to) return false;
    let out: unknown;
    try {
      out = handler(m as M, sender);
    } catch (e) {
      sendResponse({ error: String(e) });
      return false;
    }
    if (out === undefined) return false;
    Promise.resolve(out).then(
      (v) => sendResponse(v),
      (e) => sendResponse({ error: String(e) }),
    );
    return true;
  });
}
