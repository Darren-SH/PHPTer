import { Component, OnInit, inject, signal } from '@angular/core';
import { messageFor } from './errors';
import { AdminNav } from './admin-nav';
import { TranslatePipe, t } from './i18n';
import { HubApi } from './hub-api';
import { ViewerService } from './viewer';
import { ADD_WEBSITE, ADMIN_DATA, DELETE_WEBSITE, SET_USER_ADMIN, SET_WEBSITE_CAN_CREATE, SET_WEBSITE_ENABLED, SET_WEBSITE_RETURN_URLS, SET_WEBSITE_HOME_URL, SET_WEBSITE_START_URL } from './queries';

interface AdminWebsite { id: string; name: string; returnUrls: string[]; startUrl: string | null; homeUrl: string | null; canCreateUsers: boolean; disabled: boolean; }
interface AdminUser { id: string; username: string; websiteName: string | null; isAdmin: boolean; }

/** /admin: websites and accounts. Only hub administrators get the data (the server checks). */
@Component({
  selector: 'app-admin',
  imports: [TranslatePipe, AdminNav],
  template: `
    <section class="wide">
      <h1>{{ 'admin.title' | t }}</h1>
      @if (viewer.viewer()?.isAdmin) {
        <app-admin-nav />
      }
      @if (loading()) {
        <p>{{ 'common.loading' | t }}</p>
      } @else if (denied()) {
        <p role="alert">{{ message() }}</p>
        <p><a href="login">{{ 'admin.backToSignIn' | t }}</a></p>
      } @else {
        @if (message()) {
          <p class="message" role="status">{{ message() }}</p>
        }

        <h2>{{ 'admin.addWebsite' | t }}</h2>
        <form class="add" (submit)="addSite($event)">
          <label>{{ 'admin.fieldName' | t }} <input name="name" required maxlength="100" [value]="newName()" (input)="newName.set(val($event))"></label>
          <label>{{ 'admin.returnUrlsLabel' | t }}
            <textarea name="returnUrls" rows="3" [value]="newUrls()" (input)="newUrls.set(val($event))"></textarea>
          </label>
          <label>{{ 'admin.startUrlLabel' | t }}
            <input name="startUrl" type="url" [value]="newStartUrl()" (input)="newStartUrl.set(val($event))" placeholder="https://your-site.example/login.php">
          </label>
          <label class="check"><input type="checkbox" [checked]="newCanCreate()" (change)="newCanCreate.set(checked($event))"> {{ 'admin.mayCreateUsers' | t }}</label>
          <button type="submit" [disabled]="adding()">{{ 'admin.addWebsiteButton' | t }}</button>
        </form>
        @if (created(); as c) {
          <div class="created" role="status">
            <p><strong>{{ 'admin.websiteAdded' | t }}</strong> {{ 'admin.saveEnvHint' | t: { file: '.env' } }}</p>
            <pre class="env" [attr.aria-label]="'admin.envFileAria' | t">{{ envText(c) }}</pre>
            <button type="button" class="secondary" (click)="copyEnv(c)">{{ copied() ? ('admin.copied' | t) : ('admin.copyEnv' | t) }}</button>
            <button type="button" class="secondary" (click)="created.set(null)">{{ 'admin.done' | t }}</button>
          </div>
        }

        <h2>{{ 'admin.websites' | t }}</h2>
        <table>
          <thead><tr><th>{{ 'admin.fieldName' | t }}</th><th>{{ 'admin.colId' | t }}</th><th>{{ 'admin.colReturnUrls' | t }}</th><th>{{ 'admin.colStatus' | t }}</th><th>{{ 'admin.colCanCreate' | t }}</th><th></th></tr></thead>
          <tbody>
            @for (site of websites(); track site.id) {
              <tr>
                <td>{{ site.name }}</td>
                <td class="id">{{ site.id }}</td>
                <td>
                  @if (editing() === site.id) {
                    <textarea class="urls" rows="3" [value]="editUrls()" (input)="editUrls.set(val($event))" [attr.aria-label]="'admin.returnUrlsAria' | t"></textarea>
                    <div class="row-actions">
                      <input class="start" type="url" [attr.aria-label]="'admin.startUrlAria' | t" [placeholder]="'admin.startUrlPlaceholder' | t" [value]="editStartUrl()" (input)="editStartUrl.set(val($event))">
                      <input class="start" type="url" [attr.aria-label]="'admin.homeUrlAria' | t" [placeholder]="'admin.homeUrlPlaceholder' | t" [value]="editHomeUrl()" (input)="editHomeUrl.set(val($event))">
                      <button type="button" (click)="saveUrls(site)">{{ 'common.save' | t }}</button>
                      <button type="button" class="secondary" (click)="editing.set('')">{{ 'common.cancel' | t }}</button>
                    </div>
                  } @else {
                    @for (url of site.returnUrls; track url) {
                      <div class="url">{{ url }}</div>
                    }
                    @if (site.startUrl) {
                      <div class="url">{{ 'admin.startLabel' | t }} {{ site.startUrl }}</div>
                    }
                    @if (site.homeUrl) {
                      <div class="url">{{ 'admin.homeLabel' | t }} {{ site.homeUrl }}</div>
                    }
                    <button type="button" class="secondary" (click)="startEdit(site)">{{ 'admin.editUrls' | t }}</button>
                  }
                </td>
                <td><button type="button" [class.secondary]="!site.disabled" (click)="toggleEnabled(site)">{{ site.disabled ? ('admin.disabledEnable' | t) : ('admin.activeDisable' | t) }}</button></td>
                <td><button type="button" class="secondary" (click)="toggleCanCreate(site)">{{ site.canCreateUsers ? ('admin.yesRemove' | t) : ('admin.noAllow' | t) }}</button></td>
                <td><button type="button" class="danger" (click)="deleteSite(site)">{{ 'common.delete' | t }}</button></td>
              </tr>
            }
          </tbody>
        </table>

        <h2>{{ 'admin.accounts' | t }}</h2>
        <table>
          <thead><tr><th>{{ 'admin.colUsername' | t }}</th><th>{{ 'admin.colWebsite' | t }}</th><th>{{ 'admin.colAdmin' | t }}</th></tr></thead>
          <tbody>
            @for (user of users(); track user.id) {
              <tr>
                <td>{{ user.username }}</td>
                <td>{{ user.websiteName ?? '—' }}</td>
                <td><button type="button" class="secondary" (click)="toggleAdmin(user)">{{ user.isAdmin ? ('admin.adminRemove' | t) : ('admin.makeAdmin' | t) }}</button></td>
              </tr>
            }
          </tbody>
        </table>
      }
    </section>
  `,
  styles: [`
    .wide { max-width: 48rem; margin: 1.5rem auto; padding: 0 1rem; }
    h1 { font-size: 1.6rem; margin: 0 0 0.25rem; }
    h2 { font-size: 1.15rem; }
    form.add input[type=checkbox] { width: auto; }
    table { width: 100%; border-collapse: collapse; margin-bottom: 1.5rem; }
    td textarea.urls { width: 100%; box-sizing: border-box; font: inherit; font-size: 0.85rem; padding: 0.3rem; }
    td .url { font-size: 0.85rem; word-break: break-all; }
    td input.start { width: 100%; box-sizing: border-box; font: inherit; font-size: 0.85rem; padding: 0.3rem; margin-top: 0.3rem; }
    .row-actions { display: flex; gap: 0.4rem; margin-top: 0.3rem; }
    button.danger { background: #b3261e; color: #fff; }
    th, td { text-align: left; padding: 0.4rem; border-bottom: 1px solid var(--line); }
    .id { font-family: monospace; font-size: 0.8rem; color: var(--mute); }
    form.add { display: grid; gap: 0.6rem; margin-bottom: 1.5rem; }
    form.add input, form.add textarea { font: inherit; width: 100%; box-sizing: border-box; padding: 0.4rem; }
    form.add .check { display: flex; gap: 0.5rem; align-items: center; }
    .created { border: 1px solid var(--accent); border-radius: 8px; padding: 1rem; margin-bottom: 1.5rem; background: var(--surface); color: var(--ink); }
    .created code { word-break: break-all; }
    .created pre.env { background: #fff; color: #111; border: 1px solid #c5d3f5; border-radius: 6px; padding: 0.7rem; overflow-x: auto; white-space: pre-wrap; word-break: break-all; font-size: 0.9rem; }
    button { font: inherit; padding: 0.4rem 0.8rem; border-radius: 6px; border: 0; background: var(--accent); color: #fff; cursor: pointer; }
    button.secondary { background: var(--surface); color: var(--ink); }
    .message { color: var(--ink); }
  `],
})
export class AdminPage implements OnInit {
  private readonly api = inject(HubApi);
  readonly viewer = inject(ViewerService);

  readonly loading = signal(true);
  /** The website whose return URLs are open for editing, and the text in the box. */
  readonly editing = signal('');
  readonly editUrls = signal('');
  readonly denied = signal(false);
  readonly message = signal('');
  readonly websites = signal<AdminWebsite[]>([]);
  readonly users = signal<AdminUser[]>([]);
  readonly newName = signal('');
  readonly newUrls = signal('');
  readonly newStartUrl = signal('');
  readonly editStartUrl = signal('');
  readonly editHomeUrl = signal('');
  readonly newCanCreate = signal(false);
  readonly adding = signal(false);
  readonly created = signal<{ id: string; secret: string } | null>(null);
  readonly copied = signal(false);

  /** The hub's address as a website needs it: the hub's base path (for example https://host/sso), no trailing slash. */
  hubUrlForSites(): string {
    return new URL('.', document.baseURI).href.replace(/\/$/, '');
  }

  /** The whole .env file for a website, in one piece. */
  envText(c: { id: string; secret: string }): string {
    return `HUB_URL=${this.hubUrlForSites()}\nSITE_ID=${c.id}\nSITE_SECRET=${c.secret}\n`;
  }

  async copyEnv(c: { id: string; secret: string }): Promise<void> {
    await navigator.clipboard.writeText(this.envText(c));
    this.copied.set(true);
  }

  val(event: Event): string {
    return (event.target as HTMLInputElement | HTMLTextAreaElement).value;
  }

  checked(event: Event): boolean {
    return (event.target as HTMLInputElement).checked;
  }

  async addSite(event: Event): Promise<void> {
    event.preventDefault();
    const urls = this.newUrls().split('\n').map((u) => u.trim()).filter((u) => u !== '');
    this.message.set('');
    this.adding.set(true);
    try {
      const data = await this.api.request<{ addWebsite: { id: string; secret: string } }>(ADD_WEBSITE, {
        name: this.newName().trim(),
        returnUrls: urls,
        canCreateUsers: this.newCanCreate(),
        startUrl: this.newStartUrl().trim() || null,
      });
      this.copied.set(false);
      this.created.set(data.addWebsite);
      this.newName.set('');
      this.newUrls.set('');
      this.newStartUrl.set('');
      this.newCanCreate.set(false);
      await this.load();
    } catch (error) {
      this.message.set(messageFor(error));
    } finally {
      this.adding.set(false);
    }
  }

  async ngOnInit(): Promise<void> {
    await this.load();
    this.loading.set(false);
  }

  async toggleEnabled(site: AdminWebsite): Promise<void> {
    await this.change(SET_WEBSITE_ENABLED, { id: site.id, enabled: site.disabled });
  }

  async toggleCanCreate(site: AdminWebsite): Promise<void> {
    await this.change(SET_WEBSITE_CAN_CREATE, { id: site.id, allowed: !site.canCreateUsers });
  }

  startEdit(site: AdminWebsite): void {
    this.editing.set(site.id);
    this.editUrls.set(site.returnUrls.join('\n'));
    this.editStartUrl.set(site.startUrl ?? '');
    this.editHomeUrl.set(site.homeUrl ?? '');
  }

  async saveUrls(site: AdminWebsite): Promise<void> {
    const returnUrls = this.editUrls().split('\n').map((u) => u.trim()).filter((u) => u !== '');
    const startUrl = this.editStartUrl().trim() || null;
    const homeUrl = this.editHomeUrl().trim() || null;
    this.editing.set('');
    await this.change(SET_WEBSITE_RETURN_URLS, { id: site.id, returnUrls });
    await this.change(SET_WEBSITE_START_URL, { id: site.id, startUrl });
    await this.change(SET_WEBSITE_HOME_URL, { id: site.id, homeUrl });
  }

  async deleteSite(site: AdminWebsite): Promise<void> {
    if (!confirm(t('admin.confirmDelete', { name: site.name, id: site.id }))) {
      return;
    }
    await this.change(DELETE_WEBSITE, { id: site.id });
  }

  async toggleAdmin(user: AdminUser): Promise<void> {
    await this.change(SET_USER_ADMIN, { userId: user.id, admin: !user.isAdmin });
  }

  private async change(query: string, variables: Record<string, unknown>): Promise<void> {
    this.message.set('');
    try {
      await this.api.request(query, variables);
      await this.load();
      this.message.set(t('admin.saved'));
    } catch (error) {
      this.message.set(messageFor(error));
    }
  }

  private async load(): Promise<void> {
    try {
      const data = await this.api.request<{ adminWebsites: AdminWebsite[]; adminUsers: AdminUser[] }>(ADMIN_DATA);
      this.websites.set(data.adminWebsites);
      this.users.set(data.adminUsers);
    } catch (error) {
      this.denied.set(true);
      this.message.set(messageFor(error));
    }
  }
}
