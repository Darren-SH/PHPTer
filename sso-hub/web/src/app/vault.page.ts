import { Component, OnDestroy, OnInit, computed, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { HubApi } from './hub-api';
import { messageFor } from './errors';
import { NfcCancelled, nfcSupported, readTagUrl } from './nfc';
import { DELETE_VAULT_ENTRY, SAVE_VAULT_ENTRY, SET_VAULT_CHECK, VAULT_CHECK, VAULT_ENTRIES } from './queries';
import { proofFromTagUrl } from './tag-proof';
import { ViewerService } from './viewer';
import { TranslatePipe, t } from './i18n';
import { generatePassword, PASSWORD_MAX, PASSWORD_MIN } from './password-gen';
import { ProxyQr, requestKeyByPhone } from './proxy-tap';
import { keyFromRaw } from './tag-keys';
import {
  decryptText, deriveVaultKey, encryptText, keyMatchesCheck, makeCheck,
} from './vault-crypto';

interface Cipher { iv: string; ct: string; }
interface Secret { title: string; username: string; password: string; notes: string; }
interface Row { id: string; secret: Secret | null; error: boolean; showPassword: boolean; }
interface PageData { total: number; items: { id: string; iv: string; ct: string }[]; }

const PAGE_SIZE = 10;

/** /vault: passwords stored encrypted. The key comes from the tag, so the server never sees a password. */
@Component({
  selector: 'app-vault',
  imports: [RouterLink, TranslatePipe],
  template: `
    <section class="vault">
      <h1>{{ 'menu.passwords' | t }}</h1>
      @if (message()) {
        <p class="message" role="status">{{ message() }}</p>
      }

      @if (!viewer.viewer()) {
        <p>{{ 'vault.signInFirst' | t }} <a routerLink="/login">{{ 'menu.signIn' | t }}</a></p>
      } @else if (!key()) {
        @if (check() === undefined) {
          <p>{{ 'common.loading' | t }}</p>
        } @else {
          <div class="card">
            @if (check() === null) {
              <h2>{{ 'vault.setupTitle' | t }}</h2>
              <p>{{ 'vault.setupText' | t }}</p>
            } @else {
              <h2>{{ 'vault.unlockTitle' | t }}</h2>
              <p>{{ 'vault.unlockText' | t }}</p>
            }
            <button type="button" [disabled]="busy() || !nfc" (click)="unlockWithTag()">{{ busy() ? ('vault.waitingForTag' | t) : ('vault.tapTag' | t) }}</button>
            @if (nfc) {
              <button type="button" class="secondary" [disabled]="busy()" (click)="unlockByPhone()">{{ 'vault.usePhone' | t }}</button>
            } @else {
              <p class="hint">{{ 'vault.noNfc' | t }}</p>
              <button type="button" [disabled]="busy()" (click)="unlockByPhone()">{{ busy() ? ('vault.waitingForTag' | t) : ('vault.unlockOnPhone' | t) }}</button>
            }
            @if (qr(); as q) {
              <div class="qr" role="status">
                <a [href]="q.url" class="qr-link" [title]="'vault.qrOpenLink' | t"><img [src]="q.dataUrl" width="220" height="220" [alt]="'vault.qrAlt' | t"></a>
                <p class="hint">{{ 'vault.iphoneQrHint' | t }}</p>
                <p>{{ 'vault.qrScanHint' | t }}</p>
                <button type="button" class="secondary" (click)="cancelPhone()">{{ 'common.cancel' | t }}</button>
              </div>
            }
          </div>
        }
      } @else {
        <div class="toolbar">
          <button type="button" (click)="startAdd()">{{ 'vault.addPassword' | t }}</button>
          <button type="button" class="secondary" (click)="lock()">{{ 'vault.lock' | t }}</button>
        </div>

        @if (editing(); as ed) {
          <form class="card edit" (submit)="save($event)">
            <h2>{{ ed.id ? ('vault.editPassword' | t) : ('vault.newPassword' | t) }}</h2>
            <label>{{ 'vault.fieldTitle' | t }} <input name="title" required maxlength="200" [value]="ed.secret.title" (input)="setField('title', val($event))"></label>
            <label>{{ 'vault.fieldUsername' | t }} <input name="username" maxlength="300" [value]="ed.secret.username" (input)="setField('username', val($event))"></label>
            <label>{{ 'vault.fieldPassword' | t }} <input name="password" type="text" autocomplete="off" maxlength="2000" [value]="ed.secret.password" (input)="setField('password', val($event))"></label>
            <div class="toolbar">
              <label>{{ 'vault.generateLength' | t }} <input name="genLength" type="number" min="12" max="128" [value]="genLength()" (input)="setLength(val($event))" style="width: 6rem"></label>
              <button type="button" class="secondary" (click)="fillGenerated()">{{ 'vault.generate' | t }}</button>
            </div>
            <label>{{ 'vault.fieldNotes' | t }} <textarea name="notes" rows="2" maxlength="4000" [value]="ed.secret.notes" (input)="setField('notes', val($event))"></textarea></label>
            <div class="toolbar">
              <button type="submit" [disabled]="busy()">{{ 'common.save' | t }}</button>
              <button type="button" class="secondary" (click)="editing.set(null)">{{ 'common.cancel' | t }}</button>
            </div>
          </form>
        }

        @if (loading()) {
          <p>{{ 'common.loading' | t }}</p>
        } @else if (rows().length === 0) {
          <p>{{ 'vault.noPasswords' | t }}</p>
        } @else {
          <div class="table-wrap">
            <table>
              <thead>
                <tr><th>{{ 'vault.fieldTitle' | t }}</th><th>{{ 'vault.fieldUsername' | t }}</th><th>{{ 'vault.fieldPassword' | t }}</th><th></th></tr>
              </thead>
              <tbody>
                @for (row of rows(); track row.id) {
                  <tr>
                    <td [attr.data-label]="'vault.fieldTitle' | t">{{ row.secret?.title ?? ('vault.undecryptable' | t) }}</td>
                    <td [attr.data-label]="'vault.fieldUsername' | t">{{ row.secret?.username }}</td>
                    <td [attr.data-label]="'vault.fieldPassword' | t">
                      @if (row.secret) {
                        <span class="pw">{{ row.showPassword ? row.secret.password : '••••••••' }}</span>
                        <button type="button" class="secondary small" (click)="togglePassword(row.id)">{{ row.showPassword ? ('vault.hide' | t) : ('vault.show' | t) }}</button>
                        @if (row.showPassword) {
                          <button type="button" class="secondary small icon" [attr.aria-label]="'vault.copyPassword' | t" [title]="'vault.copyPassword' | t" (click)="copyPassword(row)"><svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2" fill="none" stroke="currentColor" stroke-width="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10" fill="none" stroke="currentColor" stroke-width="2"/></svg></button>
                        }
                      }
                    </td>
                    <td class="actions" data-label="">
                      @if (row.secret) {
                        <button type="button" class="secondary small" (click)="startEdit(row)">{{ 'common.edit' | t }}</button>
                        <button type="button" class="secondary small" (click)="remove(row)">{{ 'common.delete' | t }}</button>
                      }
                    </td>
                  </tr>
                }
              </tbody>
            </table>
          </div>
          <nav class="pager" [attr.aria-label]="'vault.pages' | t">
            <button type="button" class="secondary" [disabled]="page() === 0" (click)="go(page() - 1)">{{ 'common.previous' | t }}</button>
            <span>{{ 'vault.pageOf' | t: { page: page() + 1, count: pageCount() } }}</span>
            <button type="button" class="secondary" [disabled]="page() + 1 >= pageCount()" (click)="go(page() + 1)">{{ 'common.next' | t }}</button>
          </nav>
        }
      }
    </section>
  `,
  styles: [`
    .vault { max-width: 56rem; margin: 1.5rem auto; padding: 0 1rem; }
    .card { border: 1px solid #ddd; border-radius: 10px; padding: 1rem; margin-bottom: 1rem; display: grid; gap: 0.6rem; }
    .toolbar { display: flex; flex-wrap: wrap; gap: 0.5rem; margin-bottom: 1rem; }
    label { display: grid; gap: 0.25rem; }
    input, textarea { font: inherit; padding: 0.4rem; width: 100%; box-sizing: border-box; }
    button { font: inherit; padding: 0.4rem 0.8rem; border-radius: 6px; border: 0; background: #1f4fbf; color: #fff; cursor: pointer; }
    button:disabled { opacity: 0.5; cursor: default; }
    button.secondary { background: #eee; color: #222; }
    button.small { padding: 0.2rem 0.5rem; font-size: 0.85rem; }
    button.icon { display: inline-flex; align-items: center; padding: 0.2rem 0.4rem; }
    .hint, .message { color: #444; font-size: 0.9rem; }
    .qr { display: grid; gap: 0.5rem; justify-items: start; }
    .table-wrap { overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; }
    th, td { text-align: left; padding: 0.5rem; border-bottom: 1px solid #ddd; vertical-align: middle; }
    .pw { font-family: monospace; margin-right: 0.5rem; }
    .pager { display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; margin-top: 0.8rem; }
    @media (max-width: 640px) {
      table, thead, tbody, tr, th, td { display: block; width: 100%; }
      thead { display: none; }
      tr { border: 1px solid #ddd; border-radius: 8px; margin-bottom: 0.6rem; padding: 0.4rem; }
      td { border: 0; padding: 0.2rem 0; }
      td[data-label]::before { content: attr(data-label) ': '; color: #666; font-size: 0.8rem; }
      td[data-label=""]::before { content: none; }
      }
  `],
})
export class VaultPage implements OnInit, OnDestroy {
  private readonly api = inject(HubApi);
  readonly viewer = inject(ViewerService);
  readonly nfc = nfcSupported();

  readonly check = signal<Cipher | null | undefined>(undefined);
  readonly key = signal<CryptoKey | null>(null);
  readonly busy = signal(false);
  readonly loading = signal(false);
  readonly message = signal('');
  readonly editing = signal<{ id: string; secret: Secret } | null>(null);
  readonly rows = signal<Row[]>([]);
  readonly total = signal(0);
  readonly page = signal(0);
  readonly pageCount = computed(() => Math.max(1, Math.ceil(this.total() / PAGE_SIZE)));

  private abort: AbortController | null = null;

  async ngOnInit(): Promise<void> {
    await this.viewer.load();
    if (!this.viewer.viewer()) return;
    try {
      const data = await this.api.request<{ vaultCheck: Cipher | null }>(VAULT_CHECK);
      this.check.set(data.vaultCheck);
    } catch (error) {
      this.message.set(messageFor(error));
      this.check.set(null);
    }
  }

  ngOnDestroy(): void {
    this.abort?.abort();
    this.key.set(null);
  }

  val(event: Event): string {
    return (event.target as HTMLInputElement | HTMLTextAreaElement).value;
  }

  setField(field: keyof Secret, value: string): void {
    const ed = this.editing();
    if (ed) this.editing.set({ ...ed, secret: { ...ed.secret, [field]: value } });
  }

  /** Fills the password field of the open form with a new random password of the chosen length. */
  fillGenerated(): void {
    const length = this.genLength();
    if (!Number.isInteger(length) || length < PASSWORD_MIN || length > PASSWORD_MAX) {
      this.message.set(t('vault.generateRange', { min: PASSWORD_MIN, max: PASSWORD_MAX }));
      return;
    }
    this.setField('password', generatePassword(length));
  }

  async copyPassword(row: Row): Promise<void> {
    if (!row.secret) return;
    try {
      await navigator.clipboard.writeText(row.secret.password);
      this.message.set(t('vault.copied'));
    } catch {
      this.message.set(t('vault.copyFailed'));
    }
  }

  readonly genLength = signal(20);

  setLength(value: string): void {
    this.genLength.set(Number(value));
  }

  /** Taps the tag, derives the vault key, and sets it up on first use or checks it on later ones. */
  readonly qr = signal<ProxyQr | null>(null);

  /** Tap by proxy: the key comes from a tap on the phone, shown as a QR code here. */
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

  cancelPhone(): void {
    this.abort?.abort();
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

  /** Accepts the key only if it opens the vault's check value (or sets the check on first use). */
  private async unlock(key: CryptoKey): Promise<void> {
    let check = this.check();
    if (check === null) {
      const made = await makeCheck(key);
      await this.api.request(SET_VAULT_CHECK, made);
      check = made;
      this.check.set(made);
    } else if (check && !(await keyMatchesCheck(key, check))) {
      throw new Error(t('vault.wrongKey'));
    }
    this.key.set(key);
    this.page.set(0);
    await this.loadPage();
  }

  lock(): void {
    this.key.set(null);
    this.rows.set([]);
    this.editing.set(null);
  }

  go(page: number): void {
    this.page.set(page);
    void this.loadPage();
  }

  async loadPage(): Promise<void> {
    const key = this.key();
    if (!key) return;
    this.loading.set(true);
    try {
      const data = await this.api.request<{ vaultEntries: PageData }>(VAULT_ENTRIES, {
        offset: this.page() * PAGE_SIZE,
        limit: PAGE_SIZE,
      });
      this.total.set(data.vaultEntries.total);
      const rows: Row[] = [];
      for (const item of data.vaultEntries.items) {
        rows.push(await this.decryptRow(key, item));
      }
      this.rows.set(rows);
    } catch (error) {
      this.message.set(messageFor(error));
    } finally {
      this.loading.set(false);
    }
  }

  private async decryptRow(key: CryptoKey, item: { id: string; iv: string; ct: string }): Promise<Row> {
    try {
      const secret = JSON.parse(await decryptText(key, item.iv, item.ct)) as Secret;
      return { id: item.id, secret, error: false, showPassword: false };
    } catch {
      return { id: item.id, secret: null, error: true, showPassword: false };
    }
  }

  togglePassword(id: string): void {
    this.rows.update((rows) => rows.map((r) => (r.id === id ? { ...r, showPassword: !r.showPassword } : r)));
  }

  startAdd(): void {
    this.editing.set({ id: '', secret: { title: '', username: '', password: '', notes: '' } });
  }

  startEdit(row: Row): void {
    if (row.secret) this.editing.set({ id: row.id, secret: { ...row.secret } });
  }

  async save(event: Event): Promise<void> {
    event.preventDefault();
    const key = this.key();
    const ed = this.editing();
    if (!key || !ed) return;
    this.busy.set(true);
    this.message.set('');
    try {
      const sealed = await encryptText(key, JSON.stringify(ed.secret));
      await this.api.request(SAVE_VAULT_ENTRY, { id: ed.id || null, iv: sealed.iv, ct: sealed.ct });
      this.editing.set(null);
      this.message.set(t('vault.saved'));
      await this.loadPage();
    } catch (error) {
      this.message.set(messageFor(error));
    } finally {
      this.busy.set(false);
    }
  }

  async remove(row: Row): Promise<void> {
    if (!confirm(t('vault.confirmDelete', { title: row.secret?.title ?? '' }))) return;
    try {
      await this.api.request(DELETE_VAULT_ENTRY, { id: row.id });
      await this.loadPage();
    } catch (error) {
      this.message.set(messageFor(error));
    }
  }

}
