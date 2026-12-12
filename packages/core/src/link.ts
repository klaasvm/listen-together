/**
 * Jam links and the keys derived from them.
 *
 * A link carries one 16-byte random secret in the URL fragment, so it is never
 * sent to any server (not even GitHub Pages). From the secret we derive with
 * HKDF-SHA256:
 *   - `topic`: public room id used to find each other on Nostr relays
 *   - `key`:   AES-GCM-256 key that encrypts every signaling message
 */

export const JOIN_BASE_URL = 'https://klaasvm.github.io/listen-together/';
const SECRET_BYTES = 16;
const enc = new TextEncoder();
const dec = new TextDecoder();

export function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(s: string): Uint8Array {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

export function newSecret(): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(SECRET_BYTES)));
}

export function isValidSecret(s: string): boolean {
  if (!/^[A-Za-z0-9_-]{22}$/.test(s)) return false;
  return fromBase64Url(s).length === SECRET_BYTES;
}

export function linkFor(secret: string): string {
  return `${JOIN_BASE_URL}#${secret}`;
}

/** Accepts a full link, a link with `#j=` style, or a bare secret. */
export function parseLink(input: string): string | null {
  const s = input.trim();
  const hash = s.includes('#') ? s.slice(s.indexOf('#') + 1) : s;
  const candidate = hash.replace(/^j=/, '');
  return isValidSecret(candidate) ? candidate : null;
}

export interface RoomKeys {
  topic: string;
  key: CryptoKey;
}

export async function deriveRoomKeys(secret: string): Promise<RoomKeys> {
  const ikm = await crypto.subtle.importKey('raw', fromBase64Url(secret) as BufferSource, 'HKDF', false, [
    'deriveBits',
    'deriveKey',
  ]);
  const salt = enc.encode('listen-together/v1');
  const topicBits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode('topic') },
    ikm,
    128,
  );
  const key = await crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode('key') },
    ikm,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
  return { topic: 'lt1-' + toHex(new Uint8Array(topicBits)), key };
}

/** Encrypts to base64url(iv[12] || ciphertext). */
export async function encrypt(key: CryptoKey, data: unknown): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(data)));
  const out = new Uint8Array(12 + ct.byteLength);
  out.set(iv);
  out.set(new Uint8Array(ct), 12);
  return toBase64Url(out);
}

/** Returns null if the payload was not encrypted with this key. */
export async function decrypt<T = unknown>(key: CryptoKey, payload: string): Promise<T | null> {
  try {
    const raw = fromBase64Url(payload);
    const pt = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: raw.slice(0, 12) },
      key,
      raw.slice(12),
    );
    return JSON.parse(dec.decode(pt)) as T;
  } catch {
    return null;
  }
}

export function randomId(bytes = 8): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(bytes)));
}
