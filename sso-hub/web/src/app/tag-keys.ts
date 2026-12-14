// Keys derived from a tag, as raw bytes, so a phone can hand them to a PC (tap by proxy).
// Vault key and backup key are the same bytes whether they are derived here or on the phone.
import { b64uDecode, b64uEncode } from './vault-crypto';

export type KeyPurpose = 'backup' | 'vault' | 'mydata';
const INFO: Record<KeyPurpose, string> = { backup: 'PHPTER/v1/backup', vault: 'PHPTER/v1/vault', mydata: 'PHPTER/v1/mydata-backup' };

/** 32 bytes derived from the tag secret (HKDF-SHA256). Identical to deriveKey(AES-GCM 256) with the same info. */
export async function rawKeyFromTag(purpose: KeyPurpose, tagSecret: string): Promise<Uint8Array> {
  const base = await crypto.subtle.importKey('raw', b64uDecode(tagSecret) as BufferSource, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: new TextEncoder().encode(INFO[purpose]) },
    base,
    256,
  );

  return new Uint8Array(bits);
}

export function keyFromRaw(raw: Uint8Array, usages: KeyUsage[] = ['encrypt', 'decrypt']): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', raw as BufferSource, { name: 'AES-GCM' }, false, usages);
}

/** Seals bytes to a one-time key K: base64url(iv || AES-GCM(K, bytes)). */
export async function sealWith(k: CryptoKey, plain: Uint8Array): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv as BufferSource }, k, plain as BufferSource));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv, 0);
  out.set(ct, 12);

  return b64uEncode(out);
}

export async function openWith(k: CryptoKey, sealed: string): Promise<Uint8Array> {
  const bytes = b64uDecode(sealed);
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12) as BufferSource }, k, bytes.slice(12) as BufferSource));
}

export { b64uDecode, b64uEncode };
