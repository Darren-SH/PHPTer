import { Component, OnInit, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { messageFor } from './errors';
import { HubApi } from './hub-api';
import { CREATE_HUB_INVITE } from './queries';
import { ViewerService } from './viewer';
import { TranslatePipe, t } from './i18n';

/** /admin/invite: makes a registration link for a new hub account. Save it to a blank tag, then tap that tag to finish. */
@Component({
  selector: 'app-admin-invite',
  imports: [RouterLink, TranslatePipe],
  template: `
    <section class="page">
      <h1>{{ 'admin.createInvite' | t }}</h1>
      <p><a routerLink="/admin">{{ 'menu.admin' | t }}</a></p>
      @if (!viewer.viewer()?.isAdmin) {
        <p role="alert">{{ 'keys.adminsOnly' | t }} <a routerLink="/login">{{ 'menu.signIn' | t }}</a></p>
      } @else {
        <form class="card" (submit)="create($event)">
          <label>{{ 'invite.usernameLabel' | t }}
            <input name="username" required maxlength="64" [value]="username()" (input)="username.set(val($event))">
          </label>
          <button type="submit" [disabled]="busy() || !username().trim()">{{ 'admin.createInvite' | t }}</button>
        </form>

        @if (link(); as l) {
          <div class="card" role="status">
            <p><strong>{{ 'invite.linkFor' | t: { username: l.username } }}</strong> {{ 'invite.validUntil' | t: { date: l.expiresAt } }}</p>
            <p><code class="url">{{ l.url }}</code></p>
            <p>{{ 'invite.saveHint' | t }}</p>
          </div>
        }
      }
      @if (message()) {
        <p role="alert">{{ message() }}</p>
      }
    </section>
  `,
  styles: [`
    .page { max-width: 40rem; margin: 1.5rem auto; padding: 0 1rem; }
    .card { border: 1px solid #ddd; border-radius: 10px; padding: 1rem; display: grid; gap: 0.6rem; margin-bottom: 1rem; }
    input { font: inherit; padding: 0.4rem; width: 100%; box-sizing: border-box; }
    button { font: inherit; padding: 0.4rem 0.8rem; border-radius: 6px; border: 0; background: #1f4fbf; color: #fff; cursor: pointer; justify-self: start; }
    button:disabled { opacity: 0.5; cursor: default; }
    .url { word-break: break-all; font-family: monospace; }
  `],
})
export class AdminInvitePage implements OnInit {
  private readonly api = inject(HubApi);
  readonly viewer = inject(ViewerService);
  readonly username = signal('');
  readonly busy = signal(false);
  readonly message = signal('');
  readonly link = signal<{ username: string; url: string; expiresAt: string } | null>(null);

  async ngOnInit(): Promise<void> {
    await this.viewer.load();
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
      const data = await this.api.request<{ createHubInvite: { registrationUrl: string; expiresAt: string } }>(
        CREATE_HUB_INVITE,
        { username: name },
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
