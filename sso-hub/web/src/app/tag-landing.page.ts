import { Component, OnInit, inject, signal } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import { messageFor } from './errors';
import { HubApi } from './hub-api';
import { COMPLETE_EXPECTED_SIGN_IN, EXPECTED_SIGN_IN, LoginResultData, VERIFY_TAG } from './queries';
import { proofFromRoute, TagProof } from './tag-proof';
import { offerTapHere } from './proxy-tap';
import { TranslatePipe, t } from './i18n';

/**
 * /t/:fmt#secret, opened when a phone reads the tag's link (design §6.2, iPhone path).
 * The secret is read from the fragment, which the browser never sends to the server, and then removed from the address bar.
 *
 * If this browser is waiting for a website's sign-in (iPhone), the page asks the person to confirm the website, and only
 * then sends the tag proof. Otherwise the tap signs the person in to the hub, as before.
 */
@Component({
  selector: 'app-tag-landing',
  imports: [TranslatePipe],
  template: `
    <section class="card">
      <h1>{{ 'landing.title' | t }}</h1>
      @if (state() === 'working') {
        <p>{{ 'landing.checking' | t }}</p>
      } @else if (state() === 'confirm') {
        <p role="status">{{ 'landing.confirmSite' | t: { site: siteName() } }}</p>
        <p>
          <button type="button" (click)="confirm()">{{ 'landing.continue' | t }}</button>
          <button type="button" class="secondary" (click)="cancel()">{{ 'common.cancel' | t }}</button>
        </p>
      } @else {
        <p role="status">{{ message() }}</p>
        @if (state() === 'done' || state() === 'error') {
          <p>
            <button type="button" (click)="closeTab()">{{ 'landing.close' | t }}</button>
            @if (closeRefused()) {
              <span class="hint">{{ 'landing.closeRefused' | t }}</span>
            }
          </p>
        }
      }
    </section>
  `,
  styles: [`
    .card { max-width: 26rem; margin: 3rem auto; padding: 2rem; border: 1px solid #ddd; border-radius: 8px; }
  `],
})
export class TagLandingPage implements OnInit {
  private readonly api = inject(HubApi);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);

  readonly state = signal<'working' | 'confirm' | 'done' | 'error'>('working');
  readonly message = signal('');
  readonly closeRefused = signal(false);
  readonly siteName = signal('');
  private proof: TagProof | null = null;

  async ngOnInit(): Promise<void> {
    const fmt = this.route.snapshot.paramMap.get('fmt') ?? '';
    const secret = location.hash.slice(1);
    history.replaceState(history.state, '', location.pathname + location.search);

    const proof = proofFromRoute(fmt, secret);
    if (!proof) {
      this.fail(t('landing.notValidTag'));

      return;
    }

    try {
      const waiting = await this.api.request<{ expectedSignIn: { siteName: string } | null }>(EXPECTED_SIGN_IN);
      if (waiting.expectedSignIn) {
        this.proof = proof;
        this.siteName.set(waiting.expectedSignIn.siteName);
        this.state.set('confirm');

        return;
      }
    } catch {
      // No waiting sign-in (or the check failed): the normal tap below.
    }

    // A page in this browser that is waiting for a key (backup, restore, vault) takes the tap; no hub sign-in is made.
    if (await offerTapHere(proof)) {
      this.state.set('done');
      this.message.set(t('landing.doneBack'));

      return;
    }

    try {
      const data = await this.api.request<{ verifyTag: LoginResultData }>(VERIFY_TAG, { input: proof });
      // Signed in to the hub: show the account on the sign-in page, which also offers sign-out.
      this.state.set('done');
      this.message.set(t('landing.signedInOpening', { username: data.verifyTag.user.username }));
      await this.router.navigateByUrl('/login', { replaceUrl: true });
    } catch (error) {
      this.fail(messageFor(error));
    }
  }

  /** The person confirmed the website: now the tag proof is sent, and the browser goes back to the website. */
  async confirm(): Promise<void> {
    if (!this.proof) {
      return;
    }
    this.state.set('working');
    try {
      const data = await this.api.request<{ completeExpectedSignIn: { redirectUrl: string } }>(COMPLETE_EXPECTED_SIGN_IN, {
        input: this.proof,
      });
      this.proof = null;
      location.assign(data.completeExpectedSignIn.redirectUrl);
    } catch (error) {
      this.proof = null;
      this.fail(messageFor(error));
    }
  }

  async cancel(): Promise<void> {
    this.proof = null;
    await this.router.navigateByUrl('/login', { replaceUrl: true });
  }

  /** Browsers close only tabs that a page opened itself, so this may do nothing; the hint then asks for a manual close. */
  closeTab(): void {
    window.close();
    this.closeRefused.set(true);
  }

  private fail(text: string): void {
    this.state.set('error');
    this.message.set(text);
  }
}
