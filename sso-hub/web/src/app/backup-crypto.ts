// Admin backup encryption. The key comes from the admin's tag, so the server never sees it.
// Key = HKDF-SHA256(tag secret, info "PHPTER/v1/backup") -> AES-256-GCM.
//
// A backup is split into 50 MB chunks, and each chunk is written as its own part file (.phpterbak). Version 3 layout
// of one part, all integers big-endian:
//   header (41 bytes): "NTBK" | 3 | backupId (16 random bytes) | index (u32) | chunkCount (u32) | chunkSize (u32) | plainLength (u64)
//   then: iv (12 bytes) | AES-GCM ciphertext + tag
// The header and the chunk's last-chunk flag are the additional data, so a part can't be moved to another backup or
// another position. A restore needs every index from 0 to chunkCount-1, and each part states how many there are, so
// the page knows exactly which parts are still missing.
//
// Older single-file formats are still read: version 2 (one file with all chunks inside) and version 1 (one AES-GCM
// blob over the whole file).
import { b64uDecode } from './vault-crypto';

const MAGIC = [0x4e, 0x54, 0x42, 0x4b]; // "NTBK"
const VERSION_1 = 1;
const VERSION_2 = 2;
const VERSION_3 = 3;
const V1_HEADER = 5;
const V2_HEADER = 21;
const V3_HEADER = 41;
const IV_BYTES = 12;
const TAG_BYTES = 16;
/** Plain data per chunk (and per part file). */
export const CHUNK_BYTES = 50 * 1024 * 1024;
/** Largest chunk a file may declare, and largest backup it may hold. Guards against a damaged header. */
const MAX_CHUNK_BYTES = 256 * 1024 * 1024;
const MAX_TOTAL_BYTES = 1024 * 1024 * 1024;

const NOT_A_BACKUP = 'This is not a backup file.';
const WRONG_KEY = 'This tag does not open this backup. Tap the tag that made it, or the file is damaged.';
const DAMAGED = 'This backup file is damaged or incomplete.';

export async function deriveBackupKey(tagSecret: string): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', b64uDecode(tagSecret) as BufferSource, 'HKDF', false, ['deriveKey']);

  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: new TextEncoder().encode('PHPTER/v1/backup') },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/**
 * Splits a backup into encrypted part files, in order, each holding partBytes of plain data (the hub's
 * BACKUP_PART_BYTES). Reads the source a part at a time.
 */
export async function encryptBackupParts(key: CryptoKey, source: Blob, partBytes: number = CHUNK_BYTES): Promise<Blob[]> {
  if (!Number.isInteger(partBytes) || partBytes < 1024 || partBytes > MAX_CHUNK_BYTES) {
    throw new Error('The hub gave a part size this page cannot use.');
  }
  const size = source.size;
  const chunkCount = Math.max(1, Math.ceil(size / partBytes));
  const backupId = crypto.getRandomValues(new Uint8Array(16));
  const parts: Blob[] = [];

  for (let index = 0; index < chunkCount; index++) {
    const start = index * partBytes;
    const plain = new Uint8Array(await source.slice(start, Math.min(size, start + partBytes)).arrayBuffer());
    const header = v3Header(backupId, index, chunkCount, size, partBytes);
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
    const sealed = new Uint8Array(await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: iv as BufferSource, additionalData: chunkAad(header, index, index === chunkCount - 1) as BufferSource },
      key,
      plain as BufferSource,
    ));
    parts.push(new Blob([header as BlobPart, iv as BlobPart, sealed as BlobPart], { type: 'application/octet-stream' }));
  }

  return parts;
}

/**
 * Restores a backup from its part files, in any order. Checks that the files belong together and that none is missing,
 * and checks each chunk as it is decrypted. Returns the zip as one blob. Older single files are accepted alone.
 */
export async function decryptBackupParts(key: CryptoKey, files: Blob[]): Promise<Blob> {
  if (files.length === 0) {
    throw new Error('Choose the backup file (or files).');
  }
  const versions = await Promise.all(files.map(versionOf));
  if (versions.some((v) => v !== VERSION_3)) {
    if (files.length !== 1) {
      throw new Error('Choose one backup file, not several.');
    }
    return versions[0] === VERSION_1 ? decryptVersion1File(key, files[0]) : decryptVersion2File(key, files[0]);
  }

  const parts = await Promise.all(files.map(readV3Part));
  const { backupId, chunkCount, chunkSize, plainLength } = parts[0];
  if (parts.some((p) => !sameBytes(p.backupId, backupId) || p.chunkCount !== chunkCount || p.chunkSize !== chunkSize || p.plainLength !== plainLength)) {
    throw new Error('These files are not parts of the same backup.');
  }
  const byIndex = new Map<number, V3Part>();
  for (const part of parts) {
    if (byIndex.has(part.index)) {
      throw new Error(`Part ${part.index + 1} of ${chunkCount} was chosen twice.`);
    }
    byIndex.set(part.index, part);
  }
  const missing: number[] = [];
  for (let i = 0; i < chunkCount; i++) {
    if (!byIndex.has(i)) missing.push(i + 1);
  }
  if (missing.length > 0) {
    throw new Error(`Missing ${missing.length === 1 ? 'part' : 'parts'} ${missing.join(', ')} of ${chunkCount}. Choose all the .phpterbak files of this backup.`);
  }

  const plain: BlobPart[] = [];
  for (let i = 0; i < chunkCount; i++) {
    plain.push(await decryptV3Part(key, byIndex.get(i)!));
  }

  return new Blob(plain, { type: 'application/zip' });
}

interface V3Part {
  file: Blob;
  backupId: Uint8Array;
  index: number;
  chunkCount: number;
  chunkSize: number;
  plainLength: number;
  header: Uint8Array;
}

function v3Header(backupId: Uint8Array, index: number, chunkCount: number, plainLength: number, chunkSize: number): Uint8Array {
  const header = new Uint8Array(V3_HEADER);
  header.set(MAGIC, 0);
  header[4] = VERSION_3;
  header.set(backupId, 5);
  const view = new DataView(header.buffer);
  view.setUint32(21, index);
  view.setUint32(25, chunkCount);
  view.setUint32(29, chunkSize);
  view.setBigUint64(33, BigInt(plainLength));

  return header;
}

async function readV3Part(file: Blob): Promise<V3Part> {
  if (file.size < V3_HEADER + IV_BYTES + TAG_BYTES) {
    throw new Error(DAMAGED);
  }
  const header = new Uint8Array(await file.slice(0, V3_HEADER).arrayBuffer());
  const view = new DataView(header.buffer);
  const backupId = header.slice(5, 21);
  const index = view.getUint32(21);
  const chunkCount = view.getUint32(25);
  const chunkSize = view.getUint32(29);
  const plainLength = Number(view.getBigUint64(33));
  if (chunkSize < 1 || chunkSize > MAX_CHUNK_BYTES || plainLength > MAX_TOTAL_BYTES) {
    throw new Error(NOT_A_BACKUP);
  }
  if (chunkCount !== Math.max(1, Math.ceil(plainLength / chunkSize)) || index >= chunkCount) {
    throw new Error(NOT_A_BACKUP);
  }
  const plainBytes = index === chunkCount - 1 ? plainLength - (chunkCount - 1) * chunkSize : chunkSize;
  if (file.size !== V3_HEADER + IV_BYTES + plainBytes + TAG_BYTES) {
    throw new Error(DAMAGED);
  }

  return { file, backupId, index, chunkCount, chunkSize, plainLength, header };
}

async function decryptV3Part(key: CryptoKey, part: V3Part): Promise<BlobPart> {
  const iv = new Uint8Array(await part.file.slice(V3_HEADER, V3_HEADER + IV_BYTES).arrayBuffer());
  const sealed = new Uint8Array(await part.file.slice(V3_HEADER + IV_BYTES).arrayBuffer());
  try {
    return await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: iv as BufferSource, additionalData: chunkAad(part.header, part.index, part.index === part.chunkCount - 1) as BufferSource },
      key,
      sealed as BufferSource,
    );
  } catch {
    throw new Error(WRONG_KEY);
  }
}

function chunkAad(header: Uint8Array, index: number, last: boolean): Uint8Array {
  // Version 3 headers already hold the index; the index and last flag are added again so both are authenticated.
  const aad = new Uint8Array(header.length + 5);
  aad.set(header, 0);
  const view = new DataView(aad.buffer);
  view.setUint32(header.length, index);
  aad[header.length + 4] = last ? 1 : 0;

  return aad;
}

async function versionOf(file: Blob): Promise<number> {
  if (file.size < 5) {
    throw new Error(NOT_A_BACKUP);
  }
  const head = new Uint8Array(await file.slice(0, 5).arrayBuffer());
  if (!MAGIC.every((b, i) => head[i] === b)) {
    throw new Error(NOT_A_BACKUP);
  }

  return head[4];
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

async function decryptVersion2File(key: CryptoKey, file: Blob): Promise<Blob> {
  if (file.size < V2_HEADER) {
    throw new Error(NOT_A_BACKUP);
  }
  const header = new Uint8Array(await file.slice(0, V2_HEADER).arrayBuffer());
  const view = new DataView(header.buffer);
  const chunkSize = view.getUint32(5);
  const chunkCount = view.getUint32(9);
  const plainLength = Number(view.getBigUint64(13));
  if (chunkSize < 1 || chunkSize > MAX_CHUNK_BYTES || plainLength > MAX_TOTAL_BYTES) {
    throw new Error(NOT_A_BACKUP);
  }
  if (chunkCount !== Math.max(1, Math.ceil(plainLength / chunkSize))) {
    throw new Error(NOT_A_BACKUP);
  }

  const parts: BlobPart[] = [];
  let position = V2_HEADER;
  for (let index = 0; index < chunkCount; index++) {
    const last = index === chunkCount - 1;
    const plainBytes = last ? plainLength - (chunkCount - 1) * chunkSize : chunkSize;
    const span = IV_BYTES + plainBytes + TAG_BYTES;
    if (position + span > file.size) {
      throw new Error(DAMAGED);
    }
    const iv = new Uint8Array(await file.slice(position, position + IV_BYTES).arrayBuffer());
    const sealed = new Uint8Array(await file.slice(position + IV_BYTES, position + span).arrayBuffer());
    try {
      parts.push(await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: iv as BufferSource, additionalData: chunkAad(header, index, last) as BufferSource },
        key,
        sealed as BufferSource,
      ));
    } catch {
      throw new Error(WRONG_KEY);
    }
    position += span;
  }
  if (position !== file.size) {
    throw new Error(DAMAGED);
  }

  return new Blob(parts, { type: 'application/zip' });
}

async function decryptVersion1File(key: CryptoKey, file: Blob): Promise<Blob> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length < V1_HEADER + IV_BYTES + TAG_BYTES) {
    throw new Error(NOT_A_BACKUP);
  }
  const header = bytes.slice(0, V1_HEADER);
  const iv = bytes.slice(V1_HEADER, V1_HEADER + IV_BYTES);
  const ct = bytes.slice(V1_HEADER + IV_BYTES);
  try {
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: iv as BufferSource, additionalData: header as BufferSource },
      key,
      ct as BufferSource,
    );

    return new Blob([plain], { type: 'application/zip' });
  } catch {
    throw new Error(WRONG_KEY);
  }
}
