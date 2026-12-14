import { Component, OnDestroy, OnInit, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { messageFor } from './errors';
import { NfcCancelled, NfcOccupied, RawTagDump, eraseTag, nfcSupported, readRawTag, readTag, readTagUrl, writeEachTag, writeTagUrl } from './nfc';
import { proofFromTagUrl } from './tag-proof';
import { tagToWords, wordsToTag } from './tag-backup';
import { ViewerService } from './viewer';
import { HubApi } from './hub-api';
import { CREATE_BACKUP_KEY, CURRENT_TAG_KEY } from './queries';
import { randomSecret } from './register.page';
import { AdminNav } from './admin-nav';
import { TranslatePipe, t } from './i18n';

/**
 * /admin/keys: copy one key onto many blank tags, show a key's backup words, and write a key from backup words.
 * Everything happens in this page. The key is held in memory only while a run is going, and Stop clears it.
 */
@Component({
  selector: 'app-admin-keys',
  imports: [RouterLink, TranslatePipe, AdminNav],
  template: `
    <section class="card">
      <h1>{{ 'admin.keys' | t }}</h1>
      @if (viewer.viewer()?.isAdmin) {
        <app-admin-nav />
      }

      @if (!viewer.viewer()?.isAdmin) {
        <p>{{ 'keys.adminsOnly' | t }}</p>
      } @else if (!nfc) {
        <p>{{ 'keys.needsNfc' | t }}</p>
      } @else {
        <h2>{{ 'keys.makeTitle' | t }}</h2>
        <p>{{ 'keys.makeHint' | t }}</p>
        <div class="row">
          <button type="button" [disabled]="busy() || running() !== null" (click)="makeBackupKey()">{{ 'keys.makeButton' | t }}</button>
        </div>

        <h2>{{ 'keys.copyTitle' | t }}</h2>
        <p>{{ 'keys.copyHint' | t }}</p>
        <div class="row">
          @if (running() === 'copy') {
            <button type="button" class="danger" (click)="stop()">{{ 'keys.stop' | t }}</button>
            <span role="status">{{ 'keys.copiedCount' | t: { count: copied() } }}</span>
          } @else {
            <button type="button" [disabled]="busy()" (click)="startCopy()">{{ 'keys.startCopying' | t }}</button>
          }
        </div>

        <h2>{{ 'keys.eraseTitle' | t }}</h2>
        <p>{{ 'keys.eraseHint' | t }}</p>
        <div class="row">
          <button type="button" class="danger" [disabled]="busy() || running() !== null" (click)="eraseOne()">{{ 'keys.eraseButton' | t }}</button>
        </div>

        <h2>{{ 'keys.phraseTitle' | t }}</h2>
        <p>{{ 'keys.phraseHint' | t }}</p>
        <div class="row">
          <button type="button" class="secondary" [disabled]="busy() || running() !== null" (click)="seePhrase()">{{ 'keys.phraseTitle' | t }}</button>
          @if (phrase()) {
            <button type="button" class="secondary" (click)="clearPhrase()">{{ 'common.clear' | t }}</button>
          }
        </div>
        @if (phrase()) {
          <textarea class="words" rows="6" readonly [attr.aria-label]="'keys.phraseAria' | t">{{ phrase() }}</textarea>
        }

        <h2>{{ 'keys.createTitle' | t }}</h2>
        <p>{{ 'keys.createHint' | t }}</p>
        <textarea rows="6" [attr.aria-label]="'keys.createAria' | t" [value]="words()" (input)="words.set(val($event))" [disabled]="running() !== null"></textarea>
        <div class="row">
          @if (running() === 'create') {
            <button type="button" class="danger" (click)="stop()">{{ 'keys.stop' | t }}</button>
            <span role="status">{{ 'keys.writtenCount' | t: { count: copied() } }}</span>
          } @else {
            <button type="button" [disabled]="busy() || running() !== null" (click)="createFromWords()">{{ 'keys.createTitle' | t }}</button>
          }
        </div>

        <h2>{{ 'keys.rawTitle' | t }}</h2>
        <p>{{ 'keys.rawHint' | t }} <strong>{{ 'keys.rawKeyWarning' | t }}</strong> {{ 'keys.rawShare' | t }}</p>
        <div class="row">
          <button type="button" class="secondary" [disabled]="busy() || running() !== null" (click)="rawData()">{{ 'keys.rawButton' | t }}</button>
          @if (raw()) {
            <button type="button" class="secondary" (click)="clearRaw()">{{ 'common.clear' | t }}</button>
          }
        </div>
        @if (raw()) {
          <textarea class="words" rows="16" readonly [attr.aria-label]="'keys.rawTitle' | t">{{ raw() }}</textarea>
        }

        @if (message()) {
          <p class="message" role="status">{{ message() }}</p>
        }
      }
    </section>
  `,
  styles: [`
    .card { max-width: 48rem; margin: 1.5rem auto; padding: 0 1rem; }
    h1 { font-size: 1.6rem; margin: 0 0 0.25rem; }
    h2 { font-size: 1.15rem; margin: 1.5rem 0 0.4rem; }
    .row { display: flex; gap: 0.5rem; align-items: center; flex-wrap: wrap; margin: 0.5rem 0; }
    textarea { width: 100%; box-sizing: border-box; font: inherit; padding: 0.4rem; }
    textarea.words { font-family: monospace; }
    button { font: inherit; padding: 0.4rem 0.8rem; border-radius: 6px; border: 0; background: var(--accent); color: #fff; cursor: pointer; }
    button:disabled { opacity: 0.5; cursor: default; }
    button.secondary { background: var(--surface); color: var(--ink); }
    button.danger { background: #b3261e; color: #fff; }
    .message { color: var(--ink); }
  `],
})
export class AdminKeysPage implements OnInit, OnDestroy {
  readonly viewer = inject(ViewerService);
  private readonly api = inject(HubApi);
  readonly nfc = nfcSupported();

  /** Which run is writing right now, or null. */
  readonly running = signal<'copy' | 'create' | null>(null);
  /** A key is held for copying (the copy run is reading or writing). */
  readonly busy = signal(false);
  readonly copied = signal(0);
  readonly message = signal('');
  readonly phrase = signal('');
  readonly words = signal('');
  readonly raw = signal('');

  /** The key being copied. Held only during a run and cleared by stop(). */
  private key: string | null = null;
  private abort: AbortController | null = null;

  async ngOnInit(): Promise<void> {
    await this.viewer.load();
  }

  ngOnDestroy(): void {
    this.halt();
  }

  val(event: Event): string {
    return (event.target as HTMLTextAreaElement).value;
  }

  async startCopy(): Promise<void> {
    this.halt();
    this.busy.set(true);
    this.message.set(t('keys.tapToCopy'));
    const controller = new AbortController();
    this.abort = controller;
    try {
      const tag = await readTag(controller.signal);
      if (!proofFromTagUrl(tag.url, location.origin)) {
        throw new Error(t('keys.notAKey'));
      }
      this.key = tag.url;
      this.copied.set(0);
      this.running.set('copy');
      this.message.set(t('keys.loaded'));
      this.write(tag.url, controller, tag.serial);
    } catch (error) {
      this.reportError(error, controller);
    } finally {
      this.busy.set(false);
    }
  }

  async seePhrase(): Promise<void> {
    this.halt();
    this.busy.set(true);
    this.message.set(t('keys.tapToShowWords'));
    const controller = new AbortController();
    this.abort = controller;
    try {
      const tag = await readTag(controller.signal);
      const proof = proofFromTagUrl(tag.url, location.origin);
      if (!proof) {
        throw new Error(t('keys.notAKey'));
      }
      this.phrase.set((await tagToWords(proof)).join(' '));
      this.message.set(t('keys.wordsShown'));
    } catch (error) {
      this.reportError(error, controller);
    } finally {
      this.busy.set(false);
      if (this.abort === controller) {
        this.abort = null;
      }
    }
  }

  async rawData(): Promise<void> {
    this.halt();
    this.busy.set(true);
    this.message.set(t('keys.tapToReadRaw'));
    const controller = new AbortController();
    this.abort = controller;
    try {
      this.raw.set(formatDump(await readRawTag(controller.signal)));
      this.message.set(t('keys.rawShown'));
    } catch (error) {
      this.reportError(error, controller);
    } finally {
      this.busy.set(false);
      if (this.abort === controller) {
        this.abort = null;
      }
    }
  }

  clearRaw(): void {
    this.raw.set('');
  }

  clearPhrase(): void {
    this.phrase.set('');
    this.message.set('');
  }

  /**
   * Makes a new backup key on a blank tag: the browser makes the secret, writes it, reads it back, then the hub records
   * only its digest as a backup-key account. The tag is then used like any login-key tag: tap to read, or phone QR.
   */
  async makeBackupKey(): Promise<void> {
    this.halt();
    this.busy.set(true);
    this.message.set('');
    try {
      const info = await this.api.request<{ currentTagKey: { formatVersion: number; keyId: string } }>(CURRENT_TAG_KEY);
      const secret = randomSecret(591);
      const url = `${document.baseURI}t/${info.currentTagKey.formatVersion}${info.currentTagKey.keyId}#${secret}`;

      this.message.set(t('preload.tapToWrite'));
      await writeTagUrl(url, new AbortController().signal, false);
      this.message.set(t('preload.tapToCheck'));
      const back = await readTagUrl(new AbortController().signal);
      if (back !== url) {
        this.message.set(t('preload.readBackFailed'));

        return;
      }

      await this.api.request(CREATE_BACKUP_KEY, {
        input: { formatVersion: info.currentTagKey.formatVersion, keyId: info.currentTagKey.keyId, secret, model: 'NTAG216' },
      });
      this.message.set(t('keys.madeKey'));
    } catch (error) {
      if (error instanceof NfcOccupied) {
        this.message.set(t('preload.tagNotBlank'));
      } else if (error instanceof NfcCancelled) {
        this.message.set(t('preload.cancelled'));
      } else {
        this.message.set(messageFor(error));
      }
    } finally {
      this.busy.set(false);
    }
  }

  async createFromWords(): Promise<void> {
    this.halt();
    let url: string;
    try {
      const proof = await wordsToTag(this.words());
      url = new URL(`t/${proof.formatVersion}${proof.keyId}#${proof.secret}`, document.baseURI).href;
    } catch (error) {
      this.message.set(messageFor(error));

      return;
    }
    this.key = url;
    this.copied.set(0);
    this.running.set('create');
    this.message.set(t('keys.tapBlankToWrite'));
    this.write(url, new AbortController(), '');
  }

  /** Stops the run and wipes the key and the words from the page. */
  stop(): void {
    const written = this.copied();
    this.halt();
    this.words.set('');
    this.raw.set('');
    this.message.set(t('keys.stopped', { count: written }));
  }

  private write(url: string, controller: AbortController, sourceSerial: string): void {
    this.abort = controller;
    const skip = sourceSerial === '' ? new Set<string>() : new Set([sourceSerial]);
    writeEachTag(url, controller.signal, {
      written: (count) => {
        this.copied.set(count);
        this.message.set(t('keys.writtenMessage', { count }));
      },
      refused: () => this.message.set(t('keys.alreadyHasKey')),
      failed: (text) => this.message.set(text),
    }, skip);
  }

  /** Aborts any run or read in progress and wipes the key from memory. */
  /** Erases one tapped tag after the person confirms. Its sign-in is lost, so this is never automatic. */
  async eraseOne(): Promise<void> {
    if (!window.confirm(t('keys.eraseConfirm'))) {
      return;
    }
    this.halt();
    this.busy.set(true);
    this.message.set(t('keys.tapToErase'));
    const controller = new AbortController();
    this.abort = controller;
    try {
      await eraseTag(controller.signal);
      this.message.set(t('keys.erased'));
    } catch (error) {
      this.reportError(error, controller);
    } finally {
      this.busy.set(false);
    }
  }

  private halt(): void {
    this.abort?.abort();
    this.abort = null;
    this.key = null;
    this.running.set(null);
  }

  private reportError(error: unknown, controller: AbortController): void {
    if (error instanceof NfcCancelled || controller.signal.aborted) {
      return;
    }
    this.message.set(messageFor(error));
  }
}

const hex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(' ');

/** Text for the raw data box: every field of every record, the payload as text and as full hex. */
function formatDump(dump: RawTagDump): string {
  const lines = [
    `${t('keys.dumpSerial')}: ${dump.serial || t('keys.dumpNotGiven')}`,
    `${t('keys.dumpRead')}: ${new Date().toISOString()}`,
    `${t('keys.dumpRecords')}: ${dump.records.length}`,
  ];
  dump.records.forEach((record, i) => {
    lines.push(
      '',
      `${t('keys.dumpRecord')} ${i + 1}`,
      `  recordType: ${record.recordType}`,
      `  mediaType: ${record.mediaType || t('keys.dumpNone')}`,
      `  id: ${record.id || t('keys.dumpNone')}`,
      `  encoding: ${record.encoding || t('keys.dumpNone')}`,
      `  lang: ${record.lang || t('keys.dumpNone')}`,
      `  length: ${record.bytes.length} ${t('keys.dumpBytes')}`,
      `  text: ${new TextDecoder().decode(record.bytes)}`,
      `  hex: ${hex(record.bytes)}`,
    );
  });

  return lines.join('\n');
}
