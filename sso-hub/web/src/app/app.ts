import { Component, OnInit, inject, signal } from '@angular/core';
import { RouterLink, RouterOutlet } from '@angular/router';
import { ViewerService } from './viewer';
import { LOCALES, Locale, TranslatePipe, locale, setLocale } from './i18n';
import versionFile from '../version.json';

/** The release version, from version.json. Bump the last number in every PR; the footer shows it so a deploy can be checked. */
export const APP_VERSION: string = versionFile.version;

/** Every page: a menu with Admin (for admins) and Sign out. */
@Component({
  selector: 'app-root',
  imports: [RouterOutlet, RouterLink, TranslatePipe],
  template: `
    <header class="top">
      <a routerLink="/login" class="brand"><img class="logo-light" src="accident-factory-logo.png" height="48" [alt]="'app.logoAlt' | t"><img class="logo-dark" src="accident-factory-logo-dark.png" height="48" [alt]="'app.logoAlt' | t"></a>
      <div class="menu">
        <button type="button" class="burger" [attr.aria-label]="'menu.open' | t" [attr.aria-expanded]="open()" (click)="open.set(!open())">☰</button>
        @if (open()) {
          <nav class="dropdown">
            @if (viewer.viewer(); as v) {
              <p class="who">{{ 'menu.signedInAs' | t }} <strong>{{ v.username }}</strong></p>
              <a routerLink="/my-data" (click)="open.set(false)">{{ 'menu.myData' | t }}</a>
              <a routerLink="/backup" (click)="open.set(false)">{{ 'menu.tagBackup' | t }}</a>
              @if (v.isAdmin) {
                <a routerLink="/admin" (click)="open.set(false)">{{ 'menu.admin' | t }}</a>
              }
              <button type="button" class="link" (click)="signOut()">{{ 'menu.signOut' | t }}</button>
            } @else {
              <a routerLink="/login" (click)="open.set(false)">{{ 'menu.signIn' | t }}</a>
            }
            <label class="lang">{{ 'menu.language' | t }}
              <select [value]="locale()" (change)="chooseLocale($event)">
                @for (code of locales; track code) {
                  <option [value]="code" [selected]="code === locale()">{{ 'language.' + code | t }}</option>
                }
              </select>
            </label>
          </nav>
        }
      </div>
    </header>
    <main><router-outlet /></main>
    <footer class="foot" [attr.data-version]="version">{{ 'app.version' | t: { version } }}</footer>
  `,
  styles: [`
    /* Menu colours follow the system setting. */
    :host { --menu-bg: #fff; --menu-line: #ddd; --menu-link: #1f4fbf; --menu-mute: #444; color-scheme: light dark; }
    @media (prefers-color-scheme: dark) {
      :host { --menu-bg: #1f232b; --menu-line: #3a4150; --menu-link: #9bb8ff; --menu-mute: #b4bccb; }
    }
    .top { display: flex; justify-content: space-between; align-items: center; padding: 0.6rem 1rem; border-bottom: 1px solid var(--menu-line); }
    .brand { font-weight: 600; color: inherit; text-decoration: none; display: inline-flex; align-items: center; }
    .brand img { height: 48px; width: auto; display: block; }
    /* The dark logo has light ink for dark backgrounds, and the light logo dark ink for light ones. */
    .brand .logo-dark { display: none; }
    @media (prefers-color-scheme: dark) {
      .brand .logo-light { display: none; }
      .brand .logo-dark { display: block; }
    }
    .menu { position: relative; }
    .burger { font-size: 1.4rem; background: none; border: 0; cursor: pointer; min-width: 44px; min-height: 44px; padding: 0 0.6rem; color: var(--ink); display: inline-flex; align-items: center; justify-content: center; }
    .dropdown { position: absolute; right: 0; top: 2.4rem; min-width: 12rem; background: var(--menu-bg); border: 1px solid var(--menu-line); border-radius: 8px; padding: 0.6rem; display: flex; flex-direction: column; gap: 0.5rem; box-shadow: 0 4px 12px rgba(0,0,0,0.08); }
    .dropdown a, .dropdown button.link { color: var(--menu-link); text-align: left; background: none; border: 0; padding: 0.3rem 0; font: inherit; cursor: pointer; text-decoration: none; }
    .who { margin: 0; font-size: 0.9rem; color: var(--menu-mute); }
    .lang { display: flex; flex-direction: column; font-size: 0.9rem; color: var(--menu-mute); }
    .foot { margin-top: 2rem; padding: 0.5rem 1rem; font-size: 0.8rem; color: var(--menu-mute); text-align: right; }
  `],
})
export class App implements OnInit {
  readonly viewer = inject(ViewerService);
  readonly open = signal(false);
  readonly locale = locale;
  readonly locales = LOCALES;
  readonly version = APP_VERSION;

  async ngOnInit(): Promise<void> {
    await this.viewer.load();
  }

  chooseLocale(event: Event): void {
    setLocale((event.target as HTMLSelectElement).value as Locale);
  }

  signOut(): Promise<void> {
    return this.viewer.signOut();
  }
}
