import { Component, OnInit, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { messageFor } from './errors';
import { HubApi } from './hub-api';
import { hubUrl } from './hub-url';
import { NfcCancelled, nfcSupported, readTagUrl } from './nfc';
import { proofFromTagUrl } from './tag-proof';
import { ViewerService } from './viewer';
import { encryptBackupParts, deriveBackupKey } from './backup-crypto';
import { keyFromRaw } from './tag-keys';
import { ProxyQr, requestKeyByPhone } from './proxy-tap';

/** /admin/backup: makes a backup on the hub, then encrypts it with the admin's key and downloads it. */
@Component({
  selector: 'app-admin-backup',
  imports: [RouterLink],
  template: `
    <section class="page">
      <h1>Backup</h1>
      <p><a routerLink="/admin">Admin</a> · <a routerLink="/admin/restore">Restore</a></p>
      @if (!viewer.viewer()?.isAdmin) {
        <p role="alert">Admins only. <a routerLink="/login">Sign in</a></p>
      } @else {
        <div class="card">
          <p>The backup holds the database and the hub's settings (including the tag peppers). The file is encrypted with the key from your tag, and the hub never sees that key. Keep the file and the tag together: you need that tag to restore.</p>
          <button type="button" [disabled]="busy() || !nfc" (click)="createBackup()">{{ busy() ? 'Working…' : 'Tap tag and create backup' }}</button>
          <button type="button" class="secondary" [disabled]="busy()" (click)="createByPhone()">Use my phone instead</button>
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
          @if (done(); as d) {
            <p role="status">Backup {{ d }} downloaded. It is encrypted to your tag.</p>
          }
        </div>
      }
      @if (message()) {
        <p role="status">{{ message() }}</p>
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
      if (!proof) throw new Error('That tag does not belong to this sign-in service.');
      await this.runBackup(await deriveBackupKey(proof.secret));
    } catch (error) {
      if (!(error instanceof NfcCancelled)) this.message.set(messageFor(error));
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
    const made = await fetch(hubUrl('backups'), { method: 'POST', credentials: 'same-origin', headers: { 'x-phpter-csrf': '1' } });
    const madeBody = await made.json();
    if (!made.ok) throw new Error(madeBody.error ?? 'The hub could not make a backup.');
    const id: string = madeBody.id;

    const got = await fetch(hubUrl(`backups/${id}`), { credentials: 'same-origin', headers: { 'x-phpter-csrf': '1' } });
    if (!got.ok) throw new Error('The backup could not be downloaded.');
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
    this.done.set(names.length === 1 ? names[0] : `${names.length} parts: ${names.join(', ')}. Keep them together`);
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
