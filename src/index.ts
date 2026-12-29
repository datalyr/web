/**
 * Datalyr Web SDK
 * Modern attribution tracking for web applications
 */

import { IdentityManager, UserIdKind } from './identity';
import { SessionManager } from './session';
import { AttributionManager } from './attribution';
import { DEFAULT_CRITICAL_EVENTS, EventQueue } from './queue';
import { addHeldCall, copyArgument, fixHeldIds, type CallMoment, type HeldCall, type HeldMethod } from './held-calls';
import { FingerprintCollector } from './fingerprint';
import { storage, CookieStorage } from './storage';
import { ContainerManager, sendOtherMetaPageViews } from './container';
import { claimLandingPageView } from './destination-pixels';
import { dataEncryption } from './encryption';
import { AutoIdentifyManager } from './auto-identify';
import { StripeSessionWatcher } from './stripe-session';
import { applyRemoteConfig, type SdkRemoteConfig } from './config';
import {
  MAX_EARLY_CALLS,
  forwardStubQueue,
  isEarlyCallStub,
  orderEarlyCalls,
  readEarlyCalls,
  replayEarlyCall,
  type EarlyCall,
} from './early-queue';
import { browserBotDropRemembered, metaPixelWatchRemembered, rememberedConsentTools, consentToolsAnswer, switchAnswer, extraLinkSignalsRemembered, fastFirstPageViewRemembered, rememberFastFirstPageView, rememberedPrivacyPolicy } from './fast-pageview';
import { isAutomatedBrowser } from './browser-bots';
import { FinalConsent, type Refusal } from './final-consent';
import { MetaPixelWatch } from './meta-watch';
import { SendLog } from './send-log';
import { setFirstPartySwitches } from './first-party';
import { consentRuleMet, effectivePurpose, parseConsentRules, watchConsentTools, type ConsentPurposes, type ConsentRule, type DetectedConsent } from './consent-tools';
import { shopifyCartId } from './shopify-cart';
import { appClickSignalsEnabled, collectClickSignals, fetchIpV4Token, ipEchoUrl, IP_ECHO_TIMEOUT_MS } from './click-signals';
import { readShopifyProductView, readShopifySearch, shopifyPixelWillRun } from './shopify-product-view';
import { ReplayLoader, REPLAY_ENDPOINT, replayMode, replayAttribution, replaySampleHit, replayTrackPayload } from './replay-loader';
import { openedPath, PageSignals, SIGNALS_SAMPLE_SALT, type SignalIds } from './page-signals';
import { EXPERIMENTS_ASK_AGAIN_MS, EXPERIMENTS_READ_AGAIN_MS, EXPERIMENTS_KEY, MAX_EXPERIMENTS, experimentView, isFirstVersion, pageExperimentViews, type ExperimentSource, type ExperimentView } from './experiments';
import { IN_APP_HANDOFF_PARAM, IN_APP_HANDOFF_REFRESH_MS, encodeInAppHandoff, isHandoffSourceApp } from './in-app-handoff';
import {
  generateUUID,
  sanitizeEventData,
  sendableProperties,
  deepMerge,
  isDoNotTrackEnabled,
  isGlobalPrivacyControlEnabled,
  getReferrerData,
  redactUrl,
  redactPath
} from './utils';
import type {
  DatalyrConfig,
  EventProperties,
  UserTraits,
  IdentifyOptions,
  PageProperties,
  SessionData,
  Attribution,
  TouchPoint,
  ConsentConfig,
  IngestEventPayload,
  NetworkStatus,
  ErrorInfo,
  PerformanceMetrics
} from './types';

// Export types
export * from './types';

/**
 * . Fingerprint of the last identify() that actually emitted, so a host
 * app calling identify() on every route change does not re-emit an unchanged
 * identity. Cleared by reset(). Mirrors iOS `datalyr_last_identity_fingerprint`
 * and RN `@datalyr/last_identity_fingerprint`.
 *
 * Not PII: the stored value is a hash, and it is written through the same
 * `storage` wrapper as every other key (so it inherits the `dl_` prefix).
 */
const IDENTIFY_FINGERPRINT_KEY = 'dl_identify_fingerprint';

// Signals ingest consumes and then drops (never stored as an event).
// They must not take once-per-page payload extras (the Klaviyo profile binding)
// or count as session activity: whatever rides on them is lost.
const INTERNAL_SIGNAL_EVENTS = new Set(['$shopify_cart']);

/** Auto-captured attribution keys left off events under cleanEventProperties. Each repeats
 *  a snake_case key the SDK still sends (first_touch_*, last_touch_*, touchpoint_count,
 *  days_since_first_touch, referrer_host), or (landingPage/landingPath) url/path. Storage
 *  (dl_first_touch / dl_last_touch) is untouched. */
const CLEAN_DROPPED_ATTRIBUTION_KEYS: readonly string[] = [
  'firstTouchSource', 'firstTouchMedium', 'firstTouchCampaign',
  'lastTouchSource', 'lastTouchMedium', 'lastTouchCampaign',
  'touchpointCount', 'daysSinceFirstTouch',
  'referrerHost',
  'landingPage', 'landingPath',
];
/** trackAppDownloadClick: the longest the visitor waits for the click to be sent before the store opens. */
const DOWNLOAD_FLUSH_TIMEOUT_MS = 1000;
// Shopify cart watch (startShopifyCartWatch): how often the `cart` cookie is
// read while the page is visible, and how long after a cart event the cart's
// attributes are re-read (a widget that rewrites them does so right after).
const SHOPIFY_CART_WATCH_MS = 2000;
const SHOPIFY_CART_TAG_CHECK_MS = 1500;
const SHOPIFY_CART_EVENTS = new Set(['add_to_cart', 'product_added', 'cart_updated', 'remove_from_cart', 'product_removed']);

// Replaced from package.json at build time (rollup.config.js injectSdkVersion).
const SDK_VERSION = '__SDK_VERSION__';

// Early-call queue: calls of a destroyed, never-initialised instance, waiting for
// the next createDatalyrInstance() (see destroy()).
let orphanedEarlyCalls: EarlyCall[] | null = null;

/** Stored user traits, or {} for anything that is not an object (unreadable, corrupt). */
function plainTraits(value: unknown): Record<string, any> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {};
}

class Datalyr {
  private config!: DatalyrConfig;
  private identity!: IdentityManager;
  private session!: SessionManager;
  private attribution!: AttributionManager;
  private queue!: EventQueue;
  private fingerprint!: FingerprintCollector;
  private cookies!: CookieStorage;
  private container?: ContainerManager;
  private pendingCheckoutChampPixels = new Set<string>();
  private autoIdentify?: AutoIdentifyManager;
  // Keys the caller passed to init() (before built-in defaults were merged).
  // Lets the remote-config merge override built-in defaults while always
  // deferring to an explicit init() value. See applyRemoteConfig.
  private explicitConfigKeys: ReadonlySet<string> = new Set();
  private superProperties: Record<string, any> = {};
  private userProperties: Record<string, any> = {};
  private traitsVersion = 0; // moves on with every write, logout, opt-out and withdrawn consent
  private optedOut = false;
  // Consent preferences (setConsent). null = not set → no consent-based restriction.
  private consent: ConsentConfig | null = null;
  private initialized = false;
  // Getters called before init() warn once, then return an empty value.
  private warnedGetterBeforeInit = false;
  private errors: ErrorInfo[] = [];
  private MAX_ERRORS = 50;
  // Store original history methods for cleanup
  private originalPushState?: typeof history.pushState;
  private originalReplaceState?: typeof history.replaceState;
  private popstateHandler?: EventListener;
  private hashchangeHandler?: EventListener;
  private unloadHandler?: () => void;          // pagehide (removed in destroy)
  private visibilityHandler?: () => void;      // visibilitychange (removed in destroy)
  private shopifyConsentHandler?: EventListener; // Shopify visitorConsentCollected (removed in destroy)
  private shopifyConsentUnresolvable = false; // loadFeatures failed or never yielded customerPrivacy → stop fail-closing
  private outboundDisposer?: () => void;        // tears down the CC outbound-link observer/listener
  private stampedStripeIds = new Set<string>();     // visitor ids and emails written into Stripe links on this
  private stampedStripeEmails = new Set<string>();  //   page: also recognises a copy the page made of a link
  private restampStripeLinks?: () => void;      // re-runs the link stamping after the visitor changed
  private stripeLinksDisposer?: (unstamp?: boolean) => void;     // tears down the Stripe Payment Link observer/listener
  private stripeSessionWatcher?: StripeSessionWatcher; // observes Checkout Session ids (server-created sessions)
  private inAppHandoffTimer: ReturnType<typeof setInterval> | null = null;
  private inAppHandoffWrite: (() => void) | null = null;
  private inAppHandoffReported = false;
  private visitorRecoveryReported = false;
  // Session replay (replay-loader.ts): created on the first sync that allows it.
  private replay: ReplayLoader | null = null;
  private replayDisabledAtInit = false; // init({ replay: false })
  private heatmapsDisabledAtInit = false; // init({ heatmaps: false })
  private reportedShopifyCartId: string | null = null; // reportShopifyCart: once per cart id per page
  private stampedShopifyCartId: string | null = null;  // the cart our attributes were last written to
  private shopifyCartSyncing = false;                    // one /cart/update.js at a time
  private shopifyCartWatchTimer: ReturnType<typeof setInterval> | null = null;
  private shopifyCartTagCheckTimer: ReturnType<typeof setTimeout> | null = null;
  private shopifyConsentWaitElapsed = false; // waitForShopifyConsent:false — stop holding for the Customer Privacy API
  private shopifyConsentOverrideWaitMs = 3000;
  private lastSpaPath: string | null = null;    // dedups SPA pageviews (replaceState-on-mount double-fire)
  // Shopify loads Customer Privacy asynchronously. Keep the initial pageview
  // pending until initialization is complete and analytics consent is known,
  // then release it exactly once when consent allows tracking.
  private initialPageViewReady = false;
  private initialPageViewSent = false;
  private hardLoadPerformanceSent = false;  // cleanEventProperties: performance rides only the first page() of this document
  private shopifyProductViewSettled = false; // maybeTrackShopifyProductView: decided for this page load
  private pageSentShopifyEvents = new Set<string>(); // view_item / search the page sent itself
  private trackingShopifyProductView = false;
  private pendingShopifyView: { eventName: string; properties: Record<string, unknown>; timer: ReturnType<typeof setTimeout> } | null = null;
  private shopifyViewHoldMs = 2000; // see maybeTrackShopifyProductView
  private autoIdentifyStopped = false; // withdrawn on this page: resumes on the next load
  private eagerAttributionCaptured = false;
  // Container lifecycle (see startContainer): created at most once per page.
  // containerGateReached = initializeAsync() has evaluated the container gate, so
  // a later Shopify consent grant may start it (earlier grants are picked up by
  // initializeAsync itself, after identity hydration).
  private containerStarted = false;
  private containerGateReached = false;
  private containerReady?: Promise<void>;
  // Pixel copies of events tracked before the container gate, in order (see forwardToPixels).
  private earlyPixelEvents: Array<() => void> = [];
  // FIXED (ISSUE-01): Async initialization promise to prevent race conditions
  private initializationPromise: Promise<void> | null = null;
  // Early-call queue (see early-queue.ts): calls the page queued on the inline
  // stub before this script loaded. null = no stub on the page (nothing to do).
  private earlyCalls: EarlyCall[] | null = null;
  // extra_link_signals (remote switch): more click ids and platform cookies.
  private extraLinkSignals = false;
  // consent_tools (remote switch): consent read from the page's consent banner
  // (consent-tools.ts), held in memory only, below setConsent() and Shopify.
  private consentTools = false;
  // False while the switch is only remembered from an earlier page: banners are
  // followed (nothing is sent), but nothing is dropped or erased until this page's
  // config answer, which may say the switch is off now.
  private consentToolsConfirmed = true;
  private switchWaitOver = false; // the page is being left: see awaitingSwitch()
  private consentRules: Record<string, ConsentRule> = {};
  private detectedConsent: DetectedConsent = {};
  // Calls made while a consent banner is unanswered (held-calls.ts). Memory only.
  private heldCalls: HeldCall[] = [];
  // setAttribution() while consent is not known yet. Memory only; applied on a yes.
  private pendingAttribution: Partial<Attribution> | null = null;
  private replayingHeldCalls = false;
  // While one is replayed: when and where it was made, until its event is built.
  private callAt: CallMoment | null = null;
  // The landing page, when tracking was held as it loaded (captureLandingAttribution).
  private heldLanding: CallMoment | null = null;
  private consentWatch: { stop: () => void; waiting: () => boolean; pendingSources: () => string[] } | null = null;
  // opt_out_record (remote switch): the one record of a refusal (final-consent.ts), and
  // the visitor ids stored when this page opened, for a visitor tracked on earlier pages.
  private optOutRecord = false;
  private finalConsent!: FinalConsent;
  private knownIds: Array<string | null> = [];
  private refusalTimer?: ReturnType<typeof setTimeout>;
  // The answer of /sdk-consent-policy, asked for at most once per page.
  private policyAnswer: Promise<Record<string, unknown> | null> | null = null;
  // browser_bot_drop (remote switch): events from an automated browser are not sent.
  private botDrop = false;
  // meta_pixel_watch (remote switch): counts other tools' Meta pixel calls (detect only).
  private metaWatch: MetaPixelWatch | null = null;
  // browser_send_log (remote switch): per-destination counts for this page (send-log.ts).
  private sendLog: SendLog | null = null;
  // page_signals (remote switch): share of sessions measured, 0 = off (page-signals.ts).
  private signalsRate = 0;
  private signals: PageSignals | null = null;
  // From here on a page view is not the one that was opened: the address changed, tracking
  // was refused, or the visitor was not in the sample. Its load times are never sent.
  private routed = false;
  private landingPath = ''; // the path the browser opened
  private reportedPath: string | null = null; // of the last page view, for page signals
  private hiddenAt = Infinity; // when the page was first hidden, for browsers that keep no record of it
  // experiment_tracking (remote switch): null until this page's config has answered (experiments.ts).
  private experimentsOn: boolean | null = null;
  private experimentsAsked = false;
  private experimentsAgain = false; // refused after the answer: read once more after a later yes
  // Versions this page showed, for a yes after a refusal. Memory only.
  private shownExperiments: ExperimentView[] = [];
  // Versions seen before that answer. Memory only.
  private pendingExperiments: ExperimentView[] = [];
  // This page had a named visitor: also when consent holds or drops the call, or a refusal erased the id.
  private hadUser = false;

  constructor() {
    // Opt-out check moved to init() after cookies configured
  }

  /**
   * Return the workspace configured for this instance, or null before init().
   *
   * CDN bootstrap uses this public accessor instead of reaching into the
   * private runtime config when deciding whether an existing global belongs
   * to the requested workspace.
   */
  getWorkspaceId(): string | null {
    return this.config?.workspaceId ?? null;
  }

  /**
   * Initialize the SDK
   */
  init(config: DatalyrConfig): void {
    if (this.initialized) {
      console.warn('[Datalyr] SDK already initialized');
      return;
    }

    // Validate config
    if (!config.workspaceId) {
      throw new Error('[Datalyr] workspaceId is required');
    }

    // Snapshot the keys the caller explicitly set, BEFORE built-in defaults are
    // merged in — so the remote-config merge can override built-in defaults
    // while still deferring to anything the caller passed explicitly.
    this.explicitConfigKeys = new Set(Object.keys(config));

    // Set default config values
    this.config = {
      endpoint: 'https://ingest.datalyr.com',
      debug: false,
      batchSize: 10,
      flushInterval: 5000,
      flushAt: 10,
      criticalEvents: undefined,
      highPriorityEvents: undefined,
      sessionTimeout: 30 * 60 * 1000, // 30 minutes since last activity (1.9.4; was 60 since 1.x for OAuth flows, which round-trip in well under 30)
      trackSessions: true,
      attributionWindow: 90 * 24 * 60 * 60 * 1000, // 90 days (increased from 30 for B2B sales cycles)
      trackedParams: [],
      respectDoNotTrack: false,
      respectGlobalPrivacyControl: true,
      privacyMode: 'standard',
      cookieDomain: 'auto',
      cookieExpires: 365,
      secureCookie: 'auto',
      sameSite: 'Lax',
      cookiePrefix: '__dl_',
      enablePerformanceTracking: true,
      enableFingerprinting: true,
      cleanEventProperties: false,
      maxRetries: 5,
      retryDelay: 1000,
      maxOfflineQueueSize: 100,
      trackSPA: true,
      trackPageViews: true,
      fallbackEndpoints: [],
      plugins: [],
      ...config
    };

    // platform:'shopify' implies cart-attribute sync: stamp visitor_id + Meta
    // click signals into note_attributes so server-side order webhooks can
    // attribute guest checkouts. Lets the Shopify theme app-embed enable it via
    // data-platform="shopify" alone. `=== undefined` so an explicit
    // shopifyCartAttributes:false still wins.
    if (this.config.platform === 'shopify' && this.config.shopifyCartAttributes === undefined) {
      this.config.shopifyCartAttributes = true;
    }

    // Initialize cookie storage with config
    this.cookies = new CookieStorage({
      domain: this.config.cookieDomain,
      maxAge: this.config.cookieExpires,
      sameSite: this.config.sameSite,
      secure: this.config.secureCookie
    });

    // Migrate legacy storage keys (fixes double-prefix issue)
    storage.migrateFromLegacyPrefix(this.config.debug);

    // Check opt-out AFTER cookies configured
    this.optedOut = this.cookies.get('__dl_opt_out') === 'true';

    // Early-call queue: consent the page queued before this script loaded is
    // recorded first (setConsent before init only persists it), so the read
    // below gates tracking from the very first event.
    this.replayEarlyConsent();

    // Load persisted consent so shouldTrack()/container gating honor it from the
    // first event (setConsent persists it; see optOut for the enforcement on opt-out).
    this.consent = storage.get('dl_consent', null);

    // CC funnel page entry: restore the _dl_* URL bridge BEFORE IdentityManager
    // initializes so the storefront's visitor_id is the one used here (instead
    // of auto-generating a fresh one on this domain).
    if (this.config.platform === 'checkoutchamp') {
      this.restoreFromURL();
    }

    // Tracked on an earlier page (its journey is there), under the id stored then: read
    // before the lines below store a new one.
    this.finalConsent = new FinalConsent(this.config.workspaceId);
    this.knownIds = this.finalConsent.get().done === 1 || this.hasJourney()
      ? [this.cookies.get('__dl_visitor_id'), storage.getString('dl_anonymous_id')] : [];

    // Initialize modules.
    // don't write a persistent tracking cookie/localStorage id for a visitor who
    // is opted-out / GPC / DNT at init — the id stays in memory only (events don't send
    // anyway). shouldTrack() is computable here (config/opt-out/consent are all set above).
    this.identity = new IdentityManager({ persistNewId: this.shouldTrack(), sessionTimeout: this.config.sessionTimeout });
    // Read live, not copied: a later config fold (applyRemoteConfig) mutates this.config.
    this.session = new SessionManager(this.config.sessionTimeout, this.config.debug, () => this.config.cleanEventProperties === true);
    // Only while tracking is allowed: a withdrawal / opt-out must not keep the id at rest.
    this.session.setVisitorIdProvider(
      () => (this.shouldTrack() ? this.identity.getPersistableAnonymousId() : null),
      () => this.identity.getAnonymousId()
    );
    this.replayDisabledAtInit = config.replay === false;
    this.heatmapsDisabledAtInit = config.heatmaps === false;
    // Replay: flush the old session's recording under its own id, then re-check the
    // sample for the new id (it is a hash of the session id).
    this.session.onSessionChange((sessionId) => {
      this.replay?.sessionChanged(sessionId);
      if (this.initialized) this.syncReplay();
      // A signed Klaviyo token never crosses into a new session.
      this.attribution?.bindKlaviyoSessionToken(sessionId);
    });
    // extra_link_signals remembered from a recent config (fast-pageview.ts store, 12 h),
    // so the landing capture below already sees it; the arriving config then decides.
    this.extraLinkSignals = extraLinkSignalsRemembered(this.config.workspaceId);
    // consent_tools remembered from a recent config (same store): read the banner
    // before the queue gate below and before any first page view.
    const consentTools = rememberedConsentTools(this.config.workspaceId);
    if (consentTools) {
      this.consentToolsConfirmed = false;
      this.setConsentTools(true, consentTools.rules);
    }
    // browser_bot_drop / meta_pixel_watch remembered (same store): in force for the first page view.
    // Remembered so the check (local: webdriver / user agent) is in force before the
    // config arrives; no pixel (X's twq config page view included) loads before
    // the config anyway. Not covered: the very first load before the switch was
    // ever seen on this browser (nothing remembered yet) sends as today until the
    // config arrives; pixel loads still wait for that config, which sets the switch.
    this.botDrop = browserBotDropRemembered(this.config.workspaceId);
    if (metaPixelWatchRemembered(this.config.workspaceId)) this.setMetaPixelWatch(true);
    this.attribution = new AttributionManager({
      attributionWindow: this.config.attributionWindow,
      trackedParams: this.config.trackedParams,
      // gate ad-signal synthesis + shipping on LIVE marketing consent. Returns true by
      // default (no consent signal) so behavior is unchanged for the common case; false only on
      // an explicit decline (Shopify marketing:false / setConsent marketing|sale=false).
      marketingAllowed: () => this.consentAllowsMarketing(),
      marketingUnanswered: () => this.heldForAnswer('marketing'),
      // extra_link_signals switch: on once a /container-scripts config said exactly true.
      extraLinkSignals: () => this.extraLinkSignals,
      paymentLinkDomains: () => this.config.stripeLinkDomains ?? [],
      // Bypass our SPA wrapper when removing the one-time profile parameter,
      // otherwise the privacy cleanup itself would manufacture a pageview.
      replaceVisibleUrl: (url: string) => {
        const replace = this.originalReplaceState ?? history.replaceState;
        replace.call(history, history.state, '', url);
        this.lastSpaPath = window.location.pathname + window.location.search + window.location.hash;
      },
    });
    this.queue = new EventQueue(this.config);
    // Read now: a router or another script may take the parameter out of the address.
    this.pendingExperiments = pageExperimentViews();
    this.landingPath = openedPath();
    this.reportedPath = this.config.trackPageViews ? window.location.pathname : null;
    this.hiddenAt = document.visibilityState === 'hidden' ? 0 : Infinity;
    this.fingerprint = new FingerprintCollector({
      privacyMode: this.config.privacyMode,
      enableFingerprinting: this.config.enableFingerprinting
    });

    // Set session ID in identity manager
    const sessionId = this.session.getSessionId();
    this.identity.setSessionId(sessionId);

    // Gate the queue by the FULL tracking policy (opt-out + analytics consent + DNT +
    // GPC) so a returning opted-out / DNT / GPC visitor's persisted events don't drain.
    this.gateQueue();
    // also give the offline drain a LIVE consent gate. setEnabled above is latched to
    // a fail-open value while Shopify's customerPrivacy loads async; a returning declined
    // visitor fires no visitorConsentCollected event, so the drain must re-check per run.
    this.queue.setConsentCheck(() => this.gateQueue());

    // FIXED (ISSUE-01): Start async initialization immediately but don't block constructor
    // This allows encryption to initialize before any events are tracked
    this.initializeAsync();

    // Setup page unload handler
    this.setupUnloadHandler();

    // Shopify Customer Privacy: react to the native consent banner's
    // decision mid-session (grant AND revoke), not just at the next page load.
    this.setupShopifyConsentListener();
    // The merchant may have chosen not to wait for Shopify consent; that choice
    // has to be fetched before consent (see loadShopifyConsentPolicy).
    this.loadShopifyConsentPolicy();

    // Initialize plugins
    if (this.config.plugins) {
      for (const plugin of this.config.plugins) {
        try {
          plugin.initialize(this);
          this.log(`Plugin initialized: ${plugin.name}`);
        } catch (error) {
          // Always warn about plugin failures, even when debug is false
          console.warn(`[Datalyr] Plugin '${plugin.name}' failed to initialize:`, error);
          this.trackError(error as Error, { plugin: plugin.name });
        }
      }
    }

    this.initialized = true;
    this.purgeIfAlreadyRefused();
    this.recordRefusal();
    this.log('SDK initialized');

    // Early-call queue: the rest of the queued calls (opt-out / opt-in, then every
    // other call in the order it was made). Runs before the first await of
    // initializeAsync resolves, so a queued opt-out still stops the first page view.
    this.replayEarlyCalls();
  }

  /** Queued setConsent calls, applied before init() reads the stored consent. */
  private replayEarlyConsent(): void {
    if (!this.earlyCalls) return;
    try {
      // The last queued optOut / optIn decides, applied here (flag + cookie) BEFORE
      // initializeAsync() runs, so an opted-out visitor's landing capture never writes
      // _fbp / _fbc or first/last touch. optOut() itself still runs after init (purge).
      let optedOut: boolean | null = null;
      for (const call of this.earlyCalls) {
        if (call.method === 'setConsent') replayEarlyCall(this, call);
        else if (call.method === 'optOut') optedOut = true;
        else if (call.method === 'optIn') optedOut = false;
      }
      if (optedOut !== null) {
        this.optedOut = optedOut;
        this.cookies.set('__dl_opt_out', optedOut ? 'true' : 'false', this.config.cookieExpires);
      }
    } catch {
      // never blocks init
    }
  }

  /** Every other queued call, in the documented order; the queue is then empty. */
  private replayEarlyCalls(): void {
    const calls = this.earlyCalls;
    if (!calls) return;
    this.earlyCalls = [];
    try {
      for (const call of orderEarlyCalls(calls)) {
        if (call.method === 'setConsent') continue; // applied in replayEarlyConsent
        replayEarlyCall(this, call);
      }
      this.log(`Replayed ${calls.length} early call(s)`);
    } catch {
      // never blocks init
    }
  }

  /**
   * A call pushed onto the stub's queue after this instance took it over: kept
   * until init() (same cap) or, once initialised, made at once.
   */
  protected receiveEarlyCall(call: EarlyCall): void {
    if (this.initialized) {
      if (call.method === 'init') return;
      replayEarlyCall(this, call);
      return;
    }
    if (!this.earlyCalls) this.earlyCalls = [];
    if (this.earlyCalls.length >= MAX_EARLY_CALLS) return;
    if (call.method === 'init') {
      this.earlyCalls.push(call);
      return;
    }
    if (orderEarlyCalls([call]).length === 0) return; // unknown method: dropped
    this.earlyCalls.push(call);
  }

  /**
   * Complete async initialization (encryption, user properties, container, page view)
   *
   * FIXED (ISSUE-01): Separated async initialization to prevent race conditions
   * Encryption must complete before first events are tracked
   */
  private async initializeAsync(): Promise<void> {
    if (this.initializationPromise) {
      return this.initializationPromise;
    }

    this.initializationPromise = (async () => {
      try {
        // capture the LANDING attribution NOW, before any await. The first read used to
        // sit inside this.page() AFTER `await container.init()` (up to a ~3s budget), so a
        // router / consent tool that strips fbclid via history.replaceState within that window
        // — or a fast bounce — lost the click id entirely (nothing persisted to first/last
        // touch until the first event). getAttributionData() warms queryParamsCache (freezing
        // the landing params) AND persists first/last touch immediately. Wrapped so a failure
        // never blocks init.
        // CONSENT: gate the eager capture behind shouldTrack(). This call
        // synthesizes _fbp/_fbc and persists first/last touch — which must NOT happen at page
        // load for an opted-out / DNT / GPC visitor (shouldTrack()=false), or it undoes the
        // id-less-at-init privacy invariant. For a TRACKED visitor with marketing declined,
        // getAttributionData already strips the click-ids / marketing cookies, so this
        // early-capture benefit is preserved for consenting/default visitors.
        this.captureLandingAttribution();

        // Encryption is for PII-AT-REST only — it must NOT gate event delivery,
        // pageviews, or pixels. On a non-secure context (http://) or an old browser,
        // crypto.subtle is absent and initialize() throws; isolate it so the rest of init
        // (SPA tracking, container/pixels, initial pageview) still runs. (http:// fix)
        try {
          const deviceId = this.identity.getAnonymousId();
          const loadedUserId = this.identity.getUserId();
          const storedEmailId = storage.getString('dl_user_id_pii');
          // Read before the wait: an identify() right after init() lands during it, and the
          // stored traits must not replace the ones it just set.
          const traitGeneration = this.identity.getIdentityGeneration();
          await dataEncryption.initialize(this.config.workspaceId, deviceId);
          // The traits read is async and reset() is not. A logout landing
          // during this await used to be undone by the assignment below, so the
          // logged-out user's traits (name, email, plan) kept riding the next —
          // anonymous — visitor's events. Same generation stamp as the user-id
          // hydration: drop the result if the identity moved while we waited.
          const storedTraits = plainTraits(await storage.getEncrypted('dl_user_traits', {}));
          if (this.identity.getIdentityGeneration() === traitGeneration) {
            this.userProperties = storedTraits;
          } else if (Object.keys(storedTraits).length > 0 && this.identity.getAnonymousId() === deviceId &&
              await this.isStoredUser(loadedUserId, storedEmailId)) {
            // init() then identify() of the SAME user: keep the traits stored earlier and let
            // this call's win, or the write waiting behind the key would erase them.
            this.userProperties = { ...storedTraits, ...this.userProperties };
            this.storeTraits().catch(() => undefined);
          }
          // restore a PII user id that was persisted encrypted. Must run
          // here — it needs dataEncryption to be initialized, so it cannot happen
          // in the IdentityManager constructor. It never overwrites an id already
          // set by an explicit identify() earlier in this page load.
          await this.identity.hydrateEncryptedUserId();
          await this.adoptLegacyAutoIdentified();
          await this.attribution.hydrateKlaviyoProfileBinding();
          this.attribution.bindKlaviyoSessionToken(this.session.getSessionId());
          this.log('Encryption initialized, user properties loaded');
        } catch (encErr) {
          console.warn('[Datalyr] Encryption unavailable (non-secure context?); continuing WITHOUT PII-at-rest encryption:', encErr);
          this.identity.markHydrationSettled();
          this.userProperties = { ...plainTraits(storage.get('dl_user_traits', {})), ...this.userProperties };
        }

        // Setup SPA tracking if enabled
        if (this.config.trackSPA) {
          this.setupSPATracking();
        }

        // Initialize container manager if enabled.
        // (privacy gate): the container loads third-party pixels (Meta/Google/
        // TikTok) and calls fbq('init', …, advancedMatching) with the visitor's
        // SHA-256 email/id — so it must NOT initialize for opted-out / DNT / GPC
        // visitors, nor when privacyMode is explicitly 'strict'. Only local consent
        // signals and an explicit strict init() are knowable here; the dashboard's
        // strict/DNT/GPC settings arrive with the container fetch and are applied
        // before any pixel loads.
        // On Shopify the gate usually reads false here: consent is unknown until
        // the Customer Privacy API loads. onShopifyConsentChanged() then starts the
        // container once consent resolves to allowed (containerGateReached).
        const containerReady = this.startContainer();
        this.containerGateReached = true;
        // Not allowed or switched off: no container, so these go nowhere, as before.
        const earlyPixelEvents = this.earlyPixelEvents;
        this.earlyPixelEvents = [];
        for (const forward of earlyPixelEvents) forward();
        if (!containerReady) this.confirmConsentTools(); // no config will come
        if (containerReady) {
          // fast_first_pageview (remembered from an earlier load): the page view
          // goes now instead of after the config fetch. Off = no change.
          this.tryFastFirstPageView();
          await containerReady;

          // Checkout Champ thank-you/upsell page: co-fire the browser Meta Pixel
          // Purchase with the SAME deterministic event_id the CC webhook stamps
          // server-side, so Meta dedupes the browser event against the server-side
          // CAPI event (dedup = event_name + event_id). Pixel-only — the CC Export
          // Profile webhook owns the server event and the conversion API copy. No-op anywhere
          // except a post-purchase page (keyed on CC's sessionStorage orderData).
          // Must run AFTER container.init() so fbq is loaded + init'd.
          if (this.config.platform === 'checkoutchamp') {
            this.fireCheckoutChampPurchasePixel();
          }
        }

        // Fold the remote /container-scripts config UNDER explicit init()
        // overrides (precedence: defaults <- remote <- explicit). No-op if the
        // container is disabled or the server didn't send `config`. This is what
        // makes the dashboard toggles take effect with no snippet edits.
        applyRemoteConfig(this.config, this.container?.getRemoteConfig(), this.explicitConfigKeys);
        this.syncKlaviyoSessionToken(this.container?.getRemoteConfig());

        // Privacy-strict turns auto-identify (email capture) OFF regardless of
        // the dashboard/remote value — privacy wins over the bridge.
        if (this.config.privacyMode === 'strict') {
          this.config.autoIdentify = false;
        }

        // autoIdentify default for the CC bridge:
        // - platform === 'checkoutchamp' (CC funnel pages) OR
        // - checkoutChampDomains set (Shopify storefronts feeding a CC funnel)
        // turn autoIdentify on unless the caller explicitly set it to false.
        // Matching relies on email capture on BOTH ends of the bridge.
        const ccBridgeActive = this.config.platform === 'checkoutchamp'
          || (Array.isArray(this.config.checkoutChampDomains) && this.config.checkoutChampDomains.length > 0);
        if (ccBridgeActive && this.config.autoIdentify === undefined) {
          this.config.autoIdentify = true;
        }

        // Auto-identify when enabled (explicit or remote) and allowed; see startAutoIdentify.
        this.startAutoIdentify();

        // Stamp attribution signals into the Shopify cart (OPT-IN, default off).
        // Lets server-side order webhooks recover the browser visitor + Meta click
        // signals (the order webhook reads these as note_attributes). Inert unless
        // enabled; best-effort and never blocks init. The stamped visitor_id +
        // fbc/fbp/fbclid are marketing signals, so a declined Shopify marketing
        // consent blocks stamping too (null = no signal → unchanged).
        if (this.config.shopifyCartAttributes === true && this.shouldTrack() && this.shopifyMarketingConsent() !== false) {
          this.syncShopifyCartAttributes().catch((error) => {
            this.log('Shopify cart attribute sync failed:', error);
          });
        }

        // Storefront → CC bridge: stamp _dl_* params on outbound links to the
        // configured CC domains so visitor_id + click signals cross the domain
        // boundary. Inert unless checkoutChampDomains is set.
        if (Array.isArray(this.config.checkoutChampDomains) && this.config.checkoutChampDomains.length > 0 && this.shouldTrack()) {
          // Gated on shouldTrack() (like syncShopifyCartAttributes) so an
          // opted-out / DNT / GPC visitor's id + click-ids aren't stamped on outbound links.
          this.syncOutboundLinkParams(this.config.checkoutChampDomains);
        }

        // Stripe Payment Link auto-decoration (DEFAULT ON): stamp
        // client_reference_id=<visitor_id> (+ prefilled_email when identified) onto
        // buy.stripe.com / custom payment-link domain anchors and Stripe embeds, so a
        // snippet-only merchant's checkout.session.completed webhooks attribute
        // deterministically with zero server work. Gated on shouldTrack() so
        // opted-out / DNT / GPC visitors never get an id stamped into outbound links.
        this.startStripeLinkFeatures();

        // Checkout Session capture (DEFAULT ON). The decorator above cannot help
        // when the merchant's BACKEND creates the session — checkout.stripe.com
        // ignores client_reference_id post-creation — which is how most SaaS
        // checkouts work, and why payers arrive at our webhook with no visitor.
        // The session id still has to reach the browser, so we observe it and
        // let the server join on session.id. Same shouldTrack() gate as the
        // decorator: an opted-out visitor's id is never paired with a checkout.
        // In-app browser -> real browser handoff (see in-app-handoff.ts). Same
        // shouldTrack() gate: an opted-out visitor's id never goes into a URL.
        this.syncInAppHandoff();
        // Session replay: dashboard-enabled only, same gates plus marketing consent.
        this.syncReplay();

        // Track the initial page view after encryption is ready. On Shopify the
        // Customer Privacy API can still be loading, so retain one pending
        // pageview and release it from onShopifyConsentChanged() once allowed.
        this.captureLandingAttribution(); // allowed during the awaits above (privacy policy)
        this.initialPageViewReady = true;
        this.trackInitialPageViewOnce();
        if (!this.config.trackPageViews) this.maybeTrackShopifyProductView();

        this.log('Async initialization complete');
      } catch (error) {
        console.error('[Datalyr] Async initialization failed:', error);
        // Fallback: Load unencrypted and continue
        this.userProperties = { ...plainTraits(storage.get('dl_user_traits', {})), ...this.userProperties };
      }
    })();

    return this.initializationPromise;
  }

  /** The landing attribution, once per page and only while tracking is allowed. */
  private captureLandingAttribution(): void {
    if (this.eagerAttributionCaptured) return;
    if (!this.shouldTrack()) {
      if (!this.heldLanding && this.heldForAnswer('analytics')) this.heldLanding = this.callMoment();
      return;
    }
    this.eagerAttributionCaptured = true;
    try { this.attributionAt(this.heldLanding, () => this.attribution.getAttributionData()); } catch (e) { this.log('Eager attribution capture failed:', e); }
  }

  /**
   * Stripe Payment Link decoration + Checkout Session capture (both DEFAULT ON), once per page.
   * Link decoration also needs marketing consent: it is what a withdrawal tears down
   * (disposeMarketingLinkDecorators), which also takes our values out of the links.
   */
  private startStripeLinkFeatures(): void {
    if (!this.shouldTrack()) return;
    if (this.config.stripePaymentLinks !== false && !this.stripeLinksDisposer && this.consentAllowsMarketing()) {
      this.syncStripePaymentLinks(this.config.stripeLinkDomains ?? []);
    }
    if (this.config.stripeCheckoutSessions !== false) this.startStripeSessionCapture();
  }

  /**
   * Tracking became allowed after init on this page (late Shopify consent, or
   * the merchant's privacy policy releasing a GPC / DNT visitor): start what
   * init skipped because shouldTrack() was false then. Each piece runs once.
   */
  private startLateTrackedFeatures(): void {
    if (!this.initialized || !this.shouldTrack()) return;
    // A container about to start delivers the dashboard config (Honor DNT,
    // autoIdentify off, strict mode, a sensitive-vertical default) that may still
    // say no: wait for it. Its onRemoteConfig and its ready promise call back here.
    if (this.containerAboutToStart()) return;
    this.captureLandingAttribution();
    this.startAutoIdentify();
    this.startStripeLinkFeatures();
  }

  /** startContainer() would start a container now (it has not started on this page). */
  private containerAboutToStart(): boolean {
    return !this.containerStarted && this.containerGateReached && this.config.enableContainer !== false
      && this.config.privacyMode !== 'strict' && this.consentAllowsMarketing(false);
  }

  /**
   * Start auto-identify (email capture) when it is enabled (explicit or
   * dashboard) and tracking is allowed. Called at init and again whenever the
   * answer can change later on this page: the dashboard config arriving with a
   * container started after consent (the usual Shopify case), a late Shopify
   * consent grant, or the merchant's privacy policy releasing a GPC / DNT
   * visitor. Once per page; after a withdrawal tore it down it resumes on the
   * next page load, as with optIn().
   * The shouldTrack() gate keeps capture from even setting up its form/API
   * interceptors for opted-out / DNT / GPC users. The captured email
   * feeds Meta advanced matching / CAPI, so a declined Shopify marketing
   * consent also blocks setup (incl. the /account.json polling); null = no
   * Shopify signal → unchanged.
   */
  /**
   * A browser auto-identified before 1.9.12 holds its captured email as the user
   * id with no kind record, so it would count as an asserted account and a
   * later sign-in would still reset(). Recognise it by the captured-email copy.
   */
  private async adoptLegacyAutoIdentified(): Promise<void> {
    const userId = this.identity.getUserId();
    if (!userId || !this.identity.hasNoKindRecord()) return;
    const generation = this.identity.getIdentityGeneration();
    const captured = await storage.getEncrypted('dl_auto_identified_email', null);
    if (this.identity.getIdentityGeneration() !== generation) return;
    if (typeof captured === 'string' && captured.trim().toLowerCase() === userId.trim().toLowerCase()) {
      this.identity.markAutoIdentified(userId);
    }
  }

  private startAutoIdentify(): void {
    if (this.autoIdentify || this.autoIdentifyStopped) return;
    if (this.config.autoIdentify !== true || !this.shouldTrack() || !this.consentAllowsMarketing()) return;
    this.autoIdentify = new AutoIdentifyManager({
      enabled: true,
      captureFromForms: this.config.autoIdentifyForms,
      captureFromAPI: this.config.autoIdentifyAPI,
      captureFromShopify: this.config.autoIdentifyShopify,
      trustedDomains: this.config.autoIdentifyTrustedDomains,
      debug: this.config.debug
    });

    // Setup auto-identify callback
    this.autoIdentify.initialize((email: string, source: string) => {
      this.log(`Auto-identified user: ${email} from ${source}`);

      // An identified page keeps its user: identify(email) over identify('acct_1')
      // used to run the account-switch reset(), rotating the visitor id and
      // wiping first-touch attribution of a signed-in user who typed an email
      // into a form. A provisional guest keeps its id too: an email owner next
      // to the guest blocks the server's guest→account conversion.
      if (this.identity.getUserId() || this.identity.hasUnloadedUser()) {
        this.log('Auto-identify skipped: the visitor is already identified');
        return;
      }

      // ONE event, not two.
      //
      // This used to emit `$auto_identify` and then call identify(),
      // which emits `$identify` — two events ~1ms apart carrying the same
      // email, so every auto-identification was booked twice.
      //
      // Nothing reads `$auto_identify`. The only information it added over `$identify` was WHICH detector
      // found the email, so that is preserved as a trait instead.
      this.identifyAs(email, { email, auto_identify_source: source }, 'auto');
    });
  }

  /**
   * Create and initialize the container (third-party pixels) at most once per
   * page, and only while tracking and marketing consent allow it (consent gate:
   * never for opted-out / DNT / GPC visitors or privacyMode 'strict').
   *
   * Called from initializeAsync() and again from onShopifyConsentChanged(): on
   * Shopify the Customer Privacy API loads after init, so the init-time gate
   * reads false and the Meta pixel would otherwise never load on that page.
   * Once started it is never re-created on this page, even after a withdrawal
   * tore it down (pixels resume on the next load, as with optIn()).
   * Returns the init promise, or undefined when the container is not allowed.
   */
  private startContainer(): Promise<void> | undefined {
    if (this.containerStarted) return this.containerReady;
    if (this.config.enableContainer === false || this.config.privacyMode === 'strict') return undefined;
    // Base gates only: with consent_tools on, a detected banner answer gates each
    // destination inside the container (held until granted), not the container.
    if (!this.shouldTrack(false) || !this.consentAllowsMarketing(false)) return undefined;
    this.containerStarted = true;
    this.container = new ContainerManager({
      workspaceId: this.config.workspaceId,
      endpoint: this.config.endpoint,
      debug: this.config.debug,
      platform: this.config.platform,
      sdkVersion: SDK_VERSION,
      canForward: () => this.shouldTrack(false) && this.consentAllowsMarketing(false) && this.config.privacyMode !== 'strict',
      // browser_send_log: per-destination counts (no-op while the switch is off).
      onSendLog: (destination, kind, n) => this.sendLog?.count(destination, kind, n),
      // browser_bot_drop: pixels load but send no page view or event for a dropped bot.
      droppedBot: () => this.botDrop && isAutomatedBrowser(),
      tracksSpa: () => !!this.config.trackSPA,
      // consent_tools: each destination's rule (consent_rules) against the effective consent. Off = always met.
      // A supported banner on the page that has not answered yet: marketing is
      // not met until it answers (bounded by the poll cap). Includes custom scripts.
      destinationGate: (destination: string) => this.consentToolsGate(destination),
      // Fold the dashboard config in the moment the container reads it, BEFORE
      // any pixel loads: canForward above then already sees a dashboard
      // privacyMode 'strict' / respectDoNotTrack / respectGlobalPrivacyControl.
      // This is also the only merge a container started late (after Shopify
      // consent resolved) gets: initializeAsync's applyRemoteConfig has run by then.
      onRemoteConfig: (remote) => {
        applyRemoteConfig(this.config, remote, this.explicitConfigKeys);
        rememberFastFirstPageView(this.config.workspaceId, remote);
        this.extraLinkSignals = remote?.extra_link_signals === true;
        this.applyConsentToolsConfig(remote);
        this.botDrop = remote?.browser_bot_drop === true;
        this.applyOptOutRecord(remote, true);
        this.setMetaPixelWatch(remote?.meta_pixel_watch === true);
        this.setBrowserSendLog(remote?.browser_send_log === true);
        const signals = remote?.page_signals;
        const rate = signals === true ? 1 : signals && signals.sampleRate;
        this.signalsRate = typeof rate === 'number' ? rate : 0; // anything else is off
        // first_party_modules / google_tag_gateway: decided before any module or gtag.js loads.
        setFirstPartySwitches(remote);
        // Switch on now but not at the landing capture: add the landing URL's ids to this visit.
        if (this.extraLinkSignals && this.shouldTrack()) this.attribution?.applyLateExtraLinkSignals();
        if (this.config.privacyMode === 'strict') this.config.autoIdentify = false;
        this.syncKlaviyoSessionToken(remote ?? undefined);
        // A container started late (Shopify consent) delivers replay only here.
        if (this.initialized) this.syncReplay(remote ?? undefined);
        // ... and the dashboard's auto-identify (init decided before it arrived).
        // The dashboard (or strict mode) turning it off stops one already running.
        if (this.config.autoIdentify !== true && this.autoIdentify) {
          this.autoIdentify.destroy();
          this.autoIdentify = undefined;
        }
        if (this.initialPageViewReady) this.startLateTrackedFeatures();
      },
      // Lazy: invoked at the moment a third-party pixel inits, AFTER the
      // /container-scripts roundtrip resolves — so a pre-init identify()
      // already updated this.identity / this.userProperties. distinctId
      // mirrors what CAPI puts in external_id[] (user_id || anonymous_id);
      // email lets the Pixel match on em with the same hash CAPI sends.
      getIdentity: () => ({
        externalId: this.identity?.getDistinctId(),
        email: this.userProperties?.email,
      })
    });
    this.containerReady = this.container.init().catch(error => {
      this.log('Container initialization failed:', error);
    }).then(() => this.confirmConsentTools()); // no config arrived: the remembered switch decides
    return this.containerReady;
  }

  /**
   * Wait for async initialization to complete
   * FIXED (ISSUE-01): Public method to await full initialization
   */
  async ready(): Promise<void> {
    if (!this.initialized) {
      throw new Error('[Datalyr] SDK not initialized. Call init() first.');
    }
    return this.initializationPromise || Promise.resolve();
  }

  /**
   * Track an event
   */
  track(eventName: string, properties: EventProperties = {}): void {
    if (!this.initialized) {
      console.warn('[Datalyr] SDK not initialized. Call init() first.');
      return;
    }
    if (!this.allowCall('track', [eventName, properties])) return;
    const at = this.callAt;
    this.callAt = null;
    // browser_bot_drop: an automated browser (webdriver, headless, known crawler) sends nothing.
    if (this.botDrop && isAutomatedBrowser()) {
      this.sendLog?.count('datalyr', 'filtered');
      return;
    }

    try {
      // PRIVACY: Heavy fingerprinting removed - using minimal fingerprinting only

      // Update session activity (not for internal signals the server drops)
      if (!INTERNAL_SIGNAL_EVENTS.has(eventName)) this.session.updateActivity(eventName);

      // Generate the event_id ONCE here so the same value is used for both the
      // ingested event (→ the dedup key of the server copy) and the browser
      // Meta Pixel co-fire below. Sharing it is what lets Meta dedupe the Pixel
      // event against the server-side CAPI event (dedup = event_id + event_name).
      const eventId = generateUUID();

      if ((eventName === 'view_item' || eventName === 'search') && !this.trackingShopifyProductView) this.pageSentShopifyEvents.add(eventName);
      // A held Shopify view goes first, so funnels see it before what followed it.
      if (this.pendingShopifyView && !this.trackingShopifyProductView && !INTERNAL_SIGNAL_EVENTS.has(eventName)) this.sendPendingShopifyView();

      // Measurement only: mark the first event after the visitor id was
      // recovered from the session record.
      if (this.identity.recoveredFromSession && !this.visitorRecoveryReported && !INTERNAL_SIGNAL_EVENTS.has(eventName)) {
        this.visitorRecoveryReported = true;
        properties = { ...properties, visitor_recovered: 'session' };
      }

      // Create event payload
      const payload = this.createEventPayload(eventName, properties, eventId, at);

      // Queue event
      this.queue.enqueue(payload);
      this.sendLog?.count('datalyr', 'sent');

      // Session replay: the event name and money/product ids only (no other properties).
      this.replay?.event('track', replayTrackPayload(eventName, properties));

      // Track to third-party pixels if container is initialized.
      // Pass the shared eventId so the Meta Pixel fires with the same { eventID }.
      // The landing page view of this page load: the first pageview any dl.js
      // install on the page tracks (a destination pixel sends only that one).
      const landing = eventName === 'pageview' && claimLandingPageView();
      this.forwardToPixels(eventName, properties, eventId, landing, at?.superProperties ?? this.superProperties);

      // Call plugin handlers
      if (this.config.plugins) {
        for (const plugin of this.config.plugins) {
          if (plugin.track) {
            try {
              plugin.track(eventName, properties);
            } catch (error) {
              this.trackError(error as Error, { plugin: plugin.name, event: eventName });
            }
          }
        }
      }

      this.log('Event tracked:', eventName);

      // The cart may have changed since the last check (an add to cart through a
      // cart drawer or widget fires no page load); see reportShopifyCartFromCookie.
      if (eventName !== "$shopify_cart") this.reportShopifyCartFromCookie();
      // A cart event is when a widget rewrites the cart: re-read our tag shortly after.
      if (SHOPIFY_CART_EVENTS.has(eventName)) this.scheduleShopifyCartTagCheck();
    } catch (error) {
      this.trackError(error as Error, { event: eventName });
    }
  }

  /**
   * Send an event to the browser pixels. init() creates the container a moment
   * after it returns (the stored identity is read first): an event tracked in that
   * moment, or queued on the stub before the script loaded, waits for it. Both
   * consents must allow it now and again when the container starts.
   * Not waiting: an event init() sends to the pixels itself right after (the
   * automatic page view, the Checkout Champ purchase), or they would count two.
   */
  private forwardToPixels(eventName: string, properties: EventProperties, eventId: string,
    landing: boolean, superProperties: Record<string, any>): void {
    const waits = !this.container && !this.containerGateReached && this.config.enableContainer !== false
      && this.config.privacyMode !== 'strict' && this.consentAllowsMarketing(false)
      && !(eventName === 'pageview' && this.config.trackPageViews)
      && !(eventName === 'purchase' && this.config.platform === 'checkoutchamp')
      && !eventName.startsWith('$') && this.earlyPixelEvents.length < MAX_EARLY_CALLS;
    if (!this.container && !waits) return;
    // What the server copy's event_data starts as (createEventPayload): super
    // properties under the event's own. The destination pixels read value,
    // currency and order ids from it, exactly as the server senders do.
    const data = deepMerge({}, sendableProperties(superProperties), sanitizeEventData(properties));
    const own = sendableProperties(properties);
    const forward = () => {
      void this.container?.trackToPixels(eventName, own, eventId, { landing, data }).catch(() => {
        this.log("Pixel forwarding failed; event was not retried to the pixel");
      });
    };
    if (waits) this.earlyPixelEvents.push(forward);
    else forward();
  }

  /**
   * Track an app download click and redirect to the app store.
   * Fires a $app_download_click event with full attribution data,
   * then redirects the user to the appropriate store URL.
   * For Android, encodes attribution params into the Play Store referrer
   * so the mobile SDK can retrieve them deterministically after install.
   *
   * The visitor always reaches the store: at once, on the plain link, when this
   * visitor is not tracked, and after at most DOWNLOAD_FLUSH_TIMEOUT_MS of sending
   * otherwise. The click is already queued by then and is sent as the page leaves.
   */
  async trackAppDownloadClick(options: {
    targetPlatform: 'ios' | 'android';
    appStoreUrl: string;
  }): Promise<void> {
    if (!this.initialized) {
      console.warn('[Datalyr] SDK not initialized. Call init() first.');
      if (typeof window !== 'undefined') window.location.href = options.appStoreUrl;
      return;
    }

    const clickProperties: EventProperties = {
      target_platform: options.targetPlatform,
      app_store_url: options.appStoreUrl,
    };
    if (!this.shouldTrack()) {
      // Banner not answered: the event waits for the answer. Refused, opted out, GPC or DNT:
      // no event. Either way the visitor gets to the store, with no tracking in the link.
      this.holdCall('track', ['$app_download_click', clickProperties]);
      window.location.href = options.appStoreUrl;
      return;
    }
    // Click signals (click-signals.ts): only when the server's config turns
    // `app_click_signals` on. Off: no request, no wait, same properties.
    // Also off under privacyMode 'strict' and enableFingerprinting: false.
    const remoteConfig = this.container?.getRemoteConfig();
    if (
      appClickSignalsEnabled(remoteConfig) &&
      this.config.privacyMode !== 'strict' &&
      this.config.enableFingerprinting !== false
    ) {
      clickProperties.click_signals = collectClickSignals();
      const echoUrl = ipEchoUrl(this.config.clickSignalsEchoUrl, remoteConfig);
      if (echoUrl) {
        // Waits at most IP_ECHO_TIMEOUT_MS, then goes on without a token.
        const token = await fetchIpV4Token(echoUrl, IP_ECHO_TIMEOUT_MS);
        if (token && this.shouldTrack()) clickProperties.ip_v4_token = token;
      }
    }

    // Fire the event with target platform info — attribution data is
    // automatically merged by createEventPayload via getAttributionData()
    this.track('$app_download_click', clickProperties);

    // AWAIT the flush before navigating away. sendBeacon dispatches synchronously,
    // but on browsers WITHOUT sendBeacon forceFlush falls back to a keepalive fetch —
    // and the synchronous window.location assignment below would tear the page down
    // before that fetch dispatched, losing the click event.
    //
    // Capped: forceFlush() also sends the stored backlog and retries with backoff, so behind
    // an ad blocker or during server trouble it can take minutes.
    let cap: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.queue.forceFlush().catch(() => undefined),
      new Promise<void>((resolve) => { cap = setTimeout(resolve, DOWNLOAD_FLUSH_TIMEOUT_MS); }),
    ]);
    clearTimeout(cap);

    // For Android: append referrer param to Play Store URL with click attribution
    if (options.targetPlatform === 'android' && options.appStoreUrl.includes('play.google.com')) {
      const lastTouch = this.attribution.getLastTouch();
      // Start from a referrer the site already put in its link; ours wins on the same key.
      let own = '';
      try { own = new URL(options.appStoreUrl).searchParams.get('referrer') || ''; } catch { /* plain link below */ }
      // A referrer that is not `key=value` stays as it is, in front.
      const plainOwn = own.includes('=') ? '' : own;
      const referrerParams = new URLSearchParams(plainOwn ? '' : own);
      // The ad click id is a marketing signal: not for a visitor who refused marketing.
      if (this.consentAllowsMarketing()) {
        if (lastTouch?.clickId) referrerParams.set('dl_click_id', lastTouch.clickId);
        if (lastTouch?.clickIdType) referrerParams.set('dl_click_id_type', lastTouch.clickIdType);
      }
      if (lastTouch?.source) referrerParams.set('utm_source', lastTouch.source);
      if (lastTouch?.medium) referrerParams.set('utm_medium', lastTouch.medium);
      if (lastTouch?.campaign) referrerParams.set('utm_campaign', lastTouch.campaign);
      if (lastTouch?.content) referrerParams.set('utm_content', lastTouch.content);
      if (lastTouch?.term) referrerParams.set('utm_term', lastTouch.term);
      if (lastTouch?.utm_id) referrerParams.set('utm_id', lastTouch.utm_id);
      // The trackable-link tag rides the referrer too — the link server's own
      // server-side appendPlayReferrer packs it, and ingest parses it back out
      // of install_referrer_url. Without it, interstitial-mode Android installs
      // lose the deterministic link tag that a bare 302 would have carried.
      if (lastTouch?.lyr) referrerParams.set('lyr', lastTouch.lyr);

      try {
        const url = new URL(options.appStoreUrl);
        url.searchParams.set('referrer', [plainOwn, referrerParams.toString()].filter(Boolean).join('&'));
        window.location.href = url.toString();
      } catch {
        // If URL parsing fails, redirect without referrer
        window.location.href = options.appStoreUrl;
      }
    } else {
      window.location.href = options.appStoreUrl;
    }
  }

  /**
   * Identify a user
   */
  /**
   * Stable fingerprint of an identity for redundant-emit suppression.
   *
   * Keys are sorted and each value is JSON-serialized, so `{a,b}` and `{b,a}`
   * collapse to one identity while a genuinely changed nested trait does not.
   * (The mobile SDKs use `String(value)`, which flattens every object to
   * `[object Object]` and can swallow a real change; web traits are plain JSON,
   * so it can afford to be exact.)
   *
   * Hashed rather than stored raw so the key does not become another copy of the
   * user's traits at rest. Being honest about the strength: a 32-bit
   * non-cryptographic digest sitting beside a readable `dl_dl_anonymous_id` is
   * NOT protection against a determined reader — it defeats casual inspection
   * and bulk scraping, nothing more. The PII that matters is handled properly
   * (encrypted `dl_user_id_pii`, encrypted `dl_user_traits`). 32 bits also means
   * a ~1-in-4.3e9 chance per identity that a genuine change is suppressed;
   * acceptable for change detection, which is all this is.
   */
  private identityFingerprint(userId: string, traits: UserTraits = {}, kind: UserIdKind = null): string {
    const stableTraits = Object.keys(traits || {})
      .sort()
      .map((key) => {
        let value: string;
        try {
          value = JSON.stringify((traits as Record<string, any>)[key]);
        } catch {
          // Circular/unserializable trait — fall back to a coarse marker rather
          // than throwing inside identify().
          value = '[unserializable]';
        }
        return `${key}=${value}`;
      })
      .join('&');

    const input = `${this.identity.getAnonymousId()}|${userId}|${stableTraits}` + (kind ? `|${kind}` : '');

    // 32-bit FNV-1a. Not cryptographic — this only needs to detect change, and
    // it must be synchronous (crypto.subtle is async and identify() is not).
    let hash = 0x811c9dc5;
    for (let i = 0; i < input.length; i++) {
      hash ^= input.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16);
  }

  identify(userId: string, traits: UserTraits = {}, options: IdentifyOptions = {}): void {
    this.identifyAs(userId, traits, options?.provisional === true ? 'provisional' : null);
  }

  /** Is the current user the one stored when this page opened? An email id is stored encrypted. */
  private async isStoredUser(loadedUserId: string | null, storedEmailId: string | null): Promise<boolean> {
    let stored: unknown = loadedUserId;
    if (!stored && storedEmailId) stored = await dataEncryption.decrypt(storedEmailId).catch(() => null);
    return typeof stored === 'string' && stored !== '' && this.identity.getUserId() === stored;
  }

  /** Store the traits encrypted. A write overtaken by a newer one, or by a logout, is not stored. */
  private async storeTraits(): Promise<void> {
    const version = ++this.traitsVersion;
    await storage.setEncrypted('dl_user_traits', this.userProperties, () => version === this.traitsVersion);
  }

  private identifyAs(userId: string, traits: UserTraits = {}, kind: UserIdKind): void {
    if (!this.initialized) {
      console.warn('[Datalyr] SDK not initialized. Call init() first.');
      return;
    }
    if (!userId) {
      console.warn('[Datalyr] identify() called without userId');
      return;
    }
    if (!this.callAt?.ids) this.hadUser = true;
    if (!this.allowCall('identifyAs', [userId, traits, kind])) return;
    const identifiedAt = this.callAt ? new Date(this.callAt.time).toISOString() : null;
    const before = this.callAt?.ids;
    if (before) {
      // Made before a reset(): tell who that visitor was, and leave the present one alone.
      this.track('$identify', {
        anonymous_id: before.anonymous_id, user_id: userId, previous_id: before.previous_user_id, traits,
        identified_at: identifiedAt, resolution_method: 'identify_call',
      });
      return;
    }

    try {
      // A different authenticated user on the same device is a privacy
      // boundary. Rotate the anonymous/session identities and clear the prior
      // user's traits/attribution before creating the new link, even when the
      // integrator forgot to call reset() on logout.
      //
      // Only an asserted account is that boundary. A provisional (pre-login) id
      // or an auto-identified email followed by a different id is a sign-in on
      // the same browser, so the visitor id stays: for a provisional id that is
      // what lets the server's conversion join the guest to the account.
      const currentUserId = this.identity.getUserId();
      const currentKind = this.identity.getUserIdKind();
      if (kind === 'provisional' &&
          ((currentUserId && currentKind !== 'provisional') || this.identity.hasUnloadedUser())) {
        // A guest id never replaces a signed-in user (apps re-send their
        // pre-login id on every launch); the app calls reset() on logout.
        // Plugin identify hooks are not called for an ignored identify.
        this.log('Provisional identify ignored: a user is already identified:', userId);
        return;
      }
      // Another tab already made this sign-in from a guest: it rewrote the
      // shared dl_user_id (and the kind record) under this page but kept the
      // visitor id, so this page's stale guest no longer reads as one. If that
      // tab reset (a real account switch), the stored visitor id moved and the
      // switch below runs here too.
      const switchedElsewhere = this.identity.getPersistedUserId() === userId &&
        storage.getString('dl_anonymous_id') === this.identity.getAnonymousId();
      if (currentUserId && currentUserId !== userId && !switchedElsewhere) {
        if (currentKind === null) {
          this.reset();
        } else if (currentKind === 'auto' &&
            String(traits.email ?? '').trim().toLowerCase() !== currentUserId.trim().toLowerCase()) {
          // A different person may be signing in on this browser: keep the
          // visit's attribution, but not the captured email, which would
          // otherwise reach their Meta advanced matching and checkout prefill.
          delete this.userProperties.email;
          delete this.userProperties.auto_identify_source;
          storage.remove('dl_auto_identified_email');
        }
      }

      // do NOT rotate the session id on identify(). 'Session fixation' is an
      // auth-credential concept; a client-generated analytics session_id is not one.
      // Rotating split every identified visit (and every auto-identify form submit) into
      // two session_ids — inflating server-side uniq(session_id) counts by +1 per
      // identified visitor and landing the post-login conversion in a session with zero
      // preceding pageviews. Matches iOS/RN (no rotate-on-identify) and every major
      // analytics SDK; keeps session-scoped attribution joins intact.

      // Update identity
      const identityLink = this.identity.identify(userId, traits, kind);
      if (identifiedAt) identityLink.identified_at = identifiedAt;

      // Store user properties encrypted (contains PII)
      // Fail loudly instead of silent fallback to unencrypted
      this.userProperties = { ...this.userProperties, ...traits };
      this.storeTraits().catch(error => {
        console.error('[Datalyr] Failed to encrypt user traits - NOT storing unencrypted PII:', error);
        console.error('[Datalyr] User traits will only persist in memory until page reload');
        // DO NOT fallback to unencrypted storage - this would expose PII
        // This is a breaking change from the previous silent fallback behavior
        // If encryption fails, user traits are only stored in memory (this.userProperties)
        // and will be lost on page reload - but PII is NOT exposed in localStorage
      });

      // redundant-identify suppression, matching iOS 2.1.11 / RN 1.7.16.
      //
      // identify() is host-app-driven and SPA routers commonly call it in a
      // route effect, so an unchanged identity was re-emitted on every
      // navigation. The mobile SDKs got this in 2.1.10/1.7.15; web did not.
      //
      // Fingerprint = anonymousId | userId | sorted traits. The anonymous id is
      // included so a reset()/rotation always re-emits and identity links are
      // never lost — only exact repeats are skipped.
      //
      // Only the EVENT is suppressed. `this.identity.identify()` above has
      // already persisted `dl_user_id`, traits are still merged and encrypted,
      // and the plugin handlers below still run on every call — a plugin's
      // `identify` hook is a customer extension point whose semantics we cannot
      // assume, so its contract ("called when identify() is called") is
      // deliberately left intact.
      const identityFingerprint = this.identityFingerprint(userId, traits, kind);
      const isRedundantIdentify =
        storage.getString(IDENTIFY_FINGERPRINT_KEY, null) === identityFingerprint;

      if (isRedundantIdentify) {
        this.log('Skipping redundant identify (unchanged identity):', userId);
      } else {
        storage.set(IDENTIFY_FINGERPRINT_KEY, identityFingerprint);
        this.track('$identify', {
          ...identityLink,
          traits
        });
      }

      // Call plugin handlers
      if (this.config.plugins) {
        for (const plugin of this.config.plugins) {
          if (plugin.identify) {
            try {
              plugin.identify(userId, traits);
            } catch (error) {
              this.trackError(error as Error, { plugin: plugin.name });
            }
          }
        }
      }

      this.log('User identified:', userId);
    } catch (error) {
      this.trackError(error as Error, { userId });
    }
  }

  /**
   * queue health, including events the SDK gave up on.
   *
   * `getStats()` existed on EventQueue but was unreachable — `queue` is private
   * and nothing exposed it, so the observability fix could not actually be
   * observed. A non-zero `droppedEvents` means data was lost.
   */
  getQueueStats(): {
    queued: number;
    offline: number;
    droppedEvents: number;
    lastDropStatus: number | null;
    backoffUntil: number;
  } | null {
    if (!this.queue) return null;
    return this.queue.getStats();
  }

  /**
   * Track a page view
   */
  page(properties: PageProperties = {}): void {
    if (!this.initialized) {
      console.warn('[Datalyr] SDK not initialized. Call init() first.');
      return;
    }
    if (!this.callAt) this.reportedPath = window.location.pathname;
    if (!this.allowCall('page', [properties])) return;
    const at = this.callAt;
    if (!at) this.signals?.routeChanged(); // also a route the site reports itself (trackSPA: false)

    // record one customer-journey touchpoint per session so touchpoint_count /
    // days_since_first_touch become real multi-touch signals (addTouchpoint had no
    // callers before, so the journey was always empty). Dedup against the PERSISTED
    // journey (not an in-memory field) so a hard page reload within the same session
    // doesn't append a duplicate touchpoint on a classic multi-page site.
    const sid = this.session.getSessionId();
    const journey = this.attribution.getJourney();
    const lastTouchpoint = journey.length ? journey[journey.length - 1] : null;
    if (!at?.ids && (!lastTouchpoint || lastTouchpoint.sessionId !== sid)) {
      this.attribution.addTouchpoint(sid, this.attributionAt(at, () => this.attribution.captureAttribution()));
    }

    // url/search/referrer are redacted (secret/PII query-param values →
    // __redacted__) before they ever leave the browser — see redactUrl in utils.
    const pageData: PageProperties = {
      title: at ? at.context.title as string : document.title,
      ...this.pageUrls(at),
      referrer: redactUrl(document.referrer),
      ...properties
    };

    // Add referrer data
    const referrerData = getReferrerData();
    Object.assign(pageData, referrerData);

    // Measurement only: mark the FIRST pageview of a browser that continued an in-app
    // visitor. A property on the landing pageview (not a separate event) so it shares that
    // event's consent gating and retry, and never opens a session with a synthetic event.
    if (this.identity.adoptedFromInAppHandoff && !this.inAppHandoffReported) {
      this.inAppHandoffReported = true;
      (pageData as Record<string, unknown>).in_app_handoff = true;
    }

    // Add performance metrics if enabled
    // cleanEventProperties: this document's timings are sent once, on the first page() that
    // has them; a later route-change pageview would only repeat the original document's timings.
    if (this.config.enablePerformanceTracking) {
      const clean = this.config.cleanEventProperties === true;
      if (!clean || !this.hardLoadPerformanceSent) {
        const metrics = this.getPerformanceMetrics();
        if (metrics) {
          pageData.performance = metrics;
          if (clean) this.hardLoadPerformanceSent = true;
        }
      }
    }

    this.track('pageview', pageData);

    // Call plugin handlers
    if (this.config.plugins) {
      for (const plugin of this.config.plugins) {
        if (plugin.page) {
          try {
            plugin.page(pageData);
          } catch (error) {
            this.trackError(error as Error, { plugin: plugin.name });
          }
        }
      }
    }
  }

  /**
   * Track a screen view (for SPAs).
   * Fires a `pageview` event with a `screen` property, consistent with
   * the React Native and iOS SDKs.
   */
  screen(screenName: string, properties: Record<string, any> = {}): void {
    if (!this.initialized) {
      console.warn('[Datalyr] SDK not initialized. Call init() first.');
      return;
    }
    if (!this.allowCall('screen', [screenName, properties])) return;

    this.track('pageview', {
      screen: screenName,
      ...properties
    });
  }

  /**
   * Associate user with a group/account
   */
  group(groupId: string, traits: Record<string, any> = {}): void {
    if (!this.initialized) {
      console.warn('[Datalyr] SDK not initialized. Call init() first.');
      return;
    }
    if (!this.allowCall('group', [groupId, traits])) return;
    this.track('$group', {
      group_id: groupId,
      traits
    });
  }

  /**
   * Alias one ID to another
   */
  alias(userId: string, previousId?: string): void {
    if (!this.initialized) {
      console.warn('[Datalyr] SDK not initialized. Call init() first.');
      return;
    }
    if (!userId) {
      console.warn('[Datalyr] alias() requires a non-empty userId');
      return;
    }
    // Gate before mutating persisted identity (identity.alias writes dl_user_id).
    if (!this.callAt?.ids) this.hadUser = true;
    if (!this.allowCall('alias', [userId, previousId])) return;
    const at = this.callAt;
    if (previousId && previousId !== (at?.ids?.anonymous_id ?? this.identity.getAnonymousId())) {
      console.warn('[Datalyr] alias() only accepts the current anonymous ID as previousId');
      return;
    }
    const aliasedAt = at ? { aliased_at: new Date(at.time).toISOString() } : {};
    if (at?.ids) { // made before a reset(): see identifyAs()
      this.track('$alias', { userId, previousId: at.ids.anonymous_id, ...aliasedAt });
      return;
    }
    const currentUserId = this.identity.getUserId();
    if (currentUserId && currentUserId !== userId) this.reset();
    const aliasData = { ...this.identity.alias(userId, previousId), ...aliasedAt };
    this.track('$alias', aliasData);
  }

  /**
   * Reset the current user
   */
  reset(): void {
    if (!this.initialized) {
      console.warn('[Datalyr] SDK not initialized. Call init() first.');
      return;
    }
    if (!this.replayingHeldCalls && this.heldCalls.length > 0) {
      const ids = this.identity.getIdentityFields();
      this.heldCalls = fixHeldIds(this.heldCalls, {
        anonymous_id: ids.anonymous_id, user_id: ids.user_id ?? null, previous_user_id: null,
        provisional: this.identity.getUserIdKind() === 'provisional',
      }, () => `anon_${generateUUID()}`);
    }
    // A site may call reset() on every load of a visitor who is not logged in: still the same person.
    this.noteUser();
    if (this.hadUser) this.pendingExperiments = [];
    this.hadUser = false;
    this.identity.reset();
    this.earlyPixelEvents = []; // the pixels start with the next user's id
    // The storage key is derived from the visitor id, which just changed. Without a new key
    // the next user's email would be stored under the old one and be unreadable on the next page.
    if (typeof crypto !== 'undefined' && crypto.subtle) {
      dataEncryption.initialize(this.config.workspaceId, this.identity.getAnonymousId()).catch(() => undefined);
    }
    this.attribution.resetKlaviyoSessionToken();
    this.syncInAppHandoff(); // the URL must not keep the pre-reset visitor id
    // Replay: drop what was recorded for the previous user now; the new recording (new
    // page load id, new visitor id, new session id) starts below, after the session
    // rotates, so none of the next user's events are sent under the old session.
    this.replay?.stop(true);
    this.userProperties = {};
    this.traitsVersion += 1;
    // Clear super properties too — they'd otherwise keep attaching the previous user's
    // values to the next user's events (cross-user contamination on shared devices).
    this.superProperties = {};
    storage.remove('dl_user_traits');
    // drop the identify fingerprint, so a logout→login (or a different
    // user on this browser) always re-emits $identify and the link is rebuilt.
    storage.remove(IDENTIFY_FINGERPRINT_KEY);
    // Clear the auto-identify guard so a different user on the same browser is
    // re-captured (it short-circuits while dl_auto_identified_email is present), and so
    // the prior user's email isn't left at rest after logout.
    storage.remove('dl_auto_identified_email');
    // Clear the journey too, or the next user's touchpoints append to the previous
    // user's (cross-user contamination of touchpoint_count / days_since_first_touch).
    storage.remove('dl_journey');
    // clear first/last-touch attribution as well — same cross-user-contamination
    // rationale as the journey. Otherwise the next anon visitor's events carry the
    // PREVIOUS user's first_touch_*/last_touch_* (via getAttributionData's fallback),
    // crediting user B's conversions to the ad click that brought user A.
    // (Meta's _fbc/_fbp cookies are deliberately left alone — they're shared with the
    // merchant's own Meta Pixel and clearing them could break it; the fresh anonymous_id
    // already de-links the visitor server-side.)
    storage.remove('dl_first_touch');
    storage.remove('dl_last_touch');
    this.pendingAttribution = null;
    this.shownExperiments = []; // shown to the previous visitor
    this.attribution?.forgetSeenTwclid();
    this.session.createNewSession();
    this.syncReplay();
    try {
      this.restampStripeLinks?.(); // the links must not keep the previous user's id and email
    } catch (error) {
      this.log('Stripe link update failed:', error);
    }
    this.log('User reset');
  }

  /**
   * Get the current anonymous ID
   */
  getAnonymousId(): string {
    if (!this.identity) return this.getterBeforeInit('getAnonymousId', '');
    return this.identity.getAnonymousId();
  }

  /**
   * Get the current visitor ID (alias for getAnonymousId).
   * Matches the `visitor_id` terminology used in the dashboard, schema,
   * and integration guides — pass this to Stripe's `client_reference_id`
   * or webhook metadata for first-party attribution.
   */
  getVisitorId(): string {
    if (!this.identity) return this.getterBeforeInit('getVisitorId', '');
    return this.identity.getAnonymousId();
  }

  /**
   * Returns a metadata bundle ready to pass to Stripe so the webhook can
   * deterministically link the payment back to this browser session (90%+
   * attribution match vs. 70-85% email-only).
   *
   * Usage (Stripe Checkout Session):
   *   stripe.checkout.sessions.create({
   *     ...datalyr.getStripeMetadata(),
   *     line_items: [...],
   *   })
   *
   * Usage (PaymentIntent / Subscription / Customer):
   *   stripe.paymentIntents.create({
   *     amount, currency,
   *     metadata: datalyr.getStripeMetadata().metadata,
   *   })
   *
   * The server-side Datalyr webhook reads `client_reference_id` on Checkout
   * and `metadata.visitor_id` on every other Stripe object.
   */
  getStripeMetadata(): { client_reference_id: string; metadata: { visitor_id: string } } {
    const visitorId = this.identity ? this.identity.getAnonymousId() : this.getterBeforeInit('getStripeMetadata', '');
    return {
      client_reference_id: visitorId,
      metadata: { visitor_id: visitorId },
    };
  }

  /**
   * Returns a metadata object ready to attach to a Whop checkout configuration.
   * Whop inherits checkout-configuration metadata onto payments and memberships
   * (https://docs.whop.com/api-reference/checkout-configurations/), so Datalyr
   * can read `metadata.visitor_id` off every resulting webhook event.
   *
   * Usage:
   *   whop.checkoutConfigurations.create({
   *     plan_id,
   *     metadata: datalyr.getWhopCheckoutMetadata(),
   *   })
   */
  getWhopCheckoutMetadata(): { visitor_id: string } {
    if (!this.identity) return { visitor_id: this.getterBeforeInit('getWhopCheckoutMetadata', '') };
    return { visitor_id: this.identity.getAnonymousId() };
  }

  /**
   * Get the current user ID
   */
  getUserId(): string | null {
    if (!this.identity) return this.getterBeforeInit('getUserId', null);
    return this.identity.getUserId();
  }

  /**
   * Get the distinct ID
   */
  getDistinctId(): string {
    if (!this.identity) return this.getterBeforeInit('getDistinctId', '');
    return this.identity.getDistinctId();
  }

  /**
   * Get the current session ID
   */
  /** The dashboard's klaviyoSessionToken switch (remote only; init() cannot set it).
   * No remote config yet: nothing changes. */
  private syncKlaviyoSessionToken(remote?: SdkRemoteConfig): void {
    if (!remote || typeof remote !== 'object' || !this.attribution) return;
    this.attribution.setKlaviyoSessionTokenEnabled(remote.klaviyoSessionToken === true);
  }

  getSessionId(): string {
    if (!this.session) return this.getterBeforeInit('getSessionId', '');
    return this.session.getSessionId();
  }

  /**
   * Start a new session manually
   */
  startNewSession(): string {
    if (!this.session) return this.getterBeforeInit('startNewSession', '');
    const sessionId = this.session.createNewSession();
    this.identity.setSessionId(sessionId);
    return sessionId;
  }

  /**
   * Get session data
   */
  getSessionData(): SessionData | null {
    if (!this.session) return this.getterBeforeInit('getSessionData', null);
    return this.session.getSessionData();
  }

  /**
   * Get current attribution data
   */
  getAttribution(): Attribution {
    if (!this.attribution) return this.getterBeforeInit<Attribution>('getAttribution', {});
    return this.attribution.currentAttribution();
  }

  /**
   * Get customer journey
   */
  getJourney(): TouchPoint[] {
    if (!this.attribution) return this.getterBeforeInit<TouchPoint[]>('getJourney', []);
    return this.attribution.getJourney();
  }

  /**
   * Before init() the identity, session, attribution and queue managers do not exist,
   * so the getters that read them threw a TypeError. Warn once per instance and
   * return the empty value instead, like the tracking methods do.
   */
  private getterBeforeInit<T>(name: string, empty: T): T {
    if (!this.warnedGetterBeforeInit) {
      this.warnedGetterBeforeInit = true;
      console.warn(`[Datalyr] ${name}() called before init(). Call init() first.`);
    }
    return empty;
  }

  /**
   * Set attribution manually
   */
  setAttribution(attribution: Partial<Attribution>): void {
    if (!this.attribution || !this.session) return this.getterBeforeInit('setAttribution', undefined);
    if (!this.shouldTrack()) {
      // Nothing is stored without a yes. Not known yet (banner open, Shopify still loading):
      // wait for the answer. Refused: drop it.
      const refused = this.optedOut || this.consent?.analytics === false || this.analyticsRefused()
        || !!(this.config.respectDoNotTrack && isDoNotTrackEnabled())
        || !!(this.config.respectGlobalPrivacyControl && isGlobalPrivacyControlEnabled());
      this.pendingAttribution = refused ? null : { ...this.pendingAttribution, ...attribution };
      return;
    }
    const current = this.attribution.currentAttribution(attribution ?? {});
    const merged = { ...current, ...attribution } as Attribution;
    // Actually make this affect events. Previously it only wrote a session key that
    // NOTHING in the event path reads, so setAttribution() was a silent no-op. Route it
    // through the AttributionManager so last_touch_* reflects it (and first_touch_* when
    // none is set yet — storeFirstTouch is immutable-unless-expired, so it won't clobber
    // an existing first touch).
    this.attribution.storeLastTouch(merged);
    this.attribution.storeFirstTouch(merged);
    this.session.storeAttribution(merged);
  }

  /**
   * Opt out of tracking
   */
  /**
   * Consent: stop the Stripe Payment Link + CheckoutChamp outbound-link decorators from
   * stamping `client_reference_id`/`prefilled_email` onto <a> hrefs once consent/marketing is
   * withdrawn. Their MutationObservers otherwise keep rewriting links after a CMP or Shopify
   * decline — and the server still reads the stamped `client_reference_id` — so attribution
   * continues post-withdrawal. Idempotent; decorators re-init on the next load if consent returns
   * (same convention as pixels/auto-identify).
   */
  private disposeMarketingLinkDecorators(): void {
    try { this.stripeLinksDisposer?.(true); } catch { /* best-effort */ }
    this.stripeLinksDisposer = undefined;
    try { this.stripeSessionWatcher?.stop(); } catch { /* best-effort */ }
    this.stripeSessionWatcher = undefined;
    try { this.outboundDisposer?.(); } catch { /* best-effort */ }
    this.outboundDisposer = undefined;
  }

  optOut(): void {
    if (!this.initialized) {
      console.warn('[Datalyr] SDK not initialized. Call init() first.');
      return;
    }
    this.optedOut = true;
    this.pendingAttribution = null;
    this.session.refreshStoredRecord(); // drop the visitor id from the session record
    this.syncInAppHandoff(); // remove the visitor id from the address bar now, not in 30s
    this.syncReplay(); // stop and discard the recording
    this.cookies.set('__dl_opt_out', 'true', this.config.cookieExpires);
    // Stop the queue from sending OR draining anything persisted before opt-out, and
    // purge what's already buffered (the periodic/on-load drain has no other gate).
    this.queue.setEnabled(false);
    this.discardUnsent();
    // Tear down auto-identify so it stops capturing email into storage post-opt-out.
    this.autoIdentify?.destroy();
    this.autoIdentify = undefined;
    this.autoIdentifyStopped = true;
    // Stop forwarding to (and drop) third-party pixels for this visitor.
    if (this.container) {
      this.container.cleanupAllIframes();
      this.container = undefined;
    }
    // Stop stamping Stripe/CC outbound links with the visitor id / email.
    this.disposeMarketingLinkDecorators();
    // Purge PII at rest.
    this.userProperties = {};
    this.traitsVersion += 1;
    // Deleting the keys is not enough on its own — an encrypted hydration
    // started during init() may still be in flight, and it would restore the
    // opted-out visitor's email a tick after we erased it. Bumping the identity
    // generation makes that late read a no-op and drops the in-memory user id.
    this.identity.invalidateIdentity();
    storage.remove('dl_user_traits');
    // remove the PLAINTEXT id as well. optOut() purged only the
    // encrypted copy, so an opted-out visitor whose email was written by an
    // older build kept it at rest — the one state where that is least
    // defensible.
    storage.remove('dl_user_id');
    storage.remove('dl_user_id_pii');
    storage.remove('dl_user_id_kind');
    storage.remove(IDENTIFY_FINGERPRINT_KEY);
    storage.remove('dl_auto_identified_email');
    storage.remove('dl_journey');
    // first/last touch hold redacted-but-full landing URLs, referrers and
    // click ids for up to 90 days. reset() has always cleared them; optOut() did
    // not — so an opted-out visitor kept marketing attribution at rest, which is
    // the one state where it is least defensible. Same rationale as dl_journey
    // directly above.
    storage.remove('dl_first_touch');
    storage.remove('dl_last_touch');
    this.attribution?.forgetSeenTwclid();
    // The server-set visitor cookie (__dl_vid_s) is a 400-day tracking id; an
    // opted-out visitor must not keep it. No write when it is absent. The
    // script's own __dl_visitor_id is kept, as before.
    this.identity.clearServerVisitorCookie();
    this.recordRefusal();
    this.log('User opted out');
  }

  /**
   * Opt in to tracking
   */
  optIn(): void {
    if (!this.initialized) {
      console.warn('[Datalyr] SDK not initialized. Call init() first.');
      return;
    }
    this.optedOut = false;
    this.cookies.set('__dl_opt_out', 'false', this.config.cookieExpires);
    // Re-enable only if the full policy now allows (analytics consent + DNT/GPC), not
    // merely because opt-out was lifted — otherwise a GPC/DNT visitor's persisted
    // events would start draining again. (Pixels / auto-identify resume on next load.)
    this.gateQueue();
    // opt-in → persist the in-memory anon id now (see onShopifyConsentChanged).
    if (this.shouldTrack()) this.identity.enablePersistence();
    this.session.refreshStoredRecord();
    this.replayHeldCalls();
    this.syncInAppHandoff();
    this.syncReplay();
    this.startExperiments();
    this.recordRefusal(this.shouldTrack());
    this.log('User opted in');
  }

  /**
   * Check if user has opted out
   */
  isOptedOut(): boolean {
    return this.optedOut;
  }

  /**
   * Set consent preferences
   */
  setConsent(consent: ConsentConfig): void {
    // Always record + persist consent FIRST, even before init(). a consent-
    // management platform commonly calls setConsent() before init() so tracking is gated
    // from the very first event. The old code then dereferenced this.queue/this.config
    // (both undefined pre-init) inside shouldTrack()/setEnabled() and threw an uncaught
    // TypeError into the CMP's callback chain. init() re-reads dl_consent (and gates the
    // queue) at startup, so a pre-init call is honored there.
    this.consent = consent;
    storage.set('dl_consent', consent);

    if (!this.initialized) {
      return;
    }

    // Enforce it live (not just persist it). Gate the queue by the full policy
    // (analytics consent + opt-out + DNT/GPC), and on withdrawal purge buffered events
    // too — mirroring optOut — so events captured before withdrawal can't drain if
    // consent is later re-granted.
    const allowed = this.gateQueue();
    if (!allowed && !this.heldForAnswer('analytics')) {
      this.discardUnsent();
      // mirror optOut() on analytics withdrawal. Previously setConsent tore down the
      // queue + container but left autoIdentify alive — its form/fetch interceptors and
      // /account.json polling kept running and triggerIdentify persisted the captured email
      // to storage AFTER withdrawal (PII newly written at rest → GDPR/consent-audit failure
      // on non-Shopify CMP installs). Destroy it and purge PII at rest. (Auto-identify
      // resumes on the next page load if consent is re-granted, matching optOut/optIn.)
      this.purgeAfterAnalyticsWithdrawal();
    } else if (allowed) {
      // Grant → persist the in-memory anon id now (see onShopifyConsentChanged).
      this.identity.enablePersistence();
    }
    this.session.refreshStoredRecord(); // the record's visitor id follows the decision
    this.syncInAppHandoff(); // grant starts the writer; withdrawal removes the token now
    this.syncReplay(); // withdrawal (analytics or marketing) stops and discards the recording

    // Marketing / "do not sell" withdrawal: stop FEEDING the third-party pixels and
    // prevent them from being initialized on the next page load. NOTE: an
    // already-injected pixel global (fbq/gtag/ttq) keeps running in the page — we
    // can't fully unload a third-party script mid-session; full removal is on reload.
    if (!this.consentAllowsMarketing(false)) this.earlyPixelEvents = [];
    if (!this.consentAllowsMarketing(false) && this.container) {
      this.container.cleanupAllIframes();
      this.container = undefined;
    }
    // On marketing/sale withdrawal, stop the Stripe/CC decorators from stamping the
    // visitor id / email onto outbound links (the observers otherwise keep rewriting hrefs
    // after withdrawal, and the server still reads the stamped client_reference_id).
    if (!this.consentAllowsMarketing()) {
      this.disposeMarketingLinkDecorators();
      if (!this.heldForAnswer('marketing')) this.attribution?.forgetSeenTwclid();
    }

    // consent_tools: an explicit answer may meet a held destination's rule.
    this.replayHeldCalls();
    this.startExperiments();
    if (this.consentTools) void this.container?.releaseHeldDestinations();
    this.recordRefusal(this.shouldTrack());

    this.log('Consent updated:', consent);
  }

  /**
   * Analytics consent withdrawn (setConsent, or a consent banner under
   * consent_tools): stop auto-identify and purge identity and attribution at rest.
   */
  private purgeAfterAnalyticsWithdrawal(): void {
    // Kept while the answer is only not known yet (a store's consent API still loading).
    if (this.consent?.analytics === false || this.analyticsRefused()) this.pendingAttribution = null;
    this.autoIdentify?.destroy();
    this.autoIdentify = undefined;
    this.autoIdentifyStopped = true;
    this.userProperties = {};
    this.traitsVersion += 1;
    // See optOut() — the in-flight encrypted hydration has to be
    // invalidated too, or it restores the user we just purged.
    this.identity.invalidateIdentity();
    storage.remove('dl_user_traits');
    // see optOut() — the plaintext id must go too.
    storage.remove('dl_user_id');
    storage.remove('dl_user_id_pii');
    storage.remove('dl_user_id_kind');
    storage.remove(IDENTIFY_FINGERPRINT_KEY);
    storage.remove('dl_auto_identified_email');
    storage.remove('dl_journey');
    // see optOut() — withdrawn analytics consent must not leave 90-day
    // marketing attribution at rest either.
    storage.remove('dl_first_touch');
    storage.remove('dl_last_touch');
    this.attribution?.forgetSeenTwclid();
    // see optOut() — the server-set visitor cookie goes too.
    this.identity.clearServerVisitorCookie();
  }

  /**
   * Manually flush the event queue
   */
  async flush(): Promise<void> {
    // Before init() nothing is queued here: calls that wait for init() are sent after it.
    await this.queue?.flush();
  }

  /**
   * Set super properties
   */
  setSuperProperties(properties: Record<string, any>): void {
    this.superProperties = { ...this.superProperties, ...properties };
    this.log('Super properties set:', properties);
  }

  /**
   * Unset a super property
   */
  unsetSuperProperty(propertyName: string): void {
    delete this.superProperties[propertyName];
    this.log('Super property unset:', propertyName);
  }

  /**
   * Get super properties
   */
  getSuperProperties(): Record<string, any> {
    return { ...this.superProperties };
  }

  /**
   * Stamp Datalyr attribution signals into the Shopify cart as cart attributes.
   * Cart attributes become `order.note_attributes` with the same names, which the
   * server-side order webhook reads to recover the browser visitor_id + Meta click
   * signals (_fbc/_fbp/fbclid) — enabling accurate Meta CAPI attribution for orders.
   *
   * Opt-in (config.shopifyCartAttributes), best-effort, runs once during init.
   * Merges via Shopify's /cart/update.js (does not clobber other cart attributes).
   */
  private async syncShopifyCartAttributes(): Promise<void> {
    if (typeof window === "undefined" || typeof document === "undefined") return;

    const isShopify = !!(
      (window as any).Shopify ||
      document.querySelector('meta[name="shopify-checkout-api-token"]') ||
      window.location.hostname.includes(".myshopify.com")
    );
    if (!isShopify) return;

    const attribution = this.attribution.getAttributionData();
    const fbclid =
      attribution.clickIdType === "fbclid" ? attribution.clickId : null;

    // Cookies are freshest (the real Meta Pixel may have just written them);
    // fall back to whatever the SDK captured in attribution.
    const attributes: Record<string, string> = {};
    const visitorId = this.identity.getAnonymousId();
    const fbc = this.cookies.get("_fbc") || (attribution as any)._fbc;
    const fbp = this.cookies.get("_fbp") || (attribution as any)._fbp;
    const fbclidAt = this.cookies.get("_dl_fbclid_at");
    if (visitorId) attributes._datalyr_visitor_id = visitorId;
    if (fbc) attributes._datalyr_fbc = String(fbc);
    if (fbp) attributes._datalyr_fbp = String(fbp);
    if (fbclid) attributes._datalyr_fbclid = String(fbclid);
    if (fbclidAt) attributes._datalyr_fbclid_at = String(fbclidAt);

    if (Object.keys(attributes).length === 0) return;
    if (this.shopifyCartSyncing) return;
    this.shopifyCartSyncing = true;

    let cart: any = null;
    try {
      const response = await fetch("/cart/update.js", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ attributes }),
      });
      this.log("Shopify cart attributes stamped:", Object.keys(attributes));
      cart = response && typeof response.json === "function"
        ? await response.json().catch(() => null)
        : null;
      if (response && response.ok !== false && cart) {
        this.stampedShopifyCartId = shopifyCartId(cart.token ?? this.cookies.get("cart"));
      }
    } catch (error) {
      // Never let cart sync affect tracking — swallow (e.g. no cart yet / CSP).
      this.log("Shopify /cart/update.js failed:", error);
    } finally {
      this.shopifyCartSyncing = false;
    }
    // A cart the store would not let us stamp (blocked /cart/update.js) is
    // still remembered as handled: the watch must not retry it every 2 s.
    const attemptedCartId = shopifyCartId(cart?.token ?? this.cookies.get("cart"));
    if (attemptedCartId) this.stampedShopifyCartId = attemptedCartId;
    this.reportShopifyCart(cart?.token ?? this.cookies.get("cart"));
    this.startShopifyCartWatch();
  }

  /** The gates every Shopify cart write and report shares. */
  private shopifyCartGatesOpen(): boolean {
    return this.config.shopifyCartAttributes === true && this.isShopifyStorefront()
      && this.shouldTrack() && this.shopifyMarketingConsent() !== false;
  }

  /**
   * Keep the cart tagged for as long as the shopper is on the page.
   *
   * The cart is how an order is tied back to the visit, through two channels:
   * the attributes we stamp (they become the order's note_attributes) and the
   * cart id we report ($shopify_cart). Both used to happen once, at page load.
   * A cart drawer or widget creates or replaces the cart with no page load, and
   * some rewrite the cart's attributes, so the checkout arrived with neither
   * (for example, a shopper who adds to cart seconds after landing, then goes
   * straight to checkout).
   *
   * So, while the page is visible, the `cart` cookie is read every 2 s; a cart
   * we have not stamped is stamped and reported (syncShopifyCartAttributes does
   * both). After a cart event the cart's attributes are re-read once, 1.5 s
   * later, and restamped if our visitor id is gone. The cookie read is local;
   * network only when the cart changed or after a cart event. Started by the
   * first sync, so it only runs where the stamping gates passed; every tick
   * re-checks them (consent can be withdrawn). Stopped by destroy().
   */
  private startShopifyCartWatch(): void {
    if (this.shopifyCartWatchTimer || typeof window === "undefined") return;
    this.shopifyCartWatchTimer = setInterval(() => this.checkShopifyCart(), SHOPIFY_CART_WATCH_MS);
  }

  private checkShopifyCart(): void {
    try {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      if (this.shopifyCartSyncing || !this.shopifyCartGatesOpen()) return;
      const cartId = shopifyCartId(this.cookies.get("cart"));
      if (!cartId || cartId === this.stampedShopifyCartId) return;
      this.syncShopifyCartAttributes().catch((error) => {
        this.log("Shopify cart attribute sync failed:", error);
      });
    } catch (error) {
      this.log("Shopify cart check failed:", error);
    }
  }

  private scheduleShopifyCartTagCheck(): void {
    if (!this.shopifyCartGatesOpen()) return;
    if (this.shopifyCartTagCheckTimer) clearTimeout(this.shopifyCartTagCheckTimer);
    this.shopifyCartTagCheckTimer = setTimeout(() => {
      this.shopifyCartTagCheckTimer = null;
      void this.verifyShopifyCartTag();
    }, SHOPIFY_CART_TAG_CHECK_MS);
  }

  private async verifyShopifyCartTag(): Promise<void> {
    try {
      if (this.shopifyCartSyncing || !this.shopifyCartGatesOpen()) return;
      const response = await fetch("/cart.js", { credentials: "same-origin" });
      const cart: any = response && typeof response.json === "function"
        ? await response.json().catch(() => null)
        : null;
      const visitorId = this.identity.getAnonymousId();
      if (!cart || !visitorId) return;
      if (cart.attributes?._datalyr_visitor_id === visitorId
        && shopifyCartId(cart.token) === this.stampedShopifyCartId) return;
      await this.syncShopifyCartAttributes();
    } catch (error) {
      this.log("Shopify cart tag check failed:", error);
    }
  }

  /**
   * Report which Shopify cart belongs to this visitor, so the order webhook can
   * find the visitor by `order.cart_token` (ingest stores the pairing
   * and drops the event; it is never stored as an event or counted as usage).
   *
   * Why this and not only the cart attributes above: a theme that sets cart
   * attributes itself (Storefront `updateCart({ attributes })`, as custom product
   * builders do) REPLACES ours, and inside Instagram / Facebook the checkout Web
   * Pixel often reports nothing, so neither existing path survives there. The
   * cart id is on every order.
   *
   * Shopify's cart token is "<id>?key=<secret>". The key grants access to the cart;
   * it is never sent. Only the id, which the order webhook carries as cart_token,
   * leaves the browser, as `shopify_cart_id` (a key containing "token" would be
   * stripped by sanitizeProperties). Same gates as the cart stamping: it runs only
   * from there. Once per cart id per page.
   */
  /**
   * Report the cart the shopper has now, not only the one at page load.
   *
   * syncShopifyCartAttributes reports once, at page load. A cart created or
   * replaced later on the same page was never reported: an add to cart through
   * a cart drawer or widget, then straight to checkout with no further page load
   * (for example: one page view, add to cart 8s later, checkout, order
   * unlinked). Shopify keeps the current cart in the
   * `cart` cookie whoever changes it, so this reads the cookie, locally, on every
   * tracked event and once more before the queue flushes when the page is left
   * (the checkout navigation). reportShopifyCart sends only a cart id it has not
   * sent from this page. Same gates as the cart stamping; never throws.
   */
  private reportShopifyCartFromCookie(): void {
    try {
      if (this.config.shopifyCartAttributes !== true || !this.isShopifyStorefront()) return;
      if (!this.shouldTrack() || this.shopifyMarketingConsent() === false) return;
      this.reportShopifyCart(this.cookies.get("cart"));
    } catch (error) {
      this.log("Shopify cart report failed:", error);
    }
  }

  private reportShopifyCart(rawToken: unknown): void {
    const cartId = shopifyCartId(rawToken);
    if (!cartId || cartId === this.reportedShopifyCartId) return;
    this.reportedShopifyCartId = cartId;
    this.track("$shopify_cart", { shopify_cart_id: cartId });
  }

  /** Strip the retired unsigned Checkout Champ bridge parameters. */
  private restoreFromURL(): void {
    if (typeof window === "undefined" || typeof document === "undefined") return;
    try {
      const params = new URLSearchParams(window.location.search);
      let changed = false;
      for (const k of ["_dl_vid", "_dl_fbc", "_dl_fbp", "_dl_fbclid", "_dl_fbclid_at", "_dl_gclid", "_dl_gclid_at"]) {
        if (params.has(k)) {
          params.delete(k);
          changed = true;
        }
      }
      if (changed && typeof window.history?.replaceState === "function") {
        const newSearch = params.toString();
        const newUrl = window.location.pathname + (newSearch ? "?" + newSearch : "") + window.location.hash;
        window.history.replaceState(window.history.state, "", newUrl);
      }
    } catch (error) {
      this.log("restoreFromURL failed:", error);
    }
  }

  /**
   * Checkout Champ Meta Pixel ⇄ CAPI deduplication.
   *
   * On a CC thank-you / upsell page, fire the BROWSER Meta Pixel Purchase with the
   * exact same event_id the CC webhook stamps server-side, so Meta collapses the
   * browser Pixel event and the server-side CAPI event into one (dedup key =
   * event_name + event_id). This gives the EMQ lift of a matched browser+server
   * event without double-counting conversions in Ads Manager.
   *
   * PIXEL-ONLY by design. We do NOT enqueue a server event here: the CC Export
   * Profile webhook already ingests the
   * purchase and fires CAPI. Calling track() here would create a second server
   * event (source='web') AND double-fire CAPI — defeating the whole point.
   *
   * The event_id MUST stay byte-identical to the server formula:
   *   `checkoutchamp_purchase_<order_id>`
   * where <order_id> is the value CC posts to the webhook via its [orderId] macro.
   * We read the browser-side counterpart from CC's own client-side order object:
   *   JSON.parse(sessionStorage.getItem('orderData')).orderId
   * (CC docs: referenced in custom scripts as `orderDataTmp.orderId`).
   *
   * ASSUMPTION TO VERIFY ON A REAL CC TEST ORDER: that sessionStorage
   * orderData.orderId === the [orderId] CC sends to the postback. If a merchant's
   * CC plan exposes a different id client-side, the two event_ids won't match and
   * Meta will show duplicates; a test order shows it.
   *
   * v1 scope: the primary order only. Per-upsell Pixel dedup (each upsell is its
   * own order_id + parent_order_id server-side) needs the upsell sessionStorage
   * shape confirmed on a live funnel first — tracked as a follow-up.
   */
  private async fireCheckoutChampPurchasePixel(): Promise<void> {
    if (typeof window === "undefined") return;
    let pendingKey: string | undefined;
    try {
      // Needs the container (where the Meta Pixel lives). trackToPixels itself
      // no-ops unless a Meta pixel is enabled + fbq is present, so an
      // unconfigured workspace silently does nothing.
      if (!this.container) return;

      const raw = window.sessionStorage?.getItem("orderData");
      if (!raw) return; // not a post-purchase page — nothing to dedupe

      const order = JSON.parse(raw) || {};
      const orderId = order.orderId;
      if (!orderId) return;

      // only burn the once-per-order guard once the Meta Pixel is actually live.
      // trackToPixels no-ops when the container config never arrived (pixels=null after a
      // transient /container-scripts failure); setting the guard first would permanently
      // suppress the co-fire for the rest of the funnel session even when the container
      // loads on a later upsell page. orderData persists across upsell loads, so a later
      // page retries. Meta's 48h event_id dedup still protects against a double-fire.
      if (!this.container.hasMetaPixel()) {
        this.log("CC Purchase Pixel: Meta pixel not ready; will retry on next funnel page");
        return;
      }

      // orderData persists across upsell page loads — fire the primary Purchase
      // Pixel once per order. (Meta also dedupes by event_id over 48h, so this is
      // belt-and-suspenders against a per-page re-fire.)
      const guardKey = `__dl_cc_purchase_${orderId}`;
      if (window.sessionStorage.getItem(guardKey) || this.pendingCheckoutChampPixels.has(guardKey)) return;
      this.pendingCheckoutChampPixels.add(guardKey);
      pendingKey = guardKey;

      // KEEP IN SYNC with the server formula above.
      const eventId = `checkoutchamp_purchase_${orderId}`;

      // value/currency are for EMQ quality only — Meta dedup is event_id+name, so
      // a mismatch here never breaks dedup. Best-effort parse of CC's fields.
      const value = Number(order.totalAmount);
      const properties: Record<string, any> = {
        order_id: String(orderId),
        content_type: "product",
      };
      if (Number.isFinite(value)) properties.value = value;
      const currency = order.currencyCode || order.currency;
      if (currency) properties.currency = String(currency);
      if (order.productId) properties.content_ids = [String(order.productId)];

      // Pixel-only co-fire. 'purchase' maps to Meta 'Purchase' in trackToPixels,
      // matching the server-side rule's platform_event_name.
      // Meta only: no server sender mirrors this pixel-only co-fire, so the
      // destination pixels (AppLovin, X) never get it.
      const delivered = await this.container.trackToPixels("purchase", properties, eventId, { destinationPixels: false });
      if (!delivered.includes("meta")) return;
      window.sessionStorage.setItem(guardKey, "1");

      this.log("Checkout Champ Purchase Pixel co-fired (CAPI dedup):", {
        eventId,
        value: properties.value,
        currency: properties.currency,
      });
    } catch (error) {
      // Never let dedup co-fire break the page or init.
      this.log("fireCheckoutChampPurchasePixel failed:", error);
    } finally {
      if (pendingKey) this.pendingCheckoutChampPixels.delete(pendingKey);
    }
  }

  /** Checkout Champ identity bridging remains disabled pending signed tokens. */
  private syncOutboundLinkParams(domains: string[]): void {
    this.log("Checkout Champ outbound identity bridge disabled (signed token required)", domains);
  }

  /**
   * Stripe Payment Link auto-decoration. Structurally mirrors
   * syncOutboundLinkParams: stampAll on init, debounced MutationObserver for
   * SPA-rendered anchors, capture-phase click re-stamp + queue flush, disposer
   * wired into destroy()/pagehide.
   *
   * Match: exact-host equality against buy.stripe.com + config.stripeLinkDomains
   * via the URL API — NEVER substring (a[href*=...] would match
   * evil.com/buy.stripe.com paths) and NEVER checkout.stripe.com (Checkout
   * Session URLs ignore these params — the session is already created).
   *
   * Stamp (URL API preserves existing query + hash):
   * - client_reference_id=<visitorId> only if the param is absent (merchant-set
   *   wins) and the id passes the Stripe format guard (Stripe silently DROPS
   *   invalid values — don't write garbage into merchant links).
   * - prefilled_email=<email> only if identified email exists, the param is
   *   absent, locked_prefilled_email is absent, and privacyMode !== 'strict'.
   * - <stripe-pricing-table>/<stripe-buy-button>: client-reference-id attribute
   *   if absent.
   *
   * The decorated link's checkout.session.completed arrives with
   * client_reference_id, which stripe-connect.js already reads — zero server
   * changes. window.open(paymentLink) is not covered (use getVisitorId()
   * manually); iframe/shadow-DOM links are unreachable from document.
   */
  /**
   * Observe Stripe Checkout Session ids and report each one once.
   *
   * The event is what carries the pairing: the server stores
   * (stripe_session_id -> visitor_id) and, when checkout.session.completed
   * arrives without a client_reference_id, joins on session.id and feeds the
   * SAME cacheCustomerVisitor path the Payment Link flow already uses — so
   * every later invoice for that customer inherits the visitor too.
   *
   * Consent is re-checked at emit time, not just at init: a visitor can
   * withdraw between page load and checkout, and this pairing is exactly the
   * kind of identity link that must stop when they do.
   */
  /**
   * Keep a fresh handoff token in the address bar while running inside an in-app browser.
   * Uses the ORIGINAL replaceState (not our SPA wrapper) and re-seeds lastSpaPath, so the
   * rewrite can never manufacture a pageview. Re-checks shouldTrack() on every write: a
   * consent withdrawal mid-session removes the token instead of refreshing it.
   */
  /**
   * Bring the handoff in line with the CURRENT consent state. Called at init and from every
   * path that changes whether tracking is allowed (optIn/optOut/setConsent/Shopify consent/
   * reset): a mid-session grant starts the writer (on Shopify the Customer Privacy API
   * resolves after init, so an init-only check would leave the feature dead there), and a
   * withdrawal or reset rewrites the URL NOW instead of leaving the old id for up to 30s.
   */
  private syncInAppHandoff(): void {
    if (this.inAppHandoffWrite) {
      this.inAppHandoffWrite();
      return;
    }
    if (this.config.inAppHandoff !== false && this.shouldTrack()) this.startInAppHandoff();
  }

  /**
   * Record which version of an experiment this visitor sees, for a page that chooses the
   * version itself or with another testing tool. The first version counts: later calls for the
   * same experiment are ignored. Names: letters, digits, `-` and `_`.
   */
  experiment(experiment: string, variant: string): void {
    if (!this.initialized) {
      console.warn('[Datalyr] SDK not initialized. Call init() first.');
      return;
    }
    // A version that is not known yet (undefined) is not a version called "undefined".
    const known = [experiment, variant].every((name) => typeof name === 'string' || typeof name === 'number');
    this.sawExperiment(experimentView(known && `${experiment}.${variant}`, 'call'));
  }

  private sawExperiment(view: ExperimentView | null): void {
    if (!view) return this.log('Experiment ignored: the name or the version is not valid');
    if (this.experimentsOn === false) return;
    // Once per page: a call that is repeated on every render must not fill the list of held calls.
    const list = this.experimentsOn ? this.shownExperiments : this.pendingExperiments;
    if (list.length >= MAX_EXPERIMENTS || list.some(([experiment]) => experiment === view[0])) return;
    list.push(view);
    if (this.experimentsOn) this.viewExperiment(...view);
    else this.startExperiments();
  }

  /**
   * After the first page view: send the versions seen so far when the config says "on", forget
   * them when it says "off" or in strict mode. An answer without any switch says neither (the server had not
   * read them yet): nothing is sent, and a page that names a version asks once more, so that
   * its visitor is not missing from the test's results. After a refusal, a later yes sends them.
   */
  private startExperiments(remote = this.container?.getRemoteConfig()): void {
    if ((this.experimentsOn !== null && !this.experimentsAgain) || !this.initialized || !this.initialPageViewReady) return;
    if (!this.shouldTrack() && !this.heldForAnswer('analytics')) return; // a later grant may still allow it
    this.experimentsAgain = false;
    // Strict mode can come from the dashboard, in the same config as the switch, also in the second one.
    const settings = { ...this.config };
    applyRemoteConfig(settings, remote, this.explicitConfigKeys);
    this.experimentsOn ??= settings.privacyMode === 'strict' ? false : switchAnswer(remote, 'experiment_tracking');
    if (this.experimentsOn === null) {
      const container = this.container;
      if (!container || this.experimentsAsked || !(this.pendingExperiments.length || pageExperimentViews().length)) return;
      this.experimentsAsked = true;
      setTimeout(() => {
        if (this.container !== container) return;
        if (!this.shouldTrack() && !this.heldForAnswer('analytics')) {
          this.experimentsAsked = false; // a later yes asks
          return;
        }
        container.readRemoteConfigAgain().then((again) => {
          if (this.container === container) this.startExperiments(again);
        }).catch(() => undefined);
      }, EXPERIMENTS_ASK_AGAIN_MS);
      return;
    }
    const seen = [...this.shownExperiments, ...this.pendingExperiments];
    this.shownExperiments = [];
    this.pendingExperiments = [];
    if (!this.experimentsOn) return;
    seen.forEach((view) => this.sawExperiment(view));
    this.readPageExperiments();
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => this.readPageExperiments(), { once: true });
  }

  /** Now, and once more a moment later: a router may still have to add the page's tag. */
  private readPageExperiments(again = true): void {
    if (!this.initialized || !this.experimentsOn) return;
    pageExperimentViews().forEach((view) => this.sawExperiment(view));
    if (again) setTimeout(() => this.readPageExperiments(false), EXPERIMENTS_READ_AGAIN_MS);
  }

  /** `$experiment_viewed`, once per visitor per experiment. Follows consent like any event. */
  private viewExperiment(experiment: string, variant: string, source: ExperimentSource): void {
    if (!this.allowCall('viewExperiment', [experiment, variant, source])) return;
    if (this.botDrop && isAutomatedBrowser()) return;
    const visitor = this.callAt?.ids?.anonymous_id ?? this.identity.getAnonymousId();
    if (isFirstVersion(visitor, experiment, variant)) this.track('$experiment_viewed', { experiment, variant, experiment_source: source });
  }

  /**
   * Page signals follow the same consent as page views. Off: the dashboard switch, a session
   * outside the sample, strict mode, an automated browser. Runs from the sites of syncReplay.
   */
  private syncSignals(): void {
    const allowed = (): boolean => this.initialized && this.signalsRate > 0 && this.config.privacyMode !== 'strict' && this.shouldTrack();
    if (!allowed()) {
      // After a later yes: from then on, never the refused time.
      if (this.signals || this.trackingRefused()) this.routed = true;
      this.signals?.stop();
      this.signals = null;
      return;
    }
    const ids = (): SignalIds | null => {
      const session = this.session.getSessionId();
      return replaySampleHit(session, this.signalsRate, SIGNALS_SAMPLE_SALT) ? [this.identity.getAnonymousId(), session] : null;
    };
    const sampled = ids(); // first: it can renew the session, which comes back here
    if (this.signals) {
      this.signals.routeChanged(); // another visitor since a logout
      return;
    }
    if (isAutomatedBrowser()) return;
    if (!sampled) {
      this.routed = true; // so far this page belongs to somebody who is not measured
      return;
    }
    this.signals = new PageSignals({
      workspaceId: this.config.workspaceId,
      sdkVersion: SDK_VERSION,
      endpoint: REPLAY_ENDPOINT,
      ids,
      routed: this.routed || window.location.pathname !== this.landingPath,
      hiddenAt: this.hiddenAt,
      allowed,
      ...(this.config.trackSPA === false ? { reported: () => {
        if (this.reportedPath !== window.location.pathname) this.reportedPath = null; // coming back to it needs a new report
        return this.reportedPath !== null;
      } } : {}),
    });
    this.signals.start();
  }

  /** A real no: not a question still open, here or in a store's own banner or consent API that is still loading. */
  private trackingRefused(): boolean {
    if (this.shouldTrack() || this.heldForAnswer('analytics')) return false;
    if (this.optedOut || this.consent?.analytics === false || this.shopifyAnalyticsConsent() !== false) return true;
    try {
      const store = this.getShopifyCustomerPrivacy();
      // https://shopify.dev/docs/api/customer-privacy: '' = the visitor has not decided.
      return !!store && store.currentVisitorConsent?.()?.analytics !== '';
    } catch {
      return true;
    }
  }

  /**
   * Bring session replay in line with the current state, from the same sites as
   * syncInAppHandoff (plus the remote-config hook and session changes). Enabled ONLY by
   * the dashboard value delivered with /container-scripts; `replay: false` at init keeps
   * it off. Every gate closing stops the recorder and discards its unsent buffer.
   * DNT and GPC are honored for replay even where the site does not honor them for
   * analytics.
   */
  private syncReplay(remoteOverride?: SdkRemoteConfig): void {
    if (!this.config || !this.session) return;
    this.syncSignals();
    const remoteConfig = remoteOverride ?? this.container?.getRemoteConfig();
    const remote = remoteConfig?.replay;
    let mode: ReturnType<typeof replayMode> = null;
    try {
      mode = replayMode({
        remote,
        disabledAtInit: this.replayDisabledAtInit,
        heatmaps: remoteConfig?.heatmaps,
        heatmapsDisabledAtInit: this.heatmapsDisabledAtInit,
        tracking: this.shouldTrack(),
        marketing: this.consentAllowsMarketing(),
        strict: this.config.privacyMode === 'strict',
        doNotTrack: isDoNotTrackEnabled(),
        globalPrivacyControl: isGlobalPrivacyControlEnabled(),
        sessionId: this.session.getSessionId(),
      });
    } catch {
      mode = null;
    }
    if (!mode && !this.replay) return;
    if (!this.replay) {
      this.replay = new ReplayLoader({
        workspaceId: this.config.workspaceId,
        sdkVersion: SDK_VERSION,
        endpoint: REPLAY_ENDPOINT,
        getSessionId: () => this.session.getSessionId(),
        getVisitorId: () => this.identity.getAnonymousId(),
        getAttribution: () => this.replayAttributionNow(),
      });
    }
    // One privacy object for both add-ons; read it from the key of the mode that runs.
    const privacy = mode === 'heat'
      ? remoteConfig?.heatmaps?.privacy ?? remote?.privacy
      : remote?.privacy ?? remoteConfig?.heatmaps?.privacy;
    this.replay.sync(mode, remote?.v, privacy);
  }

  private startInAppHandoff(): void {
    if (this.inAppHandoffTimer || typeof window === 'undefined' || !isHandoffSourceApp()) return;
    const write = (): void => {
      try {
        const replace = this.originalReplaceState ?? window.history?.replaceState;
        if (typeof replace !== 'function') return;
        const url = new URL(window.location.href);
        const token = this.shouldTrack() && this.config.inAppHandoff !== false
          ? encodeInAppHandoff(this.identity.getAnonymousId(), Date.now())
          : null;
        if (token) url.searchParams.set(IN_APP_HANDOFF_PARAM, token);
        else url.searchParams.delete(IN_APP_HANDOFF_PARAM);
        const next = url.pathname + url.search + url.hash;
        if (next === window.location.pathname + window.location.search + window.location.hash) return;
        replace.call(window.history, window.history.state, '', next);
        this.lastSpaPath = window.location.pathname + window.location.search + window.location.hash;
      } catch {
        // best-effort — a URL rewrite must never break the page or tracking
      }
    };
    write();
    this.inAppHandoffTimer = setInterval(write, IN_APP_HANDOFF_REFRESH_MS);
    this.inAppHandoffWrite = write;
  }

  private startStripeSessionCapture(): void {
    if (this.stripeSessionWatcher) return;
    const watcher = new StripeSessionWatcher();
    this.stripeSessionWatcher = watcher;
    watcher.start((stripeSessionId: string) => {
      if (!this.shouldTrack()) return;
      this.track('$stripe_checkout_session', { stripe_session_id: stripeSessionId });
      // The very next thing this page does is navigate to Stripe, so flush now
      // rather than let the batch timer lose the pairing to the unload.
      try {
        this.queue?.flush();
      } catch {
        /* best-effort — never block the checkout */
      }
    });
  }

  private syncStripePaymentLinks(extraDomains: string[]): void {
    if (typeof window === "undefined" || typeof document === "undefined") return;

    const hosts = new Set<string>(["buy.stripe.com"]);
    for (const d of extraDomains) {
      const h = String(d).trim().toLowerCase();
      if (h) hosts.add(h);
    }

    const hostList = Array.from(hosts);
    const matchesPaymentLinkHost = (href: unknown): boolean => {
      if (typeof href !== "string") return false; // a link inside an SVG has an object here
      // This runs for every link on the page: a cheap check before parsing the URL.
      const lower = href.toLowerCase();
      if (!hostList.some((h) => lower.includes(h))) return false;
      try {
        const host = new URL(href, window.location.href).hostname.toLowerCase();
        return hosts.has(host); // exact-host equality only
      } catch {
        return false;
      }
    };

    // Stripe accepts alphanumeric + `-` + `_`, max 200 chars, and silently drops
    // invalid values. Legacy/foreign persisted cookie ids are unconstrained —
    // skip silently rather than stamp a value Stripe would discard.
    const CLIENT_REFERENCE_ID_RE = /^[A-Za-z0-9_-]{1,200}$/;
    const getClientReferenceId = (): string | null => {
      const vid = this.identity.getAnonymousId();
      return vid && CLIENT_REFERENCE_ID_RE.test(vid) ? vid : null;
    };

    const getPrefilledEmail = (): string | null => {
      if (this.config.privacyMode === "strict") return null;
      const email = this.userProperties?.email;
      return typeof email === "string" && email ? email : null;
    };

    // A value of ours follows the current visitor (logout, another login); a value the site
    // wrote is never touched. An email is ours on the link we put it on, or next to an id of ours.
    const ids = this.stampedStripeIds;
    const emails = this.stampedStripeEmails;
    const emailOn = new WeakMap<Element, string>();

    /** Remove our values, except the given ones. */
    const removeOurs = (el: Element, params: URLSearchParams, keepId: string | null, keepEmail: string | null): boolean => {
      const id = params.get("client_reference_id");
      const email = params.get("prefilled_email");
      const ourId = !!id && ids.has(id);
      const ourEmail = !!email && (emailOn.get(el) === email || (ourId && emails.has(email)));
      const dropId = ourId && id !== keepId;
      const dropEmail = ourEmail && email !== keepEmail;
      if (dropId) params.delete("client_reference_id");
      if (dropEmail) params.delete("prefilled_email");
      return dropId || dropEmail;
    };

    const stampLink = (anchor: HTMLAnchorElement) => {
      if (!matchesPaymentLinkHost(anchor.href)) return;
      // Every write re-checks: a dashboard setting arriving later on the page can still say no.
      if (!this.shouldTrack() || !this.consentAllowsMarketing()) return;
      try {
        const u = new URL(anchor.href, window.location.href);
        const vid = getClientReferenceId();
        const email = getPrefilledEmail();
        let mutated = removeOurs(anchor, u.searchParams, vid, email);
        if (vid && !u.searchParams.get("client_reference_id")) {
          u.searchParams.set("client_reference_id", vid);
          ids.add(vid);
          mutated = true;
        }
        if (
          email &&
          !u.searchParams.get("prefilled_email") &&
          !u.searchParams.get("locked_prefilled_email")
        ) {
          // URL API percent-encodes automatically.
          u.searchParams.set("prefilled_email", email);
          emails.add(email);
          emailOn.set(anchor, email);
          mutated = true;
        }
        if (mutated) anchor.href = u.toString();
      } catch {
        // Ignore malformed URLs — don't break the page.
      }
    };

    const stampEmbeds = () => {
      const vid = getClientReferenceId();
      if (!vid) return;
      document.querySelectorAll("stripe-pricing-table, stripe-buy-button").forEach((el) => {
        const value = el.getAttribute("client-reference-id");
        if (!value || (value !== vid && ids.has(value))) {
          el.setAttribute("client-reference-id", vid);
          ids.add(vid);
        }
      });
    };

    const stampAll = () => {
      document.querySelectorAll("a[href]").forEach((el) => stampLink(el as HTMLAnchorElement));
      stampEmbeds();
    };

    /** Consent withdrawn: take our values out of the links again. */
    const unstampAll = () => {
      document.querySelectorAll("a[href], stripe-pricing-table, stripe-buy-button").forEach((el) => {
        try {
          if (el.tagName !== "A") {
            if (ids.has(el.getAttribute("client-reference-id") ?? "")) el.removeAttribute("client-reference-id");
          } else if (matchesPaymentLinkHost((el as HTMLAnchorElement).href)) {
            const u = new URL((el as HTMLAnchorElement).href);
            if (removeOurs(el, u.searchParams, null, null)) (el as HTMLAnchorElement).href = u.toString();
          }
        } catch {
          // the page changed the link meanwhile
        }
      });
    };

    const onClick = (e: Event) => {
      // A script can dispatch a click on document itself, which has no closest().
      const target = (e.target as Element | null)?.closest?.("a[href]");
      if (!target) return;
      const anchor = target as HTMLAnchorElement;
      if (!matchesPaymentLinkHost(anchor.href)) return;
      stampLink(anchor); // re-stamp in case identify() happened since DOMReady
      try {
        this.queue?.flush();
      } catch {
        // Best-effort — never block navigation.
      }
    };

    stampAll();
    document.addEventListener("click", onClick, true);

    try {
      // Debounce re-stamping (same rationale as the CC sync): a busy SPA can fire
      // thousands of mutations per second; 150ms is small enough to catch links
      // before the user can click them, large enough to coalesce bursts. The
      // click-time re-stamp is the final safety net — no pushState hook needed.
      let restampTimer: ReturnType<typeof setTimeout> | null = null;
      const scheduleRestamp = () => {
        if (restampTimer != null) return;
        restampTimer = setTimeout(() => {
          restampTimer = null;
          stampAll();
        }, 150);
      };
      const observer = new MutationObserver(scheduleRestamp);
      observer.observe(document.documentElement, { childList: true, subtree: true });

      // Observer + click listener live as long as the page, also when it comes back from the
      // back/forward cache. destroy() tears them down early via this disposer (otherwise
      // destroy()+re-init() leaks the observer + capturing listener).
      this.restampStripeLinks = stampAll;
      this.stripeLinksDisposer = (unstamp = false) => {
        this.restampStripeLinks = undefined;
        if (unstamp) unstampAll();
        try { observer.disconnect(); } catch { /* idempotent */ }
        if (restampTimer != null) { clearTimeout(restampTimer); restampTimer = null; }
        document.removeEventListener("click", onClick, true);
      };
    } catch (error) {
      this.log("MutationObserver setup failed (Stripe Payment Link sync):", error);
    }

    this.log("Stripe Payment Link auto-decoration active for:", Array.from(hosts));
  }

  /**
   * Create event payload
   */
  private createEventPayload(eventName: string, properties: Record<string, any>, eventIdArg?: string, at: CallMoment | null = null): IngestEventPayload {
    // Keep the identity's cached session id in lockstep with the LIVE session.
    // The session id changes on session timeout (and previously on identify(), since removed),
    // but identity only synced it at init/start — so the top-level
    // payload.session_id (from identity) could disagree with event_data.session_id (from
    // session.getMetrics()). Sync here, before reading either, so every event carries a
    // single consistent session id.
    this.identity.setSessionId(this.session.getSessionId());

    // Sanitize and merge properties
    const sanitizedProperties = sanitizeEventData(properties);
    const eventData = deepMerge(
      {},
      sendableProperties(at?.superProperties ?? this.superProperties),
      sanitizedProperties
    );

    // caller-passed properties take precedence over auto-captured context.
    // Previously Object.assign clobbered them — e.g. track('purchase', { source: 'pos',
    // campaign: 'spring-sale' }) shipped with the URL-derived source/campaign instead.
    // Fill ONLY the attribution/browser-context keys the caller didn't set. (session
    // metrics + fingerprint stay SDK-authoritative below: session_id is a join key.)
    const assignMissing = (target: Record<string, any>, source: Record<string, any>) => {
      for (const k in source) {
        if (Object.prototype.hasOwnProperty.call(source, k) &&
            !Object.prototype.hasOwnProperty.call(target, k)) {
          target[k] = source[k];
        }
      }
    };

    // : the current user id is the app's pre-login id. Set after the caller's
    // properties, so it always reflects the SDK's own state.
    // SDK-owned: a caller or super property cannot set it.
    if (at?.ids ? at.ids.provisional : this.identity.getUserIdKind() === 'provisional') {
      eventData.$provisional_user_id = true;
    } else {
      delete eventData.$provisional_user_id;
    }

    // Add attribution data (caller wins on collisions)
    const attributionData = this.attributionAt(at, () => this.attribution.getAttributionData());
    if (this.config.cleanEventProperties === true) {
      // Duplicates only: each has a snake_case twin, or (landingPage/landingPath) equals url/path.
      for (const k of CLEAN_DROPPED_ATTRIBUTION_KEYS) delete attributionData[k];
    }
    assignMissing(eventData, attributionData);

    // A Klaviyo landing URL may carry the profile ID as a dedicated custom
    // parameter. Emit it once through the deterministic external-id envelope;
    // never copy it into generic attribution or user-visible URL fields.
    const klaviyoProfileId = INTERNAL_SIGNAL_EVENTS.has(eventName)
      ? null
      : this.attribution.consumeKlaviyoProfileBinding();
    if (klaviyoProfileId) {
      const existingExternalIds = eventData.external_ids;
      eventData.external_ids = {
        ...(existingExternalIds && typeof existingExternalIds === 'object' && !Array.isArray(existingExternalIds)
          ? existingExternalIds
          : {}),
        klaviyo: klaviyoProfileId,
      };
    }
    // Remote switch klaviyoSessionToken, off by default: a signed link
    // token kept for this session rides on each later view_item / add_to_cart /
    // checkout_started; ingest verifies it on every event. Off: null, nothing added.
    const klaviyoSessionToken = klaviyoProfileId || INTERNAL_SIGNAL_EVENTS.has(eventName)
      ? null
      : this.attribution.klaviyoSessionTokenFor(eventName, this.session.getSessionId());
    if (klaviyoSessionToken) {
      const existingExternalIds = eventData.external_ids;
      eventData.external_ids = {
        ...(existingExternalIds && typeof existingExternalIds === 'object' && !Array.isArray(existingExternalIds)
          ? existingExternalIds
          : {}),
        klaviyo: klaviyoSessionToken,
      };
    }

    // Add session metrics (SDK-authoritative — session_id et al. must not be overridden)
    const sessionMetrics = this.session.getMetrics();
    Object.assign(eventData, sessionMetrics);
    // A held call: its own session if that has ended since, else only its own times
    // (the counters were not running while tracking was held).
    const ownSession = !!at?.session.session_id && at.session.session_id !== sessionMetrics.session_id;
    if (at) {
      for (const k in at.session) {
        if (ownSession || k === 'time_since_session_start' || k === 'session_duration') eventData[k] = at.session[k];
      }
    }

    // Add fingerprint data if enabled
    if (this.config.enableFingerprinting) {
      const fingerprintData = this.fingerprint.collect();
      Object.assign(eventData, {
        device_fingerprint: fingerprintData // Use snake_case only (matches backend)
      });
    }

    // Add browser context (caller wins on collisions). url/referrer are
    // redacted — secret/PII query-param values must not ship on events.
    assignMissing(eventData, {
      url: this.pageUrls(at).url,
      path: this.pageUrls(at).path,
      referrer: redactUrl(document.referrer),
      ...(at?.context ?? this.browserContext())
    });

    this.stampConsent(eventData);
    if (this.consentTools && !this.consentAllowsMarketing()) this.attribution.stripClickIdsFromUrls(eventData);

    // Create payload using snake_case only (matches backend API and production script)
    const identityFields = this.identity.getIdentityFields();
    if (at?.ids) { // made before a reset()
      const { anonymous_id, user_id } = at.ids;
      const distinct = user_id || anonymous_id;
      Object.assign(identityFields, { anonymous_id, visitor_id: anonymous_id, user_id, distinct_id: distinct, canonical_id: distinct });
    }
    // Use the caller-provided event_id (shared with the Meta Pixel co-fire for
    // dedup); fall back to a fresh UUID for any direct caller that omits it.
    const eventId = eventIdArg ?? generateUUID();

    // Ensure we have all required identity fields
    const distinctId = identityFields.distinct_id;
    const anonymousId = identityFields.anonymous_id;
    const visitorId = identityFields.visitor_id || anonymousId;
    const sessionId = ownSession ? at!.session.session_id : identityFields.session_id;

    const payload: IngestEventPayload = {
      // Required fields (snake_case only - no duplication)
      workspace_id: this.config.workspaceId,
      event_id: eventId,
      event_name: eventName,
      event_data: eventData,
      source: 'web',
      timestamp: new Date(at?.time ?? Date.now()).toISOString(),

      // Identity fields (snake_case only)
      distinct_id: distinctId,
      anonymous_id: anonymousId,
      visitor_id: visitorId,
      user_id: identityFields.user_id,
      canonical_id: identityFields.canonical_id,
      session_id: sessionId,

      // Resolution metadata
      resolution_method: 'browser_sdk',
      resolution_confidence: 1.0,

      // SDK metadata. The placeholder is replaced with package.json "version" at build
      // time (rollup.config.js injectSdkVersion), so the literal can never
      // drift from the package again (it sat at 1.7.4 across the 1.7.5 release). The
      // build guard (scripts/check-bundle.js, run by build:check) still verifies the
      // deployable bundles carry the package.json version.
      sdk_version: '__SDK_VERSION__',
      sdk_name: 'datalyr-web-sdk',
      // versioned-envelope stamp. Every SDK emits schema_version so the ingest/contract
      // layer can key on ONE canonical envelope version (snake_case fields, event_name/event_data
      // keys, canonical click-ids, clamped client timestamp — all now converged across SDKs).
      schema_version: 1
    };

    return payload;
  }

  /**
   * Consent travels with the event so downstream profile enrichment and ad
   * conversions enforce the decision that applied at occurrence time. The SDK
   * snapshot is authoritative over caller properties.
   */
  private stampConsent(eventData: Record<string, any>): void {
    const consentSnapshot: Record<string, boolean> = { ...(this.consent ?? {}) };
    const shopifyAnalytics = this.shopifyAnalyticsConsent();
    const shopifyMarketing = this.shopifyMarketingConsent();
    if (typeof shopifyAnalytics === 'boolean') consentSnapshot.analytics = shopifyAnalytics;
    if (typeof shopifyMarketing === 'boolean') consentSnapshot.marketing = shopifyMarketing;
    if (Object.keys(consentSnapshot).length > 0) eventData.consent = consentSnapshot;
    // consent_tools: the consent answer goes in its own field; `consent` above is
    // unchanged (server senders read it). Each purpose is the SDK's final answer
    // by the same precedence as the destination gate (setConsent > Shopify >
    // banner > Google consent mode). Only when a consent tool is on the page.
    if (this.consentTools) {
      const marker = this.consentDetectedField();
      if (marker) eventData.consent_detected = marker;
    }
  }

  /**
   * Open, hold or close the queue by the full tracking policy; returns whether
   * tracking is allowed. Events held since before the visitor answered leave with
   * that answer: the current consent, and no click ids or ad cookies without marketing.
   */
  private gateQueue(): boolean {
    const allowed = this.shouldTrack();
    if (allowed && this.queue.isHeld()) {
      const marketing = this.consentAllowsMarketing();
      this.queue.updatePageEvents((event) => {
        const data = event.event_data as Record<string, any>;
        this.stampConsent(data);
        if (marketing) return;
        this.attribution.stripMarketingSignals(data);
        this.attribution.stripClickIdsFromUrls(data);
        if (data.external_ids && typeof data.external_ids === 'object') delete data.external_ids.klaviyo;
      });
    }
    if (this.heldForAnswer('analytics')) this.queue.hold();
    else this.queue.setEnabled(allowed);
    return allowed;
  }

  /** Where and when a call is made, for one that has to wait. Reads only. */
  private callMoment(): CallMoment {
    return {
      time: Date.now(),
      href: window.location.href,
      context: this.browserContext(),
      superProperties: copyArgument(this.superProperties),
      session: this.session.isSessionActive() ? this.session.getMetrics() : {},
    };
  }

  private browserContext(): Record<string, unknown> {
    return {
      title: document.title,
      screen_width: screen.width,
      screen_height: screen.height,
      viewport_width: window.innerWidth,
      viewport_height: window.innerHeight,
    };
  }

  /** The page URL fields of an event (redacted), now or as of a held call. */
  private pageUrls(at: CallMoment | null): { url: string; path: string; search: string } {
    const page = at ? new URL(this.attribution.withoutProfileId(at.href)) : window.location;
    return { url: redactUrl(page.href), path: redactPath(page.pathname), search: redactUrl(page.search) };
  }

  private attributionAt<T>(at: CallMoment | null, read: () => T): T {
    return at ? this.attribution.asOf({ href: at.href, time: at.time, store: !at.ids }, read) : read();
  }

  /**
   * The gate of every public tracking call. Allowed: true (after whatever still
   * waits, so the order holds). Not allowed only because the visitor has not
   * answered the banner: the call waits (holdCall). Any other "no": it is dropped.
   */
  private allowCall(method: HeldMethod, args: any[]): boolean {
    if (this.shouldTrack()) {
      this.replayHeldCalls();
      return true;
    }
    this.holdCall(method, args);
    return false;
  }

  /** Keep a call in memory until the visitor answers. False when there is no such question. */
  private holdCall(method: HeldMethod, args: any[], landing = false): boolean {
    if (!this.heldForAnswer('analytics')) return false;
    addHeldCall(this.heldCalls, { method, args: args.map((arg) => copyArgument(arg)), at: this.callMoment(), landing },
      this.config.criticalEvents ?? DEFAULT_CRITICAL_EVENTS);
    return true;
  }

  /** The visitor said yes: make the calls that waited, once, in order, as of when they were made. */
  private replayHeldCalls(): void {
    if (this.pendingAttribution && this.shouldTrack()) {
      const attribution = this.pendingAttribution;
      this.pendingAttribution = null;
      this.setAttribution(attribution);
    }
    if (this.replayingHeldCalls || this.heldCalls.length === 0 || !this.gateQueue()) return;
    let landing = false;
    this.replayingHeldCalls = true;
    try {
      // A refusal in between empties the list.
      while (this.heldCalls.length > 0 && this.shouldTrack()) {
        const call = this.heldCalls.shift()!;
        landing = landing || call.landing === true;
        this.callAt = call.at;
        try {
          (this as any)[call.method](...call.args);
        } catch (error) {
          this.trackError(error as Error, { method: call.method });
        } finally {
          this.callAt = null;
        }
      }
    } finally {
      this.replayingHeldCalls = false;
    }
    if (landing) this.maybeTrackShopifyProductView();
  }

  private noteUser(): void {
    if (this.identity.getUserId() || this.identity.hasUnloadedUser()) this.hadUser = true;
  }

  /** A refusal: nothing queued, parked or waiting is ever sent. */
  private discardUnsent(): void {
    this.noteUser(); // the refusal erases the id next
    this.queue.clear();
    this.queue.clearOffline();
    // A later yes on this page still gets its own page view, as before.
    if (this.heldCalls.some((call) => call.landing)) this.initialPageViewSent = false;
    // The versions this page showed are sent after a later yes (startExperiments).
    this.experimentsAgain = this.experimentsOn !== null;
    storage.remove(EXPERIMENTS_KEY);
    this.heldCalls = [];
    this.heldLanding = null;
    this.earlyPixelEvents = [];
  }

  /**
   * Check if we should track
   */
  private shouldTrack(includeDetected = true): boolean {
    // Check opt-out
    if (this.optedOut) {
      return false;
    }

    // Explicit analytics-consent withdrawal (setConsent) blocks first-party tracking.
    if (this.consent && this.consent.analytics === false) {
      return false;
    }

    // Shopify Customer Privacy (LEGAL): on a Shopify storefront, a shopper who
    // declined the native consent banner must not be tracked, even when the merchant
    // never wired setConsent(). null = API absent (non-Plus store not using it, or
    // script loaded off-Shopify) → fall through. A detected Shopify storefront
    // fails closed while the asynchronous Customer Privacy API is unresolved.
    if (this.shopifyAnalyticsConsent() === false) {
      return false;
    }

    // consent_tools: the page's consent banner, when neither setConsent() nor
    // Shopify answered for analytics. Off = never.
    if (includeDetected && (this.detectedDenies('analytics') || this.awaitingSwitch())) {
      return false;
    }

    // Check Do Not Track
    if (this.config.respectDoNotTrack && isDoNotTrackEnabled()) {
      return false;
    }

    // Check Global Privacy Control
    if (this.config.respectGlobalPrivacyControl && isGlobalPrivacyControlEnabled()) {
      return false;
    }

    return true;
  }

  /**
   * Whether marketing/third-party pixels are allowed. Withdrawing `marketing` or `sale`
   * (CCPA "do not sell") consent via setConsent() blocks loading the Meta/Google/TikTok
   * pixels (which share data). No consent set = allowed (default).
   */
  private consentAllowsMarketing(includeDetected = true): boolean {
    // Shopify Customer Privacy: a declined native banner blocks marketing use
    // (pixel loads, click-id/email forwarding) even with no setConsent() call.
    // null = no signal → defer to the setConsent-based policy below, unchanged.
    // Deliberately follows Shopify's marketingAllowed() only, NOT
    // saleOfDataAllowed(): a product decision — data
    // keeps flowing to the merchant's own ad pixels when a visitor opts out of
    // the sale of data. Do not add a saleOfDataAllowed() gate without that
    // decision changing. (An explicit setConsent({ sale: false }) still blocks.)
    if (this.shopifyMarketingConsent() === false) {
      return false;
    }
    // consent_tools: the page's consent banner, below setConsent() and Shopify. Off = never.
    if (includeDetected && this.detectedDenies('marketing')) {
      return false;
    }
    return !this.consent || (this.consent.marketing !== false && this.consent.sale !== false);
  }

  /**
   * consent_tools precedence, per purpose: an explicit setConsent() answer from
   * the site > Shopify Customer Privacy > a detected consent tool > default
   * (no answer = allowed). True only when the detected tool is what decides and
   * it says no. Off = always false.
   */
  private detectedDenies(key: 'analytics' | 'marketing'): boolean {
    if (!this.consentTools || this.detectedConsent[key] !== false) return false;
    if (this.consent) {
      if (typeof this.consent[key] === 'boolean') return false;
      if (key === 'marketing' && this.consent.sale === false) return false;
    }
    const shopify = key === 'analytics' ? this.shopifyAnalyticsConsent() : this.shopifyMarketingConsent();
    return typeof shopify !== 'boolean';
  }

  /**
   * The purpose is off only because of a question the visitor has not answered (a
   * banner, or a Google consent mode default): everything waits, and nothing stored
   * earlier is erased. Any other "no" (a refusal, opt-out, setConsent, Shopify,
   * DNT, GPC) is not a hold. While the switch is only remembered, a refusal waits
   * too (consentToolsConfirmed).
   */
  private heldForAnswer(key: 'analytics' | 'marketing'): boolean {
    return (this.detectedDenies(key) || (key === 'analytics' && this.awaitingSwitch()))
      && (!this.consentToolsConfirmed || this.detectedConsent.unanswered?.includes(key) === true)
      && (key === 'analytics' ? this.shouldTrack(false)
        : this.consentAllowsMarketing(false) && !isGlobalPrivacyControlEnabled());
  }

  /**
   * The switch is only remembered, and the banner would take the ad ids out of an event
   * or mark it as waiting for consent: the event waits for the config, which may say the
   * switch is off. Not past the page being left.
   */
  private awaitingSwitch(): boolean {
    return this.consentTools && !this.consentToolsConfirmed && !this.switchWaitOver
      && (this.detectedDenies('marketing') || this.consentDetectedField()?.pending === true);
  }

  /** The detected tool decides for analytics and the visitor refused (not an unanswered question). */
  private analyticsRefused(): boolean {
    return this.detectedDenies('analytics') && this.consentToolsConfirmed && !this.detectedConsent.unanswered?.includes('analytics');
  }

  /**
   * consent_tools destination gate: the destination's rule against the effective
   * consent; while a supported banner is on the page but has not answered (and
   * nobody else answered marketing), rules that need marketing are not met.
   * Off = always met.
   */
  private consentToolsGate(destination: string): boolean {
    if (!this.consentTools) return true;
    const rule = this.consentRules[destination];
    const consent = this.effectiveConsent();
    if (!consentRuleMet(rule, consent)) return false;
    const needsMarketing = (rule ?? 'marketing') === 'marketing';
    if (needsMarketing && consent.marketing === undefined && this.consentWatch?.waiting() === true) return false;
    return true;
  }

  /**
   * consent_tools event field: the final per-purpose answer and who gave it, or
   * `{ pending: true, source }` while a banner is unanswered and nobody answered
   * marketing. Undefined when no consent tool is on the page.
   */
  private consentDetectedField(): Record<string, unknown> | undefined {
    const detected = this.detectedConsent;
    const pending = this.consentWatch?.pendingSources() ?? [];
    const toolAnswered = typeof detected.analytics === 'boolean' || typeof detected.marketing === 'boolean';
    if (!toolAnswered && pending.length === 0) return undefined;
    const effective = this.effectiveConsent();
    if (effective.marketing === undefined && pending.length > 0) return { pending: true, source: pending.join(',') };
    const out: Record<string, unknown> = {};
    const sources: string[] = [];
    for (const key of ['analytics', 'marketing'] as const) {
      const value = effective[key];
      if (typeof value !== 'boolean') continue;
      out[key] = value;
      const shopify = key === 'analytics' ? this.shopifyAnalyticsConsent() : this.shopifyMarketingConsent();
      const explicit = !!this.consent && (typeof this.consent[key] === 'boolean'
        || (key === 'marketing' && this.consent.sale === false));
      const from = explicit ? 'site' : typeof shopify === 'boolean' ? 'shopify' : detected.source;
      for (const name of (from ?? '').split(',')) if (name && !sources.includes(name)) sources.push(name);
    }
    if (Object.keys(out).length === 0) return undefined;
    if (sources.length > 0) out.source = sources.join(',');
    return out;
  }

  /** consent_tools: each purpose by the precedence above (undefined = nobody answered). */
  private effectiveConsent(): ConsentPurposes {
    const detected = this.consentTools ? this.detectedConsent : {};
    return {
      analytics: effectivePurpose(this.consent, this.shopifyAnalyticsConsent(), detected, 'analytics'),
      marketing: effectivePurpose(this.consent, this.shopifyMarketingConsent(), detected, 'marketing'),
    };
  }

  /**
   * The config's consent_tools answer (consentToolsAnswer). Not known: what is in
   * force stays, including what was remembered at init.
   */
  private applyConsentToolsConfig(remote: SdkRemoteConfig | null | undefined): void {
    const answer = consentToolsAnswer(remote);
    if (answer !== null) this.setConsentTools(answer, remote?.consent_rules);
    this.confirmConsentTools();
  }

  /** The switch is off: events of this page still waiting to be sent leave as if it had never been on. */
  private unmarkQueuedEvents(): void {
    this.queue?.updatePageEvents((event) => {
      const data = event.event_data as Record<string, any>;
      if (!data.consent_detected) return;
      delete data.consent_detected;
      if (this.consentAllowsMarketing()) this.attribution.restoreMarketingSignals(data);
    });
  }

  /** The page is being left before its config came: send what waited only for that. */
  private endSwitchWait(): void {
    if (this.consentToolsConfirmed || this.switchWaitOver) return;
    this.switchWaitOver = true;
    this.gateQueue();
    this.replayHeldCalls();
  }

  /** The switch is settled for this page: a refusal read before that now counts as one. */
  private confirmConsentTools(): void {
    if (this.consentToolsConfirmed) return;
    this.consentToolsConfirmed = true;
    if (this.analyticsRefused() || this.detectedDenies('marketing') || this.heldCalls.length > 0 || this.queue?.isHeld()) {
      this.onDetectedConsentChanged();
    }
  }

  /**
   * Turn consent_tools on or off (config arrival, or remembered at init). On:
   * watch the page's banners; the first read is applied without side effects
   * (it is part of starting), later changes go through onDetectedConsentChanged.
   */
  private setConsentTools(on: boolean, rules: unknown): void {
    try {
      this.consentRules = on ? parseConsentRules(rules) : {};
      if (on === this.consentTools) return;
      this.consentTools = on;
      if (on) {
        let starting = true;
        this.consentWatch = watchConsentTools((consent) => {
          this.detectedConsent = consent;
          if (!starting) this.onDetectedConsentChanged();
        }, {
          // 30 minutes with a banner still unanswered: drop what was held; destinations stay held.
          onCapWhileWaiting: () => this.container?.dropHeldEvents(),
        });
        starting = false;
        if (this.initialized && this.queue && !this.shouldTrack()) {
          this.gateQueue();
        }
        if (this.initialized && this.queue) this.purgeIfAlreadyRefused();
      } else {
        this.consentWatch?.stop();
        this.consentWatch = null;
        // Held pixel events are dropped, never released: they were captured under the banner's rules.
        this.container?.dropHeldEvents();
        const had = Object.keys(this.detectedConsent).length > 0;
        this.detectedConsent = {};
        this.unmarkQueuedEvents();
        if (had) this.onDetectedConsentChanged();
        else void this.container?.releaseHeldDestinations();
      }
    } catch (error) {
      this.log('Consent tools skipped:', error);
    }
  }

  /**
   * The visitor had already refused when the SDK started, or when the switch came
   * on: the same purge as setConsent(). What an unanswered banner kept may still be
   * stored, e.g. when the banner reloads the page on a refusal.
   */
  private purgeIfAlreadyRefused(): void {
    if (this.analyticsRefused()) {
      this.discardUnsent();
      this.purgeAfterAnalyticsWithdrawal();
      this.recordRefusal();
    }
    if (this.detectedDenies('marketing') && !this.heldForAnswer('marketing')) this.attribution?.forgetSeenTwclid();
  }

  /**
   * What this visitor refused and how, or null. Only a real "no" that stops tracking:
   * not a question without an answer (a banner, a store's consent API that is still
   * loading or was never answered), and not Do Not Track. Not when ads were allowed
   * in so many words: that is not a "no" to being in an ad audience.
   */
  private refusal(): Refusal | null {
    if (this.optedOut) return { analytics: false, marketing: false, source: 'opt_out' };
    const gpc = this.config.respectGlobalPrivacyControl === true && isGlobalPrivacyControlEnabled();
    const site = this.consent || {} as ConsentConfig;
    const source = site.analytics === false ? 'set_consent'
      : this.shopifyAnalyticsConsent() === false && this.shopifyAnswer('analytics') === 'no' ? 'shopify'
        : this.analyticsRefused() ? (this.consentDetectedField() || {}).source as string | undefined
          : gpc ? 'gpc' : null;
    if (source === null) return null;
    const detected = this.detectedConsent; // empty without consent_tools
    const adsOpen = (detected.unanswered || []).includes('marketing');
    const ads = this.shopifyAnswer('marketing');
    const marketing = gpc || site.marketing === false || site.sale === false || ads === 'no'
      || (this.detectedDenies('marketing') && !adsOpen);
    if (!marketing && (adsOpen || site.marketing || detected.marketing || ads === 'yes')) return null;
    return { analytics: false, marketing: marketing ? false : undefined, source };
  }

  /**
   * opt_out_record: tell the server about a refusal, once, when DATALYR has data of this
   * visitor (final-consent.ts). Called wherever an answer or the switch may have changed;
   * without a refusal it only drops a record that no longer stands. Never throws: a
   * refusal is carried out whether or not it can be recorded.
   * settled: a yes from optIn() or setConsent(), or what stands 3 seconds after a no.
   */
  private recordRefusal(settled?: boolean): void {
    try {
      if (!this.initialized) return;
      const final = this.finalConsent;
      const on = this.optOutRecord;
      const refusal = this.refusal();
      if (!refusal) {
        // Not before the switch is known: Shopify or a banner may load after this script, and
        // a refusal that was recorded would then look like a new one on every page.
        if (settled || (on && this.shouldTrack())) final.forget();
        return;
      }
      if (this.botDrop && isAutomatedBrowser()) return;
      if (!on && !final.mayAsk()) {
        final.waiting(); // erases a record that is too old
        return;
      }
      if (!final.covers(refusal)) {
        const id = this.identity.getAnonymousId();
        if (this.queue.sentIds.has(id) || this.knownIds.includes(id)) final.keep(id, refusal);
        // Nothing was sent: later pages must not take this visit's journey for an earlier one.
        else if (on && this.hasJourney()) final.set({ done: 2 });
      }
      if (!final.waiting()) return;
      if (!on) {
        // The container never starts for this visitor, so ask, but only where the switch was
        // on before: where it never was, no page makes a request it did not make before.
        if (!this.policyAnswer) {
          final.set({ asks: final.get().asks! + 1 });
          this.askOptOutRecord();
        }
        return;
      }
      clearTimeout(this.refusalTimer);
      if (settled || refusal.source !== 'set_consent') final.send(this.config.endpoint!);
      // Some sites say setConsent({ analytics: false }) on every page until their banner has
      // loaded: look again in 3 seconds.
      else this.refusalTimer = setTimeout(() => this.recordRefusal(true), 3000);
    } catch {
      // not recorded
    }
  }

  private hasJourney(): boolean {
    return !!(storage.get('dl_journey') || '').length;
  }

  /** opt_out_record in the config. Remembered, so that a later page knows to ask (recordRefusal). */
  private applyOptOutRecord(remote: SdkRemoteConfig | null | undefined, inConfig?: boolean): void {
    const on = switchAnswer(remote, 'opt_out_record');
    if (on === null) return;
    this.optOutRecord = on;
    this.finalConsent.noteSwitch(on, inConfig);
    this.recordRefusal();
  }

  /**
   * ... and in /sdk-consent-policy, where a missing key can also mean "not known yet" and
   * changes nothing. An answer that comes after destroy() is not for this workspace.
   */
  private askOptOutRecord(): void {
    const asked = this.readConsentPolicy();
    void asked.then((policy) => {
      if (asked === this.policyAnswer) this.applyOptOutRecord(policy as SdkRemoteConfig | null);
    });
  }

  /** meta_pixel_watch on / off. Detect only: never blocks or alters a call. */
  private setMetaPixelWatch(on: boolean): void {
    try {
      if (on && !this.metaWatch) {
        this.metaWatch = new MetaPixelWatch();
        this.metaWatch.start();
      } else if (!on && this.metaWatch) {
        this.metaWatch.stop();
        this.metaWatch = null;
      }
    } catch (error) {
      this.log('Meta pixel watch skipped:', error);
    }
  }

  /** browser_send_log on / off: counts ride once per page on a batch body as `send_log`. */
  private setBrowserSendLog(on: boolean): void {
    if (on && !this.sendLog) {
      this.sendLog = new SendLog(() => this.metaWatch?.snapshot() ?? {});
      this.queue?.setBatchExtra(() => {
        const log = this.sendLog?.take();
        return log ? { send_log: log } : undefined;
      });
    } else if (!on && this.sendLog) {
      this.sendLog = null;
      this.queue?.setBatchExtra(null);
    }
  }

  /**
   * meta_pixel_watch: Meta pixel calls other tools on this page made, per Meta
   * event name (empty while the switch is off). Detect only.
   */
  getMetaPixelWatch(): Record<string, number> {
    return this.metaWatch?.snapshot() ?? {};
  }

  /**
   * The detected consent changed (banner answer, or the switch turned off).
   * Same steps as a Shopify consent change: grant starts what was held (queue,
   * landing page view, container, auto-identify, held destinations); a denial
   * stops and clears the queue, email capture and link decoration. The
   * container itself is not torn down: its destinations are held per rule.
   * A banner or Google default with no answer yet (heldForAnswer) only pauses: nothing is
   * cleared or purged, and a grant resumes it on this page.
   */
  private onDetectedConsentChanged(): void {
    if (!this.initialized) return;
    try {
      const allowed = this.gateQueue();
      const held = this.heldForAnswer('analytics');
      if (allowed) this.identity.enablePersistence();
      this.session.refreshStoredRecord();
      if (allowed && this.initialPageViewReady) this.startLateTrackedFeatures();
      this.syncInAppHandoff();
      this.syncReplay();
      if (allowed) {
        const containerReady = this.containerGateReached ? this.startContainer() : undefined;
        this.replayHeldCalls();
        if (containerReady) {
          void containerReady.then(() => {
            this.startLateTrackedFeatures();
            this.trackInitialPageViewOnce();
          });
        } else {
          this.trackInitialPageViewOnce();
        }
      } else if (!held) {
        this.discardUnsent();
        // The banner withdrew analytics: the same purge as a setConsent() withdrawal.
        if (this.analyticsRefused()) this.purgeAfterAnalyticsWithdrawal();
      }
      this.recordRefusal();
      const marketing = this.consentAllowsMarketing();
      const marketingHeld = this.heldForAnswer('marketing');
      if ((!allowed || !marketing) && this.autoIdentify) {
        this.autoIdentify.destroy();
        this.autoIdentify = undefined;
        this.autoIdentifyStopped = !((allowed || held) && (marketing || marketingHeld));
      }
      if (!marketing) {
        this.disposeMarketingLinkDecorators();
        if (!marketingHeld) this.attribution?.forgetSeenTwclid();
      }
      void this.container?.releaseHeldDestinations();
      this.log('Detected consent changed:', this.detectedConsent);
    } catch (error) {
      this.log('Detected consent change failed:', error);
    }
  }

  /**
   * Shopify Customer Privacy API handle, or null when it doesn't apply.
   *
   * X-2 (LEGAL): gated on RUNTIME detection of `window.Shopify.customerPrivacy`, NOT on
   * `config.platform === 'shopify'`. A Shopify merchant who installs via a plain <script>
   * snippet or a headless storefront (no `platform:'shopify'`) still exposes customerPrivacy;
   * gating on config.platform meant a shopper who DECLINED the native banner (with no
   * setConsent() wired) was fully tracked — nullifying the consent feature for a whole install
   * class, and unfixable server-side (platform is install-time only). Every access is wrapped —
   * a Shopify API shape change (or a non-Shopify site) must NEVER break tracking (→ null = fail open).
   */
  private getShopifyCustomerPrivacy(): any {
    if (typeof window === 'undefined') return null;
    try {
      return (window as any).Shopify?.customerPrivacy ?? null;
    } catch {
      return null;
    }
  }

  private isShopifyStorefront(): boolean {
    if (this.config?.platform === 'shopify') return true;
    if (typeof window === 'undefined') return false;
    try {
      return Boolean((window as any).Shopify) ||
        window.location.hostname.toLowerCase().endsWith('.myshopify.com');
    } catch {
      return false;
    }
  }

  /**
   * refinement: fail closed ONLY while the Customer Privacy API can still
   * arrive (Shopify.loadFeatures exists and hasn't failed). A storefront with no
   * loadFeatures (headless installs, `platform:'shopify'` on a non-Shopify page)
   * has NO path to a consent answer — blocking there is not a pre-load window,
   * it is zero events forever, silently. No signal possible → null (fail open);
   * false is reserved for an explicit decline from the API.
   */
  private shopifyConsentPendingBlock(): boolean | null {
    if (!this.isShopifyStorefront()) return null;
    if (this.shopifyConsentUnresolvable) return null;
    try {
      return typeof (window as any).Shopify?.loadFeatures === 'function' ? false : null;
    } catch {
      return null;
    }
  }

  /**
   * Shopify's analytics-consent signal: true/false when the Customer Privacy API is
   * present and answers, null when there's no signal (API absent / unexpected shape)
   * — null means "no restriction from Shopify", i.e. today's behavior.
   */
  private shopifyAnalyticsConsent(): boolean | null {
    if (this.config.waitForShopifyConsent === false) return this.shopifyConsentWithoutWaiting('analytics');
    try {
      const cp = this.getShopifyCustomerPrivacy();
      if (!cp) return this.shopifyConsentPendingBlock();
      if (typeof cp.analyticsProcessingAllowed === 'function') {
        const allowed = cp.analyticsProcessingAllowed();
        return typeof allowed === 'boolean' ? allowed : null;
      }
      // Older API surface: the aggregate "can this visitor be tracked" signal.
      if (typeof cp.userCanBeTracked === 'function') {
        const allowed = cp.userCanBeTracked();
        return typeof allowed === 'boolean' ? allowed : null;
      }
      return this.shopifyConsentPendingBlock();
    } catch {
      return this.shopifyConsentPendingBlock();
    }
  }

  /**
   * Shopify's marketing-consent signal (gates pixels, click-id/email → CAPI, cart
   * attribute stamping, auto-identify email capture). Same null semantics as
   * shopifyAnalyticsConsent().
   */
  private shopifyMarketingConsent(): boolean | null {
    if (this.config.waitForShopifyConsent === false) return this.shopifyConsentWithoutWaiting('marketing');
    try {
      const cp = this.getShopifyCustomerPrivacy();
      if (!cp || typeof cp.marketingAllowed !== 'function') {
        return this.shopifyConsentPendingBlock();
      }
      const allowed = cp.marketingAllowed();
      return typeof allowed === 'boolean'
        ? allowed
        : (this.shopifyConsentPendingBlock());
    } catch {
      return this.shopifyConsentPendingBlock();
    }
  }

  /**
   * Consent when the merchant chose not to wait for Shopify consent
   * (waitForShopifyConsent: false): "no answer yet" and "no banner" do not hold
   * tracking, but a visitor who ACTIVELY declined `purpose` is never tracked.
   *
   * The documented answer is the Customer Privacy API's currentVisitorConsent()
   * ('yes' / 'no' / '' per purpose), so until it loads this still holds (the
   * usual pre-load window, fail closed) for at most shopifyConsentOverrideWaitMs.
   * After that, with no API answer possible, the only remaining signal is the
   * `_cmp` Server-Timing value Shopify sends with the page (see
   * shopifyServerTimingDecline); anything but a decline there releases.
   */
  private shopifyConsentWithoutWaiting(purpose: 'analytics' | 'marketing'): boolean | null {
    try {
      const cp = this.getShopifyCustomerPrivacy();
      if (cp && typeof cp.currentVisitorConsent === 'function') {
        const consent = cp.currentVisitorConsent();
        if (consent && typeof consent === 'object') return consent[purpose] === 'no' ? false : null;
      }
      if (cp && typeof cp.getTrackingConsent === 'function') {
        return cp.getTrackingConsent() === 'no' ? false : null;
      }
      if (cp) return null; // loaded, but with no per-visitor answer to read
    } catch {
      // treat as not loaded
    }
    if (this.shopifyServerTimingDecline(purpose)) return false;
    if (this.shopifyConsentWaitElapsed) return null;
    return this.shopifyConsentPendingBlock();
  }

  /**
   * What the shopper chose for `purpose` in Shopify's banner, or null. No choice yet in a
   * region that asks first, and an API that is still loading, are null: for both of them
   * shopifyAnalyticsConsent() is false too, but nobody refused anything.
   */
  private shopifyAnswer(purpose: 'analytics' | 'marketing'): unknown {
    try {
      const cp = this.getShopifyCustomerPrivacy();
      const answer = cp.currentVisitorConsent ? cp.currentVisitorConsent()[purpose] : cp.getTrackingConsent();
      if (answer !== undefined) return answer;
    } catch {
      // not loaded
    }
    return this.shopifyServerTimingDecline(purpose) ? 'no' : null;
  }

  /**
   * Best effort, for the window before the Customer Privacy API loads: did the
   * visitor decline `purpose` on an earlier page? Shopify no longer exposes its
   * consent cookie to scripts; it sends the state as the `_cmp` Server-Timing
   * entry of the page. Examples: "3.AMPS_USCA_…"
   * with no answer, "3amps._USCA_…" after declining everything. Explicit
   * answers precede the '.', a lowercase letter is a decline. Undocumented, so
   * only a clear decline counts; anything unreadable is "no signal".
   */
  private shopifyServerTimingDecline(purpose: 'analytics' | 'marketing'): boolean {
    try {
      if (typeof performance === 'undefined' || typeof performance.getEntriesByType !== 'function') return false;
      const nav = performance.getEntriesByType('navigation')[0] as any;
      const entry = Array.isArray(nav?.serverTiming)
        ? nav.serverTiming.find((timing: any) => timing && timing.name === '_cmp')
        : null;
      const value = typeof entry?.description === 'string' ? entry.description : '';
      const head = value.split('_')[0];
      const dot = head.indexOf('.');
      if (dot < 0) return false;
      const explicit = head.slice(0, dot).replace(/^\d+/, '');
      return explicit.includes(purpose === 'analytics' ? 'a' : 'm');
    } catch {
      return false;
    }
  }

  /**
   * GPC holds this visitor, and the snippet did not fix the setting. (DNT is not
   * honored by default, and only the snippet can turn it on, so there is nothing
   * for a dashboard answer to release there.)
   */
  private privacyPolicyCouldRelease(): boolean {
    return this.config.respectGlobalPrivacyControl === true && isGlobalPrivacyControlEnabled()
      && !this.explicitConfigKeys.has('respectGlobalPrivacyControl')
      && !(this.config.respectDoNotTrack === true && isDoNotTrackEnabled());
  }

  /**
   * The merchant turned off honoring GPC in the dashboard: apply it before
   * consent and re-evaluate, exactly as when the container's config arrives.
   * Only an explicit `false` changes anything; every other gate (opt-out,
   * setConsent, a Shopify decline, strict mode, DNT set by the snippet) still applies.
   */
  private applyPrivacyPolicy(policy: Record<string, unknown>): void {
    if (policy.respectGlobalPrivacyControl !== false || this.explicitConfigKeys.has('respectGlobalPrivacyControl')
      || this.config.respectGlobalPrivacyControl === false) return;
    this.config.respectGlobalPrivacyControl = false;
    this.log('Merchant turned off GPC; re-evaluating');
    try { this.onShopifyConsentChanged(); } catch (error) { this.log('Consent re-evaluation failed:', error); }
  }

  /**
   * Fetch the merchant's Shopify consent choice before consent.
   *
   * The dashboard setting normally rides the /container-scripts config, but on a
   * Shopify store that is waiting for consent the container only starts AFTER
   * consent — so a merchant who chose not to wait could never be heard. This GET
   * carries nothing about the visitor (no body, no cookies, no visitor id): the
   * same exposure as loading dl.js itself. Only a `false` answer changes anything;
   * any error keeps the default (wait).
   */
  private loadShopifyConsentPolicy(): void {
    if (typeof window === 'undefined' || typeof fetch !== 'function') return;
    // Shopify: does the merchant wait for consent? (the snippet may decide; a
    // visitor who already declined gets the same answer either way)
    const askShopify = !this.explicitConfigKeys.has('waitForShopifyConsent')
      && this.isShopifyStorefront() && !this.shopifyServerTimingDecline('analytics');
    // Any site: a visitor held only by GPC, whose merchant may have turned that off. The dashboard config that says so otherwise only arrives with
    // the container, which never starts for a visitor we may not track.
    const askPrivacy = this.privacyPolicyCouldRelease();
    if (!askShopify && !askPrivacy) return;
    try {
      this.readConsentPolicy()
        .then((policy) => {
          if (!policy) return;
          if (askPrivacy) this.applyPrivacyPolicy(policy);
          if (!askShopify || policy.waitForShopifyConsent !== false) return;
          if (this.config.waitForShopifyConsent === false) return;
          this.config.waitForShopifyConsent = false;
          this.log('Merchant chose not to wait for Shopify consent; re-evaluating');
          try { this.onShopifyConsentChanged(); } catch (error) { this.log('Consent re-evaluation failed:', error); }
          // If the Customer Privacy API has not answered by then, stop holding for it.
          setTimeout(() => {
            this.shopifyConsentWaitElapsed = true;
            try { this.onShopifyConsentChanged(); } catch (error) { this.log('Consent re-evaluation failed:', error); }
          }, this.shopifyConsentOverrideWaitMs);
        })
        .catch(() => {
          // best-effort — the default (wait) stands
        });
      this.askOptOutRecord(); // after the lines above: a GPC that is not honored is not a refusal
    } catch {
      // best-effort
    }
  }

  /** GET /sdk-consent-policy, once per page. null = no answer. */
  private readConsentPolicy(): Promise<Record<string, unknown> | null> {
    const { workspaceId, endpoint } = this.config;
    if (!workspaceId || !endpoint) return Promise.resolve(null);
    this.policyAnswer = this.policyAnswer || fetch(`${endpoint}/sdk-consent-policy?ws=${encodeURIComponent(workspaceId)}`, {
      method: 'GET',
      credentials: 'omit',
    })
      .then((response) => (response && response.ok ? response.json() : null))
      .catch(() => null);
    return this.policyAnswer;
  }

  /**
   * Listen for Shopify's `visitorConsentCollected` document event so a
   * consent decision made mid-session takes effect without a reload. Revocation is
   * enforced immediately, mirroring setConsent(): queue gated + purged, pixels torn
   * down, auto-identify (email capture + /account.json polling) destroyed. On grant
   * the queue re-enables (track() re-checks shouldTrack() per event anyway), cart
   * attribute stamping runs, and the container starts if it never started on this
   * page (the usual Shopify case: consent was still loading at init). A container
   * torn down by a withdrawal, and auto-identify, resume on the next page load —
   * the same convention as optIn().
   */
  private setupShopifyConsentListener(): void {
    // X-2: NOT gated on config.platform — a plain-snippet/headless Shopify install must also honor
    // a mid-session consent decision. The `visitorConsentCollected` event only fires on Shopify
    // storefronts, and the handler + loadFeatures are fully guarded, so this is a safe no-op
    // everywhere else.
    if (typeof document === 'undefined') return;
    try {
      this.shopifyConsentHandler = () => {
        try {
          this.onShopifyConsentChanged();
        } catch (error) {
          this.log('Shopify consent change handling failed:', error);
        }
      };
      document.addEventListener('visitorConsentCollected', this.shopifyConsentHandler);

      // customerPrivacy loads ASYNCHRONOUSLY. Until it's present shopifyAnalyticsConsent()
      // returns null (fail-open → events send in the pre-load window). Force the feature to load
      // and re-run the full consent evaluation in the callback so a declined visitor is gated
      // (queue disabled + purged) as soon as the API answers, without waiting for a reload or a
      // banner interaction. Guarded — a missing/changed loadFeatures must never break tracking.
      const shopify = (window as any).Shopify;
      if (shopify && typeof shopify.loadFeatures === 'function') {
        // One retry before declaring the API unreachable: a TRANSIENT loadFeatures
        // failure must not fail-open the whole session for a previously-declined
        // shopper. Only after the retry (or a success that still yields no
        // customerPrivacy) is the pre-load window declared over — then the
        // fail-closed gate releases and consent re-evaluates (a decline gates).
        const attempt = (retriesLeft: number) => {
          shopify.loadFeatures([{ name: 'consent-tracking-api', version: '0.1' }], (error: any) => {
            if (error && retriesLeft > 0) {
              this.log('Shopify loadFeatures(consent-tracking-api) failed, retrying:', error);
              setTimeout(() => attempt(retriesLeft - 1), 1000);
              return;
            }
            if (error) this.log('Shopify loadFeatures(consent-tracking-api) failed:', error);
            if (error || !this.getShopifyCustomerPrivacy()) this.shopifyConsentUnresolvable = true;
            try { this.onShopifyConsentChanged(); } catch (e) { this.log('Shopify post-load consent eval failed:', e); }
          });
        };
        attempt(1);
      }
    } catch (error) {
      this.log('Shopify consent listener setup failed:', error);
    }
  }

  private onShopifyConsentChanged(): void {
    const allowed = this.gateQueue();
    // A mid-session grant must persist the in-memory anon id NOW — otherwise a
    // visitor declined at init keeps a memory-only id and this session's events land under a
    // visitor_id that vanishes on the next page load. Idempotent.
    if (allowed) this.identity.enablePersistence();
    this.session.refreshStoredRecord(); // the record's visitor id follows the decision
    if (allowed && this.initialPageViewReady) this.startLateTrackedFeatures();
    this.syncInAppHandoff();
    this.syncReplay();
    // Late grant: the init-time container gate read false (Customer Privacy API
    // still loading, or no decision yet), so no pixel loaded on this page. Start
    // the container now and release the held pageview once its config is in —
    // as at init, where the pageview follows container.init(): the dashboard
    // config (DNT / GPC / strict) then gates that pageview too, and it reaches
    // the pixel once. startContainer() re-checks marketing consent and runs at
    // most once per page.
    if (allowed) {
      const containerReady = this.containerGateReached ? this.startContainer() : undefined;
      this.replayHeldCalls();
      if (containerReady) {
        void containerReady.then(() => {
          // Also when the config fetch failed (no onRemoteConfig): the init-time config stands.
          this.startLateTrackedFeatures();
          this.trackInitialPageViewOnce();
        });
      } else {
        this.trackInitialPageViewOnce();
      }
    }
    if (!allowed && !this.heldForAnswer('analytics')) {
      // Mirror setConsent() withdrawal: purge buffered events so events captured
      // before the decline can't drain if consent is later re-granted.
      this.discardUnsent();
      // see optOut() — the server-set visitor cookie goes too.
      this.identity.clearServerVisitorCookie();
    }

    const marketingBlocked = this.shopifyMarketingConsent() === false;

    // Stop email capture (form interceptors + /account.json polling) immediately.
    if ((!allowed || marketingBlocked) && this.autoIdentify) {
      this.autoIdentify.destroy();
      this.autoIdentify = undefined;
      this.autoIdentifyStopped = marketingBlocked || !this.heldForAnswer('analytics');
    }

    // Same caveat as setConsent(): an already-injected pixel global (fbq/gtag/ttq)
    // keeps running in the page; full removal is on reload.
    if (!this.consentAllowsMarketing(false) && this.container) {
      this.container.cleanupAllIframes();
      this.container = undefined;
    }
    // Marketing withdrawn (Shopify decline) → stop stamping Stripe/CC outbound links.
    if (!this.consentAllowsMarketing()) {
      this.disposeMarketingLinkDecorators();
      if (!this.heldForAnswer('marketing')) this.attribution?.forgetSeenTwclid();
    }

    // Grant direction: cart-attribute stamping is cheap and idempotent (merges via
    // /cart/update.js), so run it now instead of waiting for the next page load.
    if (allowed && !marketingBlocked && this.config.shopifyCartAttributes === true) {
      this.syncShopifyCartAttributes().catch((error) => {
        this.log('Shopify cart attribute sync failed:', error);
      });
    }

    this.maybeTrackShopifyProductView();
    if (this.consentTools) void this.container?.releaseHeldDestinations();
    this.recordRefusal();

    this.log('Shopify consent collected — analytics allowed:', allowed, '— marketing blocked:', marketingBlocked);
  }

  /** The theme editor previews the storefront: not a visitor. */
  private shopifyDesignMode(): boolean {
    try {
      return (window as any).Shopify?.designMode === true;
    } catch {
      return false;
    }
  }

  /**
   * fast_first_pageview: send the landing page view before the /container-scripts
   * fetch answers, only when the switch was on in a recent config for this
   * workspace (fast-pageview.ts) and the answer cannot change any gate:
   * tracking allowed now (opt-out, consent, DNT/GPC as configured), not a
   * Shopify storefront (its consent wait and product view keep the old path),
   * privacy mode not strict, and no DNT/GPC signal whose handling only the
   * dashboard config decides. Marks the page view sent, so the normal release
   * after the fetch does not send a second one. Pixels still get it once the
   * container is ready (trackToPixels waits for the container's init).
   * A known user id is attached: the stored (encrypted) id is hydrated before this
   * point. Auto-identify cannot run first: whether it runs is dashboard config
   * that arrives with the fetch this skips, so an email it captures later rides on
   * the following events, not on this page view.
   */
  private tryFastFirstPageView(): void {
    try {
      if (this.initialPageViewSent || !this.initialized || !this.config.trackPageViews) return;
      if (!fastFirstPageViewRemembered(this.config.workspaceId)) return;
      if (this.config.privacyMode === 'strict' || this.isShopifyStorefront()) return;
      // A DNT / GPC signal whose handling the dashboard decides: early only when the
      // remembered dashboard policy says it is NOT honoured; GPC (honoured by
      // default, so shouldTrack() below already holds it) keeps the old wait.
      const policy = rememberedPrivacyPolicy(this.config.workspaceId);
      if (isDoNotTrackEnabled() && !this.explicitConfigKeys.has('respectDoNotTrack')
        && policy?.respectDoNotTrack !== false) return;
      if (isGlobalPrivacyControlEnabled() && !this.explicitConfigKeys.has('respectGlobalPrivacyControl')) return;
      if (!this.shouldTrack()) return;
      // consent_tools: no early page view until someone (site, Shopify or the banner) answered for analytics.
      if (this.consentTools && this.effectiveConsent().analytics === undefined) return;
      this.captureLandingAttribution();
      this.initialPageViewSent = true;
      this.page();
      this.log('First page view sent before the config fetch (fast_first_pageview)');
    } catch (error) {
      this.log('Fast first page view skipped:', error);
    }
  }

  /** Release the automatic landing pageview once, after init and consent. */
  private trackInitialPageViewOnce(): void {
    this.sendInitialPageView();
    this.startExperiments();
  }

  private sendInitialPageView(): void {
    if (!this.initialPageViewReady || this.initialPageViewSent) return;
    if (!this.config.trackPageViews || !this.initialized) return;
    if (!this.shouldTrack()) {
      // It waits in line with the page's own calls.
      if (this.holdCall('page', [], true)) this.initialPageViewSent = true;
      return;
    }
    this.initialPageViewSent = true;
    this.page();
    this.maybeTrackShopifyProductView();
  }

  /**
   * Send `view_item` on a Shopify product page (and `search` on a search
   * results page) when Shopify will not run the Datalyr Web Pixel for this
   * visitor (it needs analytics AND marketing consent). Where the pixel runs it already sends view_item, so this stays
   * quiet; where it can't (a consent region with no answer, and the merchant
   * chose not to wait), this is the only view_item. Same gate as every other
   * dl.js event (shouldTrack(); an explicit decline blocks). Once per page
   * load, after the landing pageview; re-run from onShopifyConsentChanged()
   * until the Customer Privacy API has answered.
   */
  private maybeTrackShopifyProductView(): void {
    try {
      if (this.shopifyProductViewSettled || !this.initialPageViewReady) return;
      // After the landing pageview (or once tracking is allowed, without one).
      if (this.config.trackPageViews ? !this.initialPageViewSent : !this.shouldTrack()) return;
      if (this.config.shopifyAutoViewItem === false || !this.isShopifyStorefront() || this.shopifyDesignMode()) {
        this.shopifyProductViewSettled = true;
        return;
      }
      const pixelRuns = shopifyPixelWillRun(this.getShopifyCustomerPrivacy());
      if (pixelRuns === null) {
        // Without an answer the pixel may still run: never risk a double count.
        if (this.shopifyConsentUnresolvable) this.shopifyProductViewSettled = true;
        return;
      }
      if (pixelRuns) {
        this.shopifyProductViewSettled = true;
        return;
      }
      if (!this.shouldTrack()) return; // a later grant may still allow it
      this.shopifyProductViewSettled = true;
      const view = readShopifyProductView(window, document);
      const search = view ? null : readShopifySearch(window);
      const eventName = view ? 'view_item' : 'search';
      const properties = view ?? search;
      if (!properties || this.pageSentShopifyEvents.has(eventName)) return;
      // Held briefly: a visitor who accepts the banner on this page makes Shopify
      // load the pixel, which then reports this view itself. Sent after the hold,
      // or at once when the page is left; dropped if the pixel runs by then.
      const timer = setTimeout(() => this.sendPendingShopifyView(), this.shopifyViewHoldMs);
      this.pendingShopifyView = { eventName, properties, timer };
    } catch (error) {
      this.log('Shopify product view failed:', error);
    }
  }

  private sendPendingShopifyView(): void {
    const pending = this.pendingShopifyView;
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingShopifyView = null;
    try {
      if (shopifyPixelWillRun(this.getShopifyCustomerPrivacy()) === true) return; // the pixel has it
      if (this.pageSentShopifyEvents.has(pending.eventName)) return;
      this.trackingShopifyProductView = true;
      try {
        this.track(pending.eventName, pending.properties);
      } finally {
        this.trackingShopifyProductView = false;
      }
    } catch (error) {
      this.log('Shopify product view failed:', error);
    }
  }

  /**
   * Setup SPA tracking
   * Store original methods for cleanup
   * Clear attribution cache on navigation to prevent stale data
   */
  private setupSPATracking(): void {
    // Store original methods for cleanup
    this.originalPushState = history.pushState;
    this.originalReplaceState = history.replaceState;
    const self = this;

    // Seed with the current URL so a router's replaceState-on-mount (same URL) doesn't
    // fire a duplicate pageview on top of the initial page() call.
    this.lastSpaPath = window.location.pathname + window.location.search + window.location.hash;

    // Override pushState
    history.pushState = function(...args) {
      self.originalPushState!.apply(history, args);
      setTimeout(() => self.handleSpaNavigation(), 0);
    };

    // Override replaceState
    history.replaceState = function(...args) {
      self.originalReplaceState!.apply(history, args);
      setTimeout(() => self.handleSpaNavigation(), 0);
    };

    // Listen for popstate
    this.popstateHandler = () => { setTimeout(() => self.handleSpaNavigation(), 0); };
    window.addEventListener('popstate', this.popstateHandler);

    // Listen for hashchange
    this.hashchangeHandler = () => { self.handleSpaNavigation(); };
    window.addEventListener('hashchange', this.hashchangeHandler);
  }

  /**
   * Handle an SPA virtual navigation. Dedups consecutive same-URL fires: many
   * routers call history.replaceState on mount/hydration, which previously fired a
   * SECOND `pageview` on top of the initial `page()`. Only fires when the full URL
   * (path+search+hash) actually changed.
   */
  private handleSpaNavigation(): void {
    const path = window.location.pathname + window.location.search + window.location.hash;
    if (path === this.lastSpaPath) return;
    // A page that only cleans its query is still the page that was opened.
    if (path.split(/[?#]/)[0] !== this.lastSpaPath?.split(/[?#]/)[0]) this.routed = true;
    this.lastSpaPath = path;
    this.attribution.clearCache();
    this.page();
    sendOtherMetaPageViews();
    this.readPageExperiments();
    // A router navigation replaces the URL and drops the in-app handoff token.
    this.inAppHandoffWrite?.();
    this.replay?.event('url', { href: window.location.href });
    // page() above may have stored a new last touch (UTMs on the new route).
    this.replay?.event('attr', { ...this.replayAttributionNow() });
  }

  /** Last touch shaped for the replay attr marker: kinds and labels only, no click id value. */
  private replayAttributionNow() {
    let last: Record<string, unknown> | null = null;
    try { last = this.attribution.getLastTouch(); } catch { last = null; }
    return replayAttribution(last);
  }

  /**
   * Setup page unload handler
   */
  private setupUnloadHandler(): void {
    // Store refs so destroy() can remove these — otherwise a destroy()+re-init() cycle
    // leaks listeners that keep firing forceFlush() on the OLD (destroyed) queue.
    // pagehide is TERMINAL (beacon the live queue, keep the persisted copy); a
    // visibilitychange:hidden is just a tab switch / background, so use the
    // non-terminal path (response-checked fetch drain that never erases the backlog).
    // The Shopify cart report goes first so the flush carries it (leaving for
    // checkout is when a widget-created cart is last seen).
    this.unloadHandler = () => { this.endSwitchWait(); this.sendPendingShopifyView(); this.reportShopifyCartFromCookie(); this.sendLog?.arm(); this.queue.forceFlush(true); if (this.sendLog) this.queue.beaconExtraOnly(); };
    this.visibilityHandler = () => {
      if (document.visibilityState === 'hidden') {
        this.hiddenAt = Math.min(this.hiddenAt, window.performance?.now?.() ?? 0);
        this.endSwitchWait();
        this.sendPendingShopifyView();
        this.reportShopifyCartFromCookie();
        this.sendLog?.arm();
        this.queue.forceFlush(false);
      }
    };

    // Not beforeunload: it also fires when the visitor stays (a download link, a cancelled
    // "leave site?" dialog), and in Firefox it keeps the page out of the back/forward cache.
    window.addEventListener('pagehide', this.unloadHandler);
    window.addEventListener('visibilitychange', this.visibilityHandler);
  }

  /**
   * Get performance metrics
   */
  private getPerformanceMetrics(): PerformanceMetrics | null {
    if (!this.config.enablePerformanceTracking) return null;

    const metrics: PerformanceMetrics = {};

    try {
      // Try Navigation Timing v2
      if (performance && typeof performance.getEntriesByType === 'function') {
        const entries = performance.getEntriesByType('navigation');
        const nav = entries && entries[0] as any;
        
        if (nav) {
          const clean = this.config.cleanEventProperties === true;
          // cleanEventProperties: loadEventEnd is 0 until the load event finishes, which is
          // usually after the first pageview fires; leave it out rather than send 0.
          if (!clean || nav.loadEventEnd > 0) metrics.pageLoadTime = Math.round(nav.loadEventEnd);
          metrics.domReadyTime = Math.round(nav.domContentLoadedEventEnd);
          metrics.firstByteTime = Math.round(nav.responseStart);
          metrics.dnsTime = Math.round(nav.domainLookupEnd - nav.domainLookupStart);
          metrics.tcpTime = Math.round(nav.connectEnd - nav.connectStart);
          metrics.requestTime = Math.round(nav.responseEnd - nav.requestStart);
          // performance.now() is ms since navigation start, not time on page.
          if (!clean) metrics.timeOnPage = Math.round(performance.now());
        }
      }
    } catch (error) {
      this.trackError(error as Error, { context: 'performance_metrics' });
    }

    return Object.keys(metrics).length > 0 ? metrics : null;
  }

  /**
   * Track error
   */
  private trackError(error: Error, context?: any): void {
    const errorInfo: ErrorInfo = {
      message: error.message || String(error),
      stack: error.stack,
      context,
      timestamp: new Date().toISOString(),
      url: redactUrl(window.location.href) // no secret query values in error logs
    };

    this.errors.push(errorInfo);

    // Keep only recent errors
    if (this.errors.length > this.MAX_ERRORS) {
      this.errors = this.errors.slice(-this.MAX_ERRORS);
    }

    if (this.config.debug) {
      console.error('[Datalyr Error]', errorInfo);
    }
  }

  /**
   * Get errors
   */
  getErrors(): ErrorInfo[] {
    return [...this.errors];
  }

  /**
   * Get network status
   */
  getNetworkStatus(): NetworkStatus {
    if (!this.queue) {
      return this.getterBeforeInit<NetworkStatus>('getNetworkStatus', {
        isOnline: typeof navigator === 'undefined' ? true : navigator.onLine,
        lastOfflineAt: null,
        lastOnlineAt: null,
      });
    }
    return this.queue.getNetworkStatus();
  }

  /**
   * Load a container script by ID
   */
  loadScript(scriptId: string): void {
    if (this.container) {
      this.container.triggerCustomScript(scriptId);
    }
  }

  /**
   * Get loaded container scripts
   */
  getLoadedScripts(): string[] {
    if (this.container) {
      return this.container.getLoadedScripts();
    }
    return [];
  }

  /**
   * Debug logging
   */
  private log(...args: any[]): void {
    // optional-chain config — log() is reachable before init() (e.g.
    // setSuperProperties() called pre-init), where this.config is undefined; the bare
    // `this.config.debug` threw an uncaught TypeError into the caller.
    if (this.config?.debug) {
      console.log('[Datalyr]', ...args);
    }
  }

  /**
   * Destroy the SDK instance and cleanup resources
   */
  destroy(): void {
    // Early-call queue: the script-tag bootstrap destroys an instance whose init()
    // failed and creates a fresh one; calls not yet replayed move to that instance.
    if (!this.initialized && this.earlyCalls && this.earlyCalls.length > 0) {
      orphanedEarlyCalls = this.earlyCalls;
      this.earlyCalls = null;
    }
    if (this.shopifyCartWatchTimer) {
      clearInterval(this.shopifyCartWatchTimer);
      this.shopifyCartWatchTimer = null;
    }
    if (this.shopifyCartTagCheckTimer) {
      clearTimeout(this.shopifyCartTagCheckTimer);
      this.shopifyCartTagCheckTimer = null;
    }
    // Restore original history methods
    if (this.originalPushState) {
      history.pushState = this.originalPushState;
    }
    if (this.originalReplaceState) {
      history.replaceState = this.originalReplaceState;
    }
    if (this.replay) {
      this.replay.stop(true);
      this.replay = null;
    }
    this.signals?.stop();
    this.signals = null;
    this.signalsRate = 0;
    this.routed = true; // a later init() on this page is not its landing
    this.experimentsOn = null;
    this.experimentsAsked = false;
    this.experimentsAgain = false;
    this.shownExperiments = [];
    this.pendingExperiments = [];
    this.hadUser = false;
    this.session?.onSessionChange(null);
    if (this.inAppHandoffTimer) {
      clearInterval(this.inAppHandoffTimer);
      this.inAppHandoffTimer = null;
      this.inAppHandoffWrite = null;
      // Leave no token behind: nothing will refresh or remove it after this.
      try {
        const url = new URL(window.location.href);
        if (url.searchParams.has(IN_APP_HANDOFF_PARAM)) {
          url.searchParams.delete(IN_APP_HANDOFF_PARAM);
          window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
        }
      } catch {
        // best-effort
      }
    }

    // Remove event listeners
    if (this.popstateHandler) {
      window.removeEventListener('popstate', this.popstateHandler);
    }
    if (this.hashchangeHandler) {
      window.removeEventListener('hashchange', this.hashchangeHandler);
    }
    // Also remove the unload/visibility listeners and tear down the CC outbound-link
    // observer/listener — these were leaking across destroy()+re-init(), keeping the OLD
    // queue alive and firing on every navigation.
    if (this.unloadHandler) {
      window.removeEventListener('pagehide', this.unloadHandler);
      this.unloadHandler = undefined;
    }
    if (this.visibilityHandler) {
      window.removeEventListener('visibilitychange', this.visibilityHandler);
      this.visibilityHandler = undefined;
    }
    if (this.shopifyConsentHandler) {
      document.removeEventListener('visitorConsentCollected', this.shopifyConsentHandler);
      this.shopifyConsentHandler = undefined;
    }
    if (this.outboundDisposer) {
      this.outboundDisposer();
      this.outboundDisposer = undefined;
    }
    if (this.stripeLinksDisposer) {
      this.stripeLinksDisposer();
      this.stripeLinksDisposer = undefined;
    }
    if (this.stripeSessionWatcher) {
      this.stripeSessionWatcher.stop();
      this.stripeSessionWatcher = undefined;
    }

    // Clean up queue
    if (this.queue) {
      this.queue.destroy();
    }

    // Clean up session
    if (this.session) {
      this.session.destroy();
    }

    // FIXED (ISSUE-02): Clean up sandboxed iframes to prevent memory leaks
    if (this.container) {
      this.container.cleanupAllIframes();
    }

    // Clean up auto-identify
    if (this.autoIdentify) {
      this.autoIdentify.destroy();
    }

    // Clean up encryption keys
    dataEncryption.destroy();

    // Reset init state so a subsequent init() fully re-runs. Without nulling the
    // initializationPromise, initializeAsync() early-returns the stale (resolved)
    // promise and the SDK comes back half-initialized (no container/pixels/SPA/pageview).
    this.initializationPromise = null;
    this.container = undefined;
    this.containerStarted = false;
    this.containerGateReached = false;
    this.containerReady = undefined;
    this.earlyPixelEvents = [];
    this.autoIdentify = undefined;
    this.lastSpaPath = null;
    this.initialPageViewReady = false;
    this.initialPageViewSent = false;
    this.shopifyProductViewSettled = false;
    this.pageSentShopifyEvents.clear();
    if (this.pendingShopifyView) clearTimeout(this.pendingShopifyView.timer);
    this.pendingShopifyView = null;
    this.autoIdentifyStopped = false;
    this.eagerAttributionCaptured = false;
    this.heldCalls = [];
    this.heldLanding = null;

    // Clear any remaining data
    this.superProperties = {};
    this.userProperties = {};
    this.traitsVersion += 1;
    this.errors = [];
    this.earlyCalls = null;
    this.extraLinkSignals = false;
    this.consentWatch?.stop();
    this.consentWatch = null;
    this.consentTools = false;
    this.consentToolsConfirmed = true;
    this.switchWaitOver = false;
    this.consentRules = {};
    this.detectedConsent = {};
    clearTimeout(this.refusalTimer);
    this.optOutRecord = false;
    this.policyAnswer = null;
    this.botDrop = false;
    this.metaWatch?.stop();
    this.metaWatch = null;
    this.sendLog = null;
    setFirstPartySwitches(null);
    this.initialized = false;

    this.log('SDK destroyed');
  }
}

/**
 * Create an independent SDK instance without reading or mutating window.
 *
 * The CDN bootstrap uses this when an existing global is configured for a
 * different workspace. Package consumers can also opt into multiple explicit
 * instances without changing the default singleton contract below.
 */
export function createDatalyrInstance(): Datalyr {
  const instance = new Datalyr();
  if (orphanedEarlyCalls) {
    (instance as any).earlyCalls = orphanedEarlyCalls;
    orphanedEarlyCalls = null;
  }
  return instance;
}

// Create the default singleton. reuse an existing window.datalyr (a
// prior tag's instance or a package singleton) so npm/ESM/CJS consumers retain
// the established one-global behavior. Workspace conflict resolution belongs
// to the CDN bootstrap, which has the authoritative script-tag configuration.
const existingGlobal: any = typeof window !== 'undefined' ? (window as any).datalyr : undefined;
const datalyr: Datalyr = isEarlyCallStub(existingGlobal)
  ? adoptEarlyCallStub(existingGlobal)
  : (existingGlobal || createDatalyrInstance());

/**
 * The page pasted the early-call stub (README) above the script: create the
 * real instance in its place and keep the queued calls for init(). When no
 * script tag initialises the SDK (no data-workspace-id), the first queued
 * init() is made once this script has finished running.
 */
function adoptEarlyCallStub(stub: any): Datalyr {
  const instance = createDatalyrInstance();
  try {
    const calls = readEarlyCalls(stub);
    (instance as any).earlyCalls = calls;
    // Forward to whatever window.datalyr is now (the bootstrap may have replaced it).
    forwardStubQueue(stub, (call) => {
      const current: any = typeof window !== 'undefined' ? (window as any).datalyr : undefined;
      const target: any = current && typeof current.receiveEarlyCall === 'function' ? current : instance;
      target.receiveEarlyCall(call);
    });
    setTimeout(() => {
      try {
        if ((instance as any).initialized) return;
        const queuedInit = ((instance as any).earlyCalls as EarlyCall[] | null)
          ?.find((call) => call.method === 'init');
        if (queuedInit && queuedInit.args[0] && typeof queuedInit.args[0] === 'object') {
          instance.init(queuedInit.args[0] as DatalyrConfig);
        }
      } catch {
        // a bad queued init must not throw into the page
      }
    }, 0);
  } catch {
    // never throws: the instance still works without the queue
  }
  return instance;
}

// Expose global API
if (typeof window !== 'undefined') {
  (window as any).datalyr = datalyr;
}

// Export default instance (also exported by name so both
// `import datalyr from '@datalyr/web'` and `import { datalyr } from '@datalyr/web'` work)
export { datalyr };
export default datalyr;
