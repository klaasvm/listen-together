<script lang="ts">
  /**
   * The full extension UI inside a player site (music.youtube.com,
   * open.spotify.com): a pill at the bottom right
   * that opens the same screens as the popup (start/join, jam, settings).
   */
  import { onMount } from 'svelte';
  import type { Platform } from '@lt/core';
  import type { HostView } from '@/lib/messages';
  import { toBg, toEngine } from '@/lib/rpc';
  import { t } from '@/lib/i18n';
  import App from './App.svelte';

  let {
    myTab,
    platform,
    onView,
  }: { myTab: number | null; platform: Platform; onView: (view: HostView | null, inJam: boolean) => void } = $props();

  let view = $state<HostView | null>(null);
  let open = $state(sessionStorage.getItem('lt-panel-open') === '1');
  let toastText = $state('');
  let toastTimer: ReturnType<typeof setTimeout> | undefined;

  const isActive = (v: HostView | null) => !!v && v.phase !== 'idle' && v.phase !== 'ended';
  /** Another tab of this site is the jam's player. */
  const isOtherTab = (v: HostView | null) => {
    const tab = platform === 'spotify' ? v?.spTab : v?.ytTab;
    return isActive(v) && tab != null && myTab != null && tab !== myTab;
  };

  const active = $derived(isActive(view));
  const otherTab = $derived(isOtherTab(view));
  const track = $derived(active ? view?.state?.playback.track : null);

  export async function refresh() {
    view = (await toEngine<HostView>({ type: 'getView' })) ?? null;
    onView(view, isActive(view) && !isOtherTab(view));
  }

  export function toast(text: string) {
    toastText = text;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (toastText = ''), 2500);
  }

  function toggle() {
    open = !open;
    sessionStorage.setItem('lt-panel-open', open ? '1' : '0');
  }

  async function playHere() {
    if (myTab == null) return;
    await toEngine({ type: 'claimTab', platform, tabId: myTab });
    void refresh();
  }

  onMount(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const loop = async () => {
      await refresh();
      if (!stopped) timer = setTimeout(loop, active || open ? 1000 : 3000);
    };
    void toBg({ type: 'ensureEngine' }).then(loop);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  });
</script>

<div class="lt-panel lt-body">
  {#if toastText}<div class="lt-toast">{toastText}</div>{/if}
  {#if open}
    <div class="lt-sheet">
      {#if otherTab}
        <div class="banner warn">
          <span class="grow">{t('notPlayerTab')}</span>
          <button class="primary" onclick={playHere}>{t('playHere')}</button>
        </div>
      {/if}
      <App embedded {view} />
    </div>
  {/if}
  <button class="lt-pill" class:mini={!active} onclick={toggle}>
    {#if active && view?.state}
      <span class="dot" style:background={otherTab ? 'var(--muted)' : view.phase === 'connected' ? 'var(--ok)' : 'var(--warn)'}></span>
      <b class="ellipsis">🎧 {view.state.name}</b>
      {#if track}<span class="ellipsis lt-sub">· {track.title}</span>{/if}
      <span class="lt-sub">{view.state.members.length} 👤</span>
    {:else}
      <span>🎧 Listen Together</span>
    {/if}
    <span class="lt-sub">{open ? '▾' : '▴'}</span>
  </button>
</div>
