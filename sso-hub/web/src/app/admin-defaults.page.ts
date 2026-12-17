import { Component, OnInit, inject, signal } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { messageFor } from './errors';
import { HubApi } from './hub-api';
import { ADMIN_DEFAULT_FOLDERS, ADMIN_WEB_DEFAULT_FOLDERS, SAVE_DEFAULT_FOLDERS, SAVE_WEB_DEFAULT_FOLDERS } from './queries';
import { CONTAINS, Contains, parseContains } from './folder-types';
import { ViewerService } from './viewer';
import { AdminNav } from './admin-nav';
import { TranslatePipe, t } from './i18n';

interface Row { name: string; contains: Contains }

/**
 * /admin/defaults: the folders every new account is offered in its vault. Each invite can still leave any of them out.
 * /admin/defaults/web (route data scope: web) edits the folders a website's new accounts get instead.
 */
@Component({
  selector: 'app-admin-defaults',
  imports: [RouterLink, TranslatePipe, AdminNav],
  template: `
    <section class="page">
      <h1>{{ (web ? 'defaults.webTitle' : 'defaults.title') | t }}</h1>
      @if (!viewer.viewer()?.isAdmin) {
        <p role="alert">{{ 'keys.adminsOnly' | t }} <a routerLink="/login">{{ 'menu.signIn' | t }}</a></p>
      } @else {
        <app-admin-nav />
        <form class="card" (submit)="save($event)">
          <p class="hint">{{ (web ? 'defaults.webIntro' : 'defaults.intro') | t }}</p>
          @if (rows().length === 0) {
            <p class="hint">{{ 'defaults.empty' | t }}</p>
          }
          <ol class="rows">
            @for (r of rows(); track $index; let i = $index) {
              <li class="row-card">
                <label>{{ 'defaults.name' | t }}
                  <input name="defaultName" required maxlength="60" [value]="r.name" (input)="setName(i, val($event))">
                </label>
                <label>{{ 'mydata.folderContents' | t }}
                  <select name="defaultContains" (change)="setContains(i, val($event))">
                    @for (c of options; track c) { <option [value]="c" [selected]="c === r.contains">{{ containsLabel(c) }}</option> }
                  </select>
                </label>
                <p class="row-actions">
                  <button type="button" class="secondary" [disabled]="i === 0 || busy()" [attr.aria-label]="('defaults.moveUpNamed' | t: { name: nameOf(r) })" (click)="move(i, -1)">{{ 'defaults.moveUp' | t }}</button>
                  <button type="button" class="secondary" [disabled]="i === rows().length - 1 || busy()" [attr.aria-label]="('defaults.moveDownNamed' | t: { name: nameOf(r) })" (click)="move(i, 1)">{{ 'defaults.moveDown' | t }}</button>
                  <button type="button" class="danger" [disabled]="busy()" [attr.aria-label]="('defaults.removeNamed' | t: { name: nameOf(r) })" (click)="remove(i)">{{ 'defaults.remove' | t }}</button>
                </p>
              </li>
            }
          </ol>
          <p class="row">
            <button type="button" class="secondary" [disabled]="busy()" (click)="add()">{{ 'defaults.add' | t }}</button>
            <button type="submit" [disabled]="busy()">{{ 'defaults.save' | t }}</button>
          </p>
          @if (status()) { <p role="status">{{ status() }}</p> }
        </form>
      }
      @if (message()) {
        <p role="alert">{{ message() }}</p>
      }
    </section>
  `,
  styles: [`
    .page { max-width: 48rem; margin: 1.5rem auto; padding: 0 1rem; }
    h1 { font-size: 1.6rem; margin: 0 0 0.25rem; }
    .card { border: 1px solid var(--line); border-radius: 10px; padding: 1rem; display: grid; gap: 0.75rem; margin-bottom: 1rem; }
    input, select { font: inherit; padding: 0.4rem; width: 100%; box-sizing: border-box; }
    button { font: inherit; padding: 0.4rem 0.8rem; border-radius: 6px; border: 0; background: var(--accent); color: #fff; cursor: pointer; }
    button:disabled { opacity: 0.5; cursor: default; }
    .secondary { background: transparent; color: var(--link); border: 1px solid var(--link); }
    .danger { background: transparent; color: #b3261e; border: 1px solid #b3261e; }
    .hint { color: var(--mute); font-size: 0.9rem; margin: 0; }
    .rows { list-style: none; margin: 0; padding: 0; display: grid; gap: 0.6rem; }
    .row-card { border: 1px solid var(--line); border-radius: 8px; padding: 0.6rem; display: grid; gap: 0.5rem; }
    .row-actions { display: flex; flex-wrap: wrap; gap: 0.4rem; margin: 0; }
    .row { display: flex; flex-wrap: wrap; gap: 0.5rem; margin: 0; }
  `],
})
export class AdminDefaultsPage implements OnInit {
  private readonly api = inject(HubApi);
  readonly viewer = inject(ViewerService);
  readonly rows = signal<Row[]>([]);
  readonly busy = signal(false);
  readonly message = signal('');
  readonly status = signal('');
  readonly options = CONTAINS;
  private readonly route = inject(ActivatedRoute);
  readonly web = this.route.snapshot.data['scope'] === 'web';

  async ngOnInit(): Promise<void> {
    await this.viewer.load();
    if (this.viewer.viewer()?.isAdmin) await this.load();
  }

  private async load(): Promise<void> {
    try {
      const data = await this.api.request<Record<string, { name: string; contains: string }[]>>(this.web ? ADMIN_WEB_DEFAULT_FOLDERS : ADMIN_DEFAULT_FOLDERS);
      this.rows.set(this.fromServer(data[this.web ? 'adminWebDefaultFolders' : 'adminDefaultFolders']));
    } catch (error) {
      this.message.set(messageFor(error));
    }
  }

  private fromServer(list: { name: string; contains: string }[]): Row[] {
    return list.map((r) => ({ name: r.name, contains: parseContains(r.contains) }));
  }

  nameOf(r: Row): string {
    return r.name.trim() || t('defaults.unnamed');
  }

  containsLabel(c: Contains): string {
    return t('mydata.contains.' + c);
  }

  add(): void {
    this.status.set('');
    this.rows.update((list) => [...list, { name: '', contains: 'any' }]);
  }

  remove(i: number): void {
    this.status.set('');
    this.rows.update((list) => list.filter((_, j) => j !== i));
  }

  move(i: number, delta: number): void {
    this.status.set('');
    this.rows.update((list) => {
      const j = i + delta;
      if (j < 0 || j >= list.length) return list;
      const next = [...list];
      [next[i], next[j]] = [next[j], next[i]];
      return next;
    });
  }

  setName(i: number, value: string): void {
    this.rows.update((list) => list.map((r, j) => (j === i ? { ...r, name: value } : r)));
  }

  setContains(i: number, value: string): void {
    this.rows.update((list) => list.map((r, j) => (j === i ? { ...r, contains: parseContains(value) } : r)));
  }

  /** Saves the whole list. The hub checks it again; a refusal is shown and nothing is changed. */
  async save(event: Event): Promise<void> {
    event.preventDefault();
    this.busy.set(true);
    this.message.set('');
    this.status.set('');
    try {
      const folders = this.rows().map((r) => ({ name: r.name.trim(), contains: r.contains }));
      const data = await this.api.request<Record<string, { name: string; contains: string }[]>>(this.web ? SAVE_WEB_DEFAULT_FOLDERS : SAVE_DEFAULT_FOLDERS, { folders });
      this.rows.set(this.fromServer(data[this.web ? 'saveWebDefaultFolders' : 'saveDefaultFolders']));
      this.status.set(t('defaults.saved'));
    } catch (error) {
      this.message.set(messageFor(error));
    } finally {
      this.busy.set(false);
    }
  }

  val(event: Event): string {
    return (event.target as HTMLInputElement | HTMLSelectElement).value;
  }
}
