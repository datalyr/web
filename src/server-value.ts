/**
 * The server's value and currency, mirrored exactly (postback core/utils.js +
 * main.js). KEEP IN SYNC. Moved unchanged from ./pixels/applovin.ts (which
 * re-exports them) so the Container's Google conversion call can use them
 * without loading the destination pixel module.
 */

/** core/utils.js VALUE_FALLBACK_PATHS: where resolveConversionValue looks for a value. */
export const VALUE_FALLBACK_PATHS = [
  'value', 'revenue', 'total', 'amount',
  'properties.value', 'properties.revenue', 'properties.total', 'properties.amount',
  'order.total', 'order.value', 'transaction.amount', 'total_price',
];

/** core/utils.js getValueFromPath (dotted paths, `name[0]` indexes). */
function serverPath(object: any, path: string): unknown {
  try {
    return path.split('.').reduce((o: any, k) => {
      const m = k.match(/(\w+)\[(\d+)\]/);
      return m ? o?.[m[1]]?.[Number(m[2])] : o?.[k];
    }, object);
  } catch {
    return undefined;
  }
}

/** core/utils.js fromAny: the FIRST present value (not undefined / null / ''), whatever it is. */
export function serverFromAny(object: any, paths: string[]): unknown {
  if (!object) return undefined;
  for (const path of paths) {
    const value = serverPath(object, path);
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return undefined;
}

/** core/utils.js getNumber: numbers as they are, strings by its separator rules. */
export function serverNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value !== 'string') return undefined;
  let s = value.trim().replace(/[^\d.,-]/g, '');
  if (s === '' || s === '-' || s === '.' || s === ',') return undefined;
  const hasComma = s.includes(',');
  const hasDot = s.includes('.');
  if (hasComma && hasDot) {
    s = s.lastIndexOf(',') > s.lastIndexOf('.') ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  } else if (hasComma) {
    const parts = s.split(',');
    s = parts.length > 2 || (parts.length === 2 && parts[1].length === 3) ? s.replace(/,/g, '') : s.replace(',', '.');
  } else if (hasDot && s.split('.').length > 2) {
    s = s.replace(/\./g, '');
  }
  const num = parseFloat(s);
  return Number.isFinite(num) ? num : undefined;
}

/**
 * The value resolveConversionValue gives a rule that takes the event's own
 * value (the only rules whose triggers ingest lists in `values`; never
 * value_type 'none'): trial_expected_value first when it is above 0
 * (trialExpectedValueFallback), else the FIRST present VALUE_FALLBACK_PATHS
 * field, as getNumber reads it. A present non-numeric field ("N/A") stops the
 * search: no value, even when a later field holds a number, exactly as the server.
 */
export function serverEventValue(properties: unknown): number | undefined {
  const trial = serverNumber(properties && typeof properties === 'object' ? (properties as any).trial_expected_value : undefined);
  if (trial !== undefined && trial > 0) return trial;
  return serverNumber(serverFromAny(properties, VALUE_FALLBACK_PATHS));
}

/**
 * The currency the server sends: main.js `(event.currency ||
 * rule.config.currency || 'USD').toString().toUpperCase()` (event.currency is
 * event_data.currency), then the senders' /^[A-Z]{3}$/ check. Undefined when
 * that check would fail (" eur" stays invalid: the server does not trim).
 * `ruleCurrency` is the rule's config.currency, published by ingest per trigger.
 */
export function serverCurrency(properties: any, ruleCurrency?: unknown): string | undefined {
  const raw = (properties && typeof properties === 'object' ? properties.currency : undefined) || ruleCurrency || 'USD';
  const currency = String(raw).toUpperCase();
  return /^[A-Z]{3}$/.test(currency) ? currency : undefined;
}
