<script lang="ts">
  import { parseLink, type EngineView, type Platform } from '@lt/core';
  import type { Settings } from '@/lib/messages';
  import { toEngine } from '@/lib/rpc';
  import { saveSettings } from '@/lib/settings';
  import { t } from '@/lib/i18n';
  // Inline, so it also shows inside music.youtube.com (a relative <img> URL would point at YouTube).
  import logo from '@/assets/icon.svg?raw';

  let { settings = $bindable(), view, onSettings }: { settings: Settings; view: EngineView | null; onSettings: () => void } = $props();

  let link = $state('');
  let error = $state('');
  let busy = $state(false);
  let dismissedEnd = $state(false);

  async function update(patch: Partial<Settings>) {
    settings = await saveSettings(patch);
  }

  async function start() {
    busy = true;
    await toEngine({ type: 'host' });
    busy = false;
  }

  async function join() {
    const secret = parseLink(link);
    if (!secret) {
      error = t('invalidLink');
      return;
    }
    error = '';
    busy = true;
    await toEngine({ type: 'join', secret });
    busy = false;
  }

  const platforms: Platform[] = ['ytmusic', 'spotify'];
</script>

<div class="row" style="padding:12px 12px 0">
  <span class="logo" aria-hidden="true">{@html logo}</span>
  <div class="grow">
    <div style="font-weight:700;font-size:15px">Listen Together</div>
    <div class="small muted">{t('tagline')}</div>
  </div>
  <button class="ghost" title={t('settings')} onclick={onSettings}>⚙️</button>
</div>

{#if view?.phase === 'ended' && view.endReason && view.endReason !== 'left' && !dismissedEnd}
  <div class="banner bad">
    <span class="grow">{view.endReason === 'kicked' ? t('kicked') : t('ended')}</span>
    <button class="ghost" onclick={() => (dismissedEnd = true)}>{t('ok')}</button>
  </div>
{/if}

<div class="card col">
  <label class="col" style="gap:4px">
    <span class="small muted">{t('yourName')}</span>
    <input value={settings.name} maxlength="40" onchange={(e) => update({ name: e.currentTarget.value.trim() || settings.name })} />
  </label>
  <div class="col" style="gap:4px">
    <span class="small muted">{t('listenOn')}</span>
    <div class="seg">
      {#each platforms as p}
        <button class:on={settings.platform === p} onclick={() => update({ platform: p })}>{t(p)}</button>
      {/each}
    </div>
  </div>
  {#if settings.platform === 'spotify'}
    <div class="small muted">{t('spHomeHint')}</div>
  {/if}
</div>

<div class="card col">
  <button class="primary" disabled={busy} onclick={start}>{t('startJam')}</button>
  <div class="small muted" style="text-align:center">{t('or')}</div>
  <form class="row" onsubmit={(e) => { e.preventDefault(); void join(); }}>
    <input class="grow" placeholder={t('joinPlaceholder')} bind:value={link} />
    <button type="submit" disabled={busy || !link.trim()}>{t('joinJam')}</button>
  </form>
  {#if error}<div class="small" style="color:var(--bad)">{error}</div>{/if}
</div>
