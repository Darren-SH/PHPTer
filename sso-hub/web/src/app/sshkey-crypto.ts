// SSH key generation for the SSH key vault. Ed25519 keys are made by WebCrypto and written in the OpenSSH formats:
//   public:  "ssh-ed25519 <base64 blob> <comment>"
//   private: an unencrypted "openssh-key-v1" PEM block (the vault seals it, so it is not encrypted again here).
// No imports: this file is also run by the Node check in playwright-tools.

const TEXT = new TextEncoder();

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

/** The public key blob: string "ssh-ed25519", string the 32-byte public key. */
function publicBlob(publicKey: Uint8Array): Uint8Array {
  return concat([sshText('ssh-ed25519'), sshString(publicKey)]);
}

/** An OpenSSH "openssh-key-v1" private key with no cipher, PEM-wrapped. */
export function opensshPrivatePem(publicKey: Uint8Array, seed: Uint8Array, comment: string): string {
  const check = crypto.getRandomValues(new Uint8Array(4));
  const private64 = concat([seed, publicKey]);
  let section = concat([
    check, check,
    sshText('ssh-ed25519'), sshString(publicKey), sshString(private64), sshText(comment),
  ]);
  // Pad to a multiple of 8 with 1, 2, 3...
  const pad = (8 - (section.length % 8)) % 8;
  const padding = new Uint8Array(Array.from({ length: pad }, (_, i) => i + 1));
  section = concat([section, padding]);

  const body = concat([
    TEXT.encode('openssh-key-v1\0'),
    sshText('none'), sshText('none'), sshString(new Uint8Array(0)),
    u32(1),
    sshString(publicBlob(publicKey)),
    sshString(section),
  ]);
  const lines = base64(body).match(/.{1,70}/g) ?? [];
  return ['-----BEGIN OPENSSH PRIVATE KEY-----', ...lines, '-----END OPENSSH PRIVATE KEY-----', ''].join('\n');
}

export function opensshPublicLine(publicKey: Uint8Array, comment: string): string {
  return `ssh-ed25519 ${base64(publicBlob(publicKey))} ${comment}`;
}

/** Makes a new Ed25519 key. Throws if this browser cannot make Ed25519 keys. */
export async function generateEd25519(comment: string): Promise<{ publicKey: string; privateKey: string }> {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  // The Ed25519 PKCS#8 structure ends with the 32-byte seed.
  const seed = pkcs8.slice(pkcs8.length - 32);
  return {
    publicKey: opensshPublicLine(raw, comment),
    privateKey: opensshPrivatePem(raw, seed, comment),
  };
}
