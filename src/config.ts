/**
 * Remote SDK config (Auto Identity Bridge).
 *
 * The `/container-scripts` response carries a `config` object — the workspace
 * `sdk_config` with server-computed defaults already applied (e.g. auto-identify
 * OFF for sensitive/health verticals). This module folds that remote config
 * UNDER the caller's explicit init() options, so the dashboard controls behavior
 * with zero snippet edits while explicit code always wins.
 *
 * Precedence per key:  explicit init() value  >  remote config  >  built-in default
 */
import type { DatalyrConfig, HeatmapsRemoteConfig, ReplayRemoteConfig } from './types';

/** Subset of DatalyrConfig the server may deliver via the config envelope. */
export interface SdkRemoteConfig {
  autoIdentify?: boolean;
  autoIdentifyForms?: boolean;
  autoIdentifyAPI?: boolean;
  autoIdentifyShopify?: boolean;
  shopifyCartAttributes?: boolean;
  stripeCheckoutSessions?: boolean;
  inAppHandoff?: boolean;
  // App-store click signals (click-signals.ts). Read straight from the remote
  // config, never folded into DatalyrConfig: only the server turns them on.
  app_click_signals?: boolean;
  app_click_signals_echo_url?: string;
  checkoutChampDomains?: string[];
  // NOTE: `platform` is intentionally NOT here. It's an install-time snippet
  // attribute (data-platform) the installer sets, because the CC behaviors
  // (restoreFromURL, Pixel dedup) run BEFORE the remote config arrives — a
  // dashboard-set platform would silently not drive them.
  // Privacy-strict toggle:
  respectGlobalPrivacyControl?: boolean;
  respectDoNotTrack?: boolean;
  privacyMode?: 'standard' | 'strict';
  // Merchant-owned (dashboard). Also fetched before consent from
  // /sdk-consent-policy, because on a Shopify store waiting for consent this
  // envelope only arrives after consent — see loadShopifyConsentPolicy().
  waitForShopifyConsent?: boolean;
  // Session replay (billed, dashboard-only). `{ enabled, sampleRate, v }` where v is the
  // replay module version to load. Folded in like the other keys, but the replay loader
  // reads the REMOTE value only: an init() value can disable replay (`replay: false`),
  // never enable it. See replay-loader.ts.
  replay?: ReplayRemoteConfig;
  // Heatmaps add-on (billed, dashboard-only): `{ enabled, sampleRate }`. Same rule as
  // replay: init() `heatmaps: false` disables, nothing at init enables. Heat mode uses
  // the replay module (dl.replay.<v>.js) and replay.v as its version.
  heatmaps?: HeatmapsRemoteConfig;
  // Switch (dashboard feature flag): send the first page view without waiting
  // for this config. Not folded into DatalyrConfig; remembered for the next
  // page load by fast-pageview.ts. Anything but `true` = off.
  fast_first_pageview?: boolean;
  // Switch (dashboard feature flag): capture more click ids and platform cookies
  // (attribution.ts EXTRA_*). Not folded into DatalyrConfig. Anything but `true` = off.
  extra_link_signals?: boolean;
  // Switch (dashboard feature flag): read consent from the page's consent banner
  // (consent-tools.ts). Not folded into DatalyrConfig. Anything but `true` = off.
  consent_tools?: boolean;
  // With consent_tools: per destination key ('meta', 'google', 'tiktok', ...) the
  // consent a destination needs: 'off' | 'analytics' | 'marketing' (default) | 'strict'.
  consent_rules?: Record<string, string>;
  // Switches (dashboard feature flags), not folded into DatalyrConfig; anything but `true` = off.
  // opt_out_record: a visitor tracked before who says no leaves one record (final-consent.ts).
  // Also in the answer of /sdk-consent-policy, for a visitor whose container never starts.
  opt_out_record?: boolean;
  // browser_bot_drop: events from an automated browser are not sent (browser-bots.ts).
  browser_bot_drop?: boolean;
  // meta_pixel_watch: count other tools' Meta pixel calls, detect only (meta-watch.ts).
  meta_pixel_watch?: boolean;
  // browser_send_log: per-destination counts once per page on a batch body (send-log.ts).
  browser_send_log?: boolean;
  // first_party_modules: load dl.pixels / dl.replay from the customer domain dl.js came from (first-party.ts).
  first_party_modules?: boolean;
  // google_tag_gateway: load gtag.js through the customer domain (/gtg/<ID>/?id=<ID>) (first-party.ts).
  google_tag_gateway?: boolean;
  // page_signals: one summary of speed and behaviour per page view (page-signals.ts).
  // `true` = every session; `{ sampleRate }` = that share of sessions (0 to 1).
  page_signals?: boolean | { sampleRate?: number };
  // experiment_tracking: send $experiment_viewed for the first version a page names
  // (experiments.ts). Only `true` is on.
  experiment_tracking?: boolean;
  // Remote only, never folded into DatalyrConfig, so init() cannot turn it
  // on: keep a DATALYR-signed Klaviyo link token for the session. Off by default.
  klaviyoSessionToken?: boolean;
}

/** Keys the remote config is allowed to fill on DatalyrConfig. */
const REMOTE_KEYS: ReadonlyArray<keyof SdkRemoteConfig> = [
  'autoIdentify',
  'autoIdentifyForms',
  'autoIdentifyAPI',
  'autoIdentifyShopify',
  'shopifyCartAttributes',
  'stripeCheckoutSessions',
  'inAppHandoff',
  'checkoutChampDomains',
  'respectGlobalPrivacyControl',
  'respectDoNotTrack',
  'privacyMode',
  'waitForShopifyConsent',
  'replay',
  'heatmaps',
];

/**
 * Fold `remote` into `config` IN PLACE. Precedence per key:
 *   explicit init() value  >  remote (dashboard)  >  built-in default
 *
 * `explicitKeys` = the keys the CALLER passed to init() (before built-in
 * defaults were merged in). For any remote key NOT in that set, remote
 * OVERRIDES the built-in default. This is essential because some keys
 * (respectDoNotTrack, respectGlobalPrivacyControl, privacyMode) get a built-in
 * default at init() and are therefore never `undefined` — a naive
 * "fill-if-undefined" would silently ignore the dashboard for them.
 *
 * No-op when there's no remote config (older server / container disabled /
 * failed fetch) — built-in defaults then stand.
 */
export function applyRemoteConfig(
  config: DatalyrConfig,
  remote?: SdkRemoteConfig | null,
  explicitKeys?: ReadonlySet<string>,
): void {
  if (!remote) return;
  const target = config as unknown as Record<string, unknown>;
  for (const key of REMOTE_KEYS) {
    const remoteVal = remote[key];
    if (remoteVal === undefined || remoteVal === null) continue;
    // Explicit init() always wins; otherwise remote overrides the built-in default.
    if (explicitKeys?.has(key)) continue;
    target[key] = remoteVal;
  }
}
