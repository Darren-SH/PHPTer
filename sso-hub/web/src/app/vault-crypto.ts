// Vault encryption (design §12). Keys come from the tag secret; nothing here is sent to the server.
// Vault key = HKDF-SHA256(tag secret, info "PHPTER/v1/vault") -> AES-256-GCM key.

const enc = new TextEncoder();
const dec = new TextDecoder();
const CHECK_PLAIN = 'phpter-vault-check/v1';

export function b64uEncode(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64uDecode(text: string): Uint8Array {
  const b64 = text.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

/** Derives the 256-bit vault key from the tag's secret (base64url, as in the tag fragment). */
export async function deriveVaultKey(tagSecret: string): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', b64uDecode(tagSecret) as BufferSource, 'HKDF', false, ['deriveKey']);

  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: enc.encode('PHPTER/v1/vault') },
    base,
    { name: 'AES-GCM', length: 256 },
    true,
    ['encrypt', 'decrypt'],
  );
}

export async function encryptText(key: CryptoKey, plain: string): Promise<{ iv: string; ct: string }> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv as BufferSource }, key, enc.encode(plain)));

  return { iv: b64uEncode(iv), ct: b64uEncode(ct) };
}

/** Throws if the key is wrong or the data was changed. */
export async function decryptText(key: CryptoKey, iv: string, ct: string): Promise<string> {
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64uDecode(iv) as BufferSource }, key, b64uDecode(ct) as BufferSource);

  return dec.decode(plain);
}

export async function makeCheck(key: CryptoKey): Promise<{ iv: string; ct: string }> {
  return encryptText(key, CHECK_PLAIN);
}

/** True if this key opens the vault's check value, i.e. it is the right key. */
export async function keyMatchesCheck(key: CryptoKey, check: { iv: string; ct: string }): Promise<boolean> {
  try {
    return (await decryptText(key, check.iv, check.ct)) === CHECK_PLAIN;
  } catch {
    return false;
  }
}

/** Seals raw bytes (a file's contents) with the vault key. Same format as encryptText, without the text encoding step. */
export async function encryptBytes(key: CryptoKey, plain: Uint8Array): Promise<{ iv: string; ct: string }> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv as BufferSource }, key, plain as BufferSource));

  return { iv: b64uEncode(iv), ct: b64uEncode(ct) };
}

/** Opens bytes sealed by encryptBytes. Throws if the key is wrong or the data was changed. */
export async function decryptBytes(key: CryptoKey, iv: string, ct: string): Promise<Uint8Array> {
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64uDecode(iv) as BufferSource }, key, b64uDecode(ct) as BufferSource);

  return new Uint8Array(plain);
}
