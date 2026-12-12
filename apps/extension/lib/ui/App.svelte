<script lang="ts">
  import { onMount } from 'svelte';
  import { browser } from 'wxt/browser';
  import type { EngineView } from '@lt/core';
  import type { Settings, UiMessage } from '@/lib/messages';
  import { toBg, toEngine } from '@/lib/rpc';
  import { loadSettings } from '@/lib/settings';
  import { t } from '@/lib/i18n';
  import Home from './Home.svelte';
  import Jam from './Jam.svelte';
  import SettingsView from './SettingsView.svelte';

  /** embedded: shown inside a music.youtube.com tab, which passes the view in (runtime broadcasts don't reach content scripts). */
  let { embedded = false, view: outerView = null }: { embedded?: boolean; view?: EngineView | null } = $props();
  let ownView = $state<EngineView | null>(null);
  const view = $derived(embedded ? outerView : ownView);
  let settings = $state<Settings | null>(null);
  let showSettings = $state(false);

  const inJam = $derived(!!view && view.phase !== 'idle' && view.phase !== 'ended');

  onMount(() => {
    const onMsg = (msg: unknown) => {
      const m = msg as UiMessage;
      if (m?.to === 'ui' && m.type === 'view') ownView = m.view;
    };
    if (!embedded) browser.runtime.onMessage.addListener(onMsg);
    void (async () => {
      settings = await loadSettings();
      if (embedded) return;
      await toBg({ type: 'ensureEngine' });
      ownView = (await toEngine<EngineView>({ type: 'getView' })) ?? null;
    })();
    return () => browser.runtime.onMessage.removeListener(onMsg);
  });
</script>

{#if !settings}
  <div class="card muted">…</div>
{:else if showSettings}
  <SettingsView bind:settings onBack={() => (showSettings = false)} />
{:else if inJam && view}
  <Jam {view} {settings} onSettings={() => (showSettings = true)} />
{:else}
  <Home bind:settings {view} onSettings={() => (showSettings = true)} />
{/if}

<p class="small muted" style="text-align:center;margin:6px 12px 10px">{t('privacy')}</p>
