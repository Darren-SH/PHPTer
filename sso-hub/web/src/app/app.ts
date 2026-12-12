import { Component, OnInit, inject, signal } from '@angular/core';
import { RouterLink, RouterOutlet } from '@angular/router';
import { ViewerService } from './viewer';

/** Every page: a menu with Admin (for admins) and Sign out. */
@Component({
  selector: 'app-root',
  imports: [RouterOutlet, RouterLink],
  template: `
    <header class="top">
      <a routerLink="/login" class="brand">SSO</a>
      <div class="menu">
        <button type="button" class="burger" aria-label="Menu" [attr.aria-expanded]="open()" (click)="open.set(!open())">☰</button>
        @if (open()) {
          <nav class="dropdown">
            @if (viewer.viewer(); as v) {
              <p class="who">Signed in as <strong>{{ v.username }}</strong></p>
              <a routerLink="/vault" (click)="open.set(false)">Passwords</a>
              <a routerLink="/backup" (click)="open.set(false)">Tag backup</a>
              @if (v.isAdmin) {
                <a routerLink="/admin" (click)="open.set(false)">Admin</a>
              }
              <button type="button" class="link" (click)="signOut()">Sign out</button>
            } @else {
              <a routerLink="/login" (click)="open.set(false)">Sign in</a>
            }
          </nav>
        }
      </div>
    </header>
    <main><router-outlet /></main>
  `,
  styles: [`
    .top { display: flex; justify-content: space-between; align-items: center; padding: 0.6rem 1rem; border-bottom: 1px solid #ddd; }
    .brand { font-weight: 600; color: inherit; text-decoration: none; }
    .menu { position: relative; }
    .burger { font-size: 1.4rem; background: none; border: 0; cursor: pointer; padding: 0.2rem 0.6rem; }
    .dropdown { position: absolute; right: 0; top: 2.4rem; min-width: 12rem; background: #fff; border: 1px solid #ddd; border-radius: 8px; padding: 0.6rem; display: flex; flex-direction: column; gap: 0.5rem; box-shadow: 0 4px 12px rgba(0,0,0,0.08); }
    .dropdown a, .dropdown button.link { color: #1f4fbf; text-align: left; background: none; border: 0; padding: 0.3rem 0; font: inherit; cursor: pointer; text-decoration: none; }
    .who { margin: 0; font-size: 0.9rem; color: #444; }
  `],
})
export class App implements OnInit {
  readonly viewer = inject(ViewerService);
  readonly open = signal(false);

  async ngOnInit(): Promise<void> {
    await this.viewer.load();
  }

  signOut(): Promise<void> {
    return this.viewer.signOut();
  }
}
