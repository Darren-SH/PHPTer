import { Component, OnDestroy, OnInit, inject, signal } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { messageFor } from './errors';
import { HubApi } from './hub-api';
import { APPROVE_QR_LOGIN, LOGIN_REQUEST_WITH_CODE } from './queries';
import { NfcCancelled, nfcSupported, readTagUrl } from './nfc';
import { proofFromTagUrl } from './tag-proof';
import { TranslatePipe, t } from './i18n';

/**
 * /a/:id, opened by scanning the QR code on a computer (design §6.3).
 * The phone shows the website and the check code, then approves after a tag tap.
 */
@Component({
  selector: 'app-qr-approve',
  imports: [TranslatePipe],
  template: `
    <section class="card">
      @if (loading()) {
        <p>{{ 'common.loading' | t }}</p>
      } @else if (!nfc) {
        <h1>{{ 'qr.approveTitle' | t }}</h1>
        <p>{{ 'qr.needsAndroid' | t }}</p>
      } @else if (done()) {
        <h1>{{ 'qr.approved' | t }}</h1>
        <p role="status">{{ 'qr.returnToComputer' | t }}</p>
      } @else if (siteName()) {
        <h1>{{ 'qr.confirmTitle' | t: { site: siteName() ?? '' } }}</h1>
        <p>{{ 'qr.checkCode' | t }}</p>
        <p class="code">{{ checkCode() }}</p>
        @if (busy()) {
          <p>{{ 'login.holdAgainstPhone' | t }}</p>
          <button type="button" class="secondary" (click)="cancel()">{{ 'common.cancel' | t }}</button>
        } @else {
          <button type="button" (click)="approve()">{{ 'qr.approveButton' | t }}</button>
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
        this.message.set(t('qr.expired'));
      } else {
        this.siteName.set(info.siteName ?? t('qr.theSso'));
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
        throw new Error(t('errors.tagNotForService'));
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
