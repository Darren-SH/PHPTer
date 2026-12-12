import { Component, OnInit, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { messageFor } from './errors';
import { HubApi } from './hub-api';
import { hubUrl } from './hub-url';
import { NfcCancelled, nfcSupported, readTagUrl } from './nfc';
import { proofFromTagUrl } from './tag-proof';
import { ViewerService } from './viewer';
import { decryptBackupParts, deriveBackupKey } from './backup-crypto';
import { keyFromRaw } from './tag-keys';
import { ProxyQr, requestKeyByPhone } from './proxy-tap';

/** /admin/restore: decrypts a backup with the admin's key and unpacks it on the hub. Nothing live is replaced. */
@Component({
  selector: 'app-admin-restore',
  imports: [RouterLink],
  template: `
    <section class="page">
      <h1>Restore</h1>
      <p><a routerLink="/admin">Admin</a> · <a routerLink="/admin/backup">Backup</a></p>
      @if (!viewer.viewer()?.isAdmin) {
        <p role="alert">Admins only. <a routerLink="/login">Sign in</a></p>
      } @else {
        <div class="card">
          <p>Choose the backup's .phpterbak file. A large backup is several parts: choose all of them together. Then tap the tag that made it, or use your phone. The hub unpacks it into its restores folder. It does not change the live database or settings.</p>
          <input type="file" accept=".phpterbak" multiple aria-label="Backup files" (change)="files.set(asList($event))">
          @if (files().length > 0) {
            <p class="hint">{{ files().length }} {{ files().length === 1 ? 'file' : 'files' }} chosen.</p>
          }
          <button type="button" [disabled]="busy() || !files().length || !nfc" (click)="restore()">{{ busy() ? 'Working…' : 'Tap tag and restore' }}</button>
          <button type="button" class="secondary" [disabled]="busy() || !files().length" (click)="restoreByPhone()">Use my phone instead</button>
          @if (!nfc) {
            <p class="hint">This browser cannot read tags. Use the phone option, or a phone with NFC.</p>
          }
          @if (qr(); as q) {
            <div class="qr" role="status">
              <a [href]="q.url" class="qr-link" title="Open this link on this device"><img [src]="q.dataUrl" width="220" height="220" alt="QR code: scan with your phone to tap your tag, or open the link on this device"></a>
              <p class="hint">On an iPhone, hold your tag to the top of the phone instead. Its link opens in this browser, and this page continues.</p>
              <p>Scan this with your phone and tap your tag. This page continues on its own.</p>
              <button type="button" class="secondary" (click)="cancel()">Cancel</button>
            </div>
          }
          @if (result(); as r) {
            <div role="status">
              <p><strong>Unpacked to</strong> <code>{{ r.folder }}</code></p>
              <p>To restore, do this on the server (the hub keeps running until then):</p>
              <ol>
                <li>Stop the hub's PHP service or put the site in maintenance.</li>
                <li>Copy <code>database.sqlite</code> over the live database file (SQLITE_PATH).</li>
                <li>Copy <code>hub.env</code> over the live settings file (HUB_ENV_FILE). Keep the tag peppers in it.</li>
                <li>Start the hub again and sign in to check.</li>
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
    .page { max-width: 40rem; margin: 1.5rem auto; padding: 0 1rem; }
    .card { border: 1px solid #ddd; border-radius: 10px; padding: 1rem; display: grid; gap: 0.6rem; }
    button { font: inherit; padding: 0.4rem 0.8rem; border-radius: 6px; border: 0; background: #1f4fbf; color: #fff; cursor: pointer; justify-self: start; }
    button.secondary { background: #eee; color: #222; }
    button:disabled { opacity: 0.5; cursor: default; }
    .hint { color: #444; font-size: 0.9rem; }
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
  readonly qr = signal<ProxyQr | null>(null);
  private abort: AbortController | null = null;

  async ngOnInit(): Promise<void> {
    await this.viewer.load();
  }

  cancel(): void {
    this.abort?.abort();
  }

  async restore(): Promise<void> {
    this.start();
    try {
      const url = await readTagUrl(this.abort!.signal);
      const proof = proofFromTagUrl(url, location.origin);
      if (!proof) throw new Error('That tag does not belong to this sign-in service.');
      await this.runRestore(await deriveBackupKey(proof.secret));
    } catch (error) {
      if (!(error instanceof NfcCancelled)) this.message.set(messageFor(error));
    } finally {
      this.finish();
    }
  }

  async restoreByPhone(): Promise<void> {
    this.start();
    try {
      const raw = await requestKeyByPhone(this.api, 'backup', (q) => this.qr.set(q), this.abort!.signal);
      await this.runRestore(await keyFromRaw(raw));
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) this.message.set(messageFor(error));
    } finally {
      this.finish();
    }
  }

  private async runRestore(key: CryptoKey): Promise<void> {
    const files = this.files();
    if (files.length === 0) throw new Error('Choose the backup file first.');
    const zip = await decryptBackupParts(key, files);
    const res = await fetch(hubUrl('backups/restore'), {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'x-phpter-csrf': '1', 'content-type': 'application/zip' },
      body: zip as BodyInit,
    });
    const body = await res.json();
    if (!res.ok) throw new Error(body.error ?? 'The hub could not unpack the backup.');
    this.result.set({ folder: body.folder });
  }

  asList(event: Event): File[] {
    return Array.from((event.target as HTMLInputElement).files ?? []);
  }

  private start(): void {
    this.message.set('');
    this.result.set(null);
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
