import { Component, OnDestroy, OnInit, inject, signal } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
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
import { proofFromTagUrl } from './tag-proof';

type Busy = 'loading' | 'idle' | 'scanning' | 'continuing';

interface HubHome {
  username: string;
  isAdmin: boolean;
  sites: { id: string; name: string; startUrl: string; homeUrl: string | null }[];
}

/** /login, optionally with ?r=<requestId> from a website (design §6.2). */
@Component({
  selector: 'app-login',
  template: `
    <section class="card">
      @if (busy() === 'loading') {
        <p>Loading…</p>
      } @else {
        <h1>{{ siteName() ? 'Sign in to ' + siteName() : 'Sign in to the SSO' }}</h1>

        @if (viewer(); as v) {
          <p>Signed in as <strong>{{ v.username }}</strong>.</p>
        }

        @if (busy() === 'continuing') {
          <p>Opening {{ siteName() ?? 'the website' }}…</p>
        } @else if (viewer() && !requestId) {
          @if (home(); as h) {
            <h2>Your websites</h2>
            @for (site of h.sites; track site.id) {
              <p><button type="button" (click)="openSite(site.id)" [disabled]="busy() !== 'idle'">{{ site.name }}</button></p>
            } @empty {
              <p>You are not signed in to any website yet. Ask an administrator to add you to one.</p>
            }
            @if (needsTap() && nfc) {
              <p>Tap your tag to open a website.</p>
              <p><button type="button" class="secondary" (click)="tap()" [disabled]="busy() !== 'idle'">Tap your tag</button></p>
            }
            <p>
              @if (h.isAdmin) {
                <a href="admin">Admin</a> ·
              }
              <a href="vault">Passwords</a> · <a href="backup">Tag backup</a>
            </p>
          }
        } @else if (nfc) {
          <button type="button" (click)="tap()" [disabled]="busy() !== 'idle'">Tap your tag</button>
          @if (busy() === 'scanning') {
            <p>Hold your tag against the back of the phone…</p>
            <button type="button" class="secondary" (click)="cancel()">Cancel</button>
          }
        } @else if (expecting()) {
          <p role="status">Hold your tag to the top of your iPhone. Its link opens in this browser, and the sign-in finishes there.</p>
        } @else {
          <p>To sign in with a tag, open this page in Chrome on an Android phone.</p>
        }

        @if (!viewer() || requestId) {
          @if (qr(); as q) {
            <div class="qr">
              <a [href]="q.url" class="qr-link" title="Open this link on this device"><img [src]="q.dataUrl" width="220" height="220" alt="QR code to approve this sign-in with your phone" /></a>
              <p>On your phone, scan this code, check that it shows <strong class="code">{{ q.checkCode }}</strong>, then approve with your tag.</p>
              <p class="hint">Waiting for approval…</p>
            </div>
          } @else if (busy() === 'idle') {
            <button type="button" class="secondary" (click)="showQr()">Sign in with a QR code</button>
          }
        }

        @if (viewer() && busy() === 'idle') {
          <p><button type="button" class="secondary" (click)="logout()">Sign out</button></p>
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
          this.message.set('This sign-in link has expired or was already used. Start again from the website.');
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
        this.message.set(me.me ? `Signed in as ${me.me.username}.` : 'Signed in.');
        if (me.me && !this.requestId) {
          await this.showHome();
        }
      } else if (status === 'expired' || status === 'used') {
        this.stopPolling();
        this.qr.set(null);
        this.message.set(this.requestId
          ? 'This sign-in link has expired or was already used. Start again from the website.'
          : 'This sign-in code has expired or was already used. Try again.');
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
        throw new Error('That tag does not belong to this sign-in service.');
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
      this.message.set(`Signed in as ${data.verifyTag.user.username}.`);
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
      this.home.set(data.hubHome);
      if (autoOpen && !data.hubHome.isAdmin && data.hubHome.sites.length === 1) {
        await this.openSite(data.hubHome.sites[0].id);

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
