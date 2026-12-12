/**
 * developer.spotify.com helper: fills in the "Create app" form for Listen
 * Together and picks up the Client ID of the app afterwards, so nobody has to
 * copy anything by hand. The user still ticks Spotify's terms and clicks Save.
 *
 * The dashboard is a React app whose markup we don't control: everything here
 * is best effort, with copy buttons as the fallback.
 */
import { browser } from 'wxt/browser';
import { toBg } from '@/lib/rpc';
import { loadSettings, saveSettings } from '@/lib/settings';
import { parseClientId, SPOTIFY_SETUP_KEY, type SpotifyInfo } from '@/lib/spotify-auth';
import { errorText, t } from '@/lib/i18n';

const APP_NAME = 'Listen Together';
const APP_DESCRIPTION = 'Personal app to listen together with friends (Listen Together browser extension).';
/** The user clicked "Open Spotify Developer" this recently: we may take over a new app's Client ID by ourselves. */
const SETUP_WINDOW_MS = 30 * 60 * 1000;

const CSS = `
:host { all: initial; }
.box { position: fixed; right: 20px; bottom: 20px; z-index: 2147483000; width: 330px; padding: 14px;
  background: #0e0f13; color: #f2f3f7; border: 1px solid #2a2d38; border-radius: 16px;
  box-shadow: 0 12px 40px rgba(0,0,0,.55); font: 13px/1.45 system-ui, sans-serif; display: flex; flex-direction: column; gap: 10px; }
.head { display: flex; align-items: center; gap: 8px; font-weight: 700; font-size: 14px; }
.head span { flex: 1; }
.x { all: unset; cursor: pointer; color: #9aa0b4; padding: 0 4px; }
.muted { color: #9aa0b4; font-size: 12px; }
.ok { color: #22c55e; font-weight: 600; }
.bad { color: #fca5a5; font-size: 12px; }
button.main { all: unset; cursor: pointer; text-align: center; padding: 9px 12px; border-radius: 10px;
  background: #8b5cf6; color: white; font-weight: 600; }
button.main:hover { filter: brightness(1.15); }
.field { display: flex; flex-direction: column; gap: 3px; }
.row { display: flex; gap: 6px; }
.row code { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 6px 8px;
  background: #1f222b; border: 1px solid #2a2d38; border-radius: 8px; font: 12px ui-monospace, monospace; }
.row button { all: unset; cursor: pointer; padding: 6px 9px; border-radius: 8px; background: #1f222b; }
`;

type Child = Node | string | null | undefined | false;
function h(tag: string, attrs: Record<string, string> = {}, ...children: Child[]): HTMLElement {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  for (const c of children) if (c) el.append(c);
  return el;
}

/** Sets a value so that React notices it (native setter + input event). */
function setValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

/** The form control a label (matching `re`) belongs to. */
function fieldByLabel(re: RegExp, selector = 'input, textarea'): HTMLInputElement | HTMLTextAreaElement | null {
  for (const label of document.querySelectorAll('label')) {
    if (!re.test(label.textContent ?? '')) continue;
    const byFor = label.htmlFor ? document.getElementById(label.htmlFor) : null;
    const el = (byFor?.matches(selector) ? byFor : null) ?? label.querySelector(selector) ?? label.parentElement?.querySelector(selector);
    if (el) return el as HTMLInputElement | HTMLTextAreaElement;
  }
  return null;
}

function fieldByAttr(re: RegExp, selector = 'input, textarea'): HTMLInputElement | HTMLTextAreaElement | null {
  for (const el of document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(selector)) {
    const hay = `${el.id} ${el.name} ${el.getAttribute('placeholder') ?? ''} ${el.getAttribute('aria-label') ?? ''}`;
    if (re.test(hay)) return el;
  }
  return null;
}

const nameField = () => fieldByLabel(/app name/i) ?? fieldByAttr(/app.?name|^\s*name\b/i);
const descriptionField = () => fieldByLabel(/description/i) ?? fieldByAttr(/description/i);
const redirectField = () => fieldByLabel(/redirect/i) ?? fieldByAttr(/redirect/i);

/** Fills in what it can find. Returns the parts it could not. */
async function fillForm(redirectUri: string): Promise<string[]> {
  const missing: string[] = [];
  const name = nameField();
  if (name) setValue(name, APP_NAME);
  else missing.push('name');
  const desc = descriptionField();
  if (desc) setValue(desc, APP_DESCRIPTION);
  else missing.push('description');

  const redirect = redirectField();
  const alreadyAdded = document.body.textContent?.includes(redirectUri);
  if (alreadyAdded) {
    // nothing to do
  } else if (redirect) {
    setValue(redirect, redirectUri);
    // The dashboard keeps redirect URIs in a list: press its "Add" button.
    await new Promise((r) => setTimeout(r, 150));
    let scope: HTMLElement | null = redirect.parentElement;
    let add: HTMLButtonElement | undefined;
    for (let i = 0; i < 4 && scope && !add; i++, scope = scope.parentElement) {
      add = [...scope.querySelectorAll('button')].find((b) => /^\s*add\s*$/i.test(b.textContent ?? ''));
    }
    if (add) add.click();
    else redirect.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
  } else missing.push('redirect');

  // "Which API/SDKs are you planning to use?" → Web API. The terms checkbox stays the user's.
  for (const label of document.querySelectorAll('label')) {
    if (/^\s*web api\s*$/i.test(label.textContent ?? '')) {
      const box = (label.htmlFor ? document.getElementById(label.htmlFor) : null) ?? label.querySelector('input[type=checkbox]');
      if (box instanceof HTMLInputElement && !box.checked) box.click();
    }
  }
  return missing;
}

export default defineContentScript({
  matches: ['https://developer.spotify.com/*'],
  runAt: 'document_idle',
  async main() {
    const info = await toBg<SpotifyInfo>({ type: 'spotifyInfo' });
    if (!info) return;

    const host = document.createElement('div');
    const root = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = CSS;
    const box = h('div', { class: 'box' });
    root.append(style, box);
    let dismissed = false;
    let shownFor = '';

    function show(...content: Child[]) {
      if (dismissed) return;
      const close = h('button', { class: 'x', title: '×' }, '✕');
      close.onclick = () => {
        dismissed = true;
        host.remove();
      };
      box.replaceChildren(h('div', { class: 'head' }, h('span', {}, `🎧 ${t('spHelperTitle')}`), close), ...content.filter((c): c is Node | string => !!c));
      if (!host.isConnected) document.documentElement.append(host);
    }

    function copyRow(label: string, value: string) {
      const btn = h('button', { title: 'Copy' }, '📋');
      btn.onclick = async () => {
        await navigator.clipboard.writeText(value);
        btn.textContent = '✓';
        setTimeout(() => (btn.textContent = '📋'), 1200);
      };
      return h('div', { class: 'field' }, h('span', { class: 'muted' }, label), h('div', { class: 'row' }, h('code', {}, value), btn));
    }

    function button(text: string, onClick: () => void) {
      const b = h('button', { class: 'main' }, text);
      b.onclick = onClick;
      return b;
    }

    function createPage() {
      const status = h('div', { class: 'muted' }, t('spHelperIntro'));
      const fill = button(t('spHelperFill'), async () => {
        const missing = await fillForm(info!.redirectUri);
        status.className = missing.length ? 'bad' : 'ok';
        status.textContent = missing.length ? t('spHelperPartial') : t('spHelperFilled');
      });
      show(
        status,
        fill,
        copyRow(t('appName'), APP_NAME),
        copyRow(t('appDescription'), APP_DESCRIPTION),
        copyRow(t('redirectUri'), info!.redirectUri),
      );
      // Try right away once the form is there; the button stays for a retry.
      const start = Date.now();
      const wait = setInterval(() => {
        if (nameField()) {
          clearInterval(wait);
          fill.click();
        } else if (Date.now() - start > 15_000) clearInterval(wait);
      }, 500);
    }

    async function connectButton(): Promise<HTMLElement> {
      const out = h('div', { class: 'muted' });
      const b = button(t('spHelperLogin'), async () => {
        out.className = 'muted';
        out.textContent = '…';
        const res = await toBg<{ ok: boolean; error?: string }>({ type: 'spotifyLogin' });
        const now = await toBg<SpotifyInfo>({ type: 'spotifyInfo' });
        if (res?.ok && now?.connected) {
          show(
            h('div', { class: 'ok' }, `${t('spConnectedAs')} ${now.account?.name ?? 'Spotify'}`),
            now.account && !now.account.premium ? h('div', { class: 'bad' }, t('spNoPremium')) : null,
            h('div', { class: 'muted' }, t('spHelperDone')),
          );
        } else {
          out.className = 'bad';
          out.textContent = errorText(res?.error ?? 'login-failed');
        }
      });
      return h('div', { class: 'field' }, b, out);
    }

    async function appPage(clientId: string) {
      const settings = await loadSettings();
      const setupAt = ((await browser.storage.local.get(SPOTIFY_SETUP_KEY))[SPOTIFY_SETUP_KEY] as number | undefined) ?? 0;
      const fresh = Date.now() - setupAt < SETUP_WINDOW_MS;
      const redirectNote = h('div', { class: 'muted' }, t('spHelperRedirectNote'));
      if (settings.spotifyClientId === clientId) {
        const now = await toBg<SpotifyInfo>({ type: 'spotifyInfo' });
        if (now?.connected) return; // all set, stay out of the way
        show(h('div', { class: 'ok' }, t('spHelperSaved')), await connectButton(), redirectNote, copyRow(t('redirectUri'), info!.redirectUri));
      } else if (fresh || !settings.spotifyClientId) {
        // Just created from our setup flow (or nothing set yet): take it over.
        await saveSettings({ spotifyClientId: clientId });
        await browser.storage.local.remove(SPOTIFY_SETUP_KEY);
        show(h('div', { class: 'ok' }, t('spHelperSaved')), await connectButton(), redirectNote, copyRow(t('redirectUri'), info!.redirectUri));
      } else {
        // Another app than the one we use: only on request.
        show(
          button(t('spHelperUseThis'), async () => {
            await saveSettings({ spotifyClientId: clientId });
            show(h('div', { class: 'ok' }, t('spHelperSaved')), await connectButton(), redirectNote, copyRow(t('redirectUri'), info!.redirectUri));
          }),
        );
      }
    }

    // The dashboard is a single-page app: watch the URL.
    async function route() {
      const path = location.pathname;
      if (path === shownFor) return;
      shownFor = path;
      const id = /^\/dashboard\/([0-9a-f]{32})/i.test(path) ? parseClientId(path) : null;
      if (/^\/dashboard\/create/.test(path)) createPage();
      else if (id) await appPage(id);
      else host.remove();
    }
    void route();
    setInterval(() => void route(), 1000);
  },
});
