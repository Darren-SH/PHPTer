import { Component, OnInit, inject, signal } from '@angular/core';
import { messageFor } from './errors';
import { HubApi } from './hub-api';
import { ADD_WEBSITE, ADMIN_DATA, DELETE_WEBSITE, SET_USER_ADMIN, SET_WEBSITE_CAN_CREATE, SET_WEBSITE_ENABLED, SET_WEBSITE_RETURN_URLS, SET_WEBSITE_HOME_URL, SET_WEBSITE_START_URL } from './queries';

interface AdminWebsite { id: string; name: string; returnUrls: string[]; startUrl: string | null; homeUrl: string | null; canCreateUsers: boolean; disabled: boolean; }
interface AdminUser { id: string; username: string; websiteName: string | null; isAdmin: boolean; }

/** /admin: websites and accounts. Only hub administrators get the data (the server checks). */
@Component({
  selector: 'app-admin',
  template: `
    <section class="wide">
      <h1>Hub admin</h1>
      <p><a href="admin/invite">Create invite</a> · <a href="admin/backup">Backup</a> · <a href="admin/restore">Restore</a> · <a href="admin/keys">Keys</a></p>
      @if (loading()) {
        <p>Loading…</p>
      } @else if (denied()) {
        <p role="alert">{{ message() }}</p>
        <p><a href="login">Back to sign in</a></p>
      } @else {
        @if (message()) {
          <p class="message" role="status">{{ message() }}</p>
        }

        <h2>Add a website</h2>
        <form class="add" (submit)="addSite($event)">
          <label>Name <input name="name" required maxlength="100" [value]="newName()" (input)="newName.set(val($event))"></label>
          <label>Return URLs (optional, one per line)
            <textarea name="returnUrls" rows="3" [value]="newUrls()" (input)="newUrls.set(val($event))"></textarea>
          </label>
          <label>Sign-in start URL (optional, adds a button on the hub home page)
            <input name="startUrl" type="url" [value]="newStartUrl()" (input)="newStartUrl.set(val($event))" placeholder="https://your-site.example/login.php">
          </label>
          <label class="check"><input type="checkbox" [checked]="newCanCreate()" (change)="newCanCreate.set(checked($event))"> May create users</label>
          <button type="submit" [disabled]="adding()">Add website</button>
        </form>
        @if (created(); as c) {
          <div class="created" role="status">
            <p><strong>Website added.</strong> Save this as the website's <code>.env</code> file. The secret is not shown again.</p>
            <pre class="env" aria-label="The website's .env file">{{ envText(c) }}</pre>
            <button type="button" class="secondary" (click)="copyEnv(c)">{{ copied() ? 'Copied' : 'Copy .env' }}</button>
            <button type="button" class="secondary" (click)="created.set(null)">Done</button>
          </div>
        }

        <h2>Websites</h2>
        <table>
          <thead><tr><th>Name</th><th>ID</th><th>Return URLs</th><th>Status</th><th>Can create users</th><th></th></tr></thead>
          <tbody>
            @for (site of websites(); track site.id) {
              <tr>
                <td>{{ site.name }}</td>
                <td class="id">{{ site.id }}</td>
                <td>
                  @if (editing() === site.id) {
                    <textarea class="urls" rows="3" [value]="editUrls()" (input)="editUrls.set(val($event))" aria-label="Return URLs, one per line"></textarea>
                    <div class="row-actions">
                      <input class="start" type="url" aria-label="Sign-in start URL" placeholder="Sign-in start URL (optional)" [value]="editStartUrl()" (input)="editStartUrl.set(val($event))">
                      <input class="start" type="url" aria-label="Website home page" placeholder="Website home page (optional)" [value]="editHomeUrl()" (input)="editHomeUrl.set(val($event))">
                      <button type="button" (click)="saveUrls(site)">Save</button>
                      <button type="button" class="secondary" (click)="editing.set('')">Cancel</button>
                    </div>
                  } @else {
                    @for (url of site.returnUrls; track url) {
                      <div class="url">{{ url }}</div>
                    }
                    @if (site.startUrl) {
                      <div class="url">Start: {{ site.startUrl }}</div>
                    }
                    @if (site.homeUrl) {
                      <div class="url">Home: {{ site.homeUrl }}</div>
                    }
                    <button type="button" class="secondary" (click)="startEdit(site)">Edit URLs</button>
                  }
                </td>
                <td><button type="button" [class.secondary]="!site.disabled" (click)="toggleEnabled(site)">{{ site.disabled ? 'Disabled — enable' : 'Active — disable' }}</button></td>
                <td><button type="button" class="secondary" (click)="toggleCanCreate(site)">{{ site.canCreateUsers ? 'Yes — remove' : 'No — allow' }}</button></td>
                <td><button type="button" class="danger" (click)="deleteSite(site)">Delete</button></td>
              </tr>
            }
          </tbody>
        </table>

        <h2>Accounts</h2>
        <table>
          <thead><tr><th>Username</th><th>Website</th><th>Admin</th></tr></thead>
          <tbody>
            @for (user of users(); track user.id) {
              <tr>
                <td>{{ user.username }}</td>
                <td>{{ user.websiteName ?? '—' }}</td>
                <td><button type="button" class="secondary" (click)="toggleAdmin(user)">{{ user.isAdmin ? 'Admin — remove' : 'Make admin' }}</button></td>
              </tr>
            }
          </tbody>
        </table>
      }
    </section>
  `,
  styles: [`
    .wide { max-width: 56rem; margin: 2rem auto; padding: 1.5rem; }
    table { width: 100%; border-collapse: collapse; margin-bottom: 1.5rem; }
    td textarea.urls { width: 100%; box-sizing: border-box; font: inherit; font-size: 0.85rem; padding: 0.3rem; }
    td .url { font-size: 0.85rem; word-break: break-all; }
    td input.start { width: 100%; box-sizing: border-box; font: inherit; font-size: 0.85rem; padding: 0.3rem; margin-top: 0.3rem; }
    .row-actions { display: flex; gap: 0.4rem; margin-top: 0.3rem; }
    button.danger { background: #b3261e; color: #fff; }
    th, td { text-align: left; padding: 0.4rem; border-bottom: 1px solid #ddd; }
    .id { font-family: monospace; font-size: 0.8rem; color: #555; }
    form.add { display: grid; gap: 0.6rem; max-width: 36rem; margin-bottom: 1.5rem; }
    form.add input, form.add textarea { font: inherit; width: 100%; box-sizing: border-box; padding: 0.4rem; }
    form.add .check { display: flex; gap: 0.5rem; align-items: center; }
    .created { border: 1px solid #1f4fbf; border-radius: 8px; padding: 1rem; margin-bottom: 1.5rem; background: #f4f7ff; color: #1a1a1a; }
    .created code { word-break: break-all; }
    .created pre.env { background: #fff; color: #111; border: 1px solid #c5d3f5; border-radius: 6px; padding: 0.7rem; overflow-x: auto; white-space: pre-wrap; word-break: break-all; font-size: 0.9rem; }
    button { font: inherit; padding: 0.4rem 0.8rem; border-radius: 6px; border: 0; background: #1f4fbf; color: #fff; cursor: pointer; }
    button.secondary { background: #eee; color: #222; }
    .message { color: #333; }
  `],
})
export class AdminPage implements OnInit {
  private readonly api = inject(HubApi);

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
    if (!confirm(`Delete ${site.name} (${site.id})? This cannot be undone. A website with users or sign-ins cannot be deleted; disable it instead.`)) {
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
      this.message.set('Saved.');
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
