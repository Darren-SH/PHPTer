/**
 * Time-based one-time codes (RFC 6238), for My Data authenticator items. Pure functions only: no DOM, no storage.
 * The secret is base32 (A to Z and 2 to 7). Codes are computed with WebCrypto HMAC in the browser.
 */

export type Algorithm = 'SHA1' | 'SHA256' | 'SHA512';

export interface OtpSettings {
  algorithm: Algorithm;
  digits: 6 | 8;
  period: number;
}

/** A failed check. `key` is the message key under mydata.otp.; `p`, `n` and `a` fill its placeholders. */
export interface OtpProblem { key: string; p?: number; n?: number; a?: string }

export type SecretCheck = { ok: true; secret: string } | ({ ok: false } & OtpProblem);
export type SetupRead =
  | ({ ok: true; secret: string; issuer: string; account: string } & OtpSettings)
  | ({ ok: false } & OtpProblem);

const HASH: Record<Algorithm, string> = { SHA1: 'SHA-1', SHA256: 'SHA-256', SHA512: 'SHA-512' };
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const MIN_SECRET_LENGTH = 16;

/** Checks a typed or pasted secret key. Spaces and hyphens are ignored, as are upper or lower case and trailing padding. */
export function checkSecret(raw: string): SecretCheck {
  const cleaned = raw.replace(/[\s-]/g, '').toUpperCase().replace(/=+$/, '');
  if (cleaned === '') return { ok: false, key: 'empty' };
  for (let i = 0; i < cleaned.length; i++) {
    if (!BASE32.includes(cleaned[i])) return { ok: false, key: 'chars', p: i + 1 };
  }
  if (cleaned.length < MIN_SECRET_LENGTH) return { ok: false, key: 'short' };
  // One base32 character carries five bits, so a length of 8k + 1 cannot be a whole number of bytes.
  if (cleaned.length % 8 === 1) return { ok: false, key: 'length' };
  return { ok: true, secret: cleaned };
}

/**
 * Reads what was pasted: an otpauth://totp/ link, or a bare secret key. A bare key gets the default settings, and
 * `title` is the name the user typed.
 */
export function readSetup(input: string): SetupRead {
  const text = input.trim();
  if (text === '') return { ok: false, key: 'empty' };
  // Another web address, or any other link, is not a secret key.
  if (!/^otpauth:/i.test(text) && /^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return { ok: false, key: 'link' };
  if (!/^otpauth:/i.test(text)) {
    const check = checkSecret(text);
    if (!check.ok) return check;
    return { ok: true, secret: check.secret, issuer: '', account: '', algorithm: 'SHA1', digits: 6, period: 30 };
  }

  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, key: 'link' };
  }
  if (url.host.toLowerCase() === 'hotp') return { ok: false, key: 'hotp' };
  if (url.host.toLowerCase() !== 'totp') return { ok: false, key: 'link' };

  const raw = url.searchParams.get('secret');
  if (raw === null || raw.trim() === '') return { ok: false, key: 'nosecret' };
  const check = checkSecret(raw);
  if (!check.ok) return check;

  const algorithmText = (url.searchParams.get('algorithm') ?? 'SHA1').toUpperCase();
  if (!(algorithmText in HASH)) return { ok: false, key: 'algorithm', a: algorithmText };
  const digitsText = url.searchParams.get('digits') ?? '6';
  if (digitsText !== '6' && digitsText !== '8') return { ok: false, key: 'digits', n: Number(digitsText) };
  const periodText = url.searchParams.get('period') ?? '30';
  const period = Number(periodText);
  if (!Number.isInteger(period) || period < 15 || period > 120) return { ok: false, key: 'period', n: period };

  // The label is "Issuer:account" or just "account". The issuer parameter, when present, wins.
  const label = decodeURIComponent(url.pathname.replace(/^\//, ''));
  const colon = label.indexOf(':');
  const labelIssuer = colon >= 0 ? label.slice(0, colon).trim() : '';
  const account = (colon >= 0 ? label.slice(colon + 1) : label).trim();
  const issuer = (url.searchParams.get('issuer') ?? labelIssuer).trim();

  return {
    ok: true,
    secret: check.secret,
    issuer: issuer.slice(0, 200),
    account: account.slice(0, 200),
    algorithm: algorithmText as Algorithm,
    digits: digitsText === '8' ? 8 : 6,
    period,
  };
}

/** Decodes base32 to bytes. The input must already pass checkSecret. */
export function base32Decode(secret: string): Uint8Array {
  const bytes: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const ch of secret) {
    buffer = (buffer << 5) | BASE32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      bytes.push((buffer >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(bytes);
}

/** The code for the time window that contains `atMs`. */
export async function codeAt(secret: string, settings: OtpSettings, atMs: number): Promise<string> {
  const counter = Math.floor(atMs / 1000 / settings.period);
  const message = new Uint8Array(8);
  const view = new DataView(message.buffer);
  view.setUint32(0, Math.floor(counter / 0x100000000));
  view.setUint32(4, counter >>> 0);

  const key = await crypto.subtle.importKey(
    'raw', base32Decode(secret) as BufferSource, { name: 'HMAC', hash: HASH[settings.algorithm] }, false, ['sign'],
  );
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, message));
  const offset = mac[mac.length - 1] & 0x0f;
  const binary = ((mac[offset] & 0x7f) << 24) | (mac[offset + 1] << 16) | (mac[offset + 2] << 8) | mac[offset + 3];
  return String(binary % 10 ** settings.digits).padStart(settings.digits, '0');
}

/** Whole seconds until the current code changes, from 1 to the period. */
export function secondsLeft(settings: OtpSettings, atMs: number): number {
  const periodMs = settings.period * 1000;
  return Math.ceil((periodMs - (atMs % periodMs)) / 1000);
}

/** Groups digits for reading: 3+3 for six, 4+4 for eight. */
export function groupDigits(code: string): string {
  const half = code.length / 2;
  return `${code.slice(0, half)} ${code.slice(half)}`;
}
