import { Component, OnInit, inject, signal } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { messageFor } from './errors';
import { HubApi } from './hub-api';
import { NfcCancelled, nfcSupported, readTagUrl } from './nfc';
import { proofFromTagUrl } from './tag-proof';
import { completeOnPhone } from './proxy-tap';
import { rawKeyFromTag } from './tag-keys';
import { PROXY_TAP_INFO } from './queries';
import { TranslatePipe, t } from './i18n';

/** /p/:id on the phone: taps the tag so the computer that showed the QR code can continue. */
@Component({
  selector: 'app-proxy-tap',
  imports: [RouterLink, TranslatePipe],
  template: `
    <section class="page">
      <h1>{{ 'proxy.title' | t }}</h1>
      @if (!hasKey) {
        <p role="alert">{{ 'proxy.incomplete' | t }}</p>
      } @else if (done()) {
        <p role="status">{{ 'proxy.done' | t }}</p>
      } @else {
        <p>{{ 'proxy.finish' | t: { purpose: purposeText() } }}</p>
        @if (!nfc) {
          <p class="hint">{{ 'proxy.noNfc' | t }}</p>
        }
        <button type="button" [disabled]="busy() || !nfc" (click)="tap()">{{ busy() ? ('common.waitingForTag' | t) : ('common.tapTag' | t) }}</button>
      }
      @if (message()) {
        <p role="alert">{{ message() }}</p>
      }
      <p><a routerLink="/login">{{ 'proxy.signInHere' | t }}</a></p>
    </section>
  `,
  styles: [`
    .page { max-width: 32rem; margin: 1.5rem auto; padding: 0 1rem; display: grid; gap: 0.8rem; }
    button { font: inherit; padding: 0.6rem 1rem; border-radius: 6px; border: 0; background: #1f4fbf; color: #fff; cursor: pointer; justify-self: start; }
    button:disabled { opacity: 0.5; cursor: default; }
    .hint { color: #444; font-size: 0.9rem; }
  `],
})
export class ProxyTapPage implements OnInit {
  private readonly api = inject(HubApi);
  private readonly route = inject(ActivatedRoute);
  readonly nfc = nfcSupported();
  readonly busy = signal(false);
  readonly done = signal(false);
  readonly message = signal('');
  readonly purposeText = signal(t('proxy.purposeDefault'));
  hasKey = false;
  private id = '';
  private k = '';

  async ngOnInit(): Promise<void> {
    this.id = this.route.snapshot.paramMap.get('id') ?? '';
    // The key is in the fragment, which the browser does not send to the server. Remove it from the address bar.
    this.k = location.hash.slice(1);
    history.replaceState(null, '', location.pathname);
    this.hasKey = this.k !== '' && this.id !== '';
    if (this.hasKey) {
      try {
        const info = await this.api.request<{ proxyTapInfo: string }>(PROXY_TAP_INFO, { id: this.id });
        this.purposeText.set(info.proxyTapInfo === 'vault' ? t('proxy.purposeVault') : info.proxyTapInfo === 'mydata' ? t('proxy.purposeMyData') : t('proxy.purposeBackup'));
      } catch (error) {
        this.message.set(messageFor(error));
        this.hasKey = false;
      }
    }
  }

  async tap(): Promise<void> {
    this.message.set('');
    this.busy.set(true);
    const abort = new AbortController();
    try {
      const url = await readTagUrl(abort.signal);
      const proof = proofFromTagUrl(url, location.origin);
      if (!proof) throw new Error(t('errors.tagNotForService'));
      await completeOnPhone(this.api, this.id, this.k, { formatVersion: proof.formatVersion, keyId: proof.keyId, secret: proof.secret }, rawKeyFromTag);
      this.done.set(true);
    } catch (error) {
      if (!(error instanceof NfcCancelled)) this.message.set(messageFor(error));
    } finally {
      abort.abort();
      this.busy.set(false);
    }
  }
}
