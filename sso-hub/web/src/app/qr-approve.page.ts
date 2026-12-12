import { Component, OnDestroy, OnInit, inject, signal } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { messageFor } from './errors';
import { HubApi } from './hub-api';
import { APPROVE_QR_LOGIN, LOGIN_REQUEST_WITH_CODE } from './queries';
import { NfcCancelled, nfcSupported, readTagUrl } from './nfc';
import { proofFromTagUrl } from './tag-proof';

/**
 * /a/:id, opened by scanning the QR code on a computer (design §6.3).
 * The phone shows the website and the check code, then approves after a tag tap.
 */
@Component({
  selector: 'app-qr-approve',
  template: `
    <section class="card">
      @if (loading()) {
        <p>Loading…</p>
      } @else if (!nfc) {
        <h1>Approve sign-in</h1>
        <p>Approving needs Chrome on Android, because the tag is read in the page.</p>
      } @else if (done()) {
        <h1>Approved</h1>
        <p role="status">You can return to your computer.</p>
      } @else if (siteName()) {
        <h1>Sign in to {{ siteName() }} on your computer?</h1>
        <p>Check that this code matches the one on your computer:</p>
        <p class="code">{{ checkCode() }}</p>
        @if (busy()) {
          <p>Hold your tag against the back of the phone…</p>
          <button type="button" class="secondary" (click)="cancel()">Cancel</button>
        } @else {
          <button type="button" (click)="approve()">Approve with my tag</button>
        }
      }
      @if (message()) {
        <p class="message" role="status">{{ message() }}</p>
      }
    </section>
  `,
  styles: [`
    .card { max-width: 26rem; margin: 3rem auto; padding: 2rem; border: 1px solid #ddd; border-radius: 8px; }
    .code { font-size: 2rem; letter-spacing: 0.2em; text-align: center; font-weight: 600; }
    button { font: inherit; padding: 0.7rem 1.2rem; border-radius: 6px; border: 0; background: #1f4fbf; color: #fff; cursor: pointer; }
    button.secondary { background: #eee; color: #222; }
    .message { color: #333; }
  `],
})
export class QrApprovePage implements OnInit, OnDestroy {
  private readonly api = inject(HubApi);
  private readonly route = inject(ActivatedRoute);
  private abort: AbortController | null = null;

  readonly requestId = this.route.snapshot.paramMap.get('id') ?? '';
  readonly nfc = nfcSupported();
  readonly loading = signal(true);
  readonly busy = signal(false);
  readonly done = signal(false);
  readonly siteName = signal<string | null>(null);
  readonly checkCode = signal('');
  readonly message = signal('');

  async ngOnInit(): Promise<void> {
    try {
      const data = await this.api.request<{
        loginRequest: { siteName: string; status: string; checkCode: string | null } | null;
      }>(LOGIN_REQUEST_WITH_CODE, { id: this.requestId });
      const info = data.loginRequest;
      if (!info || info.status !== 'pending' || !info.checkCode) {
        this.message.set('This sign-in link has expired or was already used. Start again on your computer.');
      } else {
        this.siteName.set(info.siteName ?? 'the SSO');
        this.checkCode.set(info.checkCode);
      }
    } catch (error) {
      this.message.set(messageFor(error));
    }
    this.loading.set(false);
  }

  ngOnDestroy(): void {
    this.abort?.abort();
  }

  async approve(): Promise<void> {
    this.message.set('');
    this.busy.set(true);
    this.abort = new AbortController();
    try {
      const url = await readTagUrl(this.abort.signal);
      const proof = proofFromTagUrl(url, location.origin);
      if (!proof) {
        throw new Error('That tag does not belong to this sign-in service.');
      }
      await this.api.request(APPROVE_QR_LOGIN, { id: this.requestId, input: proof });
      this.done.set(true);
    } catch (error) {
      if (!(error instanceof NfcCancelled)) {
        this.message.set(messageFor(error));
      }
    } finally {
      this.abort = null;
      this.busy.set(false);
    }
  }

  cancel(): void {
    this.abort?.abort();
  }
}
