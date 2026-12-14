// A backup key that is not tied to any account or tag. It is 32 random bytes made in this browser, shown once as
// words for the owner to keep. The server never sees it. Backups sealed with it are opened with the same words, on
// any device. Its words use their own marker byte (K, 0x4b), so they cannot be mistaken for a tag's words ('N').
// Frame before word packing: 0x4b | version (1) | length (2 bytes, big endian, 32) | secret (32) | checksum (2 bytes of SHA-256).
import { BIP39_WORDS } from './bip39-words';
import { pack, unpack } from './tag-backup';
import { b64uDecode, b64uEncode } from './vault-crypto';
import { t } from './i18n';

const MAGIC = 0x4b;
const VERSION = 1;
const SECRET_BYTES = 32;

async function checksum(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource)).slice(0, 2);
}

/** A new random secret, base64url, as the backup key derivation takes it. */
export function generateStandaloneSecret(): string {
  return b64uEncode(crypto.getRandomValues(new Uint8Array(SECRET_BYTES)));
}

export async function standaloneKeyWords(secret: string): Promise<string[]> {
  const bytes = b64uDecode(secret);
  if (bytes.length !== SECRET_BYTES) throw new Error(t('mydata.standaloneNotAKey'));
  const body = new Uint8Array([MAGIC, VERSION, bytes.length >> 8, bytes.length & 0xff, ...bytes]);
  const sum = await checksum(body);

  return pack([...body, ...sum]);
}

/** Words -> the secret. Throws a plain message if a word is unknown, the marker is not a backup key, or the checksum fails. */
export async function standaloneSecretFromWords(text: string): Promise<string> {
  const tokens = text.toLowerCase().split(/[\s,]+/).filter((token) => token !== '' && !/^\d+\.?$/.test(token));
  if (tokens.length < 4) throw new Error(t('mydata.standaloneIncomplete'));
  const known = new Set(BIP39_WORDS);
  for (const word of tokens) {
    if (!known.has(word)) throw new Error(t('mydata.standaloneNotAKey'));
  }
  const bytes = unpack(tokens);
  const bodyEnd = 4 + SECRET_BYTES;
  if (bytes.length < bodyEnd + 2) throw new Error(t('mydata.standaloneIncomplete'));
  if (bytes[0] !== MAGIC || bytes[1] !== VERSION || ((bytes[2] << 8) | bytes[3]) !== SECRET_BYTES) {
    throw new Error(t('mydata.standaloneNotAKey'));
  }
  const body = bytes.slice(0, bodyEnd);
  const sum = await checksum(body);
  if (sum[0] !== bytes[bodyEnd] || sum[1] !== bytes[bodyEnd + 1]) throw new Error(t('mydata.standaloneNotAKey'));

  return b64uEncode(body.slice(4));
}
