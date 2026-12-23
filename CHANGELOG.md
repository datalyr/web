# Changelog

## 1.12.0

Fixes for reliability, and for the source a visitor came from. No public method or option was removed. Four groups change numbers in reports (the visitor's source, sessions, country domains, emails as user ids); they are named first.

**Changes numbers**

- The visitor's source: `document.referrer` counts only for the page a visitor opened. Before, a route change on a single-page site, a script that cleaned the address, or a reload replaced the ad click with "google / organic" or "facebook / social". Expect more events with their paid source and fewer "organic", "social" and "referral" ones. (#66)
- Coming back from a payment or sign-in page (Stripe, PayPal, Shopify checkout, Paddle, Google sign-in and similar) is no longer a new source ("referral", or "google / organic" for Google sign-in). A first visit that starts from such a page counts as "direct". (#66)
- Plain `?source=`, `?medium=` and `?campaign=` no longer override `utm_*`. On a link inside the site they label that event only. (#66)
- Referrer domains are matched exactly (`climbing.com` was named "bing"), and a click from OpenAI Ads has the source `openai`. (#66)
- `getAttribution()` and `setAttribution()` use the visit's stored source after a route change, a reload or a return from payment. (#66)
- Sessions: a tab left open no longer starts a session every 30 minutes, and several tabs of one visitor share one session. Expect fewer, longer sessions. (#64)
- Country domains such as `.com.tr`, `.com.ua` and `.co.ke`, and hosting platforms such as `vercel.app`, are known. Visitors there keep one id across subdomains, and a visit from another such site keeps its source. (#70)
- Sites that use emails as user ids and have logins count fewer new visitors: a logout and a new login no longer make another one on every page. (#60)

**Events that were lost, doubled or stuck**

- Leaving a page: the batch being sent is stored, and sent by beacon when its request would end with the page. A stored copy of an event already sent that way is dropped after six days instead of being counted twice (new `localStorage` key `dl_dl_offline_sent`). The SDK no longer listens to `beforeunload`. (#61)
- Many events at once are sent without waiting for the next timer. `flush()` and a tab that goes to the background send everything that waits. A batch over the 1 MB limit is split. While nothing can be sent, at most 2,000 events wait in memory (10,000 while sending works). A single event over about 1 MB is dropped. `Retry-After` given as a date is honoured, and a pause is at most one hour. (#62)
- A batch waiting for its next try is not sent any more after `optOut()` or a withdrawal of consent. (#68)
- Dates, `Set`, `Map` and `BigInt` values arrive as text, list and object; objects that link to each other no longer freeze the page. One event takes at most 10,000 values; what is cut reads `[Too large]` or `[Circular]`. (#63)

**Pages that broke**

- The SDK loads and works where the browser blocks storage or cookies, and keeps working when storage is full, also at page load. (#58)
- `trackAppDownloadClick()` always opens the store: also for visitors who are not tracked, before `init()`, and when sending hangs. A visitor who refused marketing no longer carries an ad click id into the Play Store link, and a `referrer` already in your link is kept. (#59)
- `flush()`, `startNewSession()` and `setAttribution()` no longer throw before `init()`. `setAttribution()` waits for consent instead of storing without it. (#69)
- Stripe helpers: live streams are left alone, and payment links follow the current visitor after a logout. Withdrawing marketing consent removes the visitor id and email from Stripe links on the page. (#65)

**Identity, consent and pixels**

- After a logout, the next user who logs in is still known on the next page. When the visitor id changed on another subdomain, a stored email and the stored traits can no longer be read: a visitor whose user id is an email is unknown until the next `identify()`. Before, the encrypted text was sent as that visitor's `user_id`. (#60)
- `autoIdentify`: requests keep working after an opt-out; an API answer with several email addresses identifies nobody; more ordinary forms are read. (#67)
- `destroy()` or a refusal while session replay is still loading stops it. (#71)
- The package holds the licenses of the open source code in the session replay recorder. (#78)
- Texts and addresses reach the ad pixels undamaged: `?conversion_id=5` no longer becomes `?c5`. (#72)

## 1.11.1

- Consent banners (`consent_tools`): a Google consent mode `default` of `denied` is now read as a question the visitor has not answered yet, not as a withdrawal. Before, the default ran the withdrawal purge: the stored first and last touch, journey and user id were erased even when the visitor granted a moment later, and a default that arrived after the script also dropped the queued first page view. Now nothing is sent, no new event is stored, ad pixels, email capture, link decoration and session replay stay off, and what was stored earlier is kept. On a grant the waiting events are sent once, with the consent answer given (and without click ids and ad cookies when marketing is refused). They wait in memory only, so they are lost if the page is left without an answer.
- The same now holds for OneTrust, Cookiebot, Usercentrics and CookieYes, which can report "no" before the visitor has chosen. Each tool's own signal says whether the visitor has answered: OneTrust `IsAlertBoxClosed()` (or its `OptanonAlertBoxClosed` cookie), Cookiebot `hasResponse`, Usercentrics an explicit refusal in its services' history (not `isConsentRequired()`, which is also false where nobody was asked), CookieYes `isUserActionCompleted` (or its cookie). Not answered: held, nothing erased. A refusal, now or saved from an earlier visit, still erases. So does a "no" after a "yes" on the same page, and a tool's refusal event, whatever the signal says. A banner refusal already in place when the script starts now erases too (before, it only stopped sending).
- Calls made while the visitor has not answered (`track`, `identify`, `page`, `screen`, `group`, `alias`, and the landing page view) are no longer dropped. They wait in memory, at most 100 (identity calls and critical events are dropped last), with nothing written to storage, and are made once, in order, when the visitor accepts: original event time, page URL, title, super properties, session and visitor. So a thank-you page that calls `identify()` and `track('purchase')` before a returning visitor's saved "yes" arrives sends both. A refusal, `optOut()` or leaving the page drops them. `trackAppDownloadClick` opens the plain store link while waiting (before, the button did nothing).
- `consent_tools` is remembered separately (`dl_dl_consent_tools`) for 7 days from the last config that said `true`. The server sends only the switches that are on, so a config without the key but with another switch of the same read (`fast_first_pageview`, `extra_link_signals`, `browser_bot_drop`, `meta_pixel_watch`, `browser_send_log`, `first_party_modules`, `google_tag_gateway`) means off, at once; so does an explicit `false`. A config with none of them, or no config, means "not known": the remembered value and its `consent_rules` stay in force. Before, that released what was held.
- While the switch is only remembered, a banner's "no" makes events wait for this page's config and erases nothing until then. If the config says off, they are sent as if the switch had never been on.
- With `consent_tools` on and ads refused, click id parameters are also removed from the event's `url`, `search`, `referrer` and landing page.
- A refusal still erases everything as before: an `update` to `denied` that arrives on the page (with or without an earlier grant) or that followed a grant, a visitor's "no" in a supported banner, `setConsent()`, `optOut()` or a Shopify decline. An `update` to `denied` that was already there when the script started, with no grant before it, only stops sending: some banners send one on every load before any choice. A `default` of `granted` after an `update` to `denied` no longer lifts the refusal. With `consent_tools` off, nothing changes.

## 1.11.0

Minor version. Every new feature below is off until its remote switch (or init option) turns it on. Two fixes have no switch: the attribution touch timestamp stays off events (#36), and the managed Google tag stub fix with the Google Ads conversion id (#44). The destination pixels module (`dl.pixels`) now holds Snap, Pinterest, Reddit and Microsoft UET; it loads only when a pixel is configured, and its size guard is 12 KB gzip.

- Early-call queue: a page can paste a small inline stub (README, "Calls before the script loads") so calls made before the script has loaded are kept. The SDK replays them after `init()`: consent calls first, then every other call in the order it was made; at most 100; unknown methods are dropped. Without the stub nothing changes.
- Fast first page view (remote config key `fast_first_pageview`, off unless exactly `true`): when a recent config for this workspace had it on, the first page view is sent at once instead of after the `/container-scripts` fetch (up to 3 s). The answer is kept in `localStorage` (`dl_dl_fast_pageview`: switch, workspace, time; trusted for 12 hours). Opt-out, consent, Do Not Track, Global Privacy Control and strict mode still apply; Shopify storefronts, and visitors with a DNT or GPC signal the dashboard decides on, keep the old wait. Off = no change.
- More link signals (remote config key `extra_link_signals`, off unless exactly `true`): click ids `tblcid` (Taboola), `mgidcid` (MGID) and `awc` (Awin), Outbrain's `ob_click_id` / `dicbo` stored as `obclid`, and `gclsrc`, `igshid`, `mc_cid` kept with the visit (not click evidence; Klaviyo's `_kx` is not captured, as a Klaviyo profile id never enters touch storage); cookies `_gcl_au`, `_rdt_uuid`, the GA4 session (`ga_session_id`, `ga_measurement_id` from `_ga_<id>`, GS1 and GS2 formats) and Segment's `ajs_anonymous_id`. Click ids and ad cookies follow marketing consent (stripped on a decline, and the new ids are not kept in stored touches); the GA4 session and Segment id follow analytics consent like `_ga`. When the switch arrives with `/container-scripts` after the landing capture, the landing URL (kept in memory for the page) is read again and its new ids are added to this visit's stored touches (an existing click id is never replaced; nothing is added when a later navigation already stored a newer touch); the switch is also remembered for 12 hours in the same store as `fast_first_pageview`, so later landings capture them at once. Off = identical payloads.
- Consent banners (remote config key `consent_tools`, off unless exactly `true`; optional `consent_rules` `{ destination: 'off' | 'analytics' | 'marketing' | 'strict' }`, default `marketing`): reads consent from OneTrust (`OptanonActiveGroups` C0002/C0004, `OnConsentChanged`), Cookiebot (`Cookiebot.consent`, accept/decline events), Usercentrics (`UC_UI`, `ucEvent`), CookieYes (`getCkyConsent`, `cookieyes_consent_update`), Didomi (`getUserConsentStatusForPurpose`, `consent.changed`) and Google consent mode (`dataLayer` consent default/update), and follows it as analytics / marketing consent. Precedence per purpose: an explicit `setConsent()` > Shopify Customer Privacy > the detected banner > default (allowed). The detected answer is in memory only (never written to `dl_consent`) and is sent in its own event field `consent_detected` (`analytics`, `marketing`, `source`); the event's `consent` field is unchanged. A banner withdrawing analytics runs the same purge as a `setConsent()` withdrawal. While a supported banner is on the page but has not answered (and nobody else answered marketing), destinations with the `marketing` rule and custom container scripts (key `custom_scripts`) wait for it until it answers (at 30 minutes the held events are dropped; the destinations stay unloaded). The banner check is live, so a banner injected later (e.g. by GTM) holds loads and events from then on; a pixel already loaded before it appeared stays loaded. Google consent mode entries with `region` are skipped; updates are seen at once through a wrapped `dataLayer.push`. OneTrust with only legacy numeric/custom group ids counts as no answer. Turning the switch off drops held pixel events. Each ad destination (`meta`, `google`, `tiktok`, `whop`, `applovin`, `x`, `linkedin`, and any later key) is loaded and sent events only when its rule is met; until then it is not loaded and its events are held (25 per destination, 30 minutes), then loaded and sent in order. Remembered for 12 hours in the `fast_first_pageview` store, so the banner is read before the first page view on later loads; no early page view until someone has answered for analytics. Off = no change.
- Browser bot drop (remote config key `browser_bot_drop`, off unless exactly `true`): events are not sent from a browser with `navigator.webdriver` set or a user agent on a short list (headless Chrome, PhantomJS, Googlebot, bingbot, YandexBot, Baiduspider, DuckDuckBot, AhrefsBot, SemrushBot, GPTBot, ClaudeBot, CCBot, Bytespider, facebookexternalhit, Chrome-Lighthouse). Ordinary and in-app browsers never match. For such a visitor the ad pixels send no page view either (gtag `config` with `send_page_view: false`, no `ttq.page()`, no `fbq` PageView or other event) and the X, LinkedIn, AppLovin and Whop pixels are not loaded. Not covered: events from the very first load in a browser before the switch was ever seen there (nothing remembered yet) and before the config arrives. Remembered for 12 hours in the `fast_first_pageview` store, so the first page view is covered on later loads. Off = no change.
- Meta pixel watch (remote config key `meta_pixel_watch`, off unless exactly `true`): detect only. Counts `fbq('track' | 'trackCustom' | 'trackSingle' | 'trackSingleCustom', name)` calls on the page that the SDK did not make, per Meta standard event name; any other name is counted as `custom`, so no free text leaves the page (`getMetaPixelWatch()`). `window.fbq` is wrapped in a Proxy that passes every call and property (`queue`, `callMethod`, `loaded`, `version`) straight through; an `fbq` created later is wrapped when assigned (or by a 30-second poll). Nothing is blocked or changed. Remembered like the bot drop. Off = `window.fbq` untouched.
- Browser send log (remote config key `browser_send_log`, off unless exactly `true`): in-memory counts per destination (`sent`, `held_consent`, `filtered`) plus the Meta watch counts, attached at most once per page, on pagehide or when the page is hidden, as a top-level `send_log` object on the next batch request body (not an event; never stored or billed as one); when the queue is empty at pagehide, a body with no events, only `send_log` and a top-level `workspace_id`, is beaconed to the same endpoint. Counts only. Off = batch bodies unchanged.
- Consent pending marker (inside `consent_tools`): `consent_detected` now carries the SDK's final answer per purpose, by the same precedence as the destination gate (`setConsent()` > Shopify Customer Privacy > banner > Google consent mode), with `source` naming who answered (`site`, `shopify`, or the tools). While a supported banner says consent is required here and not given yet, and nobody answered marketing, events carry `consent_detected: { pending: true, source: '<banner>' }` (no purpose keys) so server senders can skip them. Each tool's own signal decides: OneTrust `IsAlertBoxClosed()` and `GetDomainData().ShowAlertNotice`, Cookiebot `hasResponse` and `regulations`, Usercentrics `isConsentRequired()`, Didomi `shouldConsentBeCollected()`, CookieYes `isUserActionCompleted` or its `cookieyes-consent` cookie; a tool that has not loaded its API yet counts as pending while on the page. The marker stays for the page (not dropped at the 30-minute watch cap) until the banner answers. `consent_detected` is still absent when no consent tool is on the page. Browser holding of marketing destinations uses the same check, so a banner that says no consent is needed in this region no longer holds pixels, and browser and server agree; a genuinely unanswered banner still holds them (held events dropped at 30 minutes). Off = no change.
- First-party modules (remote config keys `first_party_modules` and `google_tag_gateway`, each off unless exactly `true`): when dl.js itself was served from the customer's own domain (its own script src is https, not a datalyr.com host, path `/dl.js`), `dl.pixels.<v>.js` and `dl.replay.<v>.js` load from that origin instead of `https://track.datalyr.com`, and the Google tag loads as `https://<own domain>/gtg/<ID>/?id=<ID>` (id upper case; `G-`, `AW-`, `GT-`, `DC-` or `GTM-` and 4 to 15 letters or digits, the edge's rule) instead of `https://www.googletagmanager.com/gtag/js?id=<ID>`; `gtag('config')` calls are unchanged. A first-party load that errors, or loads without the module registering (e.g. a site answering every path with its HTML page), falls back once to the usual host; never on a timer (a slow first load is waited for, so a module or the Google tag is never loaded twice). Without `document.currentScript`, only a script tag ending in `/dl.js` or `/dl.min.js` with `data-workspace-id` is taken as dl.js. Off = the same URLs as before.
- Safari 7-day limit: when the script's own `__dl_visitor_id` cookie is gone (Safari deletes cookies written by JavaScript after 7 days), the script now restores the visitor from `__dl_vid_s`, a copy the site's own server sets (a server-set cookie keeps its lifetime). It is read before this origin's localStorage copy and never overrides a live `__dl_visitor_id`. Only a value of the exact shape the script generates (`anon_` + a lowercase UUID), present once (or as identical copies), is trusted; anything else is ignored. When used, the script rewrites its own cookie and `dl_dl_anonymous_id` to it. `reset()` expires it (and ignores the old value later if it could not be deleted); `optOut()`, `setConsent({ analytics: false })` and a Shopify consent decline expire it. Without the cookie nothing changes: the same cookie, value, attributes, localStorage writes and first event as 1.10.0.
- Klaviyo (off by default): with the dashboard switch `klaviyoSessionToken` in the container config, a DATALYR-signed link token (`dlk1` / `dlk2` shape only, never a raw profile id) from `dl_kprofile_id` is kept, encrypted, for the browser session, never past a `dlk2` token's own expiry, and added as `external_ids.klaviyo` to each later `view_item`, `add_to_cart` and `checkout_started` in that session. Ingest verifies it on every event. `init()` cannot turn it on. Withdrawn marketing consent, a new session or the switch going off drops it. Raw ids keep today's one-shot behaviour. Off: nothing changes.
- App-store click signals, off by default. When the server's config sets `app_click_signals: true` (and tracking is allowed, `privacyMode` is not `'strict'`, and `enableFingerprinting` is not `false`), `trackAppDownloadClick` adds `click_signals` (`screen_w`, `screen_h`, `dpr`, `tz`, `tz_offset_min`, `language`, `languages`) to `$app_download_click`. With an IP echo URL configured (`clickSignalsEchoUrl` at init, or `app_click_signals_echo_url` from the server; https only) it also adds `ip_v4_token`, a server-signed token, and the redirect waits at most 800 ms for it. With the flag off nothing changes: same properties, no extra request, no added wait.
- Destination pixels (`dl.pixels`): the Snap Pixel (#42), Pinterest Tag (#48), Reddit Pixel (#46) and Microsoft UET tag (#45). Each loads only when ingest's `/container-scripts` config names it, which happens only once that platform's server switch is on (all off today). Each event carries the same id the server sender uses, so the platform counts it once. With `consent_tools` on, each one waits for its consent rule like the other destinations. The pixel keys `pinterest`, `reddit`, `microsoft`, `ga4` and `snapchat` are registered (#43); `ga4` has no pixel yet and is ignored.
- Google Ads conversion with the server transaction id (#44): when the Container's Google tag config carries `conversions` (sent by ingest only behind its own flag), the listed events also fire `gtag('event', 'conversion', { send_to, transaction_id, value, currency })` with the id the server uses. Also fixes the managed Google tag stub (no switch).
- `cleanEventProperties` init option (#37, default `false`): when `true`, duplicate auto-captured properties are dropped from events. Off or absent, event properties are unchanged.
- Fixed (#36, no switch): on an event with no new attribution signal, the stored touch's own `timestamp`, `captured_at` and `expires_at` no longer leak into the event's properties.

## 1.10.0

Includes every change listed under 1.9.15, which was never published on its own.

- Package entry points: `require('@datalyr/web')` returned `{}` because `main` pointed at the browser script build (`dist/datalyr.js`). `main` now points at the CommonJS build (`dist/datalyr.cjs.js`), and an `exports` map sends `import` to the ESM build and `require` to the CommonJS build, with types for both. `unpkg` and `jsdelivr` keep serving `dist/datalyr.js`, and deep imports under `dist/` (such as `@datalyr/web/dist/datalyr.js`) still work. No built file changed.
- Minor version, not a patch. Two narrow cases change: a deep import without a file extension (`@datalyr/web/dist/datalyr.cjs`) no longer resolves in Node or webpack 5; add `.js`. A plain Node ESM `import` of this package needs Node 20.19 or later (or 22.12 or later); before, it loaded but returned an empty object. Bundlers, CommonJS and the CDN script are not affected.

- npm package: ships only the built bundles and the public type declarations. The 43 `*.test.d.ts` files and every declaration map (`.d.ts.map`) are left out; the JavaScript source maps still ship, because the bundles point to them; the declaration build uses `tsconfig.build.json`, which excludes tests. `.npmignore` is removed (`files` in package.json already decided what ships).
- Session rotation and the legacy storage-key migration no longer print `console.log` lines unless `debug: true`.
- `flushAt`, `trackSessions` and `cookiePrefix` are marked `@deprecated`: they have no effect and are still accepted. The `sessionTimeout` comment now gives the real default, 30 minutes (since 1.9.4).
- Getters called before `init()` (`getAnonymousId`, `getVisitorId`, `getDistinctId`, `getUserId`, `getSessionId`, `getSessionData`, `getStripeMetadata`, `getWhopCheckoutMetadata`, `getAttribution`, `getJourney`, `getNetworkStatus`) no longer throw a `TypeError`. They log one warning and return an empty value: `''` for ids typed `string`, `null` for `getUserId` / `getSessionData`, `{}` / `[]` for attribution and journey. Return types are unchanged. Note for checkout code: `getStripeMetadata()` before `init()` used to throw; it now returns empty `client_reference_id` and `visitor_id`, so call it after `init()`.
- Changelog: added the missing 1.9.10 and 1.9.11 entries and a note on versions that shipped only through the CDN.

## Versions not published to npm

These versions shipped only through the CDN (`dl.js`) and were never published to npm: 1.8.0, 1.8.1, 1.8.2, 1.9.0, 1.9.1, 1.9.3, 1.9.6 and 1.9.7. In the 1.8.0 to 1.9.7 range only 1.9.2, 1.9.4 and 1.9.5 are on npm. Older versions missing from npm: 1.7.7, 1.7.10 and 1.7.11. (entry added later)

## 1.9.15 (never published; ships in 1.10.0)

- Offline backlog shared safely across tabs: every tab of a site shares one stored backlog (`dl_dl_offline_queue`). A save used to overwrite it, so the last tab to save erased the events other tabs had parked. A save now merges with what is stored, leaving out events this tab delivered or dropped. The stored format is unchanged (a plain array of events), so a rollback to an older script still reads and drains it.
- A refused save (browser storage full) used to be ignored, so a parked purchase could exist only in memory. The backlog is now saved again with only critical events (`criticalEvents`) and `$identify` / `$alias`, a warning is logged, and `getStats().offlinePersisted` is `false` until a save succeeds. The events stay in memory and are still sent while the page is open.
- Back/forward cache: a page restored from it (`pageshow` with `persisted`) reloads the backlog persisted at `pagehide` and drains it, instead of waiting for a later page load.
- Backlog cap (`maxOfflineQueueSize`, 100 by default): the oldest ordinary events are dropped first; critical and identity events are dropped only when nothing else is left.
- Sends time out after 15 s and take the normal retry path (fallback endpoint, backoff, offline backlog). A hung request used to hold the flush lock for the rest of the visit.
- A `413` (batch too large) used to drop the whole batch, critical events included. The batch is now sent again in halves; a single event that is still too large is dropped and counted.
- Events the script drops (permanent rejection, backlog cap) are counted and sent once as `dropped_since_last` on the next delivered batch (kept in `dl_dl_offline_dropped` across page loads). Ingest ignores the field until it reads it.
- URL path redaction: an email in a path segment (`/u/jane@x.com`), a JWT, and a token-shaped segment after a secret marker (`/reset/<token>`, `/verify-email/<token>`, `/invite/<code>`) become `__redacted__` in `path`, `url`, `referrer` and the landing page before they leave the browser. Other paths are unchanged.

## 1.9.14

- Identity before conversions: a critical event (`criticalEvents`: `purchase`, `signup`, `subscribe`, `lead`, `conversion` by default) is sent at once, skipping the batch, but an `$identify` tracked just before it waited in the queue for the flush interval (5 s) or a full batch. So `identify(userId, { email })` followed by a critical `track()` reached ingest conversion first, and a conversion rule forwarding it to Meta (a sign-up as `CompleteRegistration`, say) could go out before the email was on the profile, lowering match quality. Now, when an `$identify` or `$alias` is still queued, the queued events up to and including the last of them are sent in the same request as the critical event, ahead of it and in their original order, so they arrive (or fail and are retried) together. Events queued after the last identity event stay in the batch as before, and with no identity event queued the critical event goes out alone, as before. The events sent ahead are persisted with the critical event before the send and removed on delivery, so an unload mid-send keeps them; a permanent 4xx drops the whole request (the identity events with it); 429 / 403 backoff and duplicate suppression are unchanged. An `$identify` already in flight in a batch send is not sent again, and one parked in the offline queue after a failed send is not pulled forward. Sites calling `flush()` before a critical `track()` as a workaround can drop it.

## 1.9.13

- Session replay: the mouse wheel, keyboard keys, pointer presses and touches now count as activity. Before, a visitor who only read (wheel or keys, no mouse movement or clicks) went idle after 5 minutes: the recorder stopped sending, the replay server closed the session after 35 minutes without a chunk, and the rest of the visit under the same session id was refused. Scroll events alone do not count, so a page that scrolls itself (`window.scrollTo` on a timer) still goes idle.

## 1.9.12

- Provisional (pre-login) ids: `identify(guestId, traits, { provisional: true })`. While the guest id is current every event carries `event_data.$provisional_user_id = true` (SDK-owned: caller and super properties cannot set or keep it). The later `identify(accountId)` keeps the `visitor_id` (no account-switch `reset()`) and stops the marker, so the guest and the account stay on one browser for DATALYR's guest-to-account join. A provisional identify while a signed-in user is current (including one another tab signed in, or an email id still being decrypted) is ignored; `reset()` clears it. The kind is stored in `dl_user_id_kind` as `<kind>:<hash of a per-browser salt and the user id>` (`account` for an asserted id; salt in `dl_user_id_kind_salt`), so it never describes a different id (another tab, an older SDK) and cannot be tested against candidate emails. No `$alias` is sent.
- Auto-identify fix: an email captured on a page whose visitor was already identified ran `identify(email)`, which the account-switch check took for a different user: `reset()` rotated the `visitor_id` and wiped the signed-in visitor's first-touch attribution. Auto-identify now leaves any identified visitor alone (a provisional guest included). An explicit `identify()` after an auto-identified email is a sign-in, not an account switch (no `reset()`); unless its traits carry the same email, the captured email and `auto_identify_source` are dropped from the traits. Browsers auto-identified by an older SDK (no kind record) are recognised from their captured-email copy. A sign-in another tab already made is not an account switch here.
- README: the auto-identify row named `$auto_identify`, which 1.7.x stopped sending.

## 1.9.11

(entry added later; npm 2026-10-15)

- Container: the LinkedIn Insight Tag joins AppLovin and X in the destination pixels module (`dl.pixels.<v>.js`), under the same gates as X (marketing consent, Shopify Customer Privacy included; no DNT / GPC / US opt-out). It is never loaded next to another Insight Tag install. Conversions are sent only for events ingest lists, as `lintrk('track', { conversion_id, event_id })` with the DATALYR event id; never a value, currency, personal data or page views.

## 1.9.10

(entry added later; npm 2026-10-12)

- Container: AppLovin and X browser pixels, loaded from a separate lazy module (`dist/datalyr.pixels.min.js`, CDN `dl.pixels.<v>.js`, registering `window.DatalyrPixels`) only when `/container-scripts` configures one, so `dl.js` carries only the gate and loader. Loaded only after marketing consent (Shopify Customer Privacy included) and never with DNT, GPC or a US privacy opt-out; never next to another install of the same pixel, re-checked before every send.
- Only events the workspace has an active rule for are sent, under the rule's name; every send carries the dedup id the server sender uses (a purchase's order / transaction id, otherwise the DATALYR event id). AppLovin gets the landing page view of each page load once (SPA page views only when AppLovin's own pixel will not send them); X's base code sends X's page view. The landing page view is never held waiting for a pixel.

## 1.9.9

- AppLovin click ids: `aleid` and `alart` are captured from the URL (verbatim, no format check), persisted in first and last touch, and stripped from event payloads on a marketing decline. `aleid` comes last in click-id precedence, so it never outranks an id already on the URL, and resolves `source` to `applovin`. `alart` (AppLovin's app-user id, sent with `aleid`) is not click evidence: it never becomes `clickId` / `clickIdType` (so never a paid source or `cpc`), and on its own it never stores or replaces a touch; it is still sent on the event and kept in a touch stored for another reason (only while marketing is allowed; see the consent note below).
- New ad-platform cookies, read on every event like `_ttp` / `_scid` and shipped under their own keys, never written and never folded into a click-id field (that would make every pageview look like a fresh ad click):
  - X: `_twclid` (the cookie holds URI-encoded JSON; the event carries the `twclid` inside it, and nothing when the value does not parse) and `_twpid` (raw).
  - AppLovin: `_axeid` and `_axart` (raw), and the browser id as `_axwrt`, taken from the server-mirrored `axwrt` cookie when present (the AppLovin pixel reads it first), else from `_axwrt`, and sent only when it is a UUID v4 (the AppLovin pixel's own check).
  - LinkedIn: the Insight Tag's first-party `li_fat_id` cookie, shipped as `_li_fat_id` because its name is the URL parameter's.
  - All of them are marketing-scoped: stripped on a marketing decline, restored by a later grant.
- X: `twclid` is also read from `document.referrer`'s query string when the page URL has none (X's own pixel order: URL, referrer, cookie). Decided once per page load: a recovered value then counts exactly like a URL `twclid` for every event on that page. It never outranks a click id on the URL. Applied only while marketing is allowed. The last `twclid` taken from a URL or a referrer is kept in `dl_seen_twclid` (`{ v, expires_at }`, expiring with the attribution window, 90 days by default), and a referrer carrying that same value is not recovered again, so the next page after the landing, a reload, back navigation or a restored tab never re-counts the click or overwrites a newer touch. It is written only while marketing is allowed, and removed by a marketing or sale withdrawal (`setConsent`, a Shopify decline), by any event tracked while marketing is declined, and by `reset()`, `optOut()` and an analytics-consent withdrawal.
- What a marketing decline keeps at rest, for the identifiers in this release:
  - **Not stored:** `alart` (never written to `dl_first_touch` / `dl_last_touch`); a `twclid` recovered from the referrer (not applied at all, so it reaches no touch, no payload and no storage, and the visit's `source` / `medium` are what they were before 1.9.9); `dl_seen_twclid`. The five new cookies are only ever read, never written.
  - **Stored as before (unchanged):** URL click ids, including `aleid` and a URL `twclid`, stay in the first / last touch for the attribution window and are stripped from every event payload while the decline lasts.
- Referrer source fix: X and LinkedIn referrers are matched on the exact host or a subdomain (`t.co`, `x.com`, `twitter.com`, `linkedin.com`, `lnkd.in`). A substring test labelled reddit.com, pinterest.com and microsoft.com (`t.co`) and xbox.com, netflix.com, box.com, dropbox.com, fedex.com (`x.com`) as `twitter`, in both `source` and `referrer_source`. **Behaviour change:** those referrers now resolve to `reddit`, `pinterest`, or `referral` / `other`.
- Session replay and heatmaps: the landing-attribution marker's `click` can also name `twclid`, `li_fat_id` and `aleid` (the kind only, never the value).

## 1.9.8

- Dashboard settings that never reached the visitors they were for:
  - **"Honor GPC" turned off.** The setting arrives with the container, which never starts for a visitor GPC holds, so the merchant's choice never applied to them (Brave, DuckDuckGo, Firefox with GPC). A visitor held only by GPC now asks `GET /sdk-consent-policy?ws=` (no body, no cookies, no visitor id; the request Shopify stores already make) and, on an explicit `respectGlobalPrivacyControl: false`, is released: the held landing pageview is sent and everything init skipped starts. Nothing is asked for any other visitor. A snippet value still wins; opt-out, `setConsent`, a Shopify decline, strict mode and DNT turned on in the snippet still block.
  - **Auto-identify on Shopify.** The decision was made once at init, before a container started after consent delivered the dashboard's `autoIdentify`, so email capture never ran on Shopify. It now starts when that config arrives (or, with no container coming, on a late Shopify grant or a GPC release), never ahead of it, and the dashboard turning it off (or strict mode) stops one already running. Gates: tracking allowed and marketing not declined (Shopify or `setConsent`). Once withdrawn on a page it resumes on the next page load, as before.
- Also started late, once each: the landing attribution capture, Checkout Session capture, and Stripe Payment Link decoration — after the dashboard config of a container starting on that page has arrived (it can still say no: Honor DNT, strict mode), and each Payment Link write re-checks tracking and marketing consent. Payment Link decoration now also needs marketing consent, at init too: it is what a marketing withdrawal tears down, and a stamped link is not undone.

## 1.9.7

- Shopify: on a product page, dl.js sends `view_item` itself when Shopify will not run the Datalyr Web Pixel for the visitor. The pixel needs analytics and marketing consent, so in a consent region (e.g. the UK) where the visitor never answers the banner it stays silent, while dl.js may still track when the merchant chose not to wait for consent. Most product-page visitors there had no `view_item`, and no Meta ViewContent. The event carries the pixel's fields (`product_id`, `variant_id`, titles, `price`, `currency`, `product_url`, …) from Shopify's inline product data, plus `tracked_via: "dl_storefront"`. Once per page load, after the landing pageview, held up to 2 seconds (sent at once when the page is left or another event is tracked): a visitor who accepts the banner in that window gets the pixel's copy instead, so the view is not counted twice. The variant is `?variant=`, else the product form's (Shopify's selected or first available), else the first. Where the pixel runs (analytics and marketing allowed) dl.js sends nothing, and it never sends while the Customer Privacy API has not answered. Same gate as every other dl.js event: an explicit decline blocks it, a marketing decline is carried in its `consent`. No change on stores that wait for consent and visitors who have not answered. Skipped when the page already sent its own `view_item`. Search results pages (`/search?q=`) get the pixel's `search` the same way (`query`, `results_count` = products on the page, as the pixel counts them), so Meta Search is not lost either. Skipped in the theme editor. Controlled by the existing "Wait for consent" setting; `init({ shopifyAutoViewItem: false })` turns it off in code.

## 1.9.6

- Identity: the visitor id is also kept on the stored session record, and recovered from it when a page load finds the session but neither the `__dl_visitor_id` cookie nor `dl_anonymous_id`. Meta's in-app browsers reload the ad landing page mid-session in exactly that state, which used to mint a new visitor and split one visit in two, so a purchase could land on a visitor with none of the earlier funnel steps. A cookie or `dl_anonymous_id` that is present still wins; `reset()` starts a new session carrying the new id, so a logged-out visitor is never recovered; nothing is written while ids must stay in memory (opt-out, GPC, DNT at init). The first event after a recovery carries `visitor_recovered: "session"`. Only a live session record counts (active, last activity within `sessionTimeout`): an expired one means the visit is over and a fresh id is minted, as before. The record carries the id only while tracking is allowed: `optOut()` and a consent withdrawal remove it at once, a grant adds it back, a visitor whose id must stay in memory for now (on Shopify, until the Customer Privacy API answers) is recovered into memory only and written on a grant, and a tab never stamps its id over a newer one another tab set (`reset()` on logout).

## 1.9.5

- Session replay and heatmaps: inline images (`data:` URLs) longer than 2 KB are replaced before anything leaves the browser, whatever the merchant's privacy settings. `src` / `poster` / `href` become a 1×1 transparent GIF (the image box keeps its layout), `srcset` is emptied, and `url(data:…)` inside `style` attributes and rrweb style diffs becomes `url()`. On real stores these are the visitor's own uploads (a photo to engrave, previewed and re-cropped as a data URL several times a second), so recording them leaked the photo and could fill a session's 50 MB cap in a minute. Small inline icons and remote image URLs are unchanged.

## 1.9.4

- **Behaviour change:** the default `sessionTimeout` is 30 minutes since the last activity (was 60). A new `session_id` starts when a visitor comes back after 30 quiet minutes, matching GA4, Mixpanel and PostHog, so session counts line up with those tools. Expect slightly more sessions and slightly lower per-session figures from the day you upgrade; nothing is recomputed. An explicit `sessionTimeout` in `init()` is unchanged. The 60-minute value dated from OAuth sign-in flows, which round-trip in far less than 30 minutes.
- Session replay: recordings therefore close, and appear on the Replays page, about half an hour sooner (the backend waits for the session timeout plus a margin).

## 1.9.3

- Session replay: a full page snapshot is taken about a second after every client-side route change (`history.pushState` / `replaceState` / `popstate`, the same signal as the `url` marker), coalescing rapid changes. Heatmap backdrops are one per path and were only ever taken at record start, so single-page apps had no backdrop for any route but the landing one. Recordings grow by one snapshot per route visited (typically 20–50 KB gzip each).
- Heatmaps: heat mode now samples on its own hash of the session id (salted), so the Heatmaps sample is independent of the Replay sample. Before, both used the same hash and a Heatmaps rate at or below the Replay rate never produced a heat-mode session. **Behaviour change:** which sessions fall in the heat sample changes at upgrade; replay sampling is unchanged.
- No size change worth noting in either bundle.

## 1.9.2

- Heatmaps click fidelity. Heat click items gain `pos`, `bx`, `by`, `bw`, `bh`, `ox`, `oy`: `{ t: 'click', ts, path, x_pct, y_pct, y_px, vw, vh, ph, text, sel, kind, pos, bx, by, bw, bh, ox, oy }`. `pos` is `fixed` when the target or an ancestor is `position: fixed`, or `sticky` and currently at its sticky offset; otherwise `page`. For `fixed` clicks `y_pct` is `clientY / innerHeight` (was page-relative). `bx/by/bw/bh` is the target's box in page px (viewport px for `fixed`), rounded; `ox/oy` is the click's offset inside that box (0..1, 4 decimals).
- The click target is now the nearest interactive ancestor (`button`, `a`, `[role=button]`, `input`, `label`, `summary`) within 3 levels, else the clicked element; `sel` and `text` both refer to it.
- **Behaviour change:** new selector algorithm (`src/replay/selector.ts`, shared with the backend): up to 6 levels up to `body` (exclusive), stopping at a unique id; up to 3 classes per level, generated ones (`css-*`, `sc-*`, `jsx-*`, or a 5+ digit segment) skipped; `:nth-of-type(n)` when same-tag siblings exist; ids and classes `CSS.escape`d (Tailwind `md:flex`, `w-1/2` resolve); over 200 characters whole levels are dropped from the root side. Selectors differ from 1.9.0/1.9.1.
- Session replay: every click also writes a custom event `{ tag: 'dl', payload: { k: 'clk', ts, pos, bx, by, bw, bh, ox, oy, sel, vw, vh } }` so heatmaps derived from recordings get the same fidelity (matched to rrweb's click by `ts`). No text.
- The replay module grows ~1 KB gzip (~38.3 → ~39.3 KB); dl.js unchanged.

## 1.9.1

- Merchant-chosen privacy for session replay and heatmaps, delivered by the dashboard as `replay.privacy` / `heatmaps.privacy` (one object for both): `{ textMode: 'all' | 'interactive' | 'marked', attributes: boolean, urlQuery: boolean }`. Anything missing or invalid falls back to the safe default (`interactive`, `false`, `false`). Form input values are always masked whatever these say.
- `textMode`: `interactive` (default) is the 1.8/1.9.0 behaviour (all text masked except buttons, links, labels, summaries, `[role=button]`, `[data-dl-unmask]`); `all` masks every text node including buttons and links, keeping only `[data-dl-unmask]` (the merchant placed it deliberately); `marked` masks only text inside `[data-dl-mask]`. Heat-mode click text and the heat snapshot follow the same mode.
- **Behaviour change (defaults):** `attributes: false` now blanks the values of `alt`, `title`, `placeholder`, `aria-label` and every `data-*` attribute, and `urlQuery: false` now cuts the query string and fragment from `href`, `src`, `srcset`, `action`, `formaction`, `poster` and `xlink:href` (not `<link>` hrefs, which the replay needs to load fonts/stylesheets; `data:`/`blob:` URLs untouched). Both apply to the initial snapshot, added nodes and attribute changes, and to the heat snapshot. rrweb 2.1.6 has no attribute-masking option, so this is done on each event before it is buffered. Set `attributes: true` / `urlQuery: true` to record them as before. Page URLs (rrweb page metadata, SPA URL marker) stay cut to origin + path regardless.
- The replay module grows ~0.5 KB gzip (~37.7 → ~38.3 KB); dl.js +~0.2 KB gzip (privacy validation in the loader).

## 1.9.0

- Heatmaps add-on ("heat mode"). Off unless the Datalyr dashboard delivers `heatmaps: { enabled: true, sampleRate }`; `heatmaps: false` in `init()` keeps it off, nothing in `init()` turns it on. Per page load the SDK picks one mode: session replay when replay is allowed (unchanged; heatmap data is derived from the recording), otherwise heat mode when heatmaps are allowed (the same consent / opt-out / strict privacy / Do Not Track / GPC gates, its own sample rate on the session id), otherwise nothing. Both modes load the same module, `dl.replay.<version>.js`.
- Heat mode records no rrweb session. It captures clicks (`{ t: 'click', ts, path, x_pct, y_pct, y_px, vw, vh, ph, text, sel, kind }`, with `kind` `rage` for 3+ clicks under a second apart within 30 px and `dead` when nothing on the page changed within 2.5 s; links and inputs are never dead), the deepest scroll per path (`{ t: 'scroll', ts, path, y_pct_max, ph }`, on tab hide, unload and SPA navigation), one attribution item per page load (the same fields as the replay marker), and on one page load in four a single masked DOM snapshot (`{ t: 'snap', ts, path, vw, snapshot }`, same masking as replay, dropped above 900 KB). `path` is the path only, never the query or fragment. Click `text` follows the replay text rules: only the text of buttons, links, labels, summaries, `[role=button]` and `[data-dl-unmask]`, never inside `[data-dl-mask]` or a form field, at most 80 characters. Sent with the replay transport to `replay.datalyr.com/replay?enc=gzip&mode=heat`, envelope plus `m: 'heat'`. Listening stops after 5 minutes without interaction and resumes on the next one; capture ends after 60 minutes on a page.
- The replay module grows from ~28 KB to ~37 KB gzip (rrweb-snapshot 2.1.6 for the heat snapshot). dl.js is unchanged apart from the mode decision.

## 1.8.2

- Session replay: each recording now carries a landing-attribution marker, because 1.8.1 cut query strings from recorded URLs and the UTMs and click ids went with them. Right after the page snapshot (and again after a new session's snapshot and on SPA navigation) the recorder writes one custom event `{ tag: 'dl', payload: { k: 'attr', source, medium, campaign, content, term, click, landing_path } }` from the SDK's last-touch attribution. `click` names which click id was present (`fbclid`, `gclid`, `gbraid`, `wbraid`, `ttclid`, `sclid`), never its value; `landing_path` is the path only; strings are capped at 100 characters; every field is present and `null` when unknown. Recorded URLs still carry no query string.

## 1.8.1

Security and privacy fixes to session replay (1.8.0 was never published to the CDN with replay enabled).

- Every form input value is now masked whatever its type. 1.8.0 used rrweb's `maskAllInputs`, which masks a fixed list of input types and left `type="hidden"` (and any unlisted type) in clear: on Shopify themes that includes customer emails, checkout/cart tokens and CSRF tokens. Buttons (`type="submit"`/`"button"`) keep their labels.
- The page URL in recordings (rrweb's page metadata and the SPA URL-change marker) is cut to origin and path; query strings and fragments (emails, reset/magic-link tokens, checkout keys) are no longer recorded. Not covered yet: URLs inside page elements (`a[href]`, `img[src]`, `srcset`, form actions, inline style `url()`) are still recorded as they appear in the page.
- Withdrawing consent, opting out, `reset()` or `destroy()` now also cancels chunks already scheduled for sending and their retries; before, data recorded before the withdrawal could still be sent for up to about 35 seconds.
- `reset()` starts the next recording only after the new session id is created, so the next user's first page snapshot is no longer sent under the previous user's session.
- The recorder script is loaded without `crossorigin` (the CDN sends no CORS header, so 1.8.0's module would not have loaded), and a script that fails to load (blocked by CSP or an ad blocker) is not retried on that page.

## 1.8.0

- Session replay (off unless enabled in the Datalyr dashboard, which is the only way to turn it on; `replay: false` in `init()` keeps it off whatever the dashboard says). When enabled, the SDK loads a separate recorder, `https://track.datalyr.com/dl.replay.<version>.js` (rrweb 2.1.6, ~28 KB gzip), for the share of sessions set by the dashboard sample rate. dl.js itself carries only a small loader. Recording needs tracking to be allowed, marketing consent not declined (setConsent or Shopify Customer Privacy), `privacyMode` not `strict`, and no Do Not Track / Global Privacy Control signal (honored for replay even where the site does not honor them for analytics). Opt-out, consent withdrawal, `reset()` and `destroy()` stop the recording and discard what was not sent yet.
- What is recorded: the page with all form inputs masked and all text masked except buttons, links, labels, summaries and `[role=button]`; `data-dl-unmask` shows an element's text, `data-dl-mask` masks it, `data-dl-block` leaves an element out entirely. Canvas, fonts, images and cross-origin iframes are not captured. The recording also marks each `track()` call (event name and value/currency/product ids only), SPA URL changes, tab hide/show, page height and uncaught error messages (first 300 characters).
- Transport: gzipped chunks every 10 seconds (or 256 KB) to `replay.datalyr.com`. When the tab is hidden or the page closes, unsent data is kept in `sessionStorage` for the next page of the same session in the same tab. The event queue's unload path is unchanged.

## 1.7.21

- Shopify: the cart is watched while the page is open, not only read at page load and on tracked events. Every 2 seconds the SDK reads Shopify's `cart` cookie (a local read, no request); a cart it has not stamped yet — one a cart drawer or widget created or replaced without a page load — is stamped with the visitor id and reported at once, before the shopper can reach checkout. After a cart event (`add_to_cart` and friends) the cart's attributes are re-read once, 1.5 seconds later, and re-stamped if a widget rewrote them. Same consent gates as the stamping (re-checked on every tick); a cart the store will not let us stamp is remembered so it is not retried; stopped by `destroy()`.

## 1.7.20

- Shopify: the cart report (`$shopify_cart`) now follows the cart, not only the page load. A shopper who adds to cart through a cart drawer or widget and goes straight to checkout, with no further page load, used to leave only the page-load cart reported, so the order could not be linked to the visit. The SDK now reads Shopify's `cart` cookie on every tracked event and once more when the page is left (before the queue flushes), and reports a cart id it has not reported from this page. Local cookie read, no extra requests; same consent gates and `?key=` stripping as before.

## 1.7.19

- Shopify: new `waitForShopifyConsent` setting (default `true`, unchanged behaviour). A merchant can turn it off in the dashboard (Settings → Identity & Attribution) when their store handles cookie consent another way. With it off, the SDK stops waiting when Shopify reports no answer yet or the store shows no banner, and releases the held landing pageview, pixels and cart stamping as if consent had resolved. A visitor who actively declines is still never tracked: the SDK still waits (up to 3 seconds) for Shopify's Customer Privacy API to say whether this visitor answered "no", and without it reads the decline from the consent state Shopify sends with the page (`_cmp` Server-Timing). Because a store waiting for consent only loads the container after consent, the setting is fetched before consent from `/sdk-consent-policy`: a GET with no body, no cookies and no visitor id. An explicit `waitForShopifyConsent` in `init()` wins and skips the request.
- Shopify: after stamping the cart, the SDK reports the cart's id as an internal `$shopify_cart` signal, so the order webhook can find the visitor by `order.cart_token` even when a theme replaces the cart attributes or the checkout pixel does not run (common inside Instagram / Facebook). Only the id before `?key=` is ever sent; the key grants access to the cart and never leaves the browser. Same consent gates as the cart stamping; once per cart per page. The signal takes no once-per-page extras (Klaviyo profile binding) and does not count as session activity.

## 1.7.18

- TikTok: browser events now carry the same `event_id` as the server-side Events API copy, so TikTok stops counting the two copies of every conversion separately. TikTok deduplicates only when the event name AND `event_id` both match, and the event name already came from the workspace's conversion rules, so this completes the pair.

## 1.7.17

- Shopify: works alongside Shopify's own Facebook & Instagram app. When that app already runs the same Meta pixel on the page, the container no longer loads fbevents, initializes the pixel or sends PageView (the app does); SDK-tracked events are still mirrored to the pixel with `trackSingle` and the SDK's `eventID`, so they dedupe against the server-side copy. The same applies to Shopify's Google & YouTube app (tag id) and TikTok app (pixel code). Detection reads Shopify's page config, so load order does not matter.
- Shopify: the container now starts once Shopify's Customer Privacy API resolves marketing consent to allowed. Before, it only started when consent was already known at init, which on Shopify it never is, so the container pixels never loaded there. The dashboard's strict / Do Not Track / GPC settings are applied before any pixel loads, on this late path too.
- Meta: the container turns off Meta's automatic event detection (`autoConfig`) for the pixels it initializes; those browser events carry no `eventID` and could never dedupe. Container events go out with `trackSingle` to the configured pixel; `trackSingleOnly` is set only where a Shopify Facebook app runs a different pixel on the same `fbq`.

## 1.7.16

- In-app browser handoff. Inside an Instagram / Facebook / TikTok in-app browser the SDK keeps a short-lived `_dl_h=<visitor>.<time>` token in the address bar, so tapping the app's "Open in Safari/Chrome" continues as the same visitor instead of starting a new one. The token is written only inside apps that offer "Open in browser", expires after 2 minutes, is adopted only by a real browser that has no visitor yet (and never by an opted-out one); a webview always strips an inbound token so it can never forward a stranger's, accepts only ids the SDK minted, is removed from the address bar on arrival and never appears in a tracked URL. On by default; set `inAppHandoff: false` to disable. Follows consent changes immediately (grant starts it, withdrawal/opt-out/reset rewrite the URL at once). The first pageview of a continued visitor carries `in_app_handoff: true`.

## 1.7.15

- Recheck workspace policy before SDK-controlled Meta, Google and TikTok forwarding; withhold forwarding when that check fails or consent is withdrawn.
- Apply managed browser-tag restrictions from workspace health filtering and destination controls. Independently installed tags and vendor scripts already running remain outside immediate revocation.
- Send custom Meta event names with the custom-event API while preserving standard event names.


All notable changes to this project will be documented in this file.

## [1.7.13] - 2026-08-25

### Added
- **Ad entity IDs are captured on the landing page.** `campaign_id`, `adset_id`, `ad_id`,
  `placement` and `site_source_name` join the default tracked parameters, so a lander
  reached from a tagged ad stamps them onto every event. Ad identity previously reached a
  conversion only as NAMES via the UTMs, and a name join back to synced spend breaks
  retroactively for a whole reporting period the moment a buyer renames a campaign
  mid-flight, and collapses when two ads share a name. These are the web leg of the same
  chain the server records at click time and the mobile SDKs carry across the
  web→app bridge.

  They are analytics-scoped, not marketing-scoped: they identify the AD, not the person,
  exactly like `utm_campaign`, so a declined marketing consent does not strip them.

## [1.7.10] - 2026-07-31

### Added
- **Deterministic Klaviyo profile binding.** Klaviyo message links can carry a
  short-lived profile identifier that is removed from the visible URL, bound
  to the next accepted Datalyr identity event, and emitted as a namespaced
  external identifier without leaking into ordinary attribution payloads.

## [1.7.9] - 2026-07-31

### Added
- **Managed Whop Pixel support.** The browser SDK can initialize Whop's official
  Pixel from Datalyr container configuration. It passes the current Datalyr
  identity to Whop and sends a page-view event after initialization and on SPA
  navigation.

## [1.7.8] - 2026-07-25

### Fixed
- **`identify()` no longer re-emits an unchanged identity.** A SPA calling `identify()` in a
  route effect emitted `$identify` on every navigation. A fingerprint of
  `anonymousId | userId | sorted traits` is now persisted and an exact repeat is skipped.
  Matches iOS 2.1.11 / React Native 1.7.16. `reset()`, `optOut()` and consent withdrawal all
  clear it, so a logout→login always rebuilds the link. Plugin `identify` handlers still run
  on every call — their contract is unchanged.
- **Auto-identify emits one event instead of two.** It emitted `$auto_identify` and then
  called `identify()`, producing a second event ~1ms later with the same email. Nothing
  read `$auto_identify`, so it is gone; the detector name is preserved as an `auto_identify_source`
  trait on `$identify`.
- **A PII `user_id` is no longer written to localStorage in the clear.** Auto-identify makes
  the raw email the `user_id`, and `dl_user_id` held it unencrypted while the same address was
  carefully encrypted elsewhere. An email-shaped id is now stored encrypted under
  `dl_user_id_pii` and the plaintext key is removed (including one left by an older version).
  Opaque application ids keep the existing synchronous plaintext path unchanged. Where
  `crypto.subtle` is unavailable (http://, legacy browsers) the id stays in memory rather than
  being written in the clear — event delivery is never gated on encryption. **`user_id` on the
  wire is unchanged.**
- **A 403 no longer destroys the batch.** Every 4xx except 408 was treated as permanent and
  dropped. A 403 from ingest means "origin not allowed" — server configuration, which changes,
  so every event sent until the setting was corrected was lost. A 403 now parks events in the offline queue behind a
  5-minute backoff, like a 429. A 400/401 is still permanent and still dropped.
- **Dropped events are now visible.** A permanent drop used to be a debug-gated log line and
  nothing else. It now warns unconditionally and is counted in a new `getStats()`
  (`droppedEvents`, `lastDropStatus`, `backoffUntil`).
- **`optOut()` and consent withdrawal purge first/last-touch attribution.** `dl_first_touch` /
  `dl_last_touch` hold redacted landing URLs, referrers and click ids for up to 90 days.
  `reset()` always cleared them; the withdrawal paths did not.
- **The offline-queue lock can no longer discard a batch.** Not reachable today — the locked
  section is synchronous — but the contended branch now buffers the events instead of
  returning, so making the persistence layer async cannot silently reintroduce data loss.


### Fixed
- **Compatibility: an explicit CDN workspace can no longer inherit a stale global SDK.**
  The CDN bootstrap can now compare the requested workspace through the stable public
  `getWorkspaceId()` accessor and replace a mismatched global with a side-effect-free
  `createDatalyrInstance()`. This restores the explicit tag as the tenant authority without
  changing the npm/ESM/CommonJS singleton contract or reintroducing duplicate pageviews for
  valid same-workspace double installs.

## [1.7.7] - 2026-07-13

### Fixed
- **Shopify: the landing pageview is released once analytics consent loads.** The consent gate
  fails closed on a detected Shopify storefront, so a store whose Customer Privacy API resolves
  asynchronously lost its initial pageview entirely. It is now retained and replayed exactly
  once when consent arrives.
- **Workspace-safe CDN takeover.** A second `dl.js` include for a different workspace could
  attach to the already-booted instance. The bootstrap now verifies workspace ownership,
  retires a stale instance and purges its offline queue before creating a fresh one, and
  exposes `getWorkspaceId()`.

## [1.7.6] - 2026-07-12

### Added
- **`schema_version` envelope stamp.** Every event now carries `schema_version: 1`, so
  the ingest/contract layer can key on one canonical envelope version. The envelope's other
  guarantees (snake_case fields, canonical click-ids, clamped client timestamp, unified
  event-name charset) converged across the SDKs via the TR-* fixes.

### Fixed
- **X-2 (LEGAL/consent): the Shopify native-consent gate now works on plain-snippet / headless
  installs.** `getShopifyCustomerPrivacy()` was gated on `config.platform==='shopify'`, so a
  Shopify merchant who installs via a plain `<script>` snippet or a headless storefront (no
  `platform:'shopify'`) had `window.Shopify.customerPrivacy` present but ungated — a shopper who
  *declined* the native banner (with no `setConsent()` wired) was fully tracked, nullifying the
  consent feature for a whole install class (unfixable server-side). The gate now activates on
  RUNTIME detection of `window.Shopify.customerPrivacy` (fail-open when absent), and the
  mid-session `visitorConsentCollected` listener is likewise no longer `config.platform`-gated.
- **Consent withdrawal now stops the Stripe/CC link decorators.** The Stripe
  Payment Link + CheckoutChamp outbound-link `MutationObserver`s were torn down only in
  `destroy()`, so after a CMP withdrawal (`setConsent({marketing:false})`), an `optOut()`, or a
  Shopify decline they kept rewriting every outbound href with `client_reference_id=<visitorId>`
  and `prefilled_email=<email>` — and the server still reads the stamped `client_reference_id`, so
  attribution continued post-withdrawal. A new `disposeMarketingLinkDecorators()` is invoked on all
  three withdrawal paths (decorators re-init on the next load if consent returns).
- **Web now captures Impact's real `irclickid` param.** The click-id alias map
  only carried canonical `irclid`, but Impact appends `&irclickid=` to the landing URL — so real
  Impact affiliate clicks were dark on web end-to-end (server + RN captured them; web didn't), and
  the `irclid→impact` source map was dead for real traffic. Added `irclickid → irclid` to
  `CLICK_ID_ALIASES` (mirrors `ScCid → sclid`). Corrects an earlier "no-op for web" call. **Requires
  a dl.js R2 rebuild to reach the CDN bundle.**
- **The eager attribution capture now respects consent.** `getAttributionData()`
  ran as the first statement of `initializeAsync` with no `shouldTrack()` gate, so a returning
  GPC / DNT / opted-out visitor landing on a `?fbclid=` URL had `_fbp`/`_fbc` synthesized and
  first/last-touch persisted at page load — undoing the id-less-at-init privacy invariant. The eager
  call is now gated on `shouldTrack()`; The early-capture benefit is preserved for consenting /
  default visitors (and a tracked-but-marketing-declined visitor already has the click-ids / marketing
  cookies stripped on a marketing decline).
- **BATCH-2(e): `code` URL redaction is now OAuth-context-aware — coupon/referral codes survive.**
  `code` was in the always-redact URL denylist, so `redactUrl` replaced EVERY `code=` value with
  `__redacted__` — protecting OAuth authorization codes but silently destroying coupon / referral /
  product codes (`?code=SUMMER20`), a real attribution signal for the DTC/Shopify ICP. An OAuth
  authorization code always co-occurs with a flow marker in the same query/fragment (`state`,
  `client_id`, `redirect_uri`, `response_type`, `grant_type`, `code_challenge`, `session_state`,
  `scope`, `iss`, or any bearer token), while a marketing code never does. `code` is now redacted
  ONLY when such a marker is present in the SAME `k=v` string (evaluated per-string, so a query
  coupon survives even if the fragment carries an OAuth code); every other denylisted param
  (`token`/`access_token`/`email`/…) is still redacted unconditionally. +6 tests.
- **two coexisting script tags no longer double-init (duplicate pageviews).** The IIFE
  unconditionally overwrote `window.datalyr` with a fresh instance, so a Shopify App Embed + a
  manual snippet (or a double-included bundle) created two instances — each patching
  `history.pushState` and firing its own pageviews (distinct event_ids → no server dedup). The
  singleton now REUSES an existing `window.datalyr` instead of constructing a second one; the
  shared instance's `initialized` guard makes the second tag's bootstrap `init()` a no-op. (The
  CDN bootstrap also gains a `window.__datalyr_booted` sentinel — in the dl.js build artifact.)
- **landing attribution is captured eagerly, before the container fetch.** The first
  attribution read sat inside the initial `page()` — *after* `await container.init()` (a ~3s
  budget) — so a router / consent tool that strips `fbclid` via `history.replaceState` within
  that window, or a fast bounce, lost the click id entirely. `initializeAsync` now calls
  `getAttributionData()` at the very top (before any await), warming the query-param cache and
  persisting first/last touch immediately.
- **`gbraid`/`wbraid`/`rdt_cid`/`obclid`/`irclid`/`ko_click_id` now map to their real
  source** (google/google/reddit/outbrain/impact/klaviyo) in `determineSource` instead of the
  generic `paid` fallback.
- **terminal unload no longer beacons the already-persisted offline backlog (duplicate
  purchases).** `forceFlush(terminal)` beaconed `live + offlineQueue` and persisted the same
  set; the backlog then re-drained on the next page load, so a purchase parked during an outage
  was delivered at tab-close AND re-drained later — and when those land >6h apart, ingest's
  dedup window has expired → a duplicate purchase row + double conversion. It now beacons ONLY
  the live queue (created this session; its beacon + next-load drain both land <6h, so dedup
  absorbs them) while still persisting the whole backlog for the next-load drain to deliver
  exactly once. Persist-first behaviour is unchanged.
- **marketing-declined visitors no longer have Meta/Google ad signals captured,
  cookie-written, or shipped.** `consentAllowsMarketing()` gated only container init / cart
  attrs / auto-identify — never the event path — so a granular "analytics yes, marketing no"
  shopper still had `fbclid`/`gclid`/`_fbp`/`_fbc` on every event and `captureAdCookies()`
  actively **synthesized and wrote** `_fbp`/`_fbc` cookies, which the server then forwarded to
  Meta/Google CAPI. `AttributionManager` now takes a live `marketingAllowed` predicate: when
  it's false it (a) skips `_fbp`/`_fbc`/gclid-time synthesis (no cookie writes) and (b) strips
  click-IDs + ad cookies from `getAttributionData()`'s payload, keeping analytics-scoped
  `utm_*` / source / medium / campaign / first-last-touch / `_ga` / `_gid`. The predicate is
  re-evaluated per event, so a later grant restores capture with no reload. Default (no consent
  signal) is unchanged — signals are stripped only on an explicit decline.
- **Shopify Customer Privacy consent is enforced during its async load + at drain time.**
  `customerPrivacy` loads asynchronously, so the pre-load window failed open (events sent) and
  the offline drain ran on a fail-open latched flag — a returning *declined* visitor fires no
  `visitorConsentCollected` event, so their persisted backlog drained before the decline was
  known. The SDK now (a) calls `Shopify.loadFeatures([{name:'consent-tracking-api'}])` at init
  and re-evaluates consent in the callback (gate + purge as soon as the API answers), (b)
  re-checks consent *inside* the offline-drain loop via a live predicate (declined → purge the
  backlog instead of sending), and (c) persists the in-memory anon id on a mid-session grant
  (opt-in / consent) so that session's events don't land under a visitor_id that vanishes on
  the next page load.
- **`setConsent({analytics:false})` now fully tears down auto-identify + purges PII.**
  On analytics withdrawal `setConsent` gated the queue and container but — unlike `optOut()`
  — left `autoIdentify` alive: its form/fetch interceptors and `/account.json` polling kept
  running, and `triggerIdentify` persisted the captured email to storage **after** withdrawal
  (PII newly written at rest → a GDPR/consent-audit failure on non-Shopify CMP installs). It
  now mirrors `optOut()`: destroys `autoIdentify` and purges `dl_user_traits` /
  `dl_auto_identified_email` / `dl_journey` (auto-identify resumes on the next load if consent
  is re-granted).
- **URL fragment tokens are now redacted.** `redactUrl` only rewrote the query
  string and returned early when there was no `?`, reattaching the fragment verbatim — so
  OAuth-implicit / Supabase magic-link sessions (`/welcome#access_token=eyJ…`), which carry
  the JWT in the **fragment** with no query string at all, shipped the full token in `url` /
  pageview `url` / `landingPage` (persisted in `dl_first_touch` for 90 days and attached to
  every event, onward to ad platforms). It now applies the same secret/PII denylist to a
  `k=v&` fragment — both the implicit-flow shape (`#access_token=…&refresh_token=…`) and a
  SPA hash-route with its own query (`#/reset?access_token=…`). Non-k=v fragments
  (`#section`, `#/route`) are left byte-identical.

## [1.7.4] - 2026-06-11

### Added — Stripe Payment Link auto-decoration (default ON)
- **`<a href>` links to `buy.stripe.com`** (exact-host match via the URL API — never
  substring, never `checkout.stripe.com`) are automatically stamped with
  `client_reference_id=<visitor_id>` (only if absent; merchant-set wins; visitor id must
  pass Stripe's `/^[A-Za-z0-9_-]{1,200}$/` format or we skip silently) and, for identified
  users in standard privacy mode, `prefilled_email` (only if both `prefilled_email` and
  `locked_prefilled_email` are absent). A decorated link's `checkout.session.completed`
  webhook is deterministically attributed with zero merchant/server work.
- **`<stripe-pricing-table>` / `<stripe-buy-button>` embeds** get the
  `client-reference-id` attribute when absent.
- New config: `stripePaymentLinks?: boolean` (default ON; set `false` to opt out) and
  `stripeLinkDomains?: string[]` (extra exact hostnames for merchant custom payment-link
  domains). Script-tag installs: `data-stripe-payment-links="false"`,
  `data-stripe-link-domains="pay.example.com"`.
- Mirrors the CheckoutChamp outbound-link sync: stamp on init, debounced (150ms)
  MutationObserver for SPA-rendered links, capture-phase click re-stamp + queue flush,
  disposer wired into `destroy()`/`pagehide`. Gated on `shouldTrack()` — opted-out /
  DNT / GPC visitors never get an id stamped into outbound links.

## [1.7.3] - 2026-06-10

### Fixed — attribution (HIGH)
- **UTM attribution restored.** `captureAttribution()` stripped the `utm_`
  prefix, so events carried `source`/`campaign` while the server reads
  `utm_source`/`utm_campaign`, so UTMs were missing from web attribution. We now emit BOTH the canonical `utm_*` keys (what the server reads) and the
  stripped aliases (dashboards / `determineSource`). (`src/attribution.ts`)
- **Stale `_fbc` for repeat ad clicks.** A new `fbclid` over an existing 90-day
  `_fbc` never refreshed it, so Meta received the old campaign's click id / creation time.
  We now detect a new click (compare the URL `fbclid` to the one embedded in `_fbc`) and
  regenerate `_fbc` with the new id + current time. (`src/attribution.ts`)

### Fixed — delivery / reliability (HIGH)
- **Tab-switch no longer destroys the offline backlog.** `forceFlush` on every
  `visibilitychange` beacon-drained the persisted offline queue and erased it on
  beacon-enqueue (not delivery), losing the backlog during an outage. Now: tab switches
  use response-checked fetch drains; only terminal unload beacons, and it never erases the
  persisted copy on a mere `sendBeacon`=true (next-load drain clears it, dedup-safe). It
  also honors the 429 backoff window. (`src/queue.ts`, `src/index.ts`)
- **Critical events survive an unload mid-retry.** Purchase/signup/lead events
  lived only in the in-memory retry closure during backoff. They're now persisted to the
  offline queue before the first send and removed on confirmed delivery. (`src/queue.ts`)

### Fixed — identity (HIGH)
- **`user_id` no longer corrupted on reload.** Identifiers are read via a new
  `storage.getString()` that skips `JSON.parse`, so numeric ids don't change type and
  16+-digit snowflake ids aren't precision-truncated. (`src/storage.ts`, `src/identity.ts`)

### Fixed — MEDIUM
- ccTLD same-site referrer classification now uses a real eTLD+1 helper.
- Internal-nav attribution fallback uses the fresher last-touch, not stale first-touch.
- Auto-identify form capture skips gift/recipient/refer-a-friend email fields.
- `_dl_vid` cross-domain bridge param is validated (`anon_<uuid>`), stripped from the URL,
  and never overwrites an existing visitor id — closing an identity-takeover footgun.
- `setConsent()` is safe before `init()`.
- `/container-scripts` fetch is time-boxed (3s) so it can't block the initial pageview.
- `identify()` no longer rotates the session id mid-session.
- Oversized batches drop `keepalive` so the 64KB cap can't permanently wedge the queue.
- Permanent 4xx batches are dropped instead of head-of-line-blocking the offline queue forever.
- `CookieStorage.get()` handles duplicate cookie names (returns the first).
- `sanitizeEventData` key/value redaction anchored — stops dropping `author`/`session_*` and
  redacting `referrer_host`/semver/hex order ids/`$alias` user ids.

### Fixed — LOW
- CC purchase-pixel guard set only after the Meta pixel is confirmed live.
- `sdk_version` synced to package.json + a build-time guard (`build:check`) enforces it.
- Cross-domain CC bridge forwards both `gclid` and `fbclid` when present.
- Caller-passed event properties take precedence over auto-captured attribution/context.
- `reset()` clears first/last-touch attribution (cross-user contamination).
- Visitor id is not persisted at init for opted-out / GPC / DNT visitors.
- Auto-identify form `MutationObserver` is disconnected on `destroy()`/opt-out.

### Build
- `scripts/check-bundle.js` (`npm run build:check`) fails the build unless the output
  bundles contain the `data-workspace-id` bootstrap + a current feature literal and the
  `sdk_version` matches package.json.

## [1.7.1] - 2026-06-02

### Fixed (reliability — silent data loss)
- **Persisted offline queue is now drained on page load and on every periodic
  flush**, not only on a `window 'online'` transition. A visitor returning
  already-online never fired that event, so events that failed in a prior session
  (including revenue conversions) sat in `localStorage` until they aged out and were
  sliced away. They now retry as soon as the SDK initializes / on the next flush
  tick. (`src/queue.ts`)
- **Failed critical events (purchase/signup/lead) now have a retry path while
  online.** A transient 5xx parked them in the offline queue, which — per the bug
  above — only drained on an `online` transition that may never come. The periodic
  offline drain gives them a guaranteed retry. (`src/queue.ts`)
- **`forceFlush()` (page unload) no longer loses or double-sends events.** It now
  (a) includes the offline queue, not just the live queue; (b) chunks the payload
  under `sendBeacon`'s ~64KB cap (true byte length) instead of silently failing on
  large batches; (c) persists any refused chunk to storage so it survives to the next
  page load; (d) **excludes the batch already in-flight in `_flush`** (its keepalive
  fetch already carries it, so re-beaconing would double-send); and (e) **detaches
  what it sends synchronously**, so the multiple unload events the handler is wired to
  (`visibilitychange`/`pagehide`/`beforeunload`) can't re-beacon the same events.
  (`src/queue.ts`)
- **Transient send failures no longer double-send.** On a failed flush the events
  are moved to the offline queue *and removed from the live queue* (single owner),
  instead of living in both and relying on server-side dedup. (`src/queue.ts`)
- **Regression tests** for the queue's data-loss / double-send paths
  (`src/queue.test.ts`) — the file previously had zero coverage.

### Fixed (attribution correctness)
- **Last-touch attribution is no longer overwritten with `direct`/`none` on internal
  navigations** — including same-site full-page navigation on classic multi-page stores.
  `determineSource()`/`determineMedium()` floor to `direct`/`none`, which made the "has
  attribution" check always true — so the persistent-attribution fallback was dead code
  and `storeLastTouch` overwrote a real paid last-touch on the next pageview. Now first/last
  touch are only (re)written when the pageview carries a real signal (click ID, UTM/campaign,
  or a referrer-derived source), and a **same-root-domain referrer is treated as `direct`**
  (not `referral`) so internal page-to-page navigation can't clobber the real source.
  (`src/attribution.ts`)
- **Multiple click IDs on one URL are all captured.** A URL carrying both `fbclid` and
  `gclid` (redirect chains / forwarded links) previously kept only the first; each
  present click ID is now also emitted as its own named field. (`src/attribution.ts`)
- **Synthetic `_fbp` uses a Meta-conformant decimal segment** (`fb.1.<ms>.<int>`) instead
  of a base36 string Meta ignores — improves EMQ on the CAPI-only path. (`src/attribution.ts`)
- **`sdk_version` now reports `1.7.1`** instead of the stale hardcoded `1.6.5`, so ingested
  data reflects which clients have these fixes. (`src/index.ts`)

### Fixed (consent / privacy)
- **`optOut()` now actually stops tracking and clears PII.** Previously it set a flag and
  cleared only the in-memory live queue — events persisted *before* opt-out still drained
  on the next periodic/on-load tick (the queue had no consent gate), and stored PII was
  left at rest. Now opt-out disables the queue (no send, **and no re-persist** — the
  failure-path `moveToOfflineQueue`/`saveOfflineQueue` are gated too), purges the live +
  offline queues, tears down auto-identify, stops forwarding to third-party pixels, and
  removes `dl_user_traits` / `dl_auto_identified_email` / `dl_journey`. (Already-injected
  pixel globals like `fbq`/`gtag` persist in the page until reload — we stop feeding them
  but cannot fully unload a third-party script mid-session.) (`src/index.ts`, `src/queue.ts`)
- **`setConsent()` is now enforced, not just stored.** Gated by the full policy (analytics
  consent + opt-out + DNT/GPC): `analytics: false` disables first-party sending **and
  purges buffered events** (so they can't drain if consent is later re-granted);
  `marketing: false` / `sale: false` (CCPA "do not sell") stops forwarding to the
  third-party pixels and prevents them initializing on the next page load. Previously
  `dl_consent` was written and never read. (`src/index.ts`)
- **`syncOutboundLinkParams` (CC bridge) is gated on consent** — an opted-out / DNT / GPC
  visitor's id + click-ids are no longer stamped on outbound links. (`src/index.ts`)
- **`group()` / `alias()` honor consent** before mutating persisted identity, and `alias('')`
  is rejected. (`src/index.ts`)
- **`reset()` clears the auto-identified email, super-properties, and the journey** — fixes
  cross-user contamination on shared devices (the next user was never re-captured, and the
  prior user's email / super-props / touchpoints leaked into their events). (`src/index.ts`)

### Added (multi-touch journey)
- **Customer-journey touchpoints are now recorded** (one per session) so `touchpoint_count`
  and `days_since_first_touch` are real signals. `addTouchpoint()` previously had no
  callers, so the journey was always empty. (`src/index.ts`, `src/attribution.ts`)

### Fixed (pixel + lifecycle)
- **TikTok standard conversions are no longer mis-categorized.** The TikTok event map was
  keyed on Meta-style names (`'Purchase'`) but looked up with the raw event (`'purchase'`),
  so every standard event fell through and fired as a literal custom event. Now keyed on
  the raw lowercased name (with a workspace rule map first), with the full TikTok vocabulary
  (`purchase`→`CompletePayment`, etc.). (`src/container.ts`)
- **`session_id` is consistent again.** It changes on `identify()` (session rotation) and on
  timeout, but the identity manager only synced it at init — so the top-level `session_id`
  (from identity) disagreed with `event_data.session_id` (from session metrics). Now synced
  per event. (`src/index.ts`)
- **`destroy()` no longer leaks or wedges re-init.** It now removes the unload/visibility
  listeners and tears down the CC outbound-link observer, and resets the init promise +
  container/auto-identify so a `destroy()`+`init()` cycle comes back fully initialized.
  (`src/index.ts`)
- **SPA `pageview` no longer double-fires** on routers that `replaceState` on mount —
  consecutive same-URL navigations are deduped. (`src/index.ts`)
- **`trackAppDownloadClick()` awaits the flush** before navigating away, so the click event
  isn't lost on browsers without `sendBeacon`. (`src/index.ts`)
- **`setAttribution()` actually affects events now** (routes through the AttributionManager's
  last/first touch instead of a dead session key it only wrote and never read). (`src/index.ts`)

### Fixed (reliability — config / rate-limit / non-HTTPS)
- **Config is validated, not coerced.** Numeric options (`batchSize`/`flushInterval`/
  `maxRetries`/`retryDelay`/`maxOfflineQueueSize`) are clamped to sane ranges instead of
  `config.X || default` — which both silently turned a legitimate `0` into the default AND
  let a **negative `batchSize`** through, where `splice(0,-1)` looped forever and **froze
  the host tab**. (`src/queue.ts`)
- **429 no longer causes a retry-storm.** A `429` now honors `Retry-After` as a single
  backoff window — the batch parks in the offline queue and flush/drain are gated until the
  window passes. Previously a 429 *both* scheduled a flush *and* fell into exponential-
  backoff retry, firing ~6 requests inside the window the server asked us to wait,
  amplifying an ingest overload. (`src/queue.ts`)
- **Non-secure (`http://`) pages still track.** Encryption init is isolated so a missing
  `crypto.subtle` (http:// or old browser) no longer aborts the rest of init — SPA tracking,
  container/pixels, and the initial pageview still run; only PII-at-rest encryption is
  skipped. (`src/index.ts`)

### Fixed (privacy)
- **Third-party pixels are no longer loaded for opted-out / DNT / GPC / strict
  visitors.** Container initialization (which injects Meta/Google/TikTok loaders and
  calls `fbq('init', …, advancedMatching)` with the visitor's hashed email) is now
  gated on `shouldTrack()` and an explicit `privacyMode: 'strict'`, matching the
  existing auto-identify gate. (`src/index.ts`)
- **Auto-identified email is stored encrypted (AES-GCM) instead of plaintext
  `localStorage`**, consistent with `dl_user_traits`. A value written by a pre-1.7.1
  build is plaintext; it is detected (raw read — ciphertext is base64, so an `@` means
  it was never encrypted) and **re-encrypted in place on next init**, so the installed
  base is migrated, not just new visitors. (`src/auto-identify.ts`)

## [1.7.0] - 2026-06-01

### Added
- **Auto Identity Bridge — remote SDK config.** The `/container-scripts` response
  now carries a `config` envelope (the workspace's dashboard settings), so the
  following can be controlled from Settings → Identity & Attribution with **no
  snippet changes**: `autoIdentify`, `autoIdentifyForms`, `autoIdentifyAPI`,
  `autoIdentifyShopify`, `shopifyCartAttributes`, `checkoutChampDomains`,
  `respectGlobalPrivacyControl`, `respectDoNotTrack`, `privacyMode`.
  - Merge precedence per key: **built-in defaults ← remote (dashboard) ← explicit `init()`**.
    Explicit code always wins; the dashboard overrides built-in defaults for any
    key the caller didn't set explicitly (`applyRemoteConfig` in `src/config.ts`).
- **Shopify cart attribution** (`shopifyCartAttributes`) — stamps the visitor ID
  and Meta click IDs (`_fbc`/`_fbp`/`_fbclid`) into the Shopify cart so server-side
  order webhooks attribute guest checkouts to the ad, with no browser pixel.

### Changed
- `autoIdentifyAPI` (capture email from API responses) now defaults **off**; opt in
  explicitly or via the dashboard.
- Strict `privacyMode` forces `autoIdentify` off regardless of other settings.

### Notes
- `platform` is intentionally NOT remote-configurable — it's an install-time
  snippet attribute (`data-platform`), because CheckoutChamp behaviors run before
  the remote config arrives.
- A missing or older server answer (no `config` envelope) is a no-op: built-in defaults stand.

## [1.2.1] - 2025-01

### Changed
- Complete README rewrite to match iOS/React Native SDK documentation style
- Fixed script tag URL from container.js to dl.js

## [1.2.0] - 2025-01

### Changed
- Updated SDK version identifier
- Cleaned up README documentation

### Fixed
- Security and correctness:
  - Attribution type checking now correctly validates source/medium/clickId/campaign
  - Session timeout defaults to 60 minutes (matching documentation)
  - All public methods properly check initialization state
  - Encryption initialization race condition prevented with initializationPromise
  - Session fixation prevented with rotateSessionId() on identify
  - Concurrent flush race conditions prevented with mutex locks

## [1.1.1] - 2025-01

### Added
- Session fixation protection (session ID rotation on identify)
- Concurrent flush mutex locks
- Encryption initialization promise pattern
- Auto-identify manager for forms and API responses

### Changed
- Increased attribution window from 30 to 90 days (for B2B sales cycles)
- Increased session timeout from 30 to 60 minutes (for OAuth flows)

### Fixed
- Query params cache now cleared on SPA navigation
- Offline queue retry with exponential backoff
- Critical events properly bypass batching
- PII encryption with AES-GCM

## [1.1.0] - 2025-01

### Added
- Container script manager for third-party pixels
- Plugin system for extensibility
- Privacy modes (standard/strict)
- Global Privacy Control (GPC) support
- Cross-subdomain tracking with auto cookie domain
- SPA route tracking with history API interception
- Performance metrics collection
- First/last touch attribution with 90-day window
- Customer journey tracking (up to 30 touchpoints)

### Changed
- Improved batching with critical/high-priority event detection
- Enhanced offline queue with persistence

## [1.0.0] - 2024-12

### Added
- Initial release
- Event tracking (track, page, screen, identify, group, alias)
- Automatic attribution capture (UTM, click IDs, referrer)
- Session management with configurable timeout
- Offline event queue with retry
- User consent management (optOut, optIn, setConsent)
- TypeScript support with full type definitions
- GDPR/CCPA compliance features
