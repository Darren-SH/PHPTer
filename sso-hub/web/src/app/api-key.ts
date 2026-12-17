// Expiry for API keys. A key's expiry is a calendar date (YYYY-MM-DD, local time), or null for no expiry.
// The date is worked out when the key is saved, so "one week" means seven days after saving. A key is expired once its
// date has passed: on the day itself it is still valid. Nothing is deleted when a key expires.

export const EXPIRY_CHOICES = ['none', 'day', 'week', 'month', 'year', 'custom'] as const;
export type ExpiryChoice = (typeof EXPIRY_CHOICES)[number];

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** The local calendar date, as YYYY-MM-DD. */
export function isoDate(d: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** True for a real calendar date written as YYYY-MM-DD. */
export function validIsoDate(value: string): boolean {
  const m = ISO_DATE.exec(value);
  if (!m) return false;
  const [y, mo, da] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const d = new Date(y, mo - 1, da);
  return d.getFullYear() === y && d.getMonth() === mo - 1 && d.getDate() === da;
}

/** `months` calendar months after `from`, keeping the day of the month where the month is long enough. */
function addMonths(from: Date, months: number): Date {
  const target = new Date(from.getFullYear(), from.getMonth() + months, 1);
  const last = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
  return new Date(target.getFullYear(), target.getMonth(), Math.min(from.getDate(), last));
}

/**
 * The stored expiry for a choice made now. `custom` uses the date picked, and is refused (null) if it is not a date.
 * Returns undefined when the choice is `custom` with no valid date, so the caller can ask for one.
 */
export function expiryFor(choice: ExpiryChoice, now: Date, customDate: string): string | null | undefined {
  switch (choice) {
    case 'none': return null;
    case 'day': return isoDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1));
    case 'week': return isoDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 7));
    case 'month': return isoDate(addMonths(now, 1));
    case 'year': return isoDate(addMonths(now, 12));
    case 'custom': return validIsoDate(customDate) ? customDate : undefined;
  }
}

/** Shows the editor's choice for a key that already has this expiry. A key with no expiry starts on None. */
export function choiceFor(expires: string | null | undefined): { choice: ExpiryChoice; date: string } {
  return expires ? { choice: 'custom', date: expires } : { choice: 'none', date: '' };
}

/** A key is expired once its date is before today. Keys with no date never expire. */
export function isExpired(expires: string | null | undefined, now: Date = new Date()): boolean {
  return !!expires && expires < isoDate(now);
}
