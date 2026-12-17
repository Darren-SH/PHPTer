import { Component, OnInit, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { messageFor } from './errors';
import { HubApi } from './hub-api';
import { ADMIN_DEFAULT_FOLDERS, CREATE_HUB_INVITE, CURRENT_TAG_KEY, PRELOADED_KEYS, REVOKE_PRELOADED_KEY, RESERVE_PRELOADED_KEY } from './queries';
import { Contains, parseContains } from './folder-types';
import { NfcCancelled, NfcOccupied, nfcSupported, readTagUrl, writeTagUrl } from './nfc';
import { randomSecret } from './register.page';
import { ViewerService } from './viewer';
import { AdminNav } from './admin-nav';
import { TranslatePipe, t } from './i18n';

class ReadBackError extends Error {}

/** /admin/invite: makes a registration link for a new hub account. Save it to a blank tag, then tap that tag to finish. */
@Component({
  selector: 'app-admin-invite',
  imports: [RouterLink, TranslatePipe, AdminNav],
  template: `
    <section class="page">
      <h1>{{ 'admin.createInvite' | t }}</h1>
      @if (viewer.viewer()?.isAdmin) {
        <app-admin-nav />
      }      @if (!viewer.viewer()?.isAdmin) {
        <p role="alert">{{ 'keys.adminsOnly' | t }} <a routerLink="/login">{{ 'menu.signIn' | t }}</a></p>
      } @else {
        <form class="card" (submit)="create($event)">
          <label>{{ 'invite.usernameLabel' | t }}
            <input name="username" required maxlength="64" [value]="username()" (input)="username.set(val($event))">
          </label>
          <fieldset class="defaults">
            <legend>{{ 'invite.defaultFoldersLegend' | t }}</legend>
            @if (defaults().length === 0) {
              <p class="hint">{{ 'invite.noDefaultFolders' | t }} <a routerLink="/admin/defaults">{{ 'admin.tabDefaults' | t }}</a></p>
            } @else {
              <p class="hint">{{ 'invite.defaultFoldersHint' | t }}</p>
              @for (d of defaults(); track d.name) {
                <label class="inline"><input type="checkbox" [checked]="isChosen(d.name)" (change)="setChosen(d.name, $any($event.target).checked)"> {{ d.name }} <span class="hint">({{ containsLabel(d.contains) }})</span></label>
              }
            }
          </fieldset>
          <button type="submit" [disabled]="busy() || !username().trim()">{{ 'admin.createInvite' | t }}</button>
        </form>

        @if (link(); as l) {
          <div class="card" role="status">
            <p><strong>{{ 'invite.linkFor' | t: { username: l.username } }}</strong> {{ 'invite.validUntil' | t: { date: l.expiresAt } }}</p>
            <p><code class="url">{{ l.url }}</code></p>
            <p>{{ 'invite.saveHint' | t }}</p>
          </div>
        }

        <section class="card" aria-labelledby="preload-title">
          <h2 id="preload-title">{{ 'preload.title' | t }}</h2>
          <p>{{ 'preload.intro' | t }}</p>
          <p><button type="button" [disabled]="busy() || !nfcOk" (click)="writeKey()">{{ 'preload.writeButton' | t }}</button></p>
          @if (!nfcOk) {
            <p class="hint">{{ 'preload.nfcUnsupported' | t }}</p>
          }
          @if (keys().length === 0) {
            <p class="hint">{{ 'preload.empty' | t }}</p>
          } @else {
            <table>
              <thead><tr><th>{{ 'preload.colStatus' | t }}</th><th>{{ 'preload.colCreated' | t }}</th><th>{{ 'preload.colUser' | t }}</th><th></th></tr></thead>
              <tbody>
                @for (k of keys(); track k.id) {
                  <tr>
                    <td>{{ 'preload.status.' + k.status | t }}</td>
                    <td>{{ k.createdAt }}</td>
                    <td>{{ k.username ?? '' }}</td>
                    <td>
                      @if (k.status === 'unclaimed') {
                        <button type="button" class="secondary" [disabled]="busy()" (click)="revoke(k.id)">{{ 'preload.revoke' | t }}</button>
                      }
                    </td>
                  </tr>
                }
              </tbody>
            </table>
          }
        </section>
      }
      @if (message()) {
        <p role="alert">{{ message() }}</p>
      }
    </section>
  `,
  styles: [`
    .page { max-width: 48rem; margin: 1.5rem auto; padding: 0 1rem; }
    h1 { font-size: 1.6rem; margin: 0 0 0.25rem; }
    h2 { font-size: 1.15rem; }
    .card { border: 1px solid var(--line); border-radius: 10px; padding: 1rem; display: grid; gap: 0.6rem; margin-bottom: 1rem; }
    input { font: inherit; padding: 0.4rem; width: 100%; box-sizing: border-box; }
    button { font: inherit; padding: 0.4rem 0.8rem; border-radius: 6px; border: 0; background: var(--accent); color: #fff; cursor: pointer; justify-self: start; }
    button:disabled { opacity: 0.5; cursor: default; }
    .url { word-break: break-all; font-family: monospace; }
    table { width: 100%; border-collapse: collapse; }
    th, td { text-align: left; padding: 0.3rem; border-bottom: 1px solid var(--line); }
    .secondary { background: transparent; color: var(--link); border: 1px solid var(--link); }
    .hint { color: var(--mute); font-size: 0.9rem; }
    .defaults { display: grid; gap: 0.4rem; border: 1px solid var(--line); border-radius: 8px; padding: 0.6rem 0.8rem; margin: 0; }
    .defaults legend { padding: 0 0.3rem; }
    .inline { display: flex; align-items: center; gap: 0.4rem; }
    .defaults input[type=checkbox] { width: auto; margin: 0; padding: 0; }
  `],
})
export class AdminInvitePage implements OnInit {
  private readonly api = inject(HubApi);
  readonly viewer = inject(ViewerService);
  readonly username = signal('');
  readonly busy = signal(false);
  readonly message = signal('');
  readonly link = signal<{ username: string; url: string; expiresAt: string } | null>(null);
  readonly keys = signal<{ id: string; status: string; createdAt: string; username: string | null }[]>([]);
  /** The default folders the hub is set to offer, and the ones this invite will carry (all, to begin with). */
  readonly defaults = signal<{ name: string; contains: Contains }[]>([]);
  readonly chosen = signal<Set<string>>(new Set());
  /** Feature check for Web NFC (Android Chrome). Not a device check. */
  readonly nfcOk = nfcSupported();

  async ngOnInit(): Promise<void> {
    await this.viewer.load();
    if (this.viewer.viewer()?.isAdmin) {
      await this.loadKeys();
      await this.loadDefaults();
    }
  }

  private async loadDefaults(): Promise<void> {
    try {
      const data = await this.api.request<{ adminDefaultFolders: { name: string; contains: string }[] }>(ADMIN_DEFAULT_FOLDERS);
      const rows = data.adminDefaultFolders.map((r) => ({ name: r.name, contains: parseContains(r.contains) }));
      this.defaults.set(rows);
      this.chosen.set(new Set(rows.map((r) => r.name)));
    } catch (error) {
      this.message.set(messageFor(error));
    }
  }

  isChosen(name: string): boolean {
    return this.chosen().has(name);
  }

  setChosen(name: string, on: boolean): void {
    const next = new Set(this.chosen());
    if (on) next.add(name);
    else next.delete(name);
    this.chosen.set(next);
  }

  containsLabel(c: Contains): string {
    return t('mydata.contains.' + c);
  }

  private async loadKeys(): Promise<void> {
    try {
      const data = await this.api.request<{ preloadedKeys: { id: string; status: string; createdAt: string; username: string | null }[] }>(PRELOADED_KEYS);
      this.keys.set(data.preloadedKeys);
    } catch (error) {
      this.message.set(messageFor(error));
    }
  }

  /**
   * Writes a new full-length key onto a blank tag, reads it back to confirm, then records only its digest on the hub.
   * A tag that already holds data is refused, so an existing sign-in link is never overwritten.
   */
  async writeKey(): Promise<void> {
    this.busy.set(true);
    this.message.set('');
    try {
      const info = await this.api.request<{ currentTagKey: { formatVersion: number; keyId: string } }>(CURRENT_TAG_KEY);
      const secret = randomSecret(591);
      const url = `${document.baseURI}t/${info.currentTagKey.formatVersion}${info.currentTagKey.keyId}#${secret}`;

      this.message.set(t('preload.tapToWrite'));
      await writeTagUrl(url, new AbortController().signal, false);
      this.message.set(t('preload.tapToCheck'));
      const back = await readTagUrl(new AbortController().signal);
      if (back !== url) {
        throw new ReadBackError(t('preload.readBackFailed'));
      }

      await this.api.request(RESERVE_PRELOADED_KEY, {
        input: { formatVersion: info.currentTagKey.formatVersion, keyId: info.currentTagKey.keyId, secret, model: 'NTAG216' },
      });
      this.message.set(t('preload.reserved'));
      await this.loadKeys();
    } catch (error) {
      if (error instanceof NfcOccupied) {
        this.message.set(t('preload.tagNotBlank'));
      } else if (error instanceof NfcCancelled) {
        this.message.set(t('preload.cancelled'));
      } else if (error instanceof ReadBackError) {
        this.message.set(error.message);
      } else {
        this.message.set(messageFor(error));
      }
    } finally {
      this.busy.set(false);
    }
  }

  async revoke(id: string): Promise<void> {
    this.busy.set(true);
    this.message.set('');
    try {
      await this.api.request(REVOKE_PRELOADED_KEY, { id });
      await this.loadKeys();
    } catch (error) {
      this.message.set(messageFor(error));
    } finally {
      this.busy.set(false);
    }
  }

  val(event: Event): string {
    return (event.target as HTMLInputElement).value;
  }

  async create(event: Event): Promise<void> {
    event.preventDefault();
    const name = this.username().trim();
    this.busy.set(true);
    this.message.set('');
    try {
      // Send the folders in the order the list shows them. Unticked ones are left out.
      const folders = this.defaults().map((d) => d.name).filter((n) => this.chosen().has(n));
      const data = await this.api.request<{ createHubInvite: { registrationUrl: string; expiresAt: string } }>(
        CREATE_HUB_INVITE,
        { username: name, defaultFolders: folders },
      );
      this.link.set({ username: name, url: data.createHubInvite.registrationUrl, expiresAt: data.createHubInvite.expiresAt });
      this.username.set('');
    } catch (error) {
      this.message.set(messageFor(error));
    } finally {
      this.busy.set(false);
    }
  }
}
