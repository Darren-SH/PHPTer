import { Component, OnDestroy, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { messageFor } from './errors';
import { NfcCancelled, NfcOccupied, nfcSupported, readTagUrl, writeTagUrl } from './nfc';
import { proofFromTagUrl, TagProof } from './tag-proof';
import { ViewerService } from './viewer';
import { tagToWords, wordsToTag } from './tag-backup';

/** /backup: the whole key of a tag as words, and writing a tag back from those words. */
@Component({
  selector: 'app-tag-backup',
  imports: [RouterLink],
  template: `
    <section class="backup">
      <h1>Tag backup</h1>
      <p class="note">
        These words are the tag's key. Anyone with them can sign in as you, and they open the password vault
        too. Keep them somewhere only you can reach. The vault key is not backed up separately.
      </p>
      @if (message()) {
        <p class="message" role="status">{{ message() }}</p>
      }

      @if (!viewer.viewer()) {
        <p>Sign in first. <a routerLink="/login">Sign in</a></p>
      } @else {
        <div class="card">
          <h2>Back up a tag</h2>
          <p>Tap the tag you want to back up. The words show its whole key.</p>
          <button type="button" [disabled]="busy() || !nfc" (click)="backUp()">{{ busy() ? 'Waiting for tag…' : 'Tap tag' }}</button>
          @if (words(); as list) {
            <p><strong>{{ list.length }} words</strong> for tag format {{ shown()?.formatVersion }}, key id <code>{{ shown()?.keyId }}</code>, key of {{ shown() ? keyBytes(shown()!) : 0 }} bytes. The format and key id are inside the words, so you do not need to write them separately. Write the words down in this order.</p>
            <ol class="words">@for (w of list; track $index) { <li>{{ w }}</li> }</ol>
          }
        </div>

        <div class="card">
          <h2>Restore a tag from words</h2>
          <p>Paste the words in order. Numbers at the start of lines are fine.</p>
          <textarea rows="6" aria-label="Backup words" [value]="restoreText()" (input)="restoreText.set(val($event))"></textarea>
          <button type="button" [disabled]="busy() || !nfc" (click)="check()">Check words</button>
          @if (restored(); as r) {
            <p>Ready: tag format {{ r.formatVersion }}, key id <code>{{ r.keyId }}</code>, key of {{ keyBytes(r) }} bytes.</p>
            <p>Hold a blank tag to the phone and write. A tag that already signs someone in asks before it is overwritten.</p>
            <button type="button" [disabled]="busy()" (click)="write(false)">Write to tag</button>
            @if (confirmOverwrite()) {
              <p role="alert">This tag already signs someone in. Overwriting it stops that sign-in from working. Overwrite it?</p>
              <button type="button" class="danger" [disabled]="busy()" (click)="write(true)">Overwrite tag</button>
              <button type="button" class="secondary" (click)="confirmOverwrite.set(false)">Cancel</button>
            }
          }
        </div>
      }
    </section>
  `,
  styles: [`
    .backup { max-width: 44rem; margin: 1.5rem auto; padding: 0 1rem; }
    .note { background: #fff7e6; border: 1px solid #f0c36d; border-radius: 8px; padding: 0.7rem; }
    .card { border: 1px solid #ddd; border-radius: 10px; padding: 1rem; margin-bottom: 1rem; display: grid; gap: 0.6rem; }
    textarea { font: inherit; width: 100%; box-sizing: border-box; padding: 0.4rem; font-family: monospace; }
    button { font: inherit; padding: 0.4rem 0.8rem; border-radius: 6px; border: 0; background: #1f4fbf; color: #fff; cursor: pointer; justify-self: start; }
    button:disabled { opacity: 0.5; cursor: default; }
    button.secondary { background: #eee; color: #222; }
    button.danger { background: #b3261e; }
    .words { columns: 3; font-family: monospace; margin: 0; padding-left: 1.5rem; word-break: break-word; }
    .message { color: #333; }
    @media (max-width: 480px) { .words { columns: 2; } }
  `],
})
export class TagBackupPage implements OnDestroy {
  readonly viewer = inject(ViewerService);
  readonly nfc = nfcSupported();

  readonly busy = signal(false);
  readonly message = signal('');
  readonly words = signal<string[] | null>(null);
  readonly shown = signal<TagProof | null>(null);
  readonly restoreText = signal('');
  readonly restored = signal<TagProof | null>(null);
  readonly confirmOverwrite = signal(false);

  private abort: AbortController | null = null;

  ngOnDestroy(): void {
    this.abort?.abort();
  }

  val(event: Event): string {
    return (event.target as HTMLTextAreaElement).value;
  }

  keyBytes(proof: TagProof): number {
    return Math.floor((proof.secret.length * 3) / 4);
  }

  async backUp(): Promise<void> {
    this.message.set('');
    this.words.set(null);
    this.shown.set(null);
    this.restart();
    this.busy.set(true);
    try {
      const url = await readTagUrl(this.abort!.signal);
      const proof = proofFromTagUrl(url, location.origin);
      if (!proof) throw new Error('That tag does not belong to this sign-in service.');
      this.words.set(await tagToWords(proof));
      this.shown.set(proof);
    } catch (error) {
      if (!(error instanceof NfcCancelled)) this.message.set(messageFor(error));
    } finally {
      this.busy.set(false);
    }
  }

  async check(): Promise<void> {
    this.message.set('');
    this.confirmOverwrite.set(false);
    try {
      this.restored.set(await wordsToTag(this.restoreText()));
    } catch (error) {
      this.restored.set(null);
      this.message.set(error instanceof Error ? error.message : messageFor(error));
    }
  }

  /** Writes the restored key to a tag. The URL is built on this hub, so the tag signs in here again. */
  async write(overwrite: boolean): Promise<void> {
    const proof = this.restored();
    if (!proof) return;
    this.message.set('');
    this.restart();
    this.busy.set(true);
    try {
      const url = new URL(`t/${proof.formatVersion}${proof.keyId}#${proof.secret}`, document.baseURI).href;
      await writeTagUrl(url, this.abort!.signal, overwrite);
      this.confirmOverwrite.set(false);
      this.message.set('Written. Tap the tag to check it reads back the same key.');
      await this.checkWritten(proof);
    } catch (error) {
      if (error instanceof NfcOccupied) {
        this.confirmOverwrite.set(true);
      } else if (!(error instanceof NfcCancelled)) {
        this.message.set(messageFor(error));
      }
    } finally {
      this.busy.set(false);
    }
  }

  private async checkWritten(proof: TagProof): Promise<void> {
    const url = await readTagUrl(this.abort!.signal);
    const read = proofFromTagUrl(url, location.origin);
    this.message.set(read && read.secret === proof.secret ? 'Done. The tag holds the restored key.' : 'The tag does not hold the restored key. Write it again.');
  }

  private restart(): void {
    this.abort?.abort();
    this.abort = new AbortController();
  }
}
