// Tag key backup as words (separate from the vault). Encodes the whole tag secret, at any length,
// plus the format version and key id, with a SHA-256 checksum. Frame (before word packing):
//   0x4e 'N' | formatVersion (1 byte) | keyId (2 ASCII bytes) | secret length (2 bytes, big endian)
//   | secret bytes (the raw bytes of the base64url secret) | checksum (first 2 bytes of SHA-256 of all of the above)
import { BIP39_WORDS } from './bip39-words';
import { proofFromRoute } from './tag-proof';
import type { TagProof } from './tag-proof';
import { b64uDecode, b64uEncode } from './vault-crypto';

const MAGIC = 0x4e;
const WORD_INDEX = new Map(BIP39_WORDS.map((w, i) => [w, i]));

async function checksum(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource)).slice(0, 2);
}

function pack(bytes: number[]): string[] {
  const words: string[] = [];
  let acc = 0;
  let n = 0;
  for (const byte of bytes) {
    acc = ((acc << 8) | byte) & 0xffffff;
    n += 8;
    while (n >= 11) {
      n -= 11;
      words.push(BIP39_WORDS[(acc >> n) & 0x7ff]);
    }
  }
  if (n > 0) words.push(BIP39_WORDS[(acc << (11 - n)) & 0x7ff]);

  return words;
}

function unpack(words: string[]): Uint8Array {
  const out: number[] = [];
  let acc = 0;
  let n = 0;
  for (const w of words) {
    acc = ((acc << 11) | WORD_INDEX.get(w)!) & 0xffffff;
    n += 11;
    while (n >= 8) {
      n -= 8;
      out.push((acc >> n) & 0xff);
    }
  }

  return Uint8Array.from(out);
}

/** Tag proof -> words. Works for any secret length (NTAG 213, 215 or 216). */
export async function tagToWords(proof: TagProof): Promise<string[]> {
  const secret = b64uDecode(proof.secret);
  const keyId = new TextEncoder().encode(proof.keyId);
  if (keyId.length !== 2 || secret.length < 1 || secret.length > 0xffff) {
    throw new Error('This tag key cannot be backed up.');
  }
  const body = new Uint8Array([MAGIC, proof.formatVersion, keyId[0], keyId[1], secret.length >> 8, secret.length & 0xff, ...secret]);
  const sum = await checksum(body);

  return pack([...body, ...sum]);
}

/** Words -> tag proof. Throws with a plain message if a word is unknown or the checksum fails. */
export async function wordsToTag(text: string): Promise<TagProof> {
  const tokens = text.toLowerCase().split(/[\s,]+/).filter((t) => t !== '' && !/^\d+\.?$/.test(t));
  if (tokens.length < 4) throw new Error('Enter the backup words.');
  tokens.forEach((t, i) => {
    if (!WORD_INDEX.has(t)) throw new Error(`Word ${i + 1} ("${t}") is not a backup word. Check the spelling.`);
  });

  const bytes = unpack(tokens);
  if (bytes.length < 7 || bytes[0] !== MAGIC) throw new Error('These words are not a tag backup.');
  const length = (bytes[4] << 8) | bytes[5];
  const bodyEnd = 6 + length;
  if (bytes.length < bodyEnd + 2) throw new Error('The backup is incomplete. Enter all the words.');

  const body = bytes.slice(0, bodyEnd);
  const sum = await checksum(body);
  if (sum[0] !== bytes[bodyEnd] || sum[1] !== bytes[bodyEnd + 1]) {
    throw new Error('One of the words is wrong or out of order. Check the list and try again.');
  }

  const formatVersion = bytes[1];
  const keyId = new TextDecoder().decode(bytes.slice(2, 4));
  const proof = proofFromRoute(`${formatVersion}${keyId}`, b64uEncode(bytes.slice(6, bodyEnd)));
  if (!proof) throw new Error('The backup has an unexpected format.');

  return proof;
}
