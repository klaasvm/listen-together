import { browser } from 'wxt/browser';
import type { Settings } from './messages';

const KEY = 'settings';

export function defaultSettings(): Settings {
  return {
    name: `Listener ${Math.floor(100 + Math.random() * 900)}`,
    platform: 'ytmusic',
    spotifyClientId: '',
  };
}

export async function loadSettings(): Promise<Settings> {
  const raw = (await browser.storage.local.get(KEY))[KEY] as Partial<Settings> | undefined;
  if (raw?.name) return { ...defaultSettings(), ...raw };
  const s = defaultSettings();
  await browser.storage.local.set({ [KEY]: s });
  return s;
}

export async function saveSettings(patch: Partial<Settings>): Promise<Settings> {
  const s = { ...(await loadSettings()), ...patch };
  await browser.storage.local.set({ [KEY]: s });
  return s;
}

export const SETTINGS_KEY = KEY;
