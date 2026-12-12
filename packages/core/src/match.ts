/**
 * Cross-platform track matching helpers: normalise titles/artists and score
 * search candidates against a reference track.
 */
import type { Track } from './types';

const NOISE = [
  /\((?:official\s*)?(?:music\s*)?(?:video|audio|lyric(?:s)?\s*video|visuali[sz]er|clip)\)/gi,
  /\[(?:official\s*)?(?:music\s*)?(?:video|audio|lyric(?:s)?|hd|hq|4k)\]/gi,
  /\s-\s(?:\d{4}\s)?remaster(?:ed)?(?:\s\d{4})?.*$/i,
  /\((?:\d{4}\s)?remaster(?:ed)?(?:\s\d{4})?\)/gi,
  /\s-\s(?:radio edit|single version|album version|mono|stereo)$/i,
  /\((?:feat|ft|featuring|with)\.?\s[^)]*\)/gi,
  /\[(?:feat|ft|featuring|with)\.?\s[^\]]*\]/gi,
  /\s(?:feat|ft|featuring)\.?\s.*$/i,
];

export function normalize(s: string): string {
  let out = s;
  for (const re of NOISE) out = out.replace(re, ' ');
  return out
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function tokens(s: string): Set<string> {
  return new Set(normalize(s).split(' ').filter(Boolean));
}

/** Jaccard similarity of word tokens, 0..1. */
export function similarity(a: string, b: string): number {
  const ta = tokens(a);
  const tb = tokens(b);
  if (!ta.size || !tb.size) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  return inter / (ta.size + tb.size - inter);
}

export interface Candidate {
  id: string;
  title: string;
  artists: string[];
  durationMs?: number;
  isrc?: string;
}

/** Score 0..1, higher is better. */
export function scoreCandidate(ref: Pick<Track, 'title' | 'artists' | 'durationMs' | 'isrc'>, c: Candidate): number {
  if (ref.isrc && c.isrc && ref.isrc.toUpperCase() === c.isrc.toUpperCase()) return 1;
  const title = normalize(ref.title) === normalize(c.title) ? 1 : similarity(ref.title, c.title);
  const artist = Math.max(
    0,
    ...ref.artists.flatMap((a) => c.artists.map((b) => (normalize(a) === normalize(b) ? 1 : similarity(a, b)))),
  );
  let duration = 0.5;
  if (ref.durationMs && c.durationMs) {
    const diff = Math.abs(ref.durationMs - c.durationMs);
    duration = diff <= 3000 ? 1 : diff <= 10000 ? 0.6 : diff <= 30000 ? 0.2 : 0;
  }
  return title * 0.5 + artist * 0.3 + duration * 0.2;
}

export const MATCH_THRESHOLD = 0.7;

export function bestMatch(ref: Pick<Track, 'title' | 'artists' | 'durationMs' | 'isrc'>, cands: Candidate[]): Candidate | null {
  let best: Candidate | null = null;
  let bestScore = 0;
  for (const c of cands) {
    const sc = scoreCandidate(ref, c);
    if (sc > bestScore) {
      best = c;
      bestScore = sc;
    }
  }
  return bestScore >= MATCH_THRESHOLD ? best : null;
}

/** Search query for platforms without ISRC search. */
export function searchQuery(t: Pick<Track, 'title' | 'artists'>): string {
  return `${normalize(t.title)} ${t.artists[0] ? normalize(t.artists[0]) : ''}`.trim();
}
