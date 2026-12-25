/**
 * Datalyr Web SDK - Type Definitions
 */

export interface DatalyrConfig {
  // Required
  workspaceId: string;
  
  // Optional
  endpoint?: string;                    // Default: 'https://ingest.datalyr.com'
  debug?: boolean;                      // Default: false
  
  // Batching
  batchSize?: number;                   // Default: 10
  flushInterval?: number;               // Default: 5000ms
  /** @deprecated Has no effect; the queue flushes at `batchSize`. Still accepted. */
  flushAt?: number;
  
  // Critical events (bypass batching)
  criticalEvents?: string[];           // Default: ['purchase', 'signup', 'subscribe', 'lead', 'conversion']
  highPriorityEvents?: string[];       // Default: ['add_to_cart', 'begin_checkout', 'view_item', 'search']
  
  // Session
  sessionTimeout?: number;              // Default: 30 minutes since last activity (ms; since 1.9.4)
  /** @deprecated Has no effect; sessions are always tracked. Still accepted. */
  trackSessions?: boolean;
  
  // Attribution
  attributionWindow?: number;           // Default: 90 days (increased from 30 for B2B sales cycles)
  trackedParams?: string[];             // Additional URL params to track
  
  // Privacy
  respectDoNotTrack?: boolean;          // Default: false
  respectGlobalPrivacyControl?: boolean; // Default: true
  privacyMode?: 'standard' | 'strict';  // Default: 'standard'
  // Shopify cookie consent. Default: true. On a Shopify storefront the SDK waits for the
  // store's Customer Privacy API to allow analytics (and marketing, for pixels and cart
  // stamping) before it tracks. false is the MERCHANT's decision, made in the dashboard
  // (Settings → Identity & Attribution), to stop waiting when the visitor has not
  // answered or the store shows no banner. A visitor who actively declines is still
  // never tracked.
  waitForShopifyConsent?: boolean;

  // Storage
  cookieDomain?: string | 'auto';       // Default: 'auto'
  cookieExpires?: number;               // Default: 365 days
  secureCookie?: boolean | 'auto';      // Default: 'auto'
  sameSite?: 'Strict' | 'Lax' | 'None'; // Default: 'Lax'
  /** @deprecated Has no effect; storage and cookie key names are fixed. Still accepted. */
  cookiePrefix?: string;
  
  // Performance
  enablePerformanceTracking?: boolean;  // Default: true
  enableFingerprinting?: boolean;       // Default: true (standard mode only)
  /**
   * Default: false. When true, events leave out duplicate and misleading auto-captured
   * properties: the camelCase twins of first/last-touch fields (firstTouchSource …
   * daysSinceFirstTouch) and referrerHost; landingPage / landingPath (always the current
   * page; use url / path); session_duration (equals time_since_session_start);
   * performance.timeOnPage, a 0 pageLoadTime, and performance on route-change pageviews.
   * session_events then counts tracked events only, and session_events /
   * session_page_views include the event that opens a session. Off = unchanged output.
   */
  cleanEventProperties?: boolean;
  /**
   * Default: false. When true, events carry `landing_page`: the URL (redacted like `url`)
   * of the first page tracked in the current session, unchanged as the visitor moves on.
   * Left out when that page is not known (a session that was already open when the option
   * was turned on, or one whose landing page was erased by a refusal). Off = unchanged output.
   */
  sessionLandingPage?: boolean;
  
  // Retry & Network
  maxRetries?: number;                  // Default: 5
  retryDelay?: number;                  // Default: 1000ms
  maxOfflineQueueSize?: number;         // Default: 100
  
  // SPA
  trackSPA?: boolean;                   // Default: true
  trackPageViews?: boolean;             // Default: true (initial page view)
  // IP echo for the app-store click IPv4 token (click-signals.ts). Used only
  // when the server's config turns `app_click_signals` on. https only.
  clickSignalsEchoUrl?: string;
  
  // Container Scripts
  enableContainer?: boolean;             // Default: true - Load third-party scripts

  // Auto-Identify (opt-in feature for convenience)
  autoIdentify?: boolean;                // Default: false - Set true to automatically identify users
  autoIdentifyForms?: boolean;           // Default: true - Capture email from forms (when autoIdentify enabled)
  autoIdentifyAPI?: boolean;             // Default: false - Capture email from API requests/responses (off: same-origin response-scan can mis-identify, e.g. admin views). Opt in explicitly or via dashboard.
  autoIdentifyShopify?: boolean;         // Default: true - Capture email from Shopify endpoints (when autoIdentify enabled)
  autoIdentifyTrustedDomains?: string[]; // Default: [] - Additional domains to trust for API capture
  shopifyCartAttributes?: boolean;       // Default: false, BUT auto-enabled when platform:'shopify' is set (unless explicitly false). On Shopify storefronts, stamp visitor_id + Meta click signals (_fbc/_fbp/fbclid) into the cart so server-side order webhooks can attribute. QA on a real store before enabling.
  shopifyAutoViewItem?: boolean;        // Default: true (init option only). On Shopify product pages, send view_item from dl.js when Shopify will not run the Datalyr Web Pixel for this visitor (it needs analytics and marketing consent), so the view is not lost. Search results pages get the pixel's search the same way. Where the pixel runs, it alone sends them.

  // Checkout Champ (CC) bridge.
  // - platform: 'checkoutchamp' on a CC funnel page restores _dl_* URL params to cookies on init,
  //   so visitor_id / fbc / fbclid arriving via the URL bridge persist across the funnel.
  // - checkoutChampDomains: on a Shopify (or any) storefront, list of CC domains the merchant
  //   uses for checkout. Outbound <a> links pointing at any of these get _dl_* attribution
  //   appended automatically, and the SDK force-flushes its event queue on click.
  // When EITHER is set, autoIdentify defaults to true (else respects caller). Explicit
  // autoIdentify: false from the caller wins — no surprise override.
  platform?: 'shopify' | 'checkoutchamp' | 'generic';
  checkoutChampDomains?: string[];

  // Stripe Payment Links auto-decoration.
  // - stripePaymentLinks: default ON. Stamps `client_reference_id=<visitor_id>` (and
  //   `prefilled_email` for identified users, standard privacy mode only) onto <a> links
  //   whose host is exactly buy.stripe.com (or a configured custom payment-link domain),
  //   plus `client-reference-id` on <stripe-pricing-table>/<stripe-buy-button> embeds.
  //   checkout.stripe.com Checkout Session URLs are NEVER decorated (params are ignored
  //   there — the session already exists). Set false to opt out.
  // - stripeLinkDomains: extra exact hostnames (merchant custom payment-link domains,
  //   e.g. 'pay.example.com') to decorate in addition to buy.stripe.com.
  // - stripeCheckoutSessions: default ON. Observes Stripe Checkout SESSION ids
  //   (cs_live_…/cs_test_…) as they reach the browser and reports the pairing to
  //   the server. This is the server-created-session case that stripePaymentLinks
  //   structurally cannot cover: checkout.stripe.com ignores client_reference_id
  //   once the session exists. Scans for a Stripe token only — never for PII —
  //   which is why it defaults ON where autoIdentifyAPI does not.
  stripeCheckoutSessions?: boolean;
  // - inAppHandoff: default ON. Inside an Instagram/Facebook/TikTok in-app browser the
  //   SDK keeps a short-lived `_dl_h=<visitor>.<time>` token in the address bar, so
  //   "Open in Safari/Chrome" continues as the same visitor instead of a new one. It
  //   carries the pseudonymous visitor id only, expires in 10 minutes, is adopted only
  //   by a browser with no visitor yet, and never reaches a tracked URL. Set false if
  //   your own scripts cannot tolerate an unexpected query parameter.
  inAppHandoff?: boolean;
  stripePaymentLinks?: boolean;
  stripeLinkDomains?: string[];
  // - replay: session replay is enabled from the Datalyr dashboard only (it is billed per
  //   recorded session). Pass `replay: false` to keep it off on this site no matter what
  //   the dashboard says. Nothing passed here can turn it on; the object form is what the
  //   dashboard delivers and is ignored when passed to init().
  replay?: false | ReplayRemoteConfig;
  // - heatmaps: the heatmaps add-on (click/scroll capture without a recording), also
  //   dashboard-only and billed. `heatmaps: false` keeps it off; nothing here turns it on.
  heatmaps?: false | HeatmapsRemoteConfig;

  // Fallback endpoints for resilience
  fallbackEndpoints?: string[];         // Additional endpoints to try

  // Plugins
  plugins?: DatalyrPlugin[];
}

/** Dashboard replay settings as delivered by /container-scripts `config.replay`. */
export interface ReplayRemoteConfig {
  enabled?: boolean;
  sampleRate?: number; // 0.01–1, share of sessions recorded
  v?: string;          // replay module version (dl.replay.<v>.js); falls back to the SDK version
  privacy?: ReplayPrivacyConfig; // merchant-chosen masking (1.9.1); defaults when absent/invalid
}

/**
 * Merchant-chosen replay/heatmaps privacy (dashboard, 1.9.1). One object for both add-ons.
 * Inputs are ALWAYS masked whatever this says.
 * - textMode 'interactive' (default): all text masked except buttons/links/labels/summary/[role=button]
 * - textMode 'all': every text node masked (only [data-dl-unmask] kept)
 * - textMode 'marked': only text inside [data-dl-mask] masked
 * - attributes false (default): alt/title/placeholder/aria-label/data-* values blanked
 * - urlQuery false (default): query + fragment cut from href/src/srcset/action values
 */
export interface ReplayPrivacyConfig {
  textMode?: 'all' | 'interactive' | 'marked';
  attributes?: boolean;
  urlQuery?: boolean;
}

/** Dashboard heatmaps settings as delivered by /container-scripts `config.heatmaps`. */
export interface HeatmapsRemoteConfig {
  enabled?: boolean;
  sampleRate?: number; // share of sessions captured in heat mode (when replay is not recording them)
  privacy?: ReplayPrivacyConfig; // same object as replay.privacy
}

export interface EventProperties {
  [key: string]: any;
  
  // Special properties (automatically captured if present)
  value?: number;
  currency?: string;
  
  // E-commerce
  product_id?: string;
  product_name?: string;
  category?: string;
  quantity?: number;
  price?: number;
  
  // Attribution (captured from URL if present)
  utm_source?: string;
  utm_medium?: string;
  utm_campaign?: string;
  utm_term?: string;
  utm_content?: string;
  utm_id?: string;
  
  // Click IDs (captured from URL if present)
  fbclid?: string;
  gclid?: string;
  ttclid?: string;
  msclkid?: string;
  twclid?: string;
  li_fat_id?: string;
  sclid?: string;
  aleid?: string;
  alart?: string;
}

export interface UserTraits {
  [key: string]: any;
  email?: string;
  name?: string;
  firstName?: string;
  lastName?: string;
  phone?: string;
  avatar?: string;
  createdAt?: string | Date;
  plan?: string;
}

/** Options for identify(). */
export interface IdentifyOptions {
  /**
   * The id is the app's pre-login (guest) id, not an account. Every event sent
   * while it is current carries `$provisional_user_id: true`, a later
   * identify(realId) on this browser is the same person signing in (no
   * account-switch reset), and a provisional id never replaces a signed-in user.
   */
  provisional?: boolean;
}

export interface PageProperties {
  title?: string;
  url?: string;
  path?: string;
  referrer?: string;
  search?: string;
  [key: string]: any;
}

export interface SessionData {
  id: string;
  startTime: number;
  lastActivity: number;
  pageViews: number;
  events: number;
  duration: number;
  isActive: boolean;
  /** sessionLandingPage: the session's first tracked page. '' = not seen yet, null = unknown. */
  landingPage?: string | null;
  /** The visitor id this session belongs to — a recovery copy for when the
   *  browser loses the visitor id but keeps the session (see IdentityManager). */
  visitorId?: string;
}

export interface Attribution {
  utm_source?: string | null;
  utm_medium?: string | null;
  utm_campaign?: string | null;
  utm_term?: string | null;
  utm_content?: string | null;
  utm_id?: string | null;
  source?: string | null;
  medium?: string | null;
  campaign?: string | null;
  term?: string | null;
  content?: string | null;
  clickId?: string | null;
  clickIdType?: string | null;  // fbclid, gclid, etc.
  referrer?: string | null;
  referrerHost?: string | null;
  landingPage?: string | null;
  landingPath?: string | null;
  timestamp?: number;
  [key: string]: any;  // For custom tracked params
}

export interface TouchPoint {
  timestamp: number;
  source?: string;
  medium?: string;
  campaign?: string;
  sessionId: string;
}

export interface ConsentConfig {
  analytics?: boolean;
  marketing?: boolean;
  /** @deprecated Has no effect; still accepted. */
  preferences?: boolean;
  sale?: boolean;
}

export interface DatalyrPlugin {
  name: string;
  initialize(datalyr: any): void;
  page?(properties: PageProperties): void;
  track?(eventName: string, properties: EventProperties): void;
  identify?(userId: string, traits: UserTraits): void;
  loaded?(): void;
}

// Fingerprint data collected from browser
// PRIVACY: Minimal data collection only (matches browser tag approach)
export interface FingerprintData {
  // Minimal fingerprinting for attribution
  timezone?: string | null;
  language?: string | null;
  screen_bucket?: string | null;  // Coarse screen size (rounded to 100px)
  dnt?: boolean | null;            // Do Not Track / Global Privacy Control
  userAgent?: string | null;       // CRITICAL: For device/browser/OS detection
  userAgentData?: {                // Modern User-Agent Client Hints API
    brands: Array<{ brand: string; version: string }>;
    mobile: boolean;
    platform: string | null;
  } | null;
}

// Internal event payload structure
// NOTE: Uses snake_case to match backend API and production tracking script
export interface IngestEventPayload {
  // Required identifiers (snake_case only)
  workspace_id: string;

  // Identity fields (Mixpanel model - snake_case only)
  distinct_id: string;
  anonymous_id: string;
  user_id?: string;

  // Legacy compatibility (snake_case only)
  visitor_id: string;
  canonical_id: string;

  // Event data (snake_case only - no duplication)
  event_id: string;
  event_name: string;
  event_data: Record<string, any>;

  // Session (snake_case only)
  session_id: string;
  
  // Attribution (will be in eventData but also top-level for queries)
  utm_source?: string;
  utm_medium?: string;
  utm_campaign?: string;
  utm_term?: string;
  utm_content?: string;
  utm_id?: string;
  
  // Fingerprint
  fingerprintData?: FingerprintData;
  fingerprint_data?: FingerprintData;
  
  // Source
  source: 'web';
  
  // Identity resolution
  resolution_method: 'browser_sdk';
  resolution_confidence: 1.0;
  
  // Timestamps
  timestamp?: string;
  received_at?: string;
  
  // SDK info
  sdk_version?: string;
  sdk_name?: string;
  schema_version?: number; // versioned-envelope stamp
}

export interface IngestBatchPayload {
  events: IngestEventPayload[];
  batchId: string;
  timestamp: string;
  /** 1.9.15: events this browser dropped since its last delivered batch (omitted when 0). */
  dropped_since_last?: number;
  /** browser_send_log: per-destination counts for one page, at most once per page (send-log.ts). Not an event. */
  send_log?: object;
}

// Network status
export interface NetworkStatus {
  isOnline: boolean;
  lastOfflineAt: number | null;
  lastOnlineAt: number | null;
}

// Error tracking
export interface ErrorInfo {
  message: string;
  stack?: string;
  context?: any;
  timestamp: string;
  url: string;
}

// Performance metrics
export interface PerformanceMetrics {
  pageLoadTime?: number;
  domReadyTime?: number;
  firstByteTime?: number;
  dnsTime?: number;
  tcpTime?: number;
  requestTime?: number;
  timeOnPage?: number;
  scrollDepth?: number;
  memoryUsed?: number;
  protocol?: string;
}
