import { Component, ElementRef, EventEmitter, Input, OnInit, Output, ViewChild, inject, signal } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { AdminNav } from './admin-nav';
import { HubApi } from './hub-api';
import { messageFor } from './errors';
import { TranslatePipe, t } from './i18n';
import { CLEAR_LOG_ENTRIES, LOG_APPS, LOG_ENTRIES } from './queries';
import { ViewerService } from './viewer';

export interface LogApp {
  name: string;
  errorsLast24h: number;
  errorsTotal: number;
  latestAt: number;
}

export interface LogEntry {
  id: string;
  time: number;
  firstTime: number;
  count: number;
  level: string;
  app: string;
  requestId: string | null;
  op: string | null;
  exc: string | null;
  msg: string;
  location: string | null;
}

/** When the clear dialog is open: what it will clear and the time limit it uses. */
interface ClearRequest {
  app: string | null;
  count: number;
  until: number;
}

const PAGE = 50;

function when(ms: number): string {
  return new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
}

/** Styles for the log pages and their dialog. Buttons are at least 44 px tall; the dialog has a solid background. */
const LOG_STYLES = `
  .card { max-width: 72rem; margin: 1.5rem auto; padding: 0 1rem; box-sizing: border-box; }
  h1 { font-size: 1.6rem; margin: 0 0 0.25rem; }
  h2 { font-size: 1.15rem; margin: 1.5rem 0 0.4rem; }
  .row { display: flex; gap: 0.5rem; align-items: center; flex-wrap: wrap; margin: 0.5rem 0; }
  button, .link-button { font: inherit; min-height: 44px; min-width: 44px; padding: 0 1rem; border-radius: 8px; border: 0; background: var(--accent); color: #fff; cursor: pointer; }
  button:disabled { opacity: 0.5; cursor: default; }
  button.secondary { background: var(--surface); color: var(--ink); border: 1px solid var(--line); }
  button.danger { background: #b3261e; color: #fff; }
  .visually-hidden { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }
  .num { text-align: end; font-variant-numeric: tabular-nums; }
  .back { display: inline-flex; align-items: center; min-height: 44px; }
  .apps-list dd.num-value { justify-self: end; }
  .apps-list { list-style: none; padding: 0; margin: 0; }
  .apps-list li { border: 1px solid var(--line); border-radius: 8px; padding: 12px; margin-bottom: 8px; }
  .apps-list dl, .entries-list dl { display: grid; grid-template-columns: auto 1fr; gap: 4px 12px; margin: 8px 0 0; }
  .apps-list dt, .entries-list dt { color: var(--mute); }
  .apps-list dd, .entries-list dd { margin: 0; overflow-wrap: anywhere; }
  .app-link { display: inline-flex; align-items: center; min-height: 44px; font-weight: 600; }
  .apps-list .num-value { text-align: right; }
  .wide-scroll { overflow-x: auto; }
  table.wide td.nowrap, table.wide th.nowrap { white-space: nowrap; }
  .more { width: 100%; }
  @media (min-width: 768px) { .more { width: auto; } }
  .entries-list { padding: 0; margin: 0; }
  .entries-list li { border: 1px solid var(--line); border-radius: 8px; padding: 12px; margin-bottom: 8px; list-style: none; }
  .when { margin: 0; font-weight: 600; }
  .mono { font-family: ui-monospace, monospace; }
  table.wide { width: 100%; border-collapse: collapse; }
  table.wide th, table.wide td { text-align: start; padding: 12px 8px; border-bottom: 1px solid var(--line); overflow-wrap: anywhere; vertical-align: top; }
  table.wide th.num, table.wide td.num { text-align: end; }
  table.wide a { display: inline-flex; align-items: center; min-height: 44px; }
  .wide-only { display: none; }
  .status:empty { display: none; }
  .message { color: #a3261a; }
  @media (max-width: 767px) { .row { flex-direction: column; align-items: stretch; } .row button { width: 100%; } }
  @media (min-width: 768px) {
    .phone-only { display: none; }
    .wide-only { display: table; }
    .entries-wide { display: block; }
  }
  .dialog-backdrop { position: fixed; inset: 0; background: rgba(0, 0, 0, 0.5); display: flex; align-items: flex-end; justify-content: center; z-index: 10; }
  .dialog { background: #ffffff; color: #1d2330; width: 100%; max-height: 94vh; overflow: auto; padding: 16px; border-radius: 12px 12px 0 0; box-sizing: border-box; border: 1px solid #d6d9e0; }
  .dialog h2 { margin: 0; }
  .dialog .row { flex-direction: column; align-items: stretch; }
  .dialog .row button { width: 100%; }
  @media (min-width: 768px) {
    .dialog-backdrop { align-items: center; }
    .dialog { width: 32rem; border-radius: 12px; }
    .dialog .row { flex-direction: row; justify-content: flex-end; align-items: center; }
    .dialog .row button { width: auto; }
  }
  @media (prefers-color-scheme: dark) { .dialog { background: #1f232b; color: #e7eaf0; border-color: #3a4150; } .message { color: #ff9b8e; } }
`;

/**
 * The clear dialog. Two buttons: Cancel first (focused on open), then the confirm action. Tab stays inside it,
 * Escape cancels unless a clear is running, and focus goes back to the button that opened it.
 */
@Component({
  selector: 'app-log-clear-dialog',
  imports: [TranslatePipe],
  template: `
    <div class="dialog-backdrop">
      <div #dialog class="dialog" role="alertdialog" aria-modal="true" aria-labelledby="clear-title" aria-describedby="clear-body"
           (keydown)="onKey($event)">
        <h2 id="clear-title">{{ title }}</h2>
        <p id="clear-body">{{ body }}</p>
        @if (failed) {
          <p class="message" role="alert">{{ 'logs.clearFailed' | t }}</p>
        }
        <div class="row">
          <button #cancel type="button" class="secondary" [disabled]="busy" (click)="cancelled.emit()">{{ 'common.cancel' | t }}</button>
          <button #confirm type="button" class="danger" [disabled]="busy" (click)="confirmed.emit()">
            {{ (busy ? 'logs.clearing' : confirmLabel) | t }}
          </button>
        </div>
      </div>
    </div>
  `,
  styles: [LOG_STYLES],
})
export class LogClearDialog {
  @Input() title = '';
  @Input() body = '';
  @Input() confirmLabel = '';
  @Input() busy = false;
  @Input() failed = false;
  @Output() confirmed = new EventEmitter<void>();
  @Output() cancelled = new EventEmitter<void>();
  @ViewChild('cancel') private cancel?: ElementRef<HTMLButtonElement>;
  @ViewChild('confirm') private confirm?: ElementRef<HTMLButtonElement>;

  focusCancel(): void {
    this.cancel?.nativeElement.focus();
  }

  onKey(event: KeyboardEvent): void {
    if (event.key === 'Escape' && !this.busy) {
      event.preventDefault();
      this.cancelled.emit();
      return;
    }
    if (event.key !== 'Tab') return;
    const first = this.cancel?.nativeElement;
    const last = this.confirm?.nativeElement;
    if (!first || !last) return;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }
}

/** /admin/logs: one row per app that has stored errors. Clear all is here; each app page has its own clear. */
@Component({
  selector: 'app-admin-logs',
  imports: [TranslatePipe, AdminNav, RouterLink, LogClearDialog],
  template: `
    <section class="card">
      <h1>{{ 'logs.title' | t }}</h1>
      @if (viewer.viewer()?.isAdmin) {
        <app-admin-nav />
      }
      @if (!viewer.viewer()?.isAdmin) {
        <p>{{ 'logs.adminsOnly' | t }}</p>
      } @else {
        <p>{{ 'logs.intro' | t }}</p>
        <div class="row">
          <button type="button" class="secondary" [disabled]="busy()" (click)="load()">{{ 'logs.refresh' | t }}</button>
          <button #clearAll type="button" class="danger" [disabled]="busy() || apps().length === 0" (click)="askClearAll()">{{ 'logs.clearAll' | t }}</button>
        </div>
        <p role="status" class="status">{{ status() }}</p>

        <h2>{{ 'logs.appsTitle' | t }}</h2>
        @if (apps().length === 0 && loaded()) {
          <p>{{ 'logs.appsEmpty' | t }}</p>
        } @else {
          <ul class="apps-list phone-only">
            @for (app of apps(); track app.name) {
              <li>
                <a [routerLink]="['/admin/logs', app.name]" class="app-link">{{ app.name }}</a>
                <dl>
                  <dt>{{ 'logs.last24h' | t }}</dt><dd class="num-value">{{ app.errorsLast24h }}</dd>
                  <dt>{{ 'logs.total' | t }}</dt><dd class="num-value">{{ app.errorsTotal }}</dd>
                  <dt>{{ 'logs.latest' | t }}</dt><dd>{{ when(app.latestAt) }}</dd>
                </dl>
              </li>
            }
          </ul>
          <table class="wide wide-only">
            <caption class="visually-hidden">{{ 'logs.appsTitle' | t }}</caption>
            <thead>
              <tr><th scope="col">{{ 'logs.app' | t }}</th><th scope="col" class="num">{{ 'logs.last24h' | t }}</th><th scope="col" class="num">{{ 'logs.total' | t }}</th><th scope="col">{{ 'logs.latest' | t }}</th></tr>
            </thead>
            <tbody>
              @for (app of apps(); track app.name) {
                <tr>
                  <th scope="row"><a [routerLink]="['/admin/logs', app.name]">{{ app.name }}</a></th>
                  <td class="num">{{ app.errorsLast24h }}</td>
                  <td class="num">{{ app.errorsTotal }}</td>
                  <td>{{ when(app.latestAt) }}</td>
                </tr>
              }
            </tbody>
          </table>
        }
      }
      @if (clearing(); as req) {
        <app-log-clear-dialog
          [title]="req.app ? ('logs.clearAppTitle' | t: { app: req.app }) : ('logs.clearAllTitle' | t)"
          [body]="'logs.clearBody' | t: { count: req.count, time: when(req.until) }"
          [confirmLabel]="req.app ? ('logs.clearAppConfirm' | t: { app: req.app }) : ('logs.clearAllConfirm' | t)"
          [busy]="busy()"
          [failed]="clearFailed()"
          (confirmed)="confirmClear()"
          (cancelled)="closeClear()" />
      }
    </section>
  `,
  styles: [LOG_STYLES],
})
export class AdminLogsPage implements OnInit {
  readonly viewer = inject(ViewerService);
  private readonly api = inject(HubApi);
  @ViewChild(LogClearDialog) private dialog?: LogClearDialog;

  readonly apps = signal<LogApp[]>([]);
  readonly loaded = signal(false);
  readonly busy = signal(false);
  readonly status = signal('');
  readonly clearing = signal<ClearRequest | null>(null);
  readonly clearFailed = signal(false);
  private opener: HTMLElement | null = null;

  readonly when = when;

  async ngOnInit(): Promise<void> {
    await this.viewer.load();
    if (this.viewer.viewer()?.isAdmin) await this.load();
  }

  async load(): Promise<void> {
    this.busy.set(true);
    try {
      const data = await this.api.request<{ logApps: LogApp[] }>(LOG_APPS);
      this.apps.set(data.logApps);
      this.loaded.set(true);
    } catch (error) {
      this.status.set(messageFor(error));
    } finally {
      this.busy.set(false);
    }
  }

  askClearAll(): void {
    const apps = this.apps();
    if (apps.length === 0) return;
    this.opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const count = apps.reduce((sum, app) => sum + app.errorsTotal, 0);
    const until = Math.max(...apps.map((app) => app.latestAt));
    this.clearFailed.set(false);
    this.clearing.set({ app: null, count, until });
    setTimeout(() => this.dialog?.focusCancel());
  }

  async confirmClear(): Promise<void> {
    const req = this.clearing();
    if (!req) return;
    this.busy.set(true);
    this.clearFailed.set(false);
    try {
      await this.api.request(CLEAR_LOG_ENTRIES, { until: req.until });
      this.clearing.set(null);
      this.status.set(t('logs.clearedAll'));
      await this.load();
      this.focusStatus();
    } catch {
      this.clearFailed.set(true);
    } finally {
      this.busy.set(false);
    }
  }

  closeClear(): void {
    if (this.busy()) return;
    this.clearing.set(null);
    this.opener?.focus();
  }

  private focusStatus(): void {
    setTimeout(() => document.querySelector<HTMLElement>('p[role="status"]')?.focus());
  }
}

/** /admin/logs/:app: the stored errors for one app, newest first, with Load older and a clear for this app. */
@Component({
  selector: 'app-admin-logs-app',
  imports: [TranslatePipe, AdminNav, RouterLink, LogClearDialog],
  template: `
    <section class="card">
      <p><a class="back" routerLink="/admin/logs">{{ 'logs.back' | t }}</a></p>
      <h1>{{ 'logs.appTitle' | t: { app: app() } }}</h1>
      @if (viewer.viewer()?.isAdmin) {
        <app-admin-nav />
      }
      @if (!viewer.viewer()?.isAdmin) {
        <p>{{ 'logs.adminsOnly' | t }}</p>
      } @else {
        <div class="row">
          <button type="button" class="secondary" [disabled]="busy()" (click)="loadFirst()">{{ 'logs.refresh' | t }}</button>
          <button type="button" class="danger" [disabled]="busy() || entries().length === 0" (click)="askClearApp()">{{ 'logs.clearApp' | t }}</button>
        </div>
        <p role="status" class="status">{{ status() }}</p>

        @if (entries().length === 0 && loaded()) {
          <p>{{ 'logs.noEntries' | t }}</p>
        }
        <ol class="entries-list phone-only">
          @for (e of entries(); track e.id) {
            <li>
              <p class="when"><time [attr.datetime]="iso(e.time)">{{ when(e.time) }}</time></p>
              <dl>
                <dt>{{ 'logs.colCount' | t }}</dt><dd class="num-value">{{ e.count }}</dd>
                <dt>{{ 'logs.colOp' | t }}</dt><dd>{{ e.op ?? '' }}</dd>
                <dt>{{ 'logs.colException' | t }}</dt><dd>{{ e.exc ?? '' }}</dd>
                <dt>{{ 'logs.colMessage' | t }}</dt><dd>{{ e.msg }}</dd>
                <dt>{{ 'logs.colLocation' | t }}</dt><dd>{{ e.location ?? '' }}</dd>
                <dt>{{ 'logs.colRequest' | t }}</dt><dd class="mono">{{ e.requestId ?? '' }}</dd>
              </dl>
            </li>
          }
        </ol>
        <div class="wide-scroll wide-only">
          <table class="wide">
            <caption class="visually-hidden">{{ 'logs.appTitle' | t: { app: app() } }}</caption>
            <thead>
              <tr><th scope="col" class="nowrap">{{ 'logs.colTime' | t }}</th><th scope="col" class="num">{{ 'logs.colCount' | t }}</th><th scope="col" class="nowrap">{{ 'logs.colOp' | t }}</th><th scope="col" class="nowrap">{{ 'logs.colException' | t }}</th><th scope="col">{{ 'logs.colMessage' | t }}</th><th scope="col" class="nowrap">{{ 'logs.colLocation' | t }}</th><th scope="col" class="nowrap">{{ 'logs.colRequest' | t }}</th></tr>
            </thead>
            <tbody>
              @for (e of entries(); track e.id) {
                <tr>
                  <td class="nowrap"><time [attr.datetime]="iso(e.time)">{{ when(e.time) }}</time></td>
                  <td class="num">{{ e.count }}</td>
                  <td class="nowrap">{{ e.op ?? '' }}</td>
                  <td class="nowrap">{{ e.exc ?? '' }}</td>
                  <td>{{ e.msg }}</td>
                  <td class="nowrap">{{ e.location ?? '' }}</td>
                  <td class="nowrap mono">{{ e.requestId ?? '' }}</td>
                </tr>
              }
            </tbody>
          </table>
        </div>
        @if (hasMore()) {
          <div class="row">
            <button type="button" class="secondary more" [disabled]="busy()" (click)="loadOlder()">{{ 'logs.loadOlder' | t }}</button>
          </div>
        }
      }
      @if (clearing(); as req) {
        <app-log-clear-dialog
          [title]="'logs.clearAppTitle' | t: { app: app() }"
          [body]="'logs.clearBody' | t: { count: req.count, time: when(req.until) }"
          [confirmLabel]="'logs.clearAppConfirm' | t: { app: app() }"
          [busy]="busy()"
          [failed]="clearFailed()"
          (confirmed)="confirmClear()"
          (cancelled)="closeClear()" />
      }
    </section>
  `,
  styles: [LOG_STYLES],
})
export class AdminLogsAppPage implements OnInit {
  readonly viewer = inject(ViewerService);
  private readonly api = inject(HubApi);
  private readonly route = inject(ActivatedRoute);
  @ViewChild(LogClearDialog) private dialog?: LogClearDialog;

  readonly app = signal('');
  readonly entries = signal<LogEntry[]>([]);
  readonly hasMore = signal(false);
  readonly loaded = signal(false);
  readonly busy = signal(false);
  readonly status = signal('');
  readonly clearing = signal<ClearRequest | null>(null);
  readonly clearFailed = signal(false);
  private opener: HTMLElement | null = null;

  readonly when = when;
  iso(ms: number): string {
    return new Date(ms).toISOString();
  }

  async ngOnInit(): Promise<void> {
    this.app.set(this.route.snapshot.paramMap.get('app') ?? '');
    await this.viewer.load();
    if (this.viewer.viewer()?.isAdmin) await this.loadFirst();
  }

  async loadFirst(): Promise<void> {
    await this.fetch(null);
  }

  async loadOlder(): Promise<void> {
    const last = this.entries().at(-1);
    if (last) await this.fetch(last);
  }

  private async fetch(cursor: LogEntry | null): Promise<void> {
    this.busy.set(true);
    try {
      const variables: Record<string, unknown> = { app: this.app(), limit: PAGE };
      if (cursor) {
        variables['before'] = cursor.time;
        variables['beforeId'] = cursor.id;
      }
      const data = await this.api.request<{ logEntries: LogEntry[] }>(LOG_ENTRIES, variables);
      this.entries.set(cursor ? [...this.entries(), ...data.logEntries] : data.logEntries);
      this.hasMore.set(data.logEntries.length === PAGE);
      this.loaded.set(true);
    } catch (error) {
      this.status.set(messageFor(error));
    } finally {
      this.busy.set(false);
    }
  }

  async askClearApp(): Promise<void> {
    const rows = this.entries();
    if (rows.length === 0) return;
    this.opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // Every stored error for this app up to the newest one shown is cleared. Errors newer than that are kept.
    const until = rows[0].time;
    const data = await this.api.request<{ logApps: LogApp[] }>(LOG_APPS);
    const total = data.logApps.find((a) => a.name === this.app())?.errorsTotal ?? rows.length;
    this.clearFailed.set(false);
    this.clearing.set({ app: this.app(), count: total, until });
    setTimeout(() => this.dialog?.focusCancel());
  }

  async confirmClear(): Promise<void> {
    const req = this.clearing();
    if (!req) return;
    this.busy.set(true);
    this.clearFailed.set(false);
    try {
      const data = await this.api.request<{ clearLogEntries: number }>(CLEAR_LOG_ENTRIES, { app: req.app, until: req.until });
      this.clearing.set(null);
      this.status.set(t('logs.cleared', { count: data.clearLogEntries }));
      await this.fetch(null);
      setTimeout(() => document.querySelector<HTMLElement>('p[role="status"]')?.focus());
    } catch {
      this.clearFailed.set(true);
    } finally {
      this.busy.set(false);
    }
  }

  closeClear(): void {
    if (this.busy()) return;
    this.clearing.set(null);
    this.opener?.focus();
  }
}
