import { Component, OnInit, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { messageFor } from './errors';
import { HubApi } from './hub-api';
import { hubUrl } from './hub-url';
import { NfcCancelled, nfcSupported, readTagUrl } from './nfc';
import { proofFromTagUrl } from './tag-proof';
import { NotBackupKey, requireBackupKeyTag } from './backup-key-check';
import { ViewerService } from './viewer';
import { encryptBackupParts, deriveBackupKey } from './backup-crypto';
import { keyFromRaw } from './tag-keys';
import { ProxyQr, requestKeyByPhone } from './proxy-tap';
import { AdminNav } from './admin-nav';
import { TranslatePipe, locale, t } from './i18n';

/** /admin/backup: makes a backup on the hub, then encrypts it with the admin's key and downloads it. */
@Component({
  selector: 'app-admin-backup',
  imports: [RouterLink, TranslatePipe, AdminNav],
  template: `
    <section class="page">
      <h1>{{ 'backup.adminTitle' | t }}</h1>
      @if (viewer.viewer()?.isAdmin) {
        <app-admin-nav />
      }      @if (!viewer.viewer()?.isAdmin) {
        <p role="alert">{{ 'keys.adminsOnly' | t }} <a routerLink="/login">{{ 'menu.signIn' | t }}</a></p>
      } @else {
        <div class="card">
          <p>{{ 'backup.adminNote' | t }}</p>
          <button type="button" [disabled]="busy() || !nfc" (click)="createBackup()">{{ busy() ? ('backup.working' | t) : ('backup.tapAndCreate' | t) }}</button>
          <button type="button" class="secondary" [disabled]="busy()" (click)="createByPhone()">{{ 'vault.usePhone' | t }}</button>
          @if (!nfc) {
            <p class="hint">{{ 'backup.noNfc' | t }}</p>
          }
          @if (qr(); as q) {
            <div class="qr" role="status">
              <a [href]="q.url" class="qr-link" [title]="'vault.qrOpenLink' | t"><img [src]="q.dataUrl" width="220" height="220" [alt]="'vault.qrAlt' | t"></a>
              <p class="hint">{{ 'vault.iphoneQrHint' | t }}</p>
              <p>{{ 'vault.qrScanHint' | t }}</p>
              <button type="button" class="secondary" (click)="cancel()">{{ 'common.cancel' | t }}</button>
            </div>
          }
          @if (done(); as d) {
            <p role="status">{{ 'backup.downloaded' | t: { name: d } }}</p>
          }
        </div>
      }
      @if (message()) {
        <p role="status">{{ message() }}</p>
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
export class AdminBackupPage implements OnInit {
  private readonly api = inject(HubApi);
  readonly viewer = inject(ViewerService);
  readonly nfc = nfcSupported();
  readonly busy = signal(false);
  readonly message = signal('');
  readonly done = signal<string | null>(null);
  readonly qr = signal<ProxyQr | null>(null);
  private abort: AbortController | null = null;

  async ngOnInit(): Promise<void> {
    await this.viewer.load();
  }

  cancel(): void {
    this.abort?.abort();
  }

  /** Taps the tag first (the key is needed before the backup is downloaded), then asks the hub for the backup. */
  async createBackup(): Promise<void> {
    this.start();
    try {
      const url = await readTagUrl(this.abort!.signal);
      const proof = proofFromTagUrl(url, location.origin);
      if (!proof) throw new Error(t('errors.tagNotForService'));
      await requireBackupKeyTag(this.api, proof);
      await this.runBackup(await deriveBackupKey(proof.secret));
    } catch (error) {
      if (error instanceof NotBackupKey) this.message.set(error.message);
      else if (!(error instanceof NfcCancelled)) this.message.set(messageFor(error));
    } finally {
      this.finish();
    }
  }

  /** Same backup, with the key coming from a tap on the phone (tap by proxy). */
  async createByPhone(): Promise<void> {
    this.start();
    try {
      const raw = await requestKeyByPhone(this.api, 'backup', (q) => this.qr.set(q), this.abort!.signal);
      await this.runBackup(await keyFromRaw(raw));
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) this.message.set(messageFor(error));
    } finally {
      this.finish();
    }
  }

  private async runBackup(key: CryptoKey): Promise<void> {
    const made = await fetch(hubUrl('backups'), { method: 'POST', credentials: 'same-origin', headers: { 'x-phpter-csrf': '1', 'x-phpter-locale': locale() } });
    const madeBody = await made.json();
    if (!made.ok) throw new Error(madeBody.error ?? t('backup.hubCouldNotMake'));
    const id: string = madeBody.id;

    const got = await fetch(hubUrl(`backups/${id}`), { credentials: 'same-origin', headers: { 'x-phpter-csrf': '1', 'x-phpter-locale': locale() } });
    if (!got.ok) throw new Error(t('backup.couldNotDownload'));
    const partBytes: number = madeBody.partBytes;
    const parts = await encryptBackupParts(key, await got.blob(), partBytes);
    const names: string[] = [];
    for (let i = 0; i < parts.length; i++) {
      const name = parts.length === 1 ? `${id}.phpterbak` : `${id}.part-${i + 1}-of-${parts.length}.phpterbak`;
      const link = document.createElement('a');
      link.href = URL.createObjectURL(parts[i]);
      link.download = name;
      link.click();
      // Give the browser a moment before the next download; it may ask to allow several.
      await new Promise((resolve) => setTimeout(resolve, 1500));
      URL.revokeObjectURL(link.href);
      names.push(name);
    }
    this.done.set(names.length === 1 ? names[0] : t('backup.partsDone', { count: names.length, names: names.join(', ') }));
  }

  private start(): void {
    this.message.set('');
    this.done.set(null);
    this.busy.set(true);
    this.abort?.abort();
    this.abort = new AbortController();
  }

  private finish(): void {
    this.qr.set(null);
    this.abort?.abort();
    this.busy.set(false);
  }
}
