// SSH keys for the SSH key vault: generation and import, written in the OpenSSH formats.
//   public:  "<keytype> <base64 blob> <comment>"
//   private: an unencrypted "openssh-key-v1" PEM block. The vault seals it, so it is not encrypted again here.
// Generation uses WebCrypto. Import reads an existing unencrypted key. Passphrases are not supported.
// No imports: this file is also compiled and checked from playwright-tools.

export type KeyType = 'ed25519' | 'ecdsa-p256' | 'ecdsa-p384' | 'rsa-2048' | 'rsa-3072' | 'rsa-4096';
export const KEY_TYPES: KeyType[] = ['ed25519', 'ecdsa-p256', 'ecdsa-p384', 'rsa-2048', 'rsa-3072', 'rsa-4096'];

const KEYTYPES_IMPORTABLE = ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ssh-rsa'];
const TEXT = new TextEncoder();
const DECODE = new TextDecoder();
const MAGIC = 'openssh-key-v1\0';

interface Built {
  keytype: string;
  publicBlob: Uint8Array;
  /** Key fields after the key type, in OpenSSH order. */
  privateFields: Uint8Array[];
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** SSH wire string: uint32 length, then the bytes. */
function sshString(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + bytes.length);
  new DataView(out.buffer).setUint32(0, bytes.length);
  out.set(bytes, 4);
  return out;
}

function sshText(text: string): Uint8Array {
  return sshString(TEXT.encode(text));
}

/** SSH mpint: big-endian, no leading zeros, a single 0 byte prefix when the top bit is set. */
function sshMpint(bytes: Uint8Array): Uint8Array {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) start++;
  let body: Uint8Array = bytes.slice(start);
  if (body.length === 0) body = new Uint8Array([0]);
  if (body[0] & 0x80) body = concat([new Uint8Array([0]), body]);
  return sshString(body);
}

function u32(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value);
  return out;
}

function base64(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

function unbase64(text: string): Uint8Array {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

function b64url(text: string): Uint8Array {
  const pad = '='.repeat((4 - (text.length % 4)) % 4);
  return unbase64(text.replace(/-/g, '+').replace(/_/g, '/') + pad);
}

async function buildEd25519(): Promise<Built> {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  // The Ed25519 PKCS#8 structure ends with the 32-byte seed.
  const seed = pkcs8.slice(pkcs8.length - 32);
  return {
    keytype: 'ssh-ed25519',
    publicBlob: concat([sshText('ssh-ed25519'), sshString(pub)]),
    privateFields: [sshString(pub), sshString(concat([seed, pub]))],
  };
}

async function buildEcdsa(curve: 'P-256' | 'P-384'): Promise<Built> {
  const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: curve }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey('jwk', pair.privateKey)) as JsonWebKey;
  const id = curve === 'P-256' ? 'nistp256' : 'nistp384';
  const keytype = `ecdsa-sha2-${id}`;
  const point = concat([new Uint8Array([4]), b64url(jwk.x ?? ''), b64url(jwk.y ?? '')]);
  return {
    keytype,
    publicBlob: concat([sshText(keytype), sshText(id), sshString(point)]),
    privateFields: [sshText(id), sshString(point), sshMpint(b64url(jwk.d ?? ''))],
  };
}

async function buildRsa(bits: number): Promise<Built> {
  const pair = (await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: bits, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey('jwk', pair.privateKey)) as JsonWebKey;
  const e = b64url(jwk.e ?? '');
  const n = b64url(jwk.n ?? '');
  return {
    keytype: 'ssh-rsa',
    publicBlob: concat([sshText('ssh-rsa'), sshMpint(e), sshMpint(n)]),
    privateFields: [
      sshMpint(n), sshMpint(e), sshMpint(b64url(jwk.d ?? '')),
      sshMpint(b64url(jwk.qi ?? '')), sshMpint(b64url(jwk.p ?? '')), sshMpint(b64url(jwk.q ?? '')),
    ],
  };
}

/** The unencrypted "openssh-key-v1" PEM for a key. */
function pemFor(built: Built, comment: string): string {
  const check = crypto.getRandomValues(new Uint8Array(4));
  let section = concat([check, check, sshText(built.keytype), ...built.privateFields, sshText(comment)]);
  const pad = (8 - (section.length % 8)) % 8;
  section = concat([section, Uint8Array.from({ length: pad }, (_, i) => i + 1)]);
  const body = concat([
    TEXT.encode(MAGIC),
    sshText('none'), sshText('none'), sshString(new Uint8Array(0)),
    u32(1),
    sshString(built.publicBlob),
    sshString(section),
  ]);
  const lines = base64(body).match(/.{1,70}/g) ?? [];
  return ['-----BEGIN OPENSSH PRIVATE KEY-----', ...lines, '-----END OPENSSH PRIVATE KEY-----', ''].join('\n');
}

function publicLine(built: Built, comment: string): string {
  return `${built.keytype} ${base64(built.publicBlob)} ${comment}`;
}

/** Makes a new key of the chosen type. Throws if this browser cannot make it. */
export async function generateKey(type: KeyType, comment: string): Promise<{ publicKey: string; privateKey: string }> {
  const built =
    type === 'ed25519' ? await buildEd25519()
    : type === 'ecdsa-p256' ? await buildEcdsa('P-256')
    : type === 'ecdsa-p384' ? await buildEcdsa('P-384')
    : await buildRsa(Number(type.slice(4)));
  return { publicKey: publicLine(built, comment), privateKey: pemFor(built, comment) };
}

/**
 * Reads an existing unencrypted OpenSSH private key. Returns the public key line (taken from the key, with `comment`)
 * and the PEM as pasted. Throws 'ssh.importEncrypted' for a key with a passphrase, 'ssh.importInvalid' otherwise.
 */
export function importPrivateKey(pem: string, comment: string): { publicKey: string; privateKey: string } {
  const body = pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  let bytes: Uint8Array;
  try {
    bytes = unbase64(body);
  } catch {
    throw new Error('ssh.importInvalid');
  }
  if (bytes.length < MAGIC.length || DECODE.decode(bytes.slice(0, MAGIC.length)) !== MAGIC) {
    throw new Error('ssh.importInvalid');
  }
  let at = MAGIC.length;
  const readU32 = (): number => {
    const v = new DataView(bytes.buffer, bytes.byteOffset + at, 4).getUint32(0);
    at += 4;
    return v;
  };
  const readString = (): Uint8Array => {
    const len = readU32();
    if (at + len > bytes.length) throw new Error('ssh.importInvalid');
    const out = bytes.slice(at, at + len);
    at += len;
    return out;
  };
  const cipher = DECODE.decode(readString());
  readString(); // kdf name
  readString(); // kdf options
  if (readU32() !== 1) throw new Error('ssh.importInvalid');
  if (cipher !== 'none') throw new Error('ssh.importEncrypted');
  const publicBlob = readString();
  const keytype = DECODE.decode(new Uint8Array(publicBlob).slice(4, 4 + new DataView(publicBlob.buffer, publicBlob.byteOffset).getUint32(0)));
  if (!KEYTYPES_IMPORTABLE.includes(keytype)) throw new Error('ssh.importInvalid');
  return { publicKey: `${keytype} ${base64(publicBlob)} ${comment}`, privateKey: pem.trim() + '\n' };
}
