<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/banner-dark.png">
  <img alt="DATALYR Web SDK" src=".github/assets/banner-light.png">
</picture>

<p align="center">
  <a href="https://www.npmjs.com/package/@datalyr/web"><img alt="npm" src="https://img.shields.io/npm/v/@datalyr/web?color=EA580C&label=npm"></a>
  <a href="https://github.com/datalyr/web/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/datalyr/web/actions/workflows/ci.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-111111"></a>
  <a href="https://docs.datalyr.com/sdk-reference/web"><img alt="Docs" src="https://img.shields.io/badge/docs-docs.datalyr.com-666666"></a>
</p>

# DATALYR Web SDK

Track your website with DATALYR and see which channel, campaign and ad drove every conversion.

- **Attribution.** Click IDs, UTMs and ad cookies are captured on landing and kept with the visitor.
- **One customer, every visit.** Anonymous visits join the signed-in user when you call `identify()`.
- **Better ad signal.** Conversions reach your ad platforms with the data they need to optimize.
- **Privacy built in.** Consent, Global Privacy Control and opt-out are respected.

## Install

Use **one** of these two options, not both.

**Script tag** (no build step):

```html
<script defer src="https://track.datalyr.com/dl.js"
        data-workspace-id="YOUR_WORKSPACE_ID"></script>
```

**npm:**

```bash
npm install @datalyr/web
```

Find your workspace ID in DATALYR under **Settings → Tracking → Install**.

## Quick start

```javascript
import datalyr from '@datalyr/web';

datalyr.init({ workspaceId: 'YOUR_WORKSPACE_ID' });

// Page views are tracked for you, including SPA route changes.

// Track an action
datalyr.track('signup_started', { plan: 'pro' });

// Tie the visitor to your user after sign-in
datalyr.identify('user_123', { email: 'user@example.com' });

// Record a conversion with its value
datalyr.track('purchase', { value: 49.0, currency: 'USD' });

// On logout only
datalyr.reset();
```

With the script tag, the SDK calls `init()` for you. The same methods are on `window.datalyr`.

### Calls before the script loads

The script tag loads with `defer`, so code that runs earlier finds no `window.datalyr` and its calls are lost. To keep them, paste this stub above the script tag (needs version 1.11.0 or later):

```html
<script>
!function(w){if(w.datalyr)return;var d=w.datalyr={__dl_stub:1,q:[]};["init","track","page","identify","alias","group","screen","setConsent","optOut","optIn","reset","setSuperProperties","unsetSuperProperty","trackAppDownloadClick","experiment","flush"].forEach(function(n){d[n]=function(){if(!(d.q.length>=100))d.q.push([n].concat([].slice.call(arguments)))}})}(window);
</script>
```

When the SDK starts it takes the queued calls and makes them after `init()`: consent calls (`setConsent`, `optOut`, `optIn`) first, then every other call in the order it was made (`identify` and `reset` are not moved ahead). At most 100 calls are kept. Only the methods listed in the stub are queued; getters such as `getVisitorId()` are not available until the script has loaded. Without the script tag's `data-workspace-id`, the first queued `init()` is used.

### Consent banners

When `consent_tools` is turned on for your workspace, the SDK reads the visitor's choice from OneTrust, Cookiebot, Usercentrics, CookieYes, Didomi or Google consent mode, and follows it like a `setConsent()` call.

- **Who decides.** Per purpose: your own `setConsent()` call first, then Shopify's Customer Privacy, then the banner. With none of these, tracking is allowed. The banner's answer is kept in memory only.
- **The banner has not reported anything yet** (still loading, or a tool that reports nothing before a choice). Ad pixels and custom scripts wait. Events are sent.
- **The banner says no, but the visitor has not chosen yet.** Events (at most 100 calls), ad pixels and custom scripts wait in memory, and nothing already stored is erased. A Google consent mode `default` of `denied` counts as this. So does an `update` to `denied` that was already there when the script started, unless a grant came before it.
- **Accepted.** The waiting calls are sent once, in order, with their original time and page.
- **Refused**, now or on an earlier visit. Without analytics consent no events are sent, the waiting calls are dropped and what was stored is erased. Without marketing consent no ad pixel or custom script loads.
- **Page left without an answer.** The waiting calls are dropped.

Events for an ad pixel wait at most 30 minutes, 25 per destination; the rest are dropped. The pixel itself stays off until the visitor accepts.

Two limits: Google consent mode settings for a region only (`region: [...]`) are ignored, because the SDK does not know the visitor's country. OneTrust sites that use only numeric or custom group ids (none like `C0001` or `C0002`) are read as if there were no OneTrust banner: call `setConsent()` from your OneTrust callback there.

The switch is remembered in the browser for 7 days, in case a later config answer carries no switches at all. An answer with other switches but not this one turns it off.

### The record of a refusal

When `opt_out_record` is turned on for your workspace, a visitor who was tracked before and then says no leaves one last record, `$consent_declined`. It holds the visitor's anonymous id, what was refused, how, and the time: no page, session or user, and it is sent without cookies. A "no" is one of:

- `datalyr.optOut()` (`opt_out`)
- `setConsent()` with `analytics: false` (`set_consent`)
- a refusal in Shopify's banner (`shopify`), or in a consent banner when `consent_tools` is on (the banner's name)
- Global Privacy Control, unless your workspace does not honor it (`gpc`)

It is sent once, and again only for a wider refusal or one that follows a new yes. A `setConsent()` refusal is sent after 3 seconds, and only if it still stands, because some sites say no on every page until their banner has loaded. Nothing is sent for a visitor who said no before any event was sent, for a question that has not been answered yet, or when the visitor refused analytics but allowed marketing. A send that fails is tried again on later pages, at most 3 times in 7 days.

### A/B tests

When `experiment_tracking` is turned on for your workspace, the SDK records which version of a page each visitor saw first, whatever tool runs the test. Name the experiment and the version in one of three ways:

- on the link: `https://example.com/offer?dl_exp=hero.b`
- in the page: `<meta name="datalyr-experiment" content="hero.b">`
- in code: `datalyr.experiment('hero', 'b')`

The experiment has up to 64 and the version up to 32 letters, digits, `-` and `_`; upper and lower case are the same. Each visitor counts once per experiment, with the first version seen. The record is kept in `localStorage` (`dl_dl_experiments`) and follows consent like any event. Off in strict privacy mode.

### Page signals

When `page_signals` is turned on for your workspace, the SDK sends one small summary for each page a visitor opens, or moves to on a single-page site, when they leave or hide it. It carries the page's path, the visitor and session ids, and: loading speed (LCP, INP, CLS, first content), visible time, deepest scroll, and the number of rage clicks, dead clicks and script errors. It is not an event. A change of only the query or the `#` part is not a new page. With `trackSPA: false`, only the pages you report with `datalyr.page()` are measured, and the page that was opened unless `trackPageViews` is `false`. A page that scrolls inside a box counts as fully seen. It follows the same consent as page views, and nothing a visitor types or reads is in it. A figure the browser cannot measure is left empty. A site with a Content Security Policy has to allow `https://replay.datalyr.com` in `connect-src`.

## Check it works

1. Open your site in a private window.
2. In DATALYR, open **Events**.
3. Confirm that a `pageview` with your URL arrives within 30 seconds.

If no event arrives, add `debug: true` to `init()`. Then read the browser console.

## Set up with an AI agent

Your AI agent can install the SDK for you. Connect the agent to the DATALYR MCP server at `https://mcp.datalyr.com/mcp`. Then ask it to install tracking. See [DATALYR MCP](https://docs.datalyr.com/datalyr-mcp).

## Documentation

- [Web SDK reference](https://docs.datalyr.com/sdk-reference/web): every method, option and event
- [Changelog](CHANGELOG.md)
- Other SDKs: [React Native](https://github.com/datalyr/react-native) · [iOS (Swift)](https://github.com/datalyr/swift) · [Node](https://github.com/datalyr/api)

## Support

- Bugs and feature requests: [open an issue](https://github.com/datalyr/web/issues/new/choose)
- Security reports: see [SECURITY.md](SECURITY.md)
- Other questions: [datalyr.com](https://datalyr.com)

## License

MIT. See [LICENSE](LICENSE).
