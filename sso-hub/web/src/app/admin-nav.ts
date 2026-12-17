import { Component } from '@angular/core';
import { RouterLink, RouterLinkActive } from '@angular/router';
import { TranslatePipe } from './i18n';

/** The section tabs shown on every admin page: one place to move between Sites, Invite, Backup, Restore and Keys. */
@Component({
  selector: 'app-admin-nav',
  imports: [RouterLink, RouterLinkActive, TranslatePipe],
  template: `
    <nav class="tabs" [attr.aria-label]="'admin.sections' | t">
      <a routerLink="/admin" routerLinkActive="current" [routerLinkActiveOptions]="{ exact: true }" ariaCurrentWhenActive="page">{{ 'admin.tabSites' | t }}</a>
      <a routerLink="/admin/invite" routerLinkActive="current" ariaCurrentWhenActive="page">{{ 'admin.tabInvite' | t }}</a>
      <a routerLink="/admin/backup" routerLinkActive="current" ariaCurrentWhenActive="page">{{ 'admin.backup' | t }}</a>
      <a routerLink="/admin/restore" routerLinkActive="current" ariaCurrentWhenActive="page">{{ 'admin.restore' | t }}</a>
      <a routerLink="/admin/keys" routerLinkActive="current" ariaCurrentWhenActive="page">{{ 'admin.keys' | t }}</a>
      <a routerLink="/admin/defaults" routerLinkActive="current" [routerLinkActiveOptions]="{ exact: true }" ariaCurrentWhenActive="page">{{ 'admin.tabDefaults' | t }}</a>
      <a routerLink="/admin/defaults/web" routerLinkActive="current" [routerLinkActiveOptions]="{ exact: true }" ariaCurrentWhenActive="page">{{ 'admin.tabWebDefaults' | t }}</a>
      <a routerLink="/admin/logs" routerLinkActive="current" ariaCurrentWhenActive="page">{{ 'admin.tabLogs' | t }}</a>
    </nav>
  `,
  styles: [`
    .tabs { display: flex; flex-wrap: wrap; gap: 0.25rem 0.5rem; border-bottom: 1px solid var(--line); margin: 0.5rem 0 1.25rem; }
    .tabs a { display: inline-flex; align-items: center; min-height: 44px; padding: 0 0.75rem; color: var(--mute); text-decoration: none; border-bottom: 3px solid transparent; margin-bottom: -1px; }
    .tabs a:hover { color: var(--ink); }
    .tabs a.current { color: var(--ink); font-weight: 600; border-bottom-color: var(--accent); }
    @media (max-width: 767px) { .tabs { flex-wrap: nowrap; overflow-x: auto; } .tabs a { flex: none; } }
  `],
})
export class AdminNav {}
