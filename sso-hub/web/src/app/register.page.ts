import { Component, OnDestroy, OnInit, inject, signal } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { messageFor } from './errors';
import { HubApi, HubError } from './hub-api';
import { proofFromTagUrl } from './tag-proof';
import { LINK_REGISTRATION, COMPLETE_REGISTRATION, REGISTRATION_INVITE } from './queries';
import { NfcCancelled, NfcOccupied, nfcSupported, readTagUrl, writeLargestTagUrl } from './nfc';

/**
 * Secret sizes by tag model, in bytes (plan §5.3). The same table is in src/Flow/RegistrationFlow.php.
 * Keep both in step with tests/fixtures/tag-models.json (TagModelTableTest checks them).
 */
const MODELS: { name: string; bytes: number; label: string }[] = [
  { name: 'NTAG216', bytes: 591, label: 'NTAG 216 (most tags)' },
  { name: 'NTAG215', bytes: 309, label: 'NTAG 215' },
  { name: 'NTAG213', bytes: 45, label: 'NTAG 213 (smallest)' },
];

/**
 * /register/:token, opened by tapping the invite tag (design §6.5).
 * Writes a new secret onto the same tag, reads it back, and only then tells the hub.
 */
@Component({
  selector: 'app-register',
  template: `
    <section class="card">
      @if (loading()) {
        <p>Loading…</p>
      } @else if (!nfc) {
        <h1>Create account</h1>
        <p>Finishing the account needs Chrome on Android, because the tag is written in the page.</p>
      } @else if (done()) {
        @if (linked()) {
          <h1>Linked to your account</h1>
          <p role="status">Welcome back, <strong>{{ username() }}</strong>. Your tag already signs you in, and it now works for {{ siteName() }} too. Nothing was written to the tag.</p>
        } @else {
          <h1>Account created</h1>
          <p role="status">Welcome, <strong>{{ username() }}</strong>. This tag now signs you in to {{ siteName() }}.</p>
        }
      } @else if (siteName()) {
        <h1>Create your account</h1>
        <p>Username: <strong>{{ username() }}</strong></p>
        <p>For {{ siteName() }}. Hold any blank NFC tag to the phone. Your key uses the most space the tag has.</p>
        @if (busy()) {
          <p role="status">{{ step() }}</p>
          <button type="button" class="secondary" (click)="cancel()">Cancel</button>
        } @else if (confirmOverwrite()) {
          <button type="button" (click)="register(true)">Overwrite tag</button>
          <button type="button" class="secondary" (click)="cancelOverwrite()">Cancel</button>
        } @else {
          <button type="button" (click)="register()">Write my tag</button>
        }
        <p class="hint">Tap the tag twice: once to write the key, once to check it. Use a blank tag, or the invite tag you saved.</p>
      }
      @if (message()) {
        <p class="message" role="alert">{{ message() }}</p>
      }
    </section>
  `,
  styles: [`
    .card { max-width: 26rem; margin: 3rem auto; padding: 2rem; border: 1px solid #ddd; border-radius: 8px; }
    label { display: block; margin: 1rem 0; }
    select { font: inherit; padding: 0.4rem; margin-left: 0.5rem; }
    button { font: inherit; padding: 0.7rem 1.2rem; border-radius: 6px; border: 0; background: #1f4fbf; color: #fff; cursor: pointer; }
    button.secondary { background: #eee; color: #222; }
    .hint { color: #555; font-size: 0.9rem; }
    .message { color: #8a1c1c; }
  `],
})
export class RegisterPage implements OnInit, OnDestroy {
  private readonly api = inject(HubApi);
  private readonly route = inject(ActivatedRoute);
  private abort: AbortController | null = null;
  private info: { formatVersion: number; keyId: string } | null = null;
  /** A generated secret waiting to be written, kept across a confirmation. */
  private pending: { url: string; secret: string; model: string } | null = null;
  private candidates: { url: string; secret: string; model: string }[] | null = null;

  readonly token = this.route.snapshot.paramMap.get('token') ?? '';
  readonly nfc = nfcSupported();
  readonly loading = signal(true);
  readonly busy = signal(false);
  readonly done = signal(false);
  readonly linked = signal(false);
  readonly step = signal('');
  readonly username = signal('');
  readonly siteName = signal<string | null>(null);
  readonly message = signal('');
  readonly confirmOverwrite = signal(false);

  async ngOnInit(): Promise<void> {
    try {
      const data = await this.api.request<{
        registrationInvite: { username: string; siteName: string; formatVersion: number; keyId: string };
      }>(REGISTRATION_INVITE, { token: this.token });
      const invite = data.registrationInvite;
      this.info = { formatVersion: invite.formatVersion, keyId: invite.keyId };
      this.username.set(invite.username);
      this.siteName.set(invite.siteName);
    } catch (error) {
      this.message.set(messageFor(error));
    }
    this.loading.set(false);
  }

  ngOnDestroy(): void {
    this.abort?.abort();
  }

  cancelOverwrite(): void {
    this.pending = null;
    this.candidates = null;
    this.confirmOverwrite.set(false);
    this.message.set('');
  }

  /**
   * Writes the key, checks it with a second tap, then completes registration.
   * A tag that already holds a sign-in link asks first; `overwrite` confirms that.
   */
  async register(overwrite = false): Promise<void> {
    if (!this.info) {
      return;
    }
    this.message.set('');
    this.confirmOverwrite.set(false);
    this.busy.set(true);
    this.abort = new AbortController();
    try {
      if (!this.candidates) {
        // Largest key first. The tag takes the first size it can hold.
        const info = this.info;
        this.candidates = MODELS.map((model) => {
          const secret = randomSecret(model.bytes);
          return { url: `${document.baseURI}t/${info.formatVersion}${info.keyId}#${secret}`, secret, model: model.name };
        });
      }

      this.step.set('Hold the tag to the phone to write your key…');
      let chosen: number;
      try {
        chosen = await writeLargestTagUrl(this.candidates.map((c) => c.url), this.abort.signal, overwrite);
      } catch (error) {
        if (error instanceof NfcCancelled || error instanceof NfcOccupied) {
          throw error;
        }
        throw new Error(`${messageFor(error)} Try again with another blank tag.`);
      }
      this.pending = this.candidates[chosen];
      this.candidates = null;
      const { url, secret, model } = this.pending;

      this.step.set('Hold the same tag to the phone again to check it…');
      const readBack = await readTagUrl(this.abort.signal);
      if (readBack !== url) {
        throw new Error('The tag did not keep the new key. Try again with the same tag.');
      }

      this.step.set('Creating your account…');
      await this.api.request(COMPLETE_REGISTRATION, {
        token: this.token,
        input: { formatVersion: this.info.formatVersion, keyId: this.info.keyId, secret, model },
      });
      this.pending = null;
      this.candidates = null;
      this.done.set(true);
    } catch (error) {
      if (error instanceof NfcOccupied) {
        // The tag may already be someone's hub account. If so, link it instead of asking to overwrite it.
        if (await this.linkExisting(error.url)) {
          return;
        }
        // Keep the generated key, and ask before overwriting.
        this.confirmOverwrite.set(true);
        this.message.set('This tag already signs someone in. Overwriting it stops that sign-in from working. Overwrite it?');
      } else {
        this.pending = null;
        this.candidates = null;
        if (error instanceof NfcCancelled) {
          this.message.set('Cancelled. Nothing was changed on the tag.');
        } else {
          this.message.set(messageFor(error));
        }
      }
    } finally {
      this.abort = null;
      this.busy.set(false);
      this.step.set('');
    }
  }

  /**
   * The tag already holds a hub sign-in link. If the hub knows that tag's account, link the account to this
   * website and finish without writing. Returns false when the tag is not a hub account, so the caller can offer an overwrite.
   */
  private async linkExisting(url: string): Promise<boolean> {
    const proof = proofFromTagUrl(url, location.origin);
    if (!proof) {
      return false;
    }
    this.step.set('This tag already has an account. Linking it to this site…');
    try {
      const data = await this.api.request<{ linkRegistration: { username: string } }>(LINK_REGISTRATION, {
        token: this.token,
        input: { formatVersion: proof.formatVersion, keyId: proof.keyId, secret: proof.secret },
      });
      this.pending = null;
      this.candidates = null;
      this.username.set(data.linkRegistration.username);
      this.linked.set(true);
      this.done.set(true);
      return true;
    } catch (error) {
      if (error instanceof HubError && error.code === 'AUTH_FAILED') {
        return false;
      }
      this.pending = null;
      this.candidates = null;
      this.message.set(messageFor(error));
      return true;
    }
  }

  cancel(): void {
    this.abort?.abort();
  }
}

/** Random secret of the given length, base64url without padding. */
function randomSecret(bytes: number): string {
  const raw = crypto.getRandomValues(new Uint8Array(bytes));
  let binary = '';
  raw.forEach((byte) => (binary += String.fromCharCode(byte)));

  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
