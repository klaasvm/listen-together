<script lang="ts">
  import { onMount } from 'svelte';
  import { browser } from 'wxt/browser';
  import type { Settings } from '@/lib/messages';
  import { toBg } from '@/lib/rpc';
  import { loadSettings, saveSettings, SETTINGS_KEY } from '@/lib/settings';
  import { parseClientId, SPOTIFY_TOKEN_KEY, type SpotifyInfo } from '@/lib/spotify-auth';
  import { errorText, t } from '@/lib/i18n';

  let { settings = $bindable(), onBack }: { settings: Settings; onBack: () => void } = $props();

  let info = $state<SpotifyInfo | null>(null);
  let error = $state('');
  let idError = $state('');
  let busy = $state(false);
  let copied = $state(false);

  async function refresh() {
    info = (await toBg<SpotifyInfo>({ type: 'spotifyInfo' })) ?? null;
  }

  onMount(() => {
    void refresh();
    // The dashboard helper may save the Client ID or log in from another tab.
    const onChange = (changes: Record<string, unknown>, area: string) => {
      if (area !== 'local' || !(SETTINGS_KEY in changes || SPOTIFY_TOKEN_KEY in changes)) return;
      void loadSettings().then((s) => (settings = s));
      void refresh();
    };
    browser.storage.onChanged.addListener(onChange);
    return () => browser.storage.onChanged.removeListener(onChange);
  });

  async function setClientId(v: string) {
    if (!v.trim()) {
      idError = '';
      settings = await saveSettings({ spotifyClientId: '' });
      return refresh();
    }
    const id = parseClientId(v);
    if (!id) {
      idError = t('spInvalidId');
      return;
    }
    idError = '';
    settings = await saveSettings({ spotifyClientId: id });
    await refresh();
  }

  async function connect() {
    busy = true;
    error = '';
    const res = await toBg<{ ok: boolean; error?: string }>({ type: 'spotifyLogin' });
    busy = false;
    if (!res?.ok) error = errorText(res?.error ?? 'login-failed');
    await refresh();
  }

  async function disconnect() {
    await toBg({ type: 'spotifyLogout' });
    await refresh();
  }

  async function copyRedirect() {
    if (!info) return;
    await navigator.clipboard.writeText(info.redirectUri);
    copied = true;
    setTimeout(() => (copied = false), 1500);
  }

  const step = $derived(!settings.spotifyClientId ? 1 : !info?.connected ? 3 : 4);
</script>

<div class="row" style="padding:12px 12px 0">
  <button class="ghost" onclick={onBack}>← {t('back')}</button>
  <div class="grow" style="font-weight:700">{t('settings')}</div>
</div>

<div class="card col">
  <h2>{t('spWizard')}</h2>
  <p class="small muted" style="margin:0">{t('spOptional')}</p>

  <div class="step" class:done={step > 1}>
    <span class="num">{step > 1 ? '✓' : '1'}</span>
    <div class="grow col" style="gap:6px">
      <span class="small">{t('spStep1')}</span>
      <button class:primary={step === 1} onclick={() => toBg({ type: 'spotifySetupStart' })}>↗ {t('spOpenDashboard')}</button>
    </div>
  </div>

  <div class="step" class:done={step > 2 && !!settings.spotifyClientId}>
    <span class="num">{settings.spotifyClientId ? '✓' : '2'}</span>
    <div class="grow col" style="gap:4px">
      <span class="small">{t('spStep2')}</span>
      <input value={settings.spotifyClientId} placeholder={t('spStep2Hint')} onchange={(e) => setClientId(e.currentTarget.value)} />
      {#if idError}<span class="small" style="color:var(--bad)">{idError}</span>{:else if !settings.spotifyClientId}<span class="small muted">{t('spStep2Hint')}</span>{/if}
    </div>
  </div>

  <div class="step" class:done={step > 3}>
    <span class="num">{step > 3 ? '✓' : '3'}</span>
    <div class="grow col" style="gap:6px">
      {#if info?.connected}
        <div class="row">
          <span class="dot" style="background:var(--ok)"></span>
          <span class="grow ellipsis">{t('spConnectedAs')} <b>{info.account?.name ?? 'Spotify'}</b></span>
          <button class="ghost" onclick={disconnect}>{t('spotifyDisconnect')}</button>
        </div>
        {#if info.account?.premium}
          <span class="small" style="color:var(--ok)">{t('spPremium')}</span>
        {:else if info.account}
          <span class="small" style="color:var(--warn)">{t('spNoPremium')}</span>
        {/if}
      {:else}
        <span class="small">{t('spStep3')}</span>
        <button class:primary={step === 3} disabled={busy || !settings.spotifyClientId} onclick={connect}>{t('spotifyConnect')}</button>
      {/if}
      {#if error}<span class="small" style="color:var(--bad)">{error}</span>{/if}
    </div>
  </div>

  <details class="small muted">
    <summary>{t('spManual')}</summary>
    <p style="margin:6px 0">{t('spotifySetup')}</p>
    <div class="row">
      <input class="grow" readonly value={info?.redirectUri ?? ''} onfocus={(e) => e.currentTarget.select()} />
      <button onclick={copyRedirect}>{copied ? '✓' : '📋'}</button>
    </div>
    <p style="margin:6px 0 0">{t('spOthers')}</p>
  </details>
</div>

<div class="card col">
  <h2>{t('ytmusic')}</h2>
  <p class="small muted" style="margin:0">{t('ytSetup')}</p>
</div>
