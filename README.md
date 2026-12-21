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

Use **one** of these two options. If you load both, one visitor gets two `visitor_id` values.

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
!function(w){if(w.datalyr)return;var d=w.datalyr={__dl_stub:1,q:[]};["init","track","page","identify","alias","group","screen","setConsent","optOut","optIn","reset","setSuperProperties","unsetSuperProperty","trackAppDownloadClick","flush"].forEach(function(n){d[n]=function(){if(!(d.q.length>=100))d.q.push([n].concat([].slice.call(arguments)))}})}(window);
</script>
```

When the SDK starts it takes the queued calls and makes them after `init()`: consent calls (`setConsent`, `optOut`, `optIn`) first, then every other call in the order it was made (`identify` and `reset` are not moved ahead). At most 100 calls are kept. Only the methods listed in the stub are queued; getters such as `getVisitorId()` are not available until the script has loaded. Without the script tag's `data-workspace-id`, the first queued `init()` is used.

### Consent banners

When `consent_tools` is turned on for your workspace, the SDK reads the visitor's choice from OneTrust, Cookiebot, Usercentrics, CookieYes, Didomi or Google consent mode on the page and follows it like a `setConsent()` call: no analytics consent, no events; no marketing consent, no ad pixels. Order, per purpose: your own `setConsent()` call first, then Shopify's Customer Privacy, then the banner; with none of these, tracking is allowed. The banner's answer is kept in memory only. An ad pixel that is not allowed yet is not loaded and its events wait (up to 25 per destination, 30 minutes) until the visitor accepts. If a supported banner is on the page but has not answered yet, ad pixels and custom scripts wait until it answers (after 30 minutes the waiting events are dropped, the pixels stay off). A banner that says no before the visitor has chosen, or a Google consent mode `default` of `denied`, means the visitor has not answered yet: events (at most 100 calls) and ad pixels wait in memory and nothing already stored is erased. When the visitor accepts, the waiting calls are sent once, in order, with their original time and page; on a refusal, or when the page is left, they are dropped. A refusal (now or saved from an earlier visit) erases what was stored. If this visitor was already tracked (on an earlier page, or events were sent from this one) and the banner refuses marketing too, one last `$consent_declined` event records the refusal, so later purchases can follow it: it holds only the consent answer, the banner's name and the anonymous visitor id, and is sent without cookies or the page address. Nothing is sent about a new visitor who refuses before any event was sent, and a failed send is tried again on later pages, at most 3 times in all. A Google `update` to `denied` is a refusal when it arrives on the page or follows a grant; one that was already there when the script started only stops sending. The switch is remembered in the browser for 7 days, in case a later config answer carries no switches at all; an answer with other switches but not this one turns it off. Google consent mode settings for a region only (`region: [...]`) are ignored, since the SDK does not know the visitor's country. OneTrust sites that use only legacy numeric or custom group ids (no `C0002` / `C0004`) are read as no answer; call `setConsent()` from your OneTrust callback instead.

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
