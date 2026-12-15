/**
 * Browser send log (remote config key `browser_send_log`).
 *
 * In-memory counts for this page, per destination key:
 *   sent          events handed to the destination (`datalyr` = events queued for DATALYR)
 *   held_consent  events held because the destination's consent rule was not met (consent_tools)
 *   filtered      events not sent by a rule: bot drop (`datalyr`), or dropped from the consent hold (cap / age)
 * plus, with meta_pixel_watch, the Meta pixel calls other tools made, per event name.
 *
 * At most once per page, on pagehide or the page going hidden, the counts are
 * attached as a top-level `send_log` object to the next batch request body
 * (never as an event: nothing is stored or billed as an event). Counts only:
 * no URLs, ids or personal data.
 *
 * Schema (v 1), keys with no counts left out:
 *   { "v": 1,
 *     "destinations": { "<key>": { "sent": n, "held_consent": n, "filtered": n } },
 *     "meta_other": { "<Meta event name>": n } }
 */
export type SendLogKind = 'sent' | 'held_consent' | 'filtered';
export interface SendLogBody {
  v: 1;
  destinations: Record<string, Partial<Record<SendLogKind, number>>>;
  meta_other?: Record<string, number>;
}

const MAX_DESTINATIONS = 40;
const KEY = /^[a-z0-9_]{1,32}$/;

export class SendLog {
  private counts: Record<string, Partial<Record<SendLogKind, number>>> = {};
  private armed = false;
  private taken = false;

  constructor(private readonly metaOther: () => Record<string, number> = () => ({})) {}

  count(destination: string, kind: SendLogKind, n = 1): void {
    if (this.taken || !KEY.test(destination) || !(n > 0)) return;
    const row = this.counts[destination] || (Object.keys(this.counts).length < MAX_DESTINATIONS ? (this.counts[destination] = {}) : null);
    if (!row) return;
    row[kind] = (row[kind] || 0) + Math.floor(n);
  }

  /** pagehide / hidden: the next batch built carries the log (once per page). */
  arm(): void {
    if (!this.taken) this.armed = true;
  }

  /** Called while a batch body is built: the log once, after arm(); otherwise undefined. */
  take(): SendLogBody | undefined {
    if (!this.armed || this.taken) return undefined;
    const body: SendLogBody = { v: 1, destinations: {} };
    for (const [key, row] of Object.entries(this.counts)) {
      const clean: Partial<Record<SendLogKind, number>> = {};
      for (const kind of ['sent', 'held_consent', 'filtered'] as const) if (row[kind]) clean[kind] = row[kind];
      if (Object.keys(clean).length) body.destinations[key] = clean;
    }
    let other: Record<string, number> = {};
    try { other = this.metaOther() || {}; } catch { other = {}; }
    if (Object.keys(other).length) body.meta_other = { ...other };
    if (!Object.keys(body.destinations).length && !body.meta_other) return undefined;
    this.taken = true;
    this.armed = false;
    return body;
  }

  /** For tests and debugging. */
  snapshot(): Record<string, Partial<Record<SendLogKind, number>>> {
    return JSON.parse(JSON.stringify(this.counts));
  }
}
