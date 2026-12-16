/**
 * Browser bot check (remote config key `browser_bot_drop`).
 *
 * Deliberately short and conservative: an automated browser that says so
 * (`navigator.webdriver`), headless Chrome, PhantomJS and a few well-known
 * crawlers that run scripts. Ordinary browsers and in-app browsers (Facebook,
 * Instagram, TikTok, ...) never match. Nothing here throws.
 */
export const KNOWN_BOT_UA = /HeadlessChrome|PhantomJS|Googlebot|bingbot|YandexBot|Baiduspider|DuckDuckBot|AhrefsBot|SemrushBot|GPTBot|ClaudeBot|CCBot|Bytespider|facebookexternalhit|Chrome-Lighthouse/i;

export function isAutomatedBrowser(nav: Navigator | undefined = typeof navigator !== 'undefined' ? navigator : undefined): boolean {
  try {
    if (!nav) return false;
    if ((nav as any).webdriver === true) return true;
    const ua = typeof nav.userAgent === 'string' ? nav.userAgent : '';
    return KNOWN_BOT_UA.test(ua);
  } catch {
    return false;
  }
}
