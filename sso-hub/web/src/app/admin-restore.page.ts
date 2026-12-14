import { Component, ElementRef, OnInit, ViewChild, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { messageFor } from './errors';
import { HubApi } from './hub-api';
import { hubUrl } from './hub-url';
import { NfcCancelled, nfcSupported, readTagUrl } from './nfc';
import { proofFromTagUrl } from './tag-proof';
import { NotBackupKey, requireBackupKeyTag } from './backup-key-check';
import { ViewerService } from './viewer';
import { decryptBackupParts, deriveBackupKey } from './backup-crypto';
import { keyFromRaw } from './tag-keys';
import { ProxyQr, requestKeyByPhone } from './proxy-tap';
import { AdminNav } from './admin-nav';
import { TranslatePipe, locale, t } from './i18n';

/** /admin/restore: decrypts a backup with the admin's key and unpacks it on the hub. Nothing live is replaced. */
/** The hub's answer to a check. Every list names files; ok means none of the lists has an entry. */
interface CheckReport {
  id: string;
  ok: boolean;
  failed: string[];
  missing: string[];
  unexpected: string[];
  unverified: string[];
}

@Component({
  selector: 'app-admin-restore',
  imports: [RouterLink, TranslatePipe, AdminNav],
  template: `
    <section class="page">
      <h1>{{ 'restore.title' | t }}</h1>
      @if (viewer.viewer()?.isAdmin) {
        <app-admin-nav />
      }      @if (!viewer.viewer()?.isAdmin) {
        <p role="alert">{{ 'keys.adminsOnly' | t }} <a routerLink="/login">{{ 'menu.signIn' | t }}</a></p>
      } @else {
        <div class="card">
          <p>{{ 'restore.chooseHint' | t }}</p>
          <input #fileInput type="file" accept=".phpterbak" multiple [attr.aria-label]="'restore.filesAria' | t" (change)="files.set(asList($event))">
          @if (files().length > 0) {
            <p class="hint">{{ 'restore.chosen' | t: { count: files().length, noun: files().length === 1 ? ('restore.fileOne' | t) : ('restore.fileMany' | t) } }}</p>
          }
          <button type="button" [disabled]="busy() || !files().length || !nfc" (click)="restore()">{{ busy() ? ('backup.working' | t) : ('restore.tapAndRestore' | t) }}</button>
          <button type="button" class="secondary" [disabled]="busy() || !files().length" (click)="restoreByPhone()">{{ 'vault.usePhone' | t }}</button>
          <button type="button" class="secondary" [disabled]="busy() || !files().length || !nfc" (click)="check()">{{ 'restore.tapAndCheck' | t }}</button>
          <p class="hint">{{ 'restore.checkHint' | t }}</p>
          @if (!nfc) {
            <p class="hint">{{ 'backup.noNfc' | t }}</p>
          }
          @if (report(); as rep) {
            <div role="status" class="report">
              @if (rep.ok) {
                <p><strong>{{ 'restore.checkOk' | t }}</strong></p>
              } @else {
                <p><strong>{{ 'restore.checkFailed' | t }}</strong></p>
              }
              @if (rep.failed.length) { <p>{{ 'restore.checkChanged' | t }} <code>{{ rep.failed.join(', ') }}</code></p> }
              @if (rep.missing.length) { <p>{{ 'restore.checkMissing' | t }} <code>{{ rep.missing.join(', ') }}</code></p> }
              @if (rep.unexpected.length) { <p>{{ 'restore.checkUnexpected' | t }} <code>{{ rep.unexpected.join(', ') }}</code></p> }
              @if (rep.unverified.length) { <p>{{ 'restore.checkUnverified' | t }} <code>{{ rep.unverified.join(', ') }}</code></p> }
              <p class="hint">{{ 'restore.checkRemoved' | t }}</p>
            </div>
          }
          @if (qr(); as q) {
            <div class="qr" role="status">
              <a [href]="q.url" class="qr-link" [title]="'vault.qrOpenLink' | t"><img [src]="q.dataUrl" width="220" height="220" [alt]="'vault.qrAlt' | t"></a>
              <p class="hint">{{ 'vault.iphoneQrHint' | t }}</p>
              <p>{{ 'vault.qrScanHint' | t }}</p>
              <button type="button" class="secondary" (click)="cancel()">{{ 'common.cancel' | t }}</button>
            </div>
          }
          @if (result(); as r) {
            <div role="status">
              <p><strong>{{ 'restore.unpackedTo' | t }}</strong> <code>{{ r.folder }}</code></p>
              <p>{{ 'restore.serverSteps' | t }}</p>
              <ol>
                <li>{{ 'restore.step1' | t }}</li>
                <li>{{ 'restore.step2' | t: { file: 'database.sqlite', setting: 'SQLITE_PATH' } }}</li>
                <li>{{ 'restore.step3' | t: { file: 'hub.env', setting: 'HUB_ENV_FILE' } }}</li>
                <li>{{ 'restore.step4' | t }}</li>
              </ol>
            </div>
          }
        </div>
      }
      @if (message()) {
        <p role="alert">{{ message() }}</p>
      }
    </section>
  `,
  styles: [`
    .page { max-width: 48rem; margin: 1.5rem auto; padding: 0 1rem; }
    h1 { font-size: 1.6rem; margin: 0 0 0.25rem; }
    h2 { font-size: 1.15rem; }
    .card { border: 1px solid var(--line); border-radius: 10px; padding: 1rem; display: grid; gap: 0.6rem; }
    button { font: inherit; padding: 0.4rem 0.8rem; border-radius: 6px; border: 0; background: var(--accent); color: #fff; cursor: pointer; justify-self: start; }
    button.secondary { background: var(--surface); color: var(--ink); }
    button:disabled { opacity: 0.5; cursor: default; }
    .hint { color: var(--mute); font-size: 0.9rem; }
    .qr { display: grid; gap: 0.5rem; justify-items: start; }
  `],
})
export class AdminRestorePage implements OnInit {
  private readonly api = inject(HubApi);
  readonly viewer = inject(ViewerService);
  readonly nfc = nfcSupported();
  readonly busy = signal(false);
  readonly message = signal('');
  readonly files = signal<File[]>([]);
  readonly result = signal<{ folder: string } | null>(null);
  readonly report = signal<CheckReport | null>(null);
  readonly qr = signal<ProxyQr | null>(null);
  private abort: AbortController | null = null;

  async ngOnInit(): Promise<void> {
    await this.viewer.load();
  }

  @ViewChild('fileInput') fileInput?: ElementRef<HTMLInputElement>;

  cancel(): void {
    this.abort?.abort();
  }

  async restore(): Promise<void> {
    this.start();
    let stopped = false;
    try {
      const url = await readTagUrl(this.abort!.signal);
      const proof = proofFromTagUrl(url, location.origin);
      if (!proof) throw new Error(t('errors.tagNotForService'));
      await requireBackupKeyTag(this.api, proof);
      await this.runRestore(await deriveBackupKey(proof.secret));
    } catch (error) {
      if (error instanceof NotBackupKey) this.message.set(error.message);
      else if (error instanceof NfcCancelled) stopped = true;
      else this.message.set(messageFor(error));
    } finally {
      this.finish();
      if (!stopped) this.forgetFiles();
    }
  }

  /** Checks the chosen backup: decrypts it, then the hub checks each file's SHA-512 and that it opens. Nothing is restored. */
  async check(): Promise<void> {
    this.start();
    let stopped = false;
    try {
      const url = await readTagUrl(this.abort!.signal);
      const proof = proofFromTagUrl(url, location.origin);
      if (!proof) throw new Error(t('errors.tagNotForService'));
      await requireBackupKeyTag(this.api, proof);
      await this.runCheck(await deriveBackupKey(proof.secret));
    } catch (error) {
      if (error instanceof NotBackupKey) this.message.set(error.message);
      else if (error instanceof NfcCancelled) stopped = true;
      else this.message.set(messageFor(error));
    } finally {
      this.finish();
      if (!stopped) this.forgetFiles();
    }
  }

  async restoreByPhone(): Promise<void> {
    this.start();
    let stopped = false;
    try {
      const raw = await requestKeyByPhone(this.api, 'backup', (q) => this.qr.set(q), this.abort!.signal);
      await this.runRestore(await keyFromRaw(raw));
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) this.message.set(messageFor(error));
      else stopped = true;
    } finally {
      this.finish();
      if (!stopped) this.forgetFiles();
    }
  }

  private async runRestore(key: CryptoKey): Promise<void> {
    const files = this.files();
    if (files.length === 0) throw new Error(t('restore.chooseFirst'));
    const zip = await decryptBackupParts(key, files);
    const res = await fetch(hubUrl('backups/restore'), {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'x-phpter-csrf': '1', 'x-phpter-locale': locale(), 'content-type': 'application/zip' },
      body: zip as BodyInit,
    });
    const body = await res.json();
    if (!res.ok) throw new Error(body.error ?? t('restore.hubCouldNotUnpack'));
    this.result.set({ folder: body.folder });
  }

  private async runCheck(key: CryptoKey): Promise<void> {
    const files = this.files();
    if (files.length === 0) throw new Error(t('restore.chooseFirst'));
    const zip = await decryptBackupParts(key, files);
    const res = await fetch(hubUrl('backups/validate'), {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'x-phpter-csrf': '1', 'x-phpter-locale': locale(), 'content-type': 'application/zip' },
      body: zip as BodyInit,
    });
    const body = await res.json();
    if (!res.ok) throw new Error(body.error ?? t('restore.hubCouldNotCheck'));
    this.report.set(body as CheckReport);
  }

  asList(event: Event): File[] {
    return Array.from((event.target as HTMLInputElement).files ?? []);
  }

  private start(): void {
    this.message.set('');
    this.result.set(null);
    this.report.set(null);
    this.busy.set(true);
    this.abort?.abort();
    this.abort = new AbortController();
  }

  private finish(): void {
    this.qr.set(null);
    this.abort?.abort();
    this.busy.set(false);
  }

  /** Removes the encrypted files from the page and the file picker, after a restore or check has succeeded or failed. */
  private forgetFiles(): void {
    this.files.set([]);
    if (this.fileInput) this.fileInput.nativeElement.value = '';
  }
}
