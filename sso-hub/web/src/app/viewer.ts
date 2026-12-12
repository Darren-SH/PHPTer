import { Injectable, inject, signal } from '@angular/core';
import { HubApi } from './hub-api';
import { LOGOUT, ME, Viewer } from './queries';
import { hubUrl } from './hub-url';

/** Where the person last opened a website from the hub's home page: that website's sign-in page. */
export const LAST_SITE_KEY = 'phpter-last-site';

/** The signed-in account, shared by the header menu and the pages. */
@Injectable({ providedIn: 'root' })
export class ViewerService {
  private readonly api = inject(HubApi);

  readonly viewer = signal<Viewer | null>(null);

  async load(): Promise<void> {
    try {
      const data = await this.api.request<{ me: Viewer | null }>(ME);
      this.viewer.set(data.me);
    } catch {
      this.viewer.set(null);
    }
  }

  /**
   * Ends the hub session. If the person came from a website, the browser goes back to that website's sign-in page
   * (through the hub's /signout, which ends the session). Otherwise it reloads /login.
   */
  async signOut(): Promise<void> {
    const lastSite = sessionStorage.getItem(LAST_SITE_KEY);
    sessionStorage.removeItem(LAST_SITE_KEY);
    try {
      await this.api.request(LOGOUT);
    } finally {
      if (lastSite && /^https?:\/\//.test(lastSite)) {
        location.assign(hubUrl('signout') + '?return=' + encodeURIComponent(lastSite));
      } else {
        location.assign(document.baseURI + 'login');
      }
    }
  }
}
