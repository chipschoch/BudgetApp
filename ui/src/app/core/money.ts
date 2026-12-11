const usd = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD' });

/** 12345 -> "$123.45" */
export function formatCents(cents: number): string {
  return usd.format(cents / 100);
}

/** 12345 -> "123.45" (for filling an input) */
export function centsToInput(cents: number): string {
  return (cents / 100).toFixed(2);
}

/**
 * "12.34", "$1,200", "-5.5" -> integer cents. Returns null if the text isn't a
 * valid amount. Works on the digits, so there is no floating-point rounding.
 */
export function parseDollars(text: string): number | null {
  const cleaned = text.trim().replace(/[$,\s]/g, '');
  const m = /^(-)?(\d*)(?:\.(\d{0,2}))?$/.exec(cleaned);
  if (!m) return null;
  const whole = m[2] ?? '';
  const frac = m[3] ?? '';
  if (whole === '' && frac === '') return null;
  const cents = Number(whole || '0') * 100 + Number(frac.padEnd(2, '0'));
  if (!Number.isSafeInteger(cents)) return null;
  return m[1] ? -cents : cents;
}

/** "12.34", "$1,200" -> cents, or null if blank/invalid. */
export function parseCents(raw: string): number | null {
  const cleaned = raw.replace(/[$,\s]/g, "");
  if (cleaned === "") return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}