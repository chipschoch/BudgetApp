function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** Today in the browser's local time, as YYYY-MM-DD. */
export function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** This month as YYYY-MM. */
export function currentMonth(): string {
  return today().slice(0, 7);
}

/** '2026-12' + 1 -> '2027-01' */
export function shiftMonth(month: string, delta: number): string {
  const [y, m] = month.slice(0, 7).split('-').map(Number);
  const index = y * 12 + (m - 1) + delta;
  return `${Math.floor(index / 12)}-${pad((index % 12) + 1)}`;
}

/** '2026-12' or '2026-12-01' -> 'December 2026' */
export function monthLabel(month: string): string {
  const [y, m] = month.slice(0, 7).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString(undefined, {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
}
