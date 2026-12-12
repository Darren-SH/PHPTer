import { Component, OnDestroy, OnInit, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { messageFor } from './errors';
import { NfcCancelled, RawTagDump, nfcSupported, readRawTag, readTag, writeEachTag } from './nfc';
import { proofFromTagUrl } from './tag-proof';
import { tagToWords, wordsToTag } from './tag-backup';
import { ViewerService } from './viewer';

/**
 * /admin/keys: copy one key onto many blank tags, show a key's backup words, and write a key from backup words.
 * Everything happens in this page. The key is held in memory only while a run is going, and Stop clears it.
 */
@Component({
  selector: 'app-admin-keys',
  imports: [RouterLink],
  template: `
    <section class="card">
      <h1>Keys</h1>
      <p><a routerLink="/admin">← Admin</a></p>

      @if (!viewer.viewer()?.isAdmin) {
        <p>Only hub administrators can manage keys.</p>
      } @else if (!nfc) {
        <p>Key management needs Chrome on an Android phone (Web NFC).</p>
      } @else {
        <h2>Copy a key</h2>
        <p>Tap the key tag once. Then tap each blank tag: each one is written with the same key. Press Stop when you are done.</p>
        <div class="row">
          @if (running() === 'copy') {
            <button type="button" class="danger" (click)="stop()">Stop</button>
            <span role="status">{{ copied() }} copied</span>
          } @else {
            <button type="button" [disabled]="busy()" (click)="startCopy()">Start copying</button>
          }
        </div>

        <h2>See backup phrase</h2>
        <p>Tap a key tag to show its backup words. Write them down in order.</p>
        <div class="row">
          <button type="button" class="secondary" [disabled]="busy() || running() !== null" (click)="seePhrase()">See backup phrase</button>
          @if (phrase()) {
            <button type="button" class="secondary" (click)="clearPhrase()">Clear</button>
          }
        </div>
        @if (phrase()) {
          <textarea class="words" rows="6" readonly aria-label="Backup phrase">{{ phrase() }}</textarea>
        }

        <h2>Create key from backup</h2>
        <p>Paste the backup words in order. Then tap each blank tag: each one is written with that key. Press Stop when you are done. Stop clears the words from the page.</p>
        <textarea rows="6" aria-label="Backup words to create a key from" [value]="words()" (input)="words.set(val($event))" [disabled]="running() !== null"></textarea>
        <div class="row">
          @if (running() === 'create') {
            <button type="button" class="danger" (click)="stop()">Stop</button>
            <span role="status">{{ copied() }} written</span>
          } @else {
            <button type="button" [disabled]="busy() || running() !== null" (click)="createFromWords()">Create key from backup</button>
          }
        </div>

        <h2>Raw tag data</h2>
        <p>Tap a tag to show every record on it, with the payload bytes in full, for debugging. <strong>This includes the tag's key.</strong> Do not share it.</p>
        <div class="row">
          <button type="button" class="secondary" [disabled]="busy() || running() !== null" (click)="rawData()">Raw data</button>
          @if (raw()) {
            <button type="button" class="secondary" (click)="clearRaw()">Clear</button>
          }
        </div>
        @if (raw()) {
          <textarea class="words" rows="16" readonly aria-label="Raw tag data">{{ raw() }}</textarea>
        }

        @if (message()) {
          <p class="message" role="status">{{ message() }}</p>
        }
      }
    </section>
  `,
  styles: [`
    .card { max-width: 40rem; margin: 1rem auto; padding: 1rem; }
    h2 { font-size: 1.1rem; margin: 1.5rem 0 0.4rem; }
    .row { display: flex; gap: 0.5rem; align-items: center; flex-wrap: wrap; margin: 0.5rem 0; }
    textarea { width: 100%; box-sizing: border-box; font: inherit; padding: 0.4rem; }
    textarea.words { font-family: monospace; }
    button { font: inherit; padding: 0.4rem 0.8rem; border-radius: 6px; border: 0; background: #1f4fbf; color: #fff; cursor: pointer; }
    button:disabled { opacity: 0.5; cursor: default; }
    button.secondary { background: #eee; color: #222; }
    button.danger { background: #b3261e; color: #fff; }
    .message { color: #333; }
  `],
})
export class AdminKeysPage implements OnInit, OnDestroy {
  readonly viewer = inject(ViewerService);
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
    this.message.set('Tap the key tag you want to copy.');
    const controller = new AbortController();
    this.abort = controller;
    try {
      const tag = await readTag(controller.signal);
      if (!proofFromTagUrl(tag.url, location.origin)) {
        throw new Error('That tag is not a key for this hub.');
      }
      this.key = tag.url;
      this.copied.set(0);
      this.running.set('copy');
      this.message.set('Key loaded. Tap a blank tag to copy it.');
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
    this.message.set('Tap the key tag to show its backup words.');
    const controller = new AbortController();
    this.abort = controller;
    try {
      const tag = await readTag(controller.signal);
      const proof = proofFromTagUrl(tag.url, location.origin);
      if (!proof) {
        throw new Error('That tag is not a key for this hub.');
      }
      this.phrase.set((await tagToWords(proof)).join(' '));
      this.message.set('The backup words are shown below. Write them down in order.');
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
    this.message.set('Tap the tag to read its raw data.');
    const controller = new AbortController();
    this.abort = controller;
    try {
      this.raw.set(formatDump(await readRawTag(controller.signal)));
      this.message.set('Raw data shown below. It includes the key.');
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
    this.message.set('Tap a blank tag to write the key to it.');
    this.write(url, new AbortController(), '');
  }

  /** Stops the run and wipes the key and the words from the page. */
  stop(): void {
    const written = this.copied();
    this.halt();
    this.words.set('');
    this.raw.set('');
    this.message.set(`Stopped. ${written} written. The key has been cleared from this page.`);
  }

  private write(url: string, controller: AbortController, sourceSerial: string): void {
    this.abort = controller;
    const skip = sourceSerial === '' ? new Set<string>() : new Set([sourceSerial]);
    writeEachTag(url, controller.signal, {
      written: (count) => {
        this.copied.set(count);
        this.message.set(`Written ${count}. Tap the next blank tag, or press Stop.`);
      },
      refused: () => this.message.set('That tag already holds a key. Use a blank tag.'),
      failed: (text) => this.message.set(text),
    }, skip);
  }

  /** Aborts any run or read in progress and wipes the key from memory. */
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
    `Serial: ${dump.serial || '(not given by the browser)'}`,
    `Read: ${new Date().toISOString()}`,
    `Records: ${dump.records.length}`,
  ];
  dump.records.forEach((record, i) => {
    lines.push(
      '',
      `Record ${i + 1}`,
      `  recordType: ${record.recordType}`,
      `  mediaType: ${record.mediaType || '(none)'}`,
      `  id: ${record.id || '(none)'}`,
      `  encoding: ${record.encoding || '(none)'}`,
      `  lang: ${record.lang || '(none)'}`,
      `  length: ${record.bytes.length} bytes`,
      `  text: ${new TextDecoder().decode(record.bytes)}`,
      `  hex: ${hex(record.bytes)}`,
    );
  });

  return lines.join('\n');
}
