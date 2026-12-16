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

/** Base32 text for bytes. Used to read Google's export, which carries the secret as raw bytes. */
export function base32Encode(bytes: Uint8Array): string {
  let bits = '';
  for (const b of bytes) bits += b.toString(2).padStart(8, '0');
  let out = '';
  for (let i = 0; i < bits.length; i += 5) out += BASE32[parseInt(bits.slice(i, i + 5).padEnd(5, '0'), 2)];
  return out;
}

/** Protobuf varint, from a position. Returns the value and the next position. */
function varint(bytes: Uint8Array, pos: number): [number, number] {
  let result = 0;
  let scale = 1;
  for (let i = 0; i < 10; i++) {
    if (pos >= bytes.length) throw new Error('truncated');
    const b = bytes[pos++];
    result += (b & 0x7f) * scale;
    if ((b & 0x80) === 0) return [result, pos];
    scale *= 128;
  }
  throw new Error('varint too long');
}

/** The fields of one protobuf message: varints as numbers, length-delimited fields as bytes. */
function protoFields(bytes: Uint8Array): { field: number; value: number | Uint8Array }[] {
  const out: { field: number; value: number | Uint8Array }[] = [];
  let pos = 0;
  while (pos < bytes.length) {
    let tag: number;
    [tag, pos] = varint(bytes, pos);
    const field = Math.floor(tag / 8);
    const wire = tag % 8;
    if (wire === 0) {
      let value: number;
      [value, pos] = varint(bytes, pos);
      out.push({ field, value });
    } else if (wire === 2) {
      let len: number;
      [len, pos] = varint(bytes, pos);
      if (pos + len > bytes.length) throw new Error('truncated');
      out.push({ field, value: bytes.slice(pos, pos + len) });
      pos += len;
    } else {
      throw new Error('unsupported protobuf wire type');
    }
  }
  return out;
}

/**
 * Which QR code of a Google export this link is: its batch id, its position and how many codes the export has. Null
 * when the link does not say (a single link, or one that cannot be read).
 */
export function migrationBatch(text: string): { id: number; index: number; size: number } | null {
  const link = text.trim();
  if (!/^otpauth-migration:/i.test(link)) return null;
  try {
    const data = new URL(link).searchParams.get('data');
    if (data === null || data.trim() === '') return null;
    const bytes = Uint8Array.from(atob(data.trim().replace(/ /g, '+')), (c) => c.charCodeAt(0));
    const parts = protoFields(bytes);
    const number = (field: number): number | null => {
      const value = parts.find((part) => part.field === field)?.value;
      return typeof value === 'number' ? value : null;
    };
    const size = number(3);
    const index = number(4);
    if (size === null || index === null) return null;
    return { id: number(5) ?? 0, index, size };
  } catch {
    return null;
  }
}

const MIGRATION_ALGORITHMS: Record<number, Algorithm | 'MD5'> = { 0: 'SHA1', 1: 'SHA1', 2: 'SHA256', 3: 'SHA512', 4: 'MD5' };

/**
 * Reads an otpauth-migration:// link from Google Authenticator's export. It can hold several codes. HOTP codes are
 * skipped; if no time-based code is in it, the link is refused.
 */
function readMigration(link: URL): SetupRead[] {
  const data = link.searchParams.get('data');
  if (data === null || data.trim() === '') return [{ ok: false, key: 'migration' }];
  let bytes: Uint8Array;
  let parts: { field: number; value: number | Uint8Array }[];
  try {
    const binary = atob(data.trim().replace(/ /g, '+'));
    bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    parts = protoFields(bytes);
  } catch {
    return [{ ok: false, key: 'migration' }];
  }

  const out: SetupRead[] = [];
  for (const part of parts) {
    if (part.field !== 1 || !(part.value instanceof Uint8Array)) continue;
    let entry: { field: number; value: number | Uint8Array }[];
    try {
      entry = protoFields(part.value);
    } catch {
      return [{ ok: false, key: 'migration' }];
    }
    const get = (n: number): number | Uint8Array | undefined => entry.find((e) => e.field === n)?.value;
    const type = (get(6) as number | undefined) ?? 2;
    if (type === 1) continue; // HOTP: counter-based, not supported.

    const secretBytes = get(1);
    if (!(secretBytes instanceof Uint8Array)) {
      out.push({ ok: false, key: 'nosecret' });
      continue;
    }
    const check = checkSecret(base32Encode(secretBytes));
    if (!check.ok) {
      out.push(check);
      continue;
    }
    const algorithm = MIGRATION_ALGORITHMS[(get(4) as number | undefined) ?? 1];
    if (algorithm === undefined || algorithm === 'MD5') {
      out.push({ ok: false, key: 'algorithm', a: 'MD5' });
      continue;
    }
    const nameBytes = get(2);
    const issuerBytes = get(3);
    const name = nameBytes instanceof Uint8Array ? new TextDecoder().decode(nameBytes) : '';
    const issuerField = issuerBytes instanceof Uint8Array ? new TextDecoder().decode(issuerBytes) : '';
    const colon = name.indexOf(':');
    const labelIssuer = colon >= 0 ? name.slice(0, colon).trim() : '';
    const account = (colon >= 0 ? name.slice(colon + 1) : name).trim();
    const issuer = (issuerField || labelIssuer).trim();
    out.push({
      ok: true,
      secret: check.secret,
      issuer: issuer.slice(0, 200),
      account: account.slice(0, 200),
      algorithm,
      digits: (get(5) as number | undefined) === 2 ? 8 : 6,
      period: 30,
    });
  }
  if (out.length === 0) return [{ ok: false, key: 'hotp' }];
  return out;
}

/**
 * Reads everything pasted: a Google export link (several codes), an otpauth:// link, or a bare key. Each result is
 * either a setup to store or one problem.
 */
export function readSetups(input: string): SetupRead[] {
  const text = input.trim();
  if (/^otpauth-migration:/i.test(text)) {
    try {
      return readMigration(new URL(text));
    } catch {
      return [{ ok: false, key: 'migration' }];
    }
  }
  return [readSetup(text)];
}

/** One code to export: the setup values for a time-based code. */
export interface ExportEntry { secret: string; issuer: string; account: string; algorithm: Algorithm; digits: 6 | 8 }

function protoVarint(n: number): number[] {
  const out: number[] = [];
  while (n >= 128) {
    out.push((n % 128) | 128);
    n = Math.floor(n / 128);
  }
  out.push(n);
  return out;
}

function protoField(field: number, value: number | number[]): number[] {
  if (typeof value === 'number') return [...protoVarint(field * 8), ...protoVarint(value)];
  return [...protoVarint(field * 8 + 2), ...protoVarint(value.length), ...value];
}

/**
 * Google Authenticator's export link (otpauth-migration://offline?data=...) for these codes, so they can be imported
 * there. The secret is raw bytes inside the link, so the link must be kept as private as the setup keys.
 */
export function encodeMigration(entries: ExportEntry[]): string {
  const enc = new TextEncoder();
  const algorithm = { SHA1: 1, SHA256: 2, SHA512: 3 } as const;
  const bytes: number[] = [];
  for (const e of entries) {
    const label = e.issuer && e.account ? `${e.issuer}:${e.account}` : e.issuer || e.account;
    const param = [
      ...protoField(1, Array.from(base32Decode(e.secret))),
      ...protoField(2, Array.from(enc.encode(label))),
      ...protoField(3, Array.from(enc.encode(e.issuer))),
      ...protoField(4, algorithm[e.algorithm]),
      ...protoField(5, e.digits === 8 ? 2 : 1),
      ...protoField(6, 2),
    ];
    bytes.push(...protoField(1, param));
  }
  bytes.push(...protoField(2, 1));
  const base64 = btoa(String.fromCharCode(...bytes));
  return `otpauth-migration://offline?data=${encodeURIComponent(base64)}`;
}
