// Strong random passwords for the vault. Uses the browser's CSPRNG; each character is drawn without modulo bias.
// Every password has at least one lower-case letter, one upper-case letter, one digit and one symbol.

const LOWER = 'abcdefghijkmnopqrstuvwxyz';
const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const DIGIT = '23456789';
const SYMBOL = '!@#$%^&*()-_=+[]{};:,.<>?';
const ALL = LOWER + UPPER + DIGIT + SYMBOL;

export const PASSWORD_MIN = 12;
export const PASSWORD_MAX = 128;

/** A random integer in [0, max), without modulo bias. */
function randomBelow(max: number): number {
  const limit = Math.floor(0x100000000 / max) * max;
  const buf = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(buf);
    if (buf[0] < limit) return buf[0] % max;
  }
}

function pick(chars: string): string {
  return chars[randomBelow(chars.length)];
}

/** A password of `length` characters with at least one of each class, shuffled so the classes are not in a fixed order. */
export function generatePassword(length: number = 20): string {
  if (!Number.isInteger(length) || length < PASSWORD_MIN || length > PASSWORD_MAX) {
    throw new RangeError(`length must be ${PASSWORD_MIN} to ${PASSWORD_MAX}`);
  }
  const chars = [pick(LOWER), pick(UPPER), pick(DIGIT), pick(SYMBOL)];
  while (chars.length < length) chars.push(pick(ALL));
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomBelow(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

/** 0 for an empty password, else 1 (weak) to 4 (strong). A rough guide from length and character classes; it does not check for words or known passwords. */
export function passwordStrength(password: string): 0 | 1 | 2 | 3 | 4 {
  if (password.length === 0) return 0;
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^a-zA-Z0-9]/].filter((re) => re.test(password)).length;
  const length = [...password].length;
  if (length < 8) return 1;
  const score = (length >= 12 ? 1 : 0) + (length >= 16 ? 1 : 0) + (classes >= 3 ? 1 : 0) + (classes === 4 ? 1 : 0);
  return Math.max(1, Math.min(4, score)) as 1 | 2 | 3 | 4;
}
