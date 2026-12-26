import './globals';
import { mount } from 'svelte';
import { can, positionAt, type Action, type EngineView } from '@lt/core';
import type { Song } from './native/types';
import type { UiMessage } from '@/lib/messages';
import background from '@/entrypoints/background';
import { loadNative } from './native';
import { onEngineView, playerEvents, restorePlayers, startPlayers } from './players';
import { loadSettings } from '@/lib/settings';
import { applySpotifyShare, readSpotifyShare } from '@/lib/spotify-auth';
import { browser } from './shim/browser';
import { at } from './i18n';
import { syncPassName } from './pass-name';
import { keepSpotify } from './pass-spotify';
import { keepSwipe } from './pass-swipe';
import { toBg, toEngine } from '@/lib/rpc';
import Shell from './Shell.svelte';
import '@/lib/ui/style.css';
import './shell.css';

function jamText(view: EngineView): string {
  const track = view.state?.playback.track;
  if (track) return `${track.title} · ${track.artists.join(', ')}`;
  if (view.solo) return 'Listen Together';
  return view.state?.name ?? at('jamRunning');
}

/** The song for the player of the system. Only what this person may do gets a button. */
function songOf(view: EngineView): Song | null {
  const s = view.state, p = s?.playback, track = p?.track;
  if (!s || !p || !track) return null;
  const may = (k: 'playPause' | 'skip' | 'seek') => !s.hostReadOnly && can(s, view.myId, k);
  return {
    title: track.title, artist: track.artists.join(', '), artwork: track.artwork ?? '', duration: track.durationMs, playing: p.playing,
    position: Math.round(positionAt(p, Date.now() + view.clockOffset)), mayPlay: may('playPause'), maySkip: may('skip'), maySeek: may('seek'),
  };
}

async function boot() {
  const native = await loadNative();
  startPlayers();

  // The extension's background logic, unchanged: it hosts the jam engine and
  // answers the UI. Its "tabs" are our players.
  (background as unknown as { main(): void }).main();

  // Desktop: the browser extension on this computer shares its Spotify connection with us, and we ours with it.
  native.onShareRequest?.((op, body) => (op === 'get' ? readSpotifyShare() : applySpotifyShare(body)));

  // Follow the engine: keep the YT Music bridge informed and keep the app
  // alive in the background while a jam runs.
  let lastActive = false;
  let lastText = '';
  let lastSong = '';
  native.onMedia?.((b) => void toEngine({ type: 'dispatch', action: (b.action === 'seek' ? { type: 'seek', positionMs: b.positionMs ?? 0 } : { type: b.action }) as Action }));
  browser.runtime.onMessage.addListener((msg: unknown) => {
    const m = msg as UiMessage;
    if (m?.to !== 'ui' || m.type !== 'view') return;
    onEngineView(m.view);
    const active = m.view.phase !== 'idle' && m.view.phase !== 'ended';
    const text = active ? jamText(m.view) : '';
    if (active !== lastActive) playerEvents.onJam.forEach((cb) => cb(active));
    if (active !== lastActive || text !== lastText) {
      lastActive = active;
      lastText = text;
      native.setJamActive(active, text);
    }
    const song = active ? songOf(m.view) : null, p = m.view.state?.playback;
    // The position runs on by itself, so only tell when something really changed.
    const key = song ? JSON.stringify([{ ...song, position: 0 }, p?.positionMs, p?.updatedAt, Math.round(m.view.clockOffset / 1000)]) : '';
    if (key !== lastSong) { lastSong = key; native.nowPlaying?.(song); }
  });

  // Debugging from DevTools: localStorage['lt-debug'] = '1', then reload.
  if (import.meta.env.DEV || localStorage.getItem('lt-debug')) Object.assign(window, { __lt: { toBg, toEngine } });

  void syncPassName();
  if (native.os === 'android') { keepSpotify(); keepSwipe(); }
  mount(Shell, { target: document.getElementById('app')! });
  await native.init();
  await restorePlayers((await loadSettings()).platform);
}

void boot();
