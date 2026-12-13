import { Component, OnInit, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { HubApi } from './hub-api';
import { messageFor } from './errors';
import { NfcCancelled, nfcSupported, readTagUrl } from './nfc';
import { DELETE_SSH_KEY, SAVE_SSH_KEY, SSH_KEYS, VAULT_CHECK } from './queries';
import { proofFromTagUrl } from './tag-proof';
import { ProxyQr, requestKeyByPhone } from './proxy-tap';
import { keyFromRaw } from './tag-keys';
import { decryptText, deriveVaultKey, encryptText, keyMatchesCheck } from './vault-crypto';
import { generateKey, importPrivateKey, KEY_TYPES, KeyType } from './sshkey-crypto';
import { TranslatePipe, t } from './i18n';

interface Cipher { iv: string; ct: string; }

/** A safe file name from a key's name: letters, digits, dot, dash and underscore only. */
function fileName(name: string): string {
  return name.trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'ssh-key';
}

/** Saves text as a file through a temporary download link. */
function download(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
/** What is sealed for each key: the private key and the notes. Name and public key are stored in plain text. */
interface Sealed { privateKey: string; notes: string; }
interface Row { id: string; name: string; publicKey: string; iv: string; ct: string; sealed: Sealed | null; }

/** /ssh-keys: SSH keys with the private key and notes sealed by the vault key. Unlock works as on /vault. */
@Component({
  selector: 'app-ssh-keys',
  imports: [RouterLink, TranslatePipe],
  template: `
    <section class="page">
      <h1>{{ 'ssh.title' | t }}</h1>
      <p><a routerLink="/vault">{{ 'menu.passwords' | t }}</a></p>
      @if (key() === null) {
        <div class="card">
          <h2>{{ 'vault.unlockTitle' | t }}</h2>
          <p>{{ 'ssh.unlockText' | t }}</p>
          <p class="row">
            <button type="button" [disabled]="busy() || !nfc" (click)="unlockWithTag()">{{ busy() ? ('vault.waitingForTag' | t) : ('vault.tapTag' | t) }}</button>
            <button type="button" class="secondary" [disabled]="busy()" (click)="unlockByPhone()">{{ 'vault.usePhone' | t }}</button>
          </p>
          @if (qr(); as q) {
            <div class="qr" role="status">
              <a [href]="q.url" class="qr-link" [title]="'vault.qrOpenLink' | t"><img [src]="q.dataUrl" width="220" height="220" [alt]="'vault.qrAlt' | t"></a>
              <p class="hint">{{ 'vault.iphoneQrHint' | t }}</p>
              <p>{{ 'vault.qrScanHint' | t }}</p>
              <button type="button" class="secondary" (click)="cancelPhone()">{{ 'common.cancel' | t }}</button>
            </div>
          }
        </div>
      } @else {
        <div class="card">
          <h2>{{ 'ssh.generateTitle' | t }}</h2>
          <form (submit)="generate($event)">
            <label>{{ 'ssh.nameLabel' | t }}
              <input name="name" required maxlength="120" [value]="newName()" (input)="newName.set(val($event))">
            </label>
            <label>{{ 'ssh.typeLabel' | t }}
              <select name="type" [value]="newType()" (change)="setType(val($event))">
                @for (type of types; track type) {
                  <option [value]="type">{{ 'ssh.type.' + type | t }}</option>
                }
              </select>
            </label>
            <p class="hint">{{ 'ssh.typeHint' | t }}</p>
            <label>{{ 'ssh.notesLabel' | t }}
              <textarea name="notes" rows="4" [value]="newNotes()" (input)="newNotes.set(val($event))"></textarea>
            </label>
            <p><button type="submit" [disabled]="busy() || !newName().trim()">{{ busy() ? ('ssh.generating' | t) : ('ssh.generate' | t) }}</button></p>
          </form>
        </div>

        <div class="card">
          <h2>{{ 'ssh.importTitle' | t }}</h2>
          <p class="hint">{{ 'ssh.importHint' | t }}</p>
          <form (submit)="importKey($event)">
            <label>{{ 'ssh.nameLabel' | t }}
              <input name="importName" required maxlength="120" [value]="importName()" (input)="importName.set(val($event))">
            </label>
            <label>{{ 'ssh.privateKey' | t }}
              <textarea name="pem" class="mono" rows="8" required [value]="importPem()" (input)="importPem.set(val($event))"></textarea>
            </label>
            <label>{{ 'ssh.notesLabel' | t }}
              <textarea name="importNotes" rows="3" [value]="importNotes()" (input)="importNotes.set(val($event))"></textarea>
            </label>
            <p><button type="submit" [disabled]="busy() || !importName().trim() || !importPem().trim()">{{ 'ssh.import' | t }}</button></p>
          </form>
        </div>

        @for (row of rows(); track row.id) {
          <div class="card">
            <h2>{{ row.name }}</h2>
            <p><strong>{{ 'ssh.publicKey' | t }}</strong></p>
            <textarea class="mono" rows="2" readonly [value]="row.publicKey"></textarea>
            <p class="row">
              <button type="button" class="secondary" (click)="copyPublic(row)">{{ 'ssh.copyPublic' | t }}</button>
              <button type="button" class="secondary" (click)="savePublic(row)">{{ 'ssh.savePublic' | t }}</button>
              <button type="button" class="secondary" [disabled]="busy()" (click)="savePrivate(row)">{{ 'ssh.savePrivate' | t }}</button>
            </p>
            @if (row.sealed; as s) {
              <p><strong>{{ 'ssh.privateKey' | t }}</strong></p>
              <textarea class="mono" rows="8" readonly [value]="s.privateKey"></textarea>
              <p><button type="button" class="secondary" (click)="hide(row)">{{ 'ssh.hidePrivate' | t }}</button></p>
              <label>{{ 'ssh.notesLabel' | t }}
                <textarea rows="4" [value]="s.notes" (input)="setNotes(row, val($event))"></textarea>
              </label>
              <p><button type="button" class="secondary" [disabled]="busy()" (click)="saveNotes(row)">{{ 'ssh.saveNotes' | t }}</button></p>
            } @else {
              <p><button type="button" class="secondary" (click)="show(row)">{{ 'ssh.showPrivate' | t }}</button></p>
            }
            <p><button type="button" class="danger" [disabled]="busy()" (click)="remove(row)">{{ 'ssh.delete' | t }}</button></p>
          </div>
        } @empty {
          <p class="hint">{{ 'ssh.empty' | t }}</p>
        }
        <p><button type="button" class="secondary" (click)="lock()">{{ 'ssh.lock' | t }}</button></p>
      }
      @if (message()) {
        <p role="alert">{{ message() }}</p>
      }
    </section>
  `,
  styles: [`
    .page { max-width: 46rem; margin: 1.5rem auto; padding: 0 1rem; }
    .card { border: 1px solid #ddd; border-radius: 10px; padding: 1rem; display: grid; gap: 0.6rem; margin-bottom: 1rem; }
    input, textarea { font: inherit; padding: 0.4rem; width: 100%; box-sizing: border-box; }
    .mono { font-family: monospace; font-size: 0.8rem; }
    button { font: inherit; padding: 0.4rem 0.8rem; border-radius: 6px; border: 0; background: #1f4fbf; color: #fff; cursor: pointer; }
    button:disabled { opacity: 0.5; cursor: default; }
    button.secondary { background: #eee; color: #222; }
    button.danger { background: #b3261e; color: #fff; }
    .row { display: flex; gap: 0.5rem; flex-wrap: wrap; }
    .hint { color: #555; font-size: 0.9rem; }
    .qr { display: grid; gap: 0.5rem; justify-items: start; }
  `],
})
export class SshKeysPage implements OnInit {
  private readonly api = inject(HubApi);
  readonly nfc = nfcSupported();

  readonly check = signal<Cipher | null | undefined>(undefined);
  readonly key = signal<CryptoKey | null>(null);
  readonly rows = signal<Row[]>([]);
  readonly busy = signal(false);
  readonly message = signal('');
  readonly newName = signal('');
  readonly newNotes = signal('');
  readonly newType = signal<KeyType>('ed25519');
  readonly types = KEY_TYPES;
  readonly importName = signal('');
  readonly importPem = signal('');
  readonly importNotes = signal('');
  readonly qr = signal<ProxyQr | null>(null);
  private abort: AbortController | null = null;

  async ngOnInit(): Promise<void> {
    try {
      const data = await this.api.request<{ vaultCheck: Cipher | null }>(VAULT_CHECK);
      this.check.set(data.vaultCheck);
    } catch (error) {
      this.message.set(messageFor(error));
    }
  }

  setType(value: string): void {
    this.newType.set(value as KeyType);
  }

  val(event: Event): string {
    return (event.target as HTMLInputElement | HTMLTextAreaElement).value;
  }

  cancelPhone(): void {
    this.abort?.abort();
  }

  async unlockByPhone(): Promise<void> {
    this.message.set('');
    this.abort?.abort();
    this.abort = new AbortController();
    this.busy.set(true);
    try {
      const raw = await requestKeyByPhone(this.api, 'vault', (q) => this.qr.set(q), this.abort.signal);
      await this.unlock(await keyFromRaw(raw));
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) this.message.set(messageFor(error));
    } finally {
      this.qr.set(null);
      this.busy.set(false);
    }
  }

  async unlockWithTag(): Promise<void> {
    this.message.set('');
    this.abort?.abort();
    this.abort = new AbortController();
    this.busy.set(true);
    try {
      const url = await readTagUrl(this.abort.signal);
      const proof = proofFromTagUrl(url, location.origin);
      if (!proof) throw new Error(t('errors.tagNotForService'));
      await this.unlock(await deriveVaultKey(proof.secret));
    } catch (error) {
      if (!(error instanceof NfcCancelled)) this.message.set(messageFor(error));
    } finally {
      this.busy.set(false);
    }
  }

  /** The same key as the password vault, checked against its check value. */
  private async unlock(key: CryptoKey): Promise<void> {
    const check = this.check();
    if (!check) {
      throw new Error(t('ssh.setUpVaultFirst'));
    }
    if (!(await keyMatchesCheck(key, check))) {
      throw new Error(t('vault.wrongKey'));
    }
    this.key.set(key);
    await this.load();
  }

  lock(): void {
    this.key.set(null);
    this.rows.set([]);
  }

  async load(): Promise<void> {
    const data = await this.api.request<{ sshKeys: { items: { id: string; name: string; publicKey: string; iv: string; ct: string }[] } }>(
      SSH_KEYS,
      { offset: 0, limit: 50 },
    );
    this.rows.set(data.sshKeys.items.map((i) => ({ ...i, sealed: null })));
  }

  private async openSealed(row: Row): Promise<Sealed> {
    const key = this.key();
    if (!key) throw new Error(t('vault.wrongKey'));
    return JSON.parse(await decryptText(key, row.iv, row.ct)) as Sealed;
  }

  async show(row: Row): Promise<void> {
    this.message.set('');
    try {
      const sealed = await this.openSealed(row);
      this.rows.update((rs) => rs.map((r) => (r.id === row.id ? { ...r, sealed } : r)));
    } catch (error) {
      this.message.set(messageFor(error));
    }
  }

  hide(row: Row): void {
    this.rows.update((rs) => rs.map((r) => (r.id === row.id ? { ...r, sealed: null } : r)));
  }

  setNotes(row: Row, notes: string): void {
    this.rows.update((rs) => rs.map((r) => (r.id === row.id && r.sealed ? { ...r, sealed: { ...r.sealed, notes } } : r)));
  }

  /** Re-seals the key with the edited notes. The private key itself does not change. */
  async saveNotes(row: Row): Promise<void> {
    const current = this.rows().find((r) => r.id === row.id);
    const key = this.key();
    if (!key || !current?.sealed) return;
    this.busy.set(true);
    this.message.set('');
    try {
      const sealed = await encryptText(key, JSON.stringify(current.sealed));
      await this.api.request(SAVE_SSH_KEY, { id: row.id, name: row.name, publicKey: row.publicKey, iv: sealed.iv, ct: sealed.ct });
      this.message.set(t('ssh.saved'));
      await this.load();
    } catch (error) {
      this.message.set(messageFor(error));
    } finally {
      this.busy.set(false);
    }
  }

  /** Makes a key of the chosen type in this browser and stores it: name and public key in plain text, the rest sealed. */
  async generate(event: Event): Promise<void> {
    event.preventDefault();
    const name = this.newName().trim();
    if (!name) return;
    await this.store(name, () => generateKey(this.newType(), name), this.newNotes(), () => {
      this.newName.set('');
      this.newNotes.set('');
      this.message.set(t('ssh.generated'));
    });
  }

  /** Stores an existing unencrypted private key. Its public key is read from the key itself. */
  async importKey(event: Event): Promise<void> {
    event.preventDefault();
    const name = this.importName().trim();
    if (!name) return;
    await this.store(name, () => Promise.resolve(importPrivateKey(this.importPem(), name)), this.importNotes(), () => {
      this.importName.set('');
      this.importPem.set('');
      this.importNotes.set('');
      this.message.set(t('ssh.imported'));
    });
  }

  private async store(name: string, make: () => Promise<{ publicKey: string; privateKey: string }>, notes: string, done: () => void): Promise<void> {
    const key = this.key();
    if (!key) return;
    this.busy.set(true);
    this.message.set('');
    try {
      const made = await make();
      const sealed = await encryptText(key, JSON.stringify({ privateKey: made.privateKey, notes } satisfies Sealed));
      await this.api.request(SAVE_SSH_KEY, { name, publicKey: made.publicKey, iv: sealed.iv, ct: sealed.ct });
      done();
      await this.load();
    } catch (error) {
      this.message.set(this.failure(error));
    } finally {
      this.busy.set(false);
    }
  }

  private failure(error: unknown): string {
    if (error instanceof Error && error.message.startsWith('ssh.')) return t(error.message);
    if (error instanceof Error && error.name === 'NotSupportedError') return t('ssh.unsupported');
    return messageFor(error);
  }

  /** Saves the public key as <name>.pub, the way ssh-keygen names it. */
  savePublic(row: Row): void {
    download(`${fileName(row.name)}.pub`, row.publicKey + '\n');
    this.message.set(t('ssh.savedFile'));
  }

  /** Decrypts the private key and saves it as <name>, with the OpenSSH private key format. */
  async savePrivate(row: Row): Promise<void> {
    this.message.set('');
    this.busy.set(true);
    try {
      const sealed = await this.openSealed(row);
      download(fileName(row.name), sealed.privateKey);
      this.message.set(t('ssh.savedPrivate'));
    } catch (error) {
      this.message.set(this.failure(error));
    } finally {
      this.busy.set(false);
    }
  }

  async copyPublic(row: Row): Promise<void> {
    await navigator.clipboard.writeText(row.publicKey);
    this.message.set(t('ssh.copied'));
  }

  async remove(row: Row): Promise<void> {
    if (!confirm(t('ssh.confirmDelete', { name: row.name }))) return;
    try {
      await this.api.request(DELETE_SSH_KEY, { id: row.id });
      await this.load();
    } catch (error) {
      this.message.set(messageFor(error));
    }
  }
}
