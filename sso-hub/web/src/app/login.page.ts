import { Component, OnDestroy, OnInit, inject, signal } from '@angular/core';
import { ActivatedRoute, Router } from '@angular/router';
import QRCode from 'qrcode';
import { messageFor } from './errors';
import { HubApi, HubError } from './hub-api';
import {
  CONTINUE_WITH_SESSION,
  EXPECT_TAG,
  HUB_HOME,
  LOGIN_REQUEST,
  LOGOUT,
  ME,
  LoginResultData,
  OPEN_SITE,
  QR_STATUS,
  QrLoginStart,
  COMPLETE_HUB_QR,
  START_HUB_QR,
  START_QR_LOGIN,
  VERIFY_TAG,
  Viewer,
} from './queries';
import { NfcCancelled, nfcSupported, readTagUrl } from './nfc';
import { LAST_SITE_KEY, ViewerService } from './viewer';
import { autoOpenSite, MY_DATA_SITE_ID, withMyData } from './home-sites';
import { proofFromTagUrl } from './tag-proof';
import { TranslatePipe, t } from './i18n';

type Busy = 'loading' | 'idle' | 'scanning' | 'continuing';

interface HubHome {
  username: string;
  isAdmin: boolean;
  sites: { id: string; name: string; startUrl: string | null; homeUrl: string | null }[];
}

/** /login, optionally with ?r=<requestId> from a website (design §6.2). */
@Component({
  selector: 'app-login',
  imports: [TranslatePipe],
  template: `
    <section class="card">
      @if (busy() === 'loading') {
        <p>{{ 'common.loading' | t }}</p>
      } @else {
        <h1>{{ siteName() ? ('login.signInTo' | t: { site: siteName() ?? '' }) : ('login.signInToHub' | t) }}</h1>

        @if (viewer(); as v) {
          <p>{{ 'login.signedInAs' | t }} <strong>{{ v.username }}</strong>.</p>
        }

        @if (busy() === 'continuing') {
          <p>{{ 'login.opening' | t: { site: siteName() ?? ('login.theWebsite' | t) } }}</p>
        } @else if (viewer() && !requestId) {
          @if (home(); as h) {
            <h2>{{ 'login.yourWebsites' | t }}</h2>
            @for (site of h.sites; track site.id) {
              <p><button type="button" (click)="openSite(site.id)" [disabled]="busy() !== 'idle'">{{ site.name }}</button></p>
            } @empty {
              <p>{{ 'login.noWebsites' | t }}</p>
            }
            @if (needsTap() && nfc) {
              <p>{{ 'login.tapToOpen' | t }}</p>
              <p><button type="button" class="secondary" (click)="tap()" [disabled]="busy() !== 'idle'">{{ 'login.tapYourTag' | t }}</button></p>
            }
            <p>
              @if (h.isAdmin) {
                <a href="admin">{{ 'menu.admin' | t }}</a> ·
              }
              <a href="my-data">{{ 'menu.myData' | t }}</a> · <a href="backup">{{ 'menu.tagBackup' | t }}</a>
            </p>
          }
        } @else if (nfc) {
          <button type="button" (click)="tap()" [disabled]="busy() !== 'idle'">{{ 'login.tapYourTag' | t }}</button>
          @if (busy() === 'scanning') {
            <p>{{ 'login.holdAgainstPhone' | t }}</p>
            <button type="button" class="secondary" (click)="cancel()">{{ 'common.cancel' | t }}</button>
          }
        } @else if (expecting()) {
          <p role="status">{{ 'login.iphoneHold' | t }}</p>
        } @else {
          <p>{{ 'login.needsAndroid' | t }}</p>
        }

        @if (!viewer() || requestId) {
          @if (qr(); as q) {
            <div class="qr">
              <a [href]="q.url" class="qr-link" [title]="'login.openLinkHere' | t"><img [src]="q.dataUrl" width="220" height="220" [alt]="'login.qrAlt' | t" /></a>
              <p>{{ 'login.qrScan' | t }} <strong class="code">{{ q.checkCode }}</strong>{{ 'login.qrApprove' | t }}</p>
              <p class="hint">{{ 'login.waiting' | t }}</p>
            </div>
          } @else if (busy() === 'idle') {
            <button type="button" class="secondary" (click)="showQr()">{{ 'login.signInQr' | t }}</button>
          }
        }

        @if (viewer() && busy() === 'idle') {
          <p><button type="button" class="secondary" (click)="logout()">{{ 'menu.signOut' | t }}</button></p>
        }

        @if (message()) {
          <p class="message" role="status">{{ message() }}</p>
        }
      }
    </section>
  `,
  styles: [`
    .card { max-width: 26rem; margin: 3rem auto; padding: 2rem; border: 1px solid #ddd; border-radius: 8px; }
    button { font: inherit; padding: 0.7rem 1.2rem; border-radius: 6px; border: 0; background: #1f4fbf; color: #fff; cursor: pointer; }
    button.secondary { background: #eee; color: #222; }
    button:disabled { opacity: 0.5; cursor: default; }
    .message { color: #333; }
    .qr { text-align: center; margin-top: 1rem; }
    .code { font-size: 1.4rem; letter-spacing: 0.15em; }
    .hint { color: #666; font-size: 0.9rem; }
  `],
})
export class LoginPage implements OnInit, OnDestroy {
  private readonly api = inject(HubApi);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly session = inject(ViewerService);
  private abort: AbortController | null = null;

  readonly requestId = this.route.snapshot.queryParamMap.get('r');
  readonly nfc = nfcSupported();
  readonly busy = signal<Busy>('loading');
  /** The shared signed-in account, so the header menu updates as soon as the person signs in here. */
  readonly viewer = this.session.viewer;
  readonly siteName = signal<string | null>(null);
  readonly message = signal('');
  readonly qr = signal<{ dataUrl: string; url: string; checkCode: string } | null>(null);
  /** The hub's home page data, for a signed-in person with no website request. */
  readonly home = signal<HubHome | null>(null);
  /** A website button was refused because the last tap is too old. */
  readonly needsTap = signal(false);
  /** iPhone: the browser is waiting for the tag's link to be opened here. */
  readonly expecting = signal(false);
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pollToken: string | null = null;
  private qrRequestId: string | null = null;

  async ngOnInit(): Promise<void> {
    try {
      const data = await this.api.request<{ me: Viewer | null }>(ME);
      this.viewer.set(data.me);

      if (this.requestId) {
        const info = await this.api.request<{ loginRequest: { siteName: string; status: string } | null }>(
          LOGIN_REQUEST,
          { id: this.requestId },
        );
        if (!info.loginRequest || info.loginRequest.status !== 'pending') {
          this.message.set(t('errors.flowExpired'));
          this.busy.set('idle');

          return;
        }
        this.siteName.set(info.loginRequest.siteName);

        if (data.me && (await this.continueSite())) {
          return;
        }
        if (!this.nfc) {
          await this.expectTag();

          return;
        }
      } else if (data.me) {
        await this.showHome();

        return;
      }
    } catch (error) {
      this.message.set(messageFor(error));
    }
    this.busy.set('idle');
  }

  ngOnDestroy(): void {
    this.abort?.abort();
    this.stopPolling();
  }

  /**
   * A computer with no NFC shows a QR code; the phone approves and this page signs in (design §6.3).
   * Without a website request this signs in to the hub itself (design §6.6).
   */
  async showQr(): Promise<void> {
    this.message.set('');
    try {
      const started = this.requestId
        ? (await this.api.request<{ startQrLogin: QrLoginStart }>(START_QR_LOGIN, { id: this.requestId })).startQrLogin
        : (await this.api.request<{ startHubQr: QrLoginStart }>(START_HUB_QR)).startHubQr;
      const { pollToken, checkCode, qrUrl } = started;
      this.pollToken = pollToken;
      this.qrRequestId = qrUrl.slice(qrUrl.lastIndexOf('/') + 1);
      const dataUrl = await QRCode.toDataURL(qrUrl, { width: 220, margin: 1 });
      this.qr.set({ dataUrl, url: qrUrl, checkCode });
      this.pollTimer = setInterval(() => void this.pollQr(), 2000);
    } catch (error) {
      this.message.set(messageFor(error));
    }
  }

  private async pollQr(): Promise<void> {
    if (!this.qrRequestId || !this.pollToken) {
      return;
    }
    try {
      const data = await this.api.request<{ qrStatus: { status: string; redirectUrl: string | null } }>(QR_STATUS, {
        id: this.qrRequestId,
        pollToken: this.pollToken,
      });
      const { status, redirectUrl } = data.qrStatus;
      if (status === 'approved' && redirectUrl) {
        this.stopPolling();
        this.redirect(redirectUrl);
      } else if (status === 'approved') {
        // Hub sign-in: collect the session on this computer, then show who is signed in.
        this.stopPolling();
        this.qr.set(null);
        await this.api.request(COMPLETE_HUB_QR, { requestId: this.qrRequestId, pollToken: this.pollToken });
        const me = await this.api.request<{ me: Viewer | null }>(ME);
        this.viewer.set(me.me);
        this.message.set(me.me ? t('login.signedInAsUser', { username: me.me.username }) : t('login.signedIn'));
        if (me.me && !this.requestId) {
          await this.showHome();
        }
      } else if (status === 'expired' || status === 'used') {
        this.stopPolling();
        this.qr.set(null);
        this.message.set(this.requestId
          ? t('errors.flowExpired')
          : t('login.codeExpired'));
      }
    } catch (error) {
      this.stopPolling();
      this.qr.set(null);
      this.message.set(messageFor(error));
    }
  }

  private stopPolling(): void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  async tap(): Promise<void> {
    this.message.set('');
    this.busy.set('scanning');
    this.abort = new AbortController();
    try {
      const url = await readTagUrl(this.abort.signal);
      const proof = proofFromTagUrl(url, location.origin);
      if (!proof) {
        throw new Error(t('errors.tagNotForService'));
      }
      const data = await this.api.request<{ verifyTag: LoginResultData }>(VERIFY_TAG, {
        input: proof,
        requestId: this.requestId,
      });
      if (data.verifyTag.redirectUrl) {
        this.redirect(data.verifyTag.redirectUrl);

        return;
      }
      this.viewer.set(data.verifyTag.user);
      this.message.set(t('login.signedInAsUser', { username: data.verifyTag.user.username }));
      if (!this.requestId) {
        await this.showHome();
      }
    } catch (error) {
      if (!(error instanceof NfcCancelled)) {
        this.message.set(messageFor(error));
      }
    } finally {
      this.abort = null;
      this.busy.set('idle');
    }
  }

  cancel(): void {
    this.abort?.abort();
  }

  async logout(): Promise<void> {
    await this.session.signOut();
  }

  /**
   * A website request, with someone already signed in to the hub: complete it only if they just opened this website
   * from the home page. Otherwise the tap is needed, so the page is left for the tap.
   */
  private async continueSite(): Promise<boolean> {
    this.busy.set('continuing');
    try {
      const data = await this.api.request<{ continueWithSession: { redirectUrl: string } }>(CONTINUE_WITH_SESSION, {
        requestId: this.requestId,
      });
      this.redirect(data.continueWithSession.redirectUrl);

      return true;
    } catch {
      // Not continued from the session: the tag (or the phone's wait for the tag) is needed.
      this.busy.set('idle');

      return false;
    }
  }

  /** iPhone cannot read a tag in the page. The tag's link opens in this browser instead; the hub finds this wait then. */
  private async expectTag(): Promise<void> {
    this.message.set('');
    try {
      await this.api.request(EXPECT_TAG, { requestId: this.requestId });
      this.expecting.set(true);
    } catch (error) {
      this.message.set(messageFor(error));
    }
    this.busy.set('idle');
  }

  /**
   * The home page for a signed-in person. A non-admin with exactly one website goes straight to it.
   * Everyone else sees the list of their websites as buttons.
   */
  private async showHome(autoOpen = true): Promise<void> {
    this.busy.set('loading');
    try {
      const data = await this.api.request<{ hubHome: HubHome }>(HUB_HOME);
      // My Data is listed as a site, so a non-admin with only SSO has one entry and goes straight there.
      const home = { ...data.hubHome, sites: withMyData(data.hubHome.sites, t('menu.myData')) };
      this.home.set(home);
      const only = autoOpenSite(home.isAdmin, home.sites);
      if (autoOpen && only) {
        await this.openSite(only.id);

        return;
      }
    } catch (error) {
      this.message.set(messageFor(error));
    }
    this.busy.set('idle');
  }

  /** Opens one website for two minutes, then goes to its sign-in. Needs a tap in the last two minutes. */
  async openSite(websiteId: string): Promise<void> {
    this.message.set('');
    if (websiteId === MY_DATA_SITE_ID) {
      // My Data is the hub's own page, signed in with the hub session. It needs no website sign-in or tap.
      await this.router.navigateByUrl('/my-data');
      return;
    }
    this.busy.set('continuing');
    try {
      const data = await this.api.request<{ openSite: string }>(OPEN_SITE, { websiteId });
      // Remember the website's sign-in page, so signing out of the hub can return the person to it.
      sessionStorage.setItem(LAST_SITE_KEY, data.openSite);
      this.redirect(data.openSite);
    } catch (error) {
      if (error instanceof HubError && error.code === 'FORBIDDEN') {
        // Refused by the hub (for example, the tap is more than two minutes old). If the website has a home page
        // set, send the browser there.
        const site = this.home()?.sites.find((s) => s.id === websiteId);
        if (site?.homeUrl) {
          this.redirect(site.homeUrl);

          return;
        }
      }
      this.needsTap.set(true);
      this.busy.set('idle');
      this.message.set(error instanceof HubError && error.code === 'FORBIDDEN' ? error.message : messageFor(error));
    }
  }

  private redirect(url: string | null): void {
    if (url) {
      location.assign(url);
    }
  }
}
