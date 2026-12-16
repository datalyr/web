/**
 * Google Ads Website conversion with the server's dedup id (V1.1 P18, scope row W6).
 *
 * Ingest adds `pixels.google.conversions` to the Container config only while
 * the DATALYR flag google_browser_conversion_id is on for the workspace and a
 * website Google rule carries a browser conversion target. For a tracked event
 * whose name is listed there, the Container also fires
 *   gtag('event', 'conversion', { send_to, transaction_id, value?, currency? })
 * where transaction_id is the Data Manager `transactionId` the server sends
 * for the same event (datalyr/datalyr postback/core/google-transaction-id.js;
 * this file is its TypeScript port). Google merges a browser and an uploaded
 * conversion only on the same transaction id; the call is made only for an
 * event with an order reference of at most 64 characters (never blank).
 * Like the destination pixels it is never sent for a DNT / GPC / US opt-out
 * visitor (destinationPrivacyOptOut, checked by the Container).
 *
 * The shared cases are ./google-transaction-id-cases.json, a byte-for-byte copy
 * of the server's postback/tests/fixtures/google-transaction-id-cases.json.
 */
import { serverCurrency, serverEventValue } from './server-value';

export interface GoogleConversionConfig {
  /** DATALYR event name → `AW-<conversion id>/<label>`. */
  events?: Record<string, string>;
  /** DATALYR event name → the rule's order-id mapping paths (tried in order). */
  order_paths?: Record<string, string[]>;
  /** DATALYR event names whose browser copy may carry the event's own value. */
  values?: string[];
  /** DATALYR event name → the rule's currency (the server's fallback before USD). */
  currencies?: Record<string, string>;
}

const SEND_TO = /^AW-\d{6,15}\/[A-Za-z0-9_-]{1,100}$/;
const RULE_PATH_PREFIX = /^(?:event_properties|user_properties)\./;

/** postback core/google-transaction-id.js GOOGLE_ORDER_ID_PATHS (the sender's order). */
export const GOOGLE_ORDER_ID_PATHS = [
  'order_id', 'orderId', 'transaction_id', 'transactionId', 'purchase_id',
  'invoice_id', 'receipt_id', 'properties.order_id', 'properties.transaction_id',
  'ecommerce.transaction_id', 'commerce.order_id', 'user_data.order_id',
];

/** core/utils.js scalarText: a string as it is, a non-negative safe integer as digits. */
function scalarText(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  return undefined;
}

/** core/utils.js getValueFromPath (dotted paths, `name[0]` indexes, `list[].field`). */
function valueAtPath(object: any, path: string): unknown {
  if (!path || !object) return null;
  if (path.includes('[]')) {
    const [base, ...rest] = path.split('[].');
    const arr = valueAtPath(object, base);
    if (Array.isArray(arr) && rest.length > 0) return arr.map((item) => valueAtPath(item, rest.join('[].')));
    return arr;
  }
  try {
    return path.split('.').reduce((o: any, k) => {
      const m = k.match(/(\w+)\[(\d+)\]/);
      return m ? o?.[m[1]]?.[Number(m[2])] : o?.[k];
    }, object);
  } catch {
    return undefined;
  }
}

/** core/utils.js resolveRulePath for the event_data paths ingest publishes. */
function resolveDataPath(data: unknown, path: string): unknown {
  const value = valueAtPath(data, path.replace(RULE_PATH_PREFIX, ''));
  if (value !== undefined && value !== null) return value;
  return valueAtPath(data, path);
}

/** gtag's documented maximum for a conversion's transaction_id. */
export const GOOGLE_TRANSACTION_ID_MAX = 64;

/**
 * The server's transactionId for this event when it is an order reference: the
 * rule's mapped order id (the last order path holding text), else the event's
 * order id (first GOOGLE_ORDER_ID_PATHS field holding text, trimmed). Never the
 * DATALYR event id: a Google connection still on the legacy upload sends no id
 * then, so the two sides could differ. Undefined also above 64 characters.
 */
export function googleTransactionId(input: { data: unknown; orderPaths?: string[] }): string | undefined {
  let mapped: string | undefined;
  for (const path of input.orderPaths || []) {
    if (typeof path !== 'string') continue;
    const value = resolveDataPath(input.data, path);
    if (value === undefined || value === null || value === '') continue;
    const text = scalarText(value);
    if (text !== undefined) mapped = text;
  }
  let orderId: string | undefined;
  if (input.data) {
    for (const path of GOOGLE_ORDER_ID_PATHS) {
      const value = valueAtPath(input.data, path);
      const text = value ? scalarText(value) : undefined;
      if (text) { orderId = text.trim(); break; }
    }
  }
  const value = mapped || orderId;
  const id = value ? String(value) : undefined;
  return id && id.length <= GOOGLE_TRANSACTION_ID_MAX ? id : undefined;
}

/**
 * The gtag conversion parameters for one tracked event, or null when it must
 * not be sent: no target for this event name, a malformed target, or no
 * transaction id. Value and currency only where ingest allows the event's own
 * value (`values`), read as the server reads them; otherwise Google uses the
 * conversion action's own value.
 */
export function googleConversionParams(config: GoogleConversionConfig | undefined, event: {
  name: string; data: unknown;
}): Record<string, unknown> | null {
  const events = config?.events;
  if (!events || typeof events !== 'object' || !Object.prototype.hasOwnProperty.call(events, event.name)) return null;
  const sendTo = events[event.name];
  if (typeof sendTo !== 'string' || !SEND_TO.test(sendTo)) return null;
  const orderPaths = config?.order_paths && Object.prototype.hasOwnProperty.call(config.order_paths, event.name)
    ? config.order_paths[event.name] : [];
  const transactionId = googleTransactionId({ data: event.data, orderPaths: Array.isArray(orderPaths) ? orderPaths : [] });
  if (!transactionId) return null;
  const params: Record<string, unknown> = { send_to: sendTo, transaction_id: transactionId };
  if (Array.isArray(config?.values) && config!.values.includes(event.name)) {
    const ruleCurrency = config?.currencies && Object.prototype.hasOwnProperty.call(config.currencies, event.name)
      ? config.currencies[event.name] : undefined;
    const value = serverEventValue(event.data);
    const currency = serverCurrency(event.data, ruleCurrency);
    if (value !== undefined && value > 0 && currency) {
      params.value = value;
      params.currency = currency;
    }
  }
  return params;
}

/** The distinct `AW-<id>` accounts the targets name (each needs a gtag config). */
export function googleConversionAccounts(config: GoogleConversionConfig | undefined): string[] {
  const accounts = new Set<string>();
  for (const sendTo of Object.values(config?.events || {})) {
    if (typeof sendTo === 'string' && SEND_TO.test(sendTo)) accounts.add(sendTo.slice(0, sendTo.indexOf('/')));
  }
  return [...accounts];
}
