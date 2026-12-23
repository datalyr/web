/**
 * Auto-Identify Module
 *
 * Automatically captures user identity (email) from:
 * 1. Fetch/XHR API requests (email in request/response)
 * 2. Form submissions (email inputs)
 * 3. Shopify-specific endpoints (/account.json)
 *
 * SECURITY:
 * - Email validation to prevent false positives
 * - Whitelist approach for trusted domains
 * - Rate limiting to prevent spam
 * - Privacy controls integration
 */

import { storage } from './storage';

interface AutoIdentifyConfig {
  enabled?: boolean;
  captureFromForms?: boolean;
  captureFromAPI?: boolean;
  captureFromShopify?: boolean;
  trustedDomains?: string[];
  debug?: boolean;
}

export class AutoIdentifyManager {
  private config: Required<AutoIdentifyConfig>;
  private identifyCallback?: (email: string, source: string) => void;
  private restorers: Array<() => void> = []; // put fetch / XHR back
  private formScanTimer?: ReturnType<typeof setTimeout>;
  private formListeners: Array<{ element: HTMLElement; handler: EventListener }> = [];
  private lastIdentifyTime = 0;
  private RATE_LIMIT_MS = 5000; // Don't auto-identify more than once per 5 seconds
  private shopifyCheckInterval?: ReturnType<typeof setInterval>;
  private formObserver?: MutationObserver; // stored so destroy() can disconnect it
  private destroyed = false; // set by destroy() (e.g. on opt-out) — stops any in-flight capture from re-persisting email

  // email fields that belong to a THIRD PARTY, not the visitor — gift/recipient/
  // refer-a-friend/"email this to" forms. Capturing these identifies the visitor as
  // someone else (and feeds that person's email to Meta advanced matching).
  private static THIRD_PARTY_EMAIL_FIELD =
    /(recipient|friend|gift|(^|[^p])refer|p(?!refer(red|ence))refer|invite|colleague|coworker|share|to[-_]?email|email[-_]?to(?!ken)|second(ary)?[-_]?email)/i; // not "preferred_email", "email_token"

  constructor(config: AutoIdentifyConfig = {}) {
    this.config = {
      enabled: config.enabled !== false,
      captureFromForms: config.captureFromForms !== false,
      captureFromAPI: config.captureFromAPI === true, // default OFF: same-origin response-scan can mis-identify (e.g. admin views)
      captureFromShopify: config.captureFromShopify !== false,
      trustedDomains: config.trustedDomains || [],
      debug: config.debug || false
    };
  }

  /**
   * Initialize auto-identify system
   */
  async initialize(identifyCallback: (email: string, source: string) => void): Promise<void> {
    if (!this.config.enabled) {
      this.log('Auto-identify disabled');
      return;
    }

    this.identifyCallback = identifyCallback;

    // Check if already identified.
    // the captured email is PII — store it AES-GCM-encrypted (consistent with
    // dl_user_traits), not plaintext localStorage.
    const existingEmail = await storage.getEncrypted('dl_auto_identified_email');
    if (existingEmail) {
      // Migration: a value written by a pre-1.7.1 build is PLAINTEXT. getEncrypted
      // returns it anyway — decrypt() has a backwards-compat fallback that hands back
      // the raw string when AES decryption fails — so without this step the PII would
      // stay in plaintext localStorage forever. Detect a legacy plaintext email by
      // inspecting the RAW stored bytes (ciphertext is base64, so an '@' means it was
      // never encrypted) and re-write it encrypted in place.
      const raw = storage.get('dl_auto_identified_email');
      if (typeof raw === 'string' && raw.includes('@')) {
        try {
          await storage.setEncrypted('dl_auto_identified_email', existingEmail);
          this.log('Migrated legacy plaintext auto-identified email to encrypted storage');
        } catch (error) {
          this.log('Failed to migrate legacy auto-identified email:', error);
        }
      }
      this.log('User already auto-identified');
      return;
    }

    // Setup monitoring
    if (this.config.captureFromForms) {
      this.setupFormMonitoring();
    }

    if (this.config.captureFromAPI) {
      this.setupFetchInterception();
      this.setupXHRInterception();
    }

    if (this.config.captureFromShopify) {
      this.setupShopifyMonitoring();
    }

    this.log('Auto-identify initialized');
  }

  /**
   * Setup form monitoring for email capture
   */
  private setupFormMonitoring(): void {
    // Monitor existing forms
    this.scanForEmailForms();

    // Watch for new forms (SPAs). store the observer so destroy() (opt-out / SDK
    // destroy) can disconnect it — previously it was a local and leaked for the page
    // lifetime, re-scanning + re-attaching listeners on every DOM mutation after opt-out.
    // At most one scan per 200 ms: a busy page changes thousands of times a second.
    this.formObserver = new MutationObserver(() => {
      if (this.formScanTimer !== undefined) return;
      this.formScanTimer = setTimeout(() => {
        this.formScanTimer = undefined;
        this.scanForEmailForms();
      }, 200);
    });

    this.formObserver.observe(document.body, {
      childList: true,
      subtree: true
    });

    this.log('Form monitoring active');
  }

  /**
   * The form's email input that belongs to the VISITOR (not a gift/recipient field), or
   * null when there's no usable / unambiguous one.
   */
  private findVisitorEmailInput(form: HTMLFormElement): HTMLInputElement | null {
    const all = Array.from(form.querySelectorAll<HTMLInputElement>(
      'input[type="email"], input[name*="email" i], input[id*="email" i], input[autocomplete="email"]'
    ));
    // Drop third-party (gift/recipient/refer-a-friend) email fields.
    // Nor is a checkbox ("email_marketing") the visitor's email.
    const usable = all.filter(i =>
      !['checkbox', 'radio', 'submit', 'button'].includes(i.type) && !this.isThirdPartyEmailField(i));
    // A hidden field ("email_list_id") counts only where there is no visible one.
    const visible = usable.filter(i => i.type !== 'hidden');
    const candidates = visible.length > 0 ? visible : usable;
    if (candidates.length === 0) return null;
    if (candidates.length === 1) return candidates[0];
    // Multiple remain → prefer an explicit autocomplete="email" (the visitor's own field).
    const preferred = candidates.filter(
      i => (i.getAttribute('autocomplete') || '').toLowerCase() === 'email'
    );
    if (preferred.length === 1) return preferred[0];
    // Still ambiguous → skip rather than identify as the wrong person.
    this.log('Multiple email inputs in form; skipping auto-identify (ambiguous)');
    return null;
  }

  private isThirdPartyEmailField(input: HTMLInputElement): boolean {
    const haystack = [
      input.name, input.id, input.getAttribute('autocomplete'),
      input.getAttribute('aria-label'), input.placeholder
    ].filter(Boolean).join(' ');
    return AutoIdentifyManager.THIRD_PARTY_EMAIL_FIELD.test(haystack);
  }

  /**
   * Scan DOM for forms with email inputs
   */
  private scanForEmailForms(): void {
    if (this.destroyed) return; // defense-in-depth after disconnect
    // Let go of forms the page removed.
    this.formListeners = this.formListeners.filter(({ element, handler }) => {
      if (element.isConnected) return true;
      element.removeEventListener('submit', handler);
      return false;
    });
    const forms = document.querySelectorAll('form');

    forms.forEach(form => {
      // Skip if already listening
      if (this.formListeners.some(l => l.element === form)) {
        return;
      }

      // Only monitor forms with a capturable VISITOR email field.
      const emailInput = this.findVisitorEmailInput(form);

      if (emailInput) {
        const handler = (e: Event) => this.handleFormSubmit(e, form);
        form.addEventListener('submit', handler);
        this.formListeners.push({ element: form, handler });
        this.log('Monitoring form:', form);
      }
    });
  }

  /**
   * Handle form submission
   */
  private handleFormSubmit(_event: Event, form: HTMLFormElement): void {
    try {
      // Find the visitor's own email input (excludes gift/recipient fields).
      const emailInput = this.findVisitorEmailInput(form);

      if (!emailInput) return;

      const email = emailInput.value.trim();

      if (this.isValidEmail(email)) {
        this.log('Email captured from form:', email);
        this.triggerIdentify(email, 'form');
      }
    } catch (error) {
      this.log('Error handling form submit:', error);
    }
  }

  /**
   * Setup fetch interception for API email capture
   */
  private setupFetchInterception(): void {
    if (typeof window.fetch !== 'function') return;

    // Kept here, not on the instance: the page may hold on to our wrapper after destroy().
    const original = window.fetch;
    const self = this;

    const patched = function(this: unknown, ...args: Parameters<typeof fetch>): Promise<Response> {
      const result = original.apply((this ?? window) as Window, args);
      if (self.destroyed) return result;
      try {
        const [input, init] = args;
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (!self.isTrustedDomain(url)) return result;

        // Check request body for email
        if (init?.body) self.extractEmailFromData(init.body, 'api-request');

        // Check response for email. The page gets the original promise.
        result.then(async (res) => {
          if (self.destroyed || !res.ok || !res.headers.get('content-type')?.includes('application/json')) return;
          self.extractEmailFromData(await res.clone().json(), 'api-response');
        }).catch(() => {
          // the request failed, or its answer is not JSON
        });
      } catch (error) {
        self.log('Error intercepting fetch:', error);
      }
      return result;
    } as typeof window.fetch;

    window.fetch = patched;
    // Only when nobody wrapped fetch after us: that wrapper would be lost.
    this.restorers.push(() => { if (window.fetch === patched) window.fetch = original; });

    this.log('Fetch interception active');
  }

  /**
   * Setup XHR interception for API email capture
   */
  private setupXHRInterception(): void {
    if (typeof XMLHttpRequest === 'undefined') return;

    const self = this;
    const proto = XMLHttpRequest.prototype;
    const originalOpen = proto.open;
    const originalSend = proto.send;

    const patchedOpen = function(this: XMLHttpRequest, method: string, url: string | URL, ...args: any[]) {
      (this as any)._datalyrUrl = typeof url === 'string' ? url : url.href;
      return originalOpen.apply(this, [method, url, ...args] as any);
    } as typeof proto.open;

    const patchedSend = function(this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null) {
      const url = (this as any)._datalyrUrl;

      if (url && !self.destroyed && self.isTrustedDomain(url)) {
        // Check request body
        if (body) {
          self.extractEmailFromData(body, 'api-request');
        }

        // Monitor response
        this.addEventListener('load', function() {
          if (this.status >= 200 && this.status < 300) {
            try {
              const contentType = this.getResponseHeader('content-type');
              if (contentType?.includes('application/json')) {
                const data = JSON.parse(this.responseText);
                self.extractEmailFromData(data, 'api-response');
              }
            } catch (error) {
              // Ignore parse errors
            }
          }
        });
      }

      return originalSend.call(this, body);
    };

    proto.open = patchedOpen;
    proto.send = patchedSend;
    this.restorers.push(() => {
      if (proto.open === patchedOpen) proto.open = originalOpen;
      if (proto.send === patchedSend) proto.send = originalSend;
    });

    this.log('XHR interception active');
  }

  /**
   * Setup Shopify-specific monitoring
   */
  private setupShopifyMonitoring(): void {
    // Detect Shopify
    if (!this.isShopify()) {
      return;
    }

    this.log('Shopify detected, setting up monitoring');

    // Try to fetch customer data immediately
    this.checkShopifyCustomer();

    // Check periodically (in case the customer logs in later), but CAP the attempts so a
    // visitor who never logs in — the vast majority of storefront traffic — doesn't poll
    // /account.json forever (it used to run every 10s for the whole session). A logged-in
    // customer surfaces well within ~2 minutes.
    let checks = 0;
    const MAX_CHECKS = 12; // ~2 minutes at 10s
    this.shopifyCheckInterval = setInterval(() => {
      checks++;
      this.checkShopifyCustomer();
      if (checks >= MAX_CHECKS && this.shopifyCheckInterval) {
        clearInterval(this.shopifyCheckInterval);
        this.shopifyCheckInterval = undefined;
        this.log('Shopify monitoring stopped after max checks (no login detected)');
      }
    }, 10000);

    this.log('Shopify monitoring active');
  }

  /**
   * Check if running on Shopify
   */
  private isShopify(): boolean {
    return !!(
      (window as any).Shopify ||
      document.querySelector('meta[name="shopify-checkout-api-token"]') ||
      window.location.hostname.includes('.myshopify.com')
    );
  }

  /**
   * Check Shopify customer endpoint for email
   */
  private async checkShopifyCustomer(): Promise<void> {
    try {
      const response = await fetch('/account.json', {
        credentials: 'same-origin'
      });

      if (response.ok) {
        const data = await response.json();

        if (data?.customer?.email) {
          this.log('Email captured from Shopify:', data.customer.email);
          this.triggerIdentify(data.customer.email, 'shopify');

          // Stop checking once we have email
          if (this.shopifyCheckInterval) {
            clearInterval(this.shopifyCheckInterval);
            this.shopifyCheckInterval = undefined;
          }
        }
      }
    } catch (error) {
      // User not logged in or endpoint unavailable
      this.log('Shopify customer check failed:', error);
    }
  }

  /**
   * Extract email from data (object, string, FormData)
   */
  private extractEmailFromData(data: any, source: string): void {
    try {
      let emails: string[] = [];

      if (typeof data === 'string') {
        // Try to parse as JSON
        try {
          const parsed = JSON.parse(data);
          emails = this.findEmailsInObject(parsed);
        } catch {
          // Try to extract from string directly
          const emailPattern = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
          const matches = data.match(emailPattern);
          if (matches) {
            emails = matches;
          }
        }
      } else if (data instanceof FormData) {
        // Extract from FormData
        data.forEach((value) => {
          if (typeof value === 'string' && this.isValidEmail(value)) {
            emails.push(value);
          }
        });
      } else if (typeof data === 'object' && data !== null) {
        // Extract from object
        emails = this.findEmailsInObject(data);
      }

      // Several people (a team, a list of orders): none of them is known to be the visitor.
      if (new Set(emails.map((e) => e.toLowerCase())).size > 1) {
        this.log(`Several emails in ${source}; skipping auto-identify`);
        return;
      }

      if (emails.length > 0) {
        const email = emails[0];
        this.log(`Email found in ${source}:`, email);
        this.triggerIdentify(email, 'api');
      }
    } catch (error) {
      this.log('Error extracting email from data:', error);
    }
  }

  /**
   * Recursively find emails in object
   */
  private findEmailsInObject(obj: any, depth = 0): string[] {
    if (depth > 5) return []; // Prevent infinite recursion

    const emails: string[] = [];

    for (const key in obj) {
      if (!Object.prototype.hasOwnProperty.call(obj, key)) continue;

      const value = obj[key];

      // Check if key suggests email field
      if (/email/i.test(key) && typeof value === 'string' && this.isValidEmail(value)) {
        emails.push(value);
      }
      // Recursively check nested objects
      else if (typeof value === 'object' && value !== null) {
        emails.push(...this.findEmailsInObject(value, depth + 1));
      }
    }

    return emails;
  }

  /**
   * Check if domain is trusted for auto-identify
   */
  private isTrustedDomain(url: string): boolean {
    try {
      const urlObj = new URL(url, window.location.origin);

      // Always trust same origin
      if (urlObj.origin === window.location.origin) {
        return true;
      }

      // Check trusted domains list
      if (this.config.trustedDomains.length === 0) {
        // If no trusted domains specified, only trust same origin
        return false;
      }

      return this.config.trustedDomains.some(domain => {
        return urlObj.hostname === domain || urlObj.hostname.endsWith(`.${domain}`);
      });
    } catch (error) {
      return false;
    }
  }

  /**
   * Validate email format
   */
  private isValidEmail(email: string): boolean {
    if (!email || typeof email !== 'string') return false;

    // Basic email validation
    const emailPattern = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
    if (!emailPattern.test(email)) return false;

    // Exclude common test/dummy emails
    const dummyPatterns = [
      /^test@/i,
      /^example@/i,
      /^demo@/i,
      /^fake@/i,
      /@test\./i,
      /@example\./i
    ];

    if (dummyPatterns.some(pattern => pattern.test(email))) {
      return false;
    }

    return true;
  }

  /**
   * Trigger identify with rate limiting
   */
  private async triggerIdentify(email: string, source: string): Promise<void> {
    if (this.destroyed) return;
    // Rate limiting
    const now = Date.now();
    if (now - this.lastIdentifyTime < this.RATE_LIMIT_MS) {
      this.log('Rate limited, skipping identify');
      return;
    }
    // Stamp the rate-limit timer synchronously, BEFORE the async storage calls below,
    // so two near-simultaneous triggers can't both slip past into a double-identify
    // (the storage read/write is now async — a window the old sync code didn't have).
    this.lastIdentifyTime = now;

    // Check if already identified.
    // encrypted store (the email is PII at rest).
    const existingEmail = await storage.getEncrypted('dl_auto_identified_email');
    if (existingEmail === email) {
      this.log('Already identified with this email');
      return;
    }

    // If we were destroyed (e.g. user opted out) during the async read above, do NOT
    // re-persist the email or fire the callback.
    if (this.destroyed) return;

    // Store email (encrypted) to prevent duplicate identification. Best-effort: a
    // storage/encryption failure must not block the identify, since the identify
    // event carries the email to the backend regardless.
    try {
      await storage.setEncrypted('dl_auto_identified_email', email);
    } catch (error) {
      this.log('Failed to persist auto-identified email:', error);
    }

    // Trigger callback
    if (this.identifyCallback) {
      this.log(`Auto-identifying user: ${email} (source: ${source})`);
      this.identifyCallback(email, source);
    }
  }

  /**
   * Destroy and cleanup
   */
  destroy(): void {
    this.destroyed = true;

    // Put fetch and XHR back
    this.restorers.reverse().forEach((restore) => restore());
    this.restorers = [];

    // Disconnect the form MutationObserver — otherwise it keeps firing
    // scanForEmailForms on every DOM mutation after opt-out, re-attaching listeners.
    if (this.formObserver) {
      this.formObserver.disconnect();
      this.formObserver = undefined;
    }
    clearTimeout(this.formScanTimer);
    this.formScanTimer = undefined;

    // Remove form listeners
    this.formListeners.forEach(({ element, handler }) => {
      element.removeEventListener('submit', handler);
    });
    this.formListeners = [];

    // Clear Shopify interval
    if (this.shopifyCheckInterval) {
      clearInterval(this.shopifyCheckInterval);
      this.shopifyCheckInterval = undefined;
    }

    this.log('Auto-identify destroyed');
  }

  /**
   * Debug logging
   */
  private log(...args: any[]): void {
    if (this.config.debug) {
      console.log('[Datalyr Auto-Identify]', ...args);
    }
  }
}
