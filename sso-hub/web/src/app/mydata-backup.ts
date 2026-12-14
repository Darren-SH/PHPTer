// My Data backup. The backup is a JSON payload that holds only ciphertext: each item's sealed name, note and body, and
// each password and SSH key as it is stored. The payload is then sealed again with a backup key derived from the
// user's own tag (HKDF label "PHPTER/v1/mydata-backup") and written as the same chunked parts as the admin backup.
// So the server never sees names or contents, and a backup holds only the signed-in user's rows.
import { decryptBackupParts, encryptBackupParts } from './backup-crypto';
import { MY_DATA_BODY, MY_DATA_LIST, SSH_KEYS, VAULT_ENTRIES } from './queries';
import { b64uDecode, decryptBytes, decryptText } from './vault-crypto';

export const MYDATA_FORMAT = 'phpter-mydata-backup';
export const MYDATA_VERSION = 1;
const PAGE = 50;
const MAX_ITEMS = 20000;

/** The API call used to read the user's rows. The page passes the hub client; tests pass a stub. */
export type ApiCall = <T>(query: string, variables?: Record<string, unknown>) => Promise<T>;

export interface BackupItem {
  id: string;
  parentId: string | null;
  kind: 'folder' | 'file';
  metaIv: string;
  metaCt: string;
  bodyIv: string | null;
  bodyCt: string | null;
  createdAt: number;
  updatedAt: number;
}
export interface BackupPayload {
  format: string;
  version: number;
  exportedAt: string;
  items: BackupItem[];
  passwords: { id: string; iv: string; ct: string }[];
  sshKeys: { id: string; name: string; publicKey: string; iv: string; ct: string }[];
}

/** 256-bit AES-GCM key from the tag secret, for My Data backups only. Same bytes as the phone tap's 'mydata' key. */
export async function deriveMyDataBackupKey(tagSecret: string): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', b64uDecode(tagSecret) as BufferSource, 'HKDF', false, ['deriveKey']);

  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: new TextEncoder().encode('PHPTER/v1/mydata-backup') },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/** Reads every folder, file (with its body), password and SSH key the signed-in user owns. */
export async function gatherBackup(api: ApiCall, now: Date): Promise<BackupPayload> {
  const items: BackupItem[] = [];
  const queue: (string | null)[] = [null];
  while (queue.length) {
    const parentId = queue.shift() ?? null;
    const data = await api<{ myDataList: Omit<BackupItem, 'bodyIv' | 'bodyCt'>[] }>(MY_DATA_LIST, { parentId });
    for (const row of data.myDataList) {
      if (items.length >= MAX_ITEMS) throw new Error('mydata.backupTooLarge');
      let bodyIv: string | null = null;
      let bodyCt: string | null = null;
      if (row.kind === 'folder') {
        queue.push(row.id);
      } else {
        const body = await api<{ myDataBody: { iv: string; ct: string } }>(MY_DATA_BODY, { id: row.id });
        bodyIv = body.myDataBody.iv;
        bodyCt = body.myDataBody.ct;
      }
      items.push({ ...row, bodyIv, bodyCt });
    }
  }

  const passwords: BackupPayload['passwords'] = [];
  for (let offset = 0; ; offset += PAGE) {
    const data = await api<{ vaultEntries: { total: number; items: BackupPayload['passwords'] } }>(VAULT_ENTRIES, { offset, limit: PAGE });
    passwords.push(...data.vaultEntries.items);
    if (offset + PAGE >= data.vaultEntries.total || data.vaultEntries.items.length === 0) break;
  }

  const sshKeys: BackupPayload['sshKeys'] = [];
  for (let offset = 0; ; offset += PAGE) {
    const data = await api<{ sshKeys: { total: number; items: BackupPayload['sshKeys'] } }>(SSH_KEYS, { offset, limit: PAGE });
    sshKeys.push(...data.sshKeys.items);
    if (offset + PAGE >= data.sshKeys.total || data.sshKeys.items.length === 0) break;
  }

  return { format: MYDATA_FORMAT, version: MYDATA_VERSION, exportedAt: now.toISOString(), items, passwords, sshKeys };
}

/** Seals the payload into part files with the backup key. Each part is a separate file, as for the admin backup. */
export async function sealBackup(key: CryptoKey, payload: BackupPayload): Promise<Blob[]> {
  return encryptBackupParts(key, new Blob([JSON.stringify(payload)], { type: 'application/json' }));
}

/** Opens the part files with the backup key and checks that the result is a My Data backup. */
export async function openBackup(key: CryptoKey, files: Blob[]): Promise<BackupPayload> {
  const obj = JSON.parse(await (await decryptBackupParts(key, files)).text()) as Partial<BackupPayload>;
  if (obj.format !== MYDATA_FORMAT || obj.version !== MYDATA_VERSION || !Array.isArray(obj.items)
    || !Array.isArray(obj.passwords) || !Array.isArray(obj.sshKeys)) {
    throw new Error('mydata.backupNotMine');
  }

  return obj as BackupPayload;
}

export interface PlainFile { path: string; name: string; note: string; type: string; size: number; text?: string; base64?: string; error?: boolean }
export interface PlainBackup {
  exportedAt: string;
  folders: string[];
  files: PlainFile[];
  passwords: ({ title: string; username: string; password: string; notes: string } | { error: true })[];
  sshKeys: ({ name: string; publicKey: string; privateKey: string; notes: string } | { name: string; publicKey: string; error: true })[];
}

/**
 * Turns a backup into plain text for the user to keep. Opens every item with the vault key, which the user has
 * already unlocked. Items this key cannot open are marked, not dropped.
 */
export async function readBackup(vaultKey: CryptoKey, payload: BackupPayload): Promise<PlainBackup> {
  const names = new Map<string, { parentId: string | null; name: string }>();
  const out: PlainBackup = { exportedAt: payload.exportedAt, folders: [], files: [], passwords: [], sshKeys: [] };

  for (const item of payload.items) {
    if (item.kind !== 'folder') continue;
    try {
      const meta = JSON.parse(await decryptText(vaultKey, item.metaIv, item.metaCt)) as { name: string };
      names.set(item.id, { parentId: item.parentId, name: meta.name });
    } catch {
      names.set(item.id, { parentId: item.parentId, name: '(unreadable folder)' });
    }
  }
  const pathOf = (parentId: string | null): string => {
    const parts: string[] = [];
    let cursor = parentId;
    for (let guard = 0; cursor !== null && guard < 1000; guard++) {
      const node = names.get(cursor);
      if (!node) break;
      parts.unshift(node.name);
      cursor = node.parentId;
    }
    return parts.join('/');
  };
  for (const [id, node] of names) {
    out.folders.push(`${pathOf(node.parentId)}${pathOf(node.parentId) ? '/' : ''}${node.name}`);
    void id;
  }

  for (const item of payload.items) {
    if (item.kind !== 'file') continue;
    try {
      const meta = JSON.parse(await decryptText(vaultKey, item.metaIv, item.metaCt)) as { name: string; note: string; size: number; type: string };
      const bytes = item.bodyIv && item.bodyCt ? await decryptBytes(vaultKey, item.bodyIv, item.bodyCt) : new Uint8Array();
      const dir = pathOf(item.parentId);
      const file: PlainFile = { path: dir ? `${dir}/${meta.name}` : meta.name, name: meta.name, note: meta.note, type: meta.type, size: meta.size };
      if (meta.type === 'txt' || meta.type === 'md') file.text = new TextDecoder().decode(bytes);
      else file.base64 = toBase64(bytes);
      out.files.push(file);
    } catch {
      out.files.push({ path: `(unreadable ${item.id})`, name: '', note: '', type: '', size: 0, error: true });
    }
  }

  for (const p of payload.passwords) {
    try {
      out.passwords.push(JSON.parse(await decryptText(vaultKey, p.iv, p.ct)));
    } catch {
      out.passwords.push({ error: true });
    }
  }

  for (const k of payload.sshKeys) {
    try {
      const sealed = JSON.parse(await decryptText(vaultKey, k.iv, k.ct)) as { privateKey: string; notes: string };
      out.sshKeys.push({ name: k.name, publicKey: k.publicKey, privateKey: sealed.privateKey, notes: sealed.notes });
    } catch {
      out.sshKeys.push({ name: k.name, publicKey: k.publicKey, error: true });
    }
  }

  return out;
}

function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}
