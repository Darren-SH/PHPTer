import { Component, OnDestroy, OnInit, computed, inject, signal } from '@angular/core';
import { HubApi } from './hub-api';
import { messageFor } from './errors';
import { NfcCancelled, nfcSupported, readTagUrl } from './nfc';
import { DELETE_MY_DATA_ITEM, MOVE_MY_DATA_ITEM, MY_DATA_BODY, MY_DATA_LIST, SAVE_MY_DATA_ITEM, VAULT_CHECK } from './queries';
import { proofFromTagUrl } from './tag-proof';
import { ProxyQr, requestKeyByPhone } from './proxy-tap';
import { keyFromRaw } from './tag-keys';
import { decryptBytes, decryptText, deriveVaultKey, encryptBytes, encryptText, keyMatchesCheck } from './vault-crypto';
import { renderMarkdown } from './my-data-md';
import { TranslatePipe, t } from './i18n';

/** A file's name, note, size and type are sealed together. The server never sees them. */
interface Sealed { name: string; note: string; size: number; type: 'txt' | 'md' | 'other' }
type Cipher = { iv: string; ct: string };
interface Row { id: string; parentId: string | null; kind: 'folder' | 'file'; metaIv: string; metaCt: string; createdAt: number; updatedAt: number }
/** A row after its name and note are opened. `ok` is false when this key cannot open it. */
interface Entry extends Row { name: string; note: string; size: number; type: Sealed['type'] | 'folder'; ok: boolean }

const MAX_UPLOAD = 5 * 1024 * 1024;
const IDLE_MS = 10 * 60 * 1000;
const HIDDEN_MS = 5 * 60 * 1000;
const enc = new TextEncoder();
const dec = new TextDecoder();

@Component({
  selector: 'app-my-data',
  imports: [TranslatePipe],
  template: `
    <section class="page mydata">
      <h1>{{ 'mydata.title' | t }}</h1>
      @if (key() === null) {
        <div class="card">
          <h2>{{ 'mydata.lockedTitle' | t }}</h2>
          <p>{{ 'mydata.lockedText' | t }}</p>
          <p class="row">
            <button type="button" [disabled]="busy() || !nfc" (click)="unlockWithTag()">{{ busy() ? ('vault.waitingForTag' | t) : ('vault.tapTag' | t) }}</button>
            <button type="button" class="secondary" [disabled]="busy()" (click)="unlockByPhone()">{{ 'vault.usePhone' | t }}</button>
          </p>
          @if (qr(); as q) {
            <div class="qr" role="status">
              <a [href]="q.url" class="qr-link" [title]="'vault.qrOpenLink' | t"><img [src]="q.dataUrl" width="220" height="220" [alt]="'vault.qrAlt' | t"></a>
              <p class="hint">{{ 'vault.iphoneQrHint' | t }}</p>
              <p>{{ 'vault.qrScanHint' | t }}</p>
            </div>
          }
        </div>
      } @else {
        <div class="toolbar" role="toolbar" [attr.aria-label]="'mydata.title' | t">
          <button type="button" (click)="newFolder()">{{ 'mydata.newFolder' | t }}</button>
          <button type="button" (click)="newText('txt')">{{ 'mydata.newText' | t }}</button>
          <button type="button" (click)="newText('md')">{{ 'mydata.newMarkdown' | t }}</button>
          <label class="button secondary">{{ 'mydata.upload' | t }}<input type="file" hidden (change)="upload($event)"></label>
          <span class="spacer"></span>
          <button type="button" class="secondary" (click)="lock()">{{ 'mydata.lock' | t }}</button>
        </div>

        <nav class="crumbs" [attr.aria-label]="'mydata.location' | t">
          <button type="button" class="link" (click)="goTo(-1)">{{ 'mydata.home' | t }}</button>
          @for (c of trail(); track c.id; let i = $index) {
            <span aria-hidden="true">›</span>
            <button type="button" class="link" (click)="goTo(i)">{{ c.name }}</button>
          }
        </nav>

        @if (message()) { <p class="message" role="status">{{ message() }}</p> }

        <table class="items">
          <thead><tr><th>{{ 'mydata.name' | t }}</th><th>{{ 'mydata.size' | t }}</th><th>{{ 'mydata.updated' | t }}</th></tr></thead>
          <tbody>
            @for (e of entries(); track e.id) {
              <tr [class.selected]="selected()?.id === e.id" tabindex="0" [attr.aria-selected]="selected()?.id === e.id"
                  (click)="select(e)" (dblclick)="openEntry(e)" (keydown.enter)="openEntry(e)" [title]="e.note">
                <td>
                  <span class="badge">{{ badge(e) }}</span>
                  {{ e.ok ? e.name : ('mydata.unreadable' | t) }}
                </td>
                <td>{{ e.kind === 'folder' ? '' : sizeText(e.size) }}</td>
                <td>{{ date(e.updatedAt) }}</td>
              </tr>
            } @empty {
              <tr><td colspan="3">{{ 'mydata.empty' | t }}</td></tr>
            }
          </tbody>
        </table>

        @if (selected(); as s) {
          <div class="row actions">
            @if (s.kind === 'folder') {
              <button type="button" (click)="openEntry(s)">{{ 'mydata.open' | t }}</button>
            } @else if (s.ok && s.type !== 'other') {
              <button type="button" (click)="openEntry(s)">{{ 'mydata.open' | t }}</button>
            } @else if (s.ok) {
              <button type="button" (click)="download(s)">{{ 'mydata.download' | t }}</button>
            }
            @if (s.ok) { <button type="button" class="secondary" (click)="rename(s)">{{ 'mydata.rename' | t }}</button> }
            @if (s.kind === 'file' && s.ok) {
              <button type="button" class="secondary" (click)="pickMove(s)">{{ 'mydata.move' | t }}</button>
              <button type="button" class="secondary" (click)="copy(s)">{{ 'mydata.copy' | t }}</button>
            }
            <button type="button" class="danger" (click)="remove(s)">{{ 'mydata.delete' | t }}</button>
          </div>
        }
        <p class="hint">{{ 'mydata.encryptedNote' | t }}</p>
      }

      @if (editor(); as ed) {
        <div class="backdrop" (click)="closeEditorAsked()">
          <div class="dialog wide" role="dialog" aria-modal="true" [attr.aria-label]="'mydata.editorLabel' | t" (click)="$event.stopPropagation()">
            <h2>{{ ed.isNew ? ('mydata.newFileTitle' | t) : ed.name }}</h2>
            <label>{{ 'mydata.name' | t }}
              <input [value]="ed.name" (input)="editorField('name', $any($event.target).value)" maxlength="200">
            </label>
            <label>{{ 'mydata.noteLabel' | t }}
              <input [value]="ed.note" (input)="editorField('note', $any($event.target).value)" maxlength="500">
            </label>
            @if (ed.type === 'md') {
              <div class="md-tabs">
                <button type="button" [class.secondary]="ed.preview" (click)="setPreview(false)">{{ 'mydata.edit' | t }}</button>
                <button type="button" [class.secondary]="!ed.preview" (click)="setPreview(true)">{{ 'mydata.preview' | t }}</button>
              </div>
            }
            <div class="md-split">
              @if (ed.type !== 'md' || !ed.preview) {
                <textarea [value]="ed.text" (input)="editorField('text', $any($event.target).value)" [attr.aria-label]="'mydata.contents' | t" spellcheck="true"></textarea>
              }
              @if (ed.type === 'md' && ed.preview) {
                <div class="preview" [innerHTML]="previewHtml()"></div>
              }
            </div>
            <p class="hint">{{ ed.dirty ? ('mydata.unsaved' | t) : ('mydata.saved' | t) }}</p>
            @if (message()) { <p class="message" role="alert">{{ message() }}</p> }
            <p class="row">
              <button type="button" [disabled]="busy()" (click)="saveEditor()">{{ 'mydata.save' | t }}</button>
              <button type="button" class="secondary" (click)="closeEditorAsked()">{{ 'common.close' | t }}</button>
            </p>
          </div>
        </div>
      }

      @if (confirmDiscard()) {
        <div class="backdrop">
          <div class="dialog" role="alertdialog" aria-modal="true" [attr.aria-label]="'mydata.discardTitle' | t">
            <h2>{{ 'mydata.discardTitle' | t }}</h2>
            <p>{{ 'mydata.discardText' | t }}</p>
            <p class="row">
              <button type="button" class="danger" (click)="discardEditor()">{{ 'mydata.discard' | t }}</button>
              <button type="button" class="secondary" (click)="confirmDiscard.set(false)">{{ 'mydata.keepEditing' | t }}</button>
            </p>
          </div>
        </div>
      }

      @if (moving(); as mv) {
        <div class="backdrop" (click)="moving.set(null)">
          <div class="dialog" role="dialog" aria-modal="true" [attr.aria-label]="'mydata.moveTitle' | t" (click)="$event.stopPropagation()">
            <h2>{{ 'mydata.moveTitle' | t }}</h2>
            <p>{{ mv.name }}</p>
            <ul class="picker">
              @for (f of destinations(); track f.id) {
                <li><button type="button" class="link" (click)="moveHere(f.id)">{{ f.label }}</button></li>
              }
            </ul>
            <p class="row"><button type="button" class="secondary" (click)="moving.set(null)">{{ 'common.cancel' | t }}</button></p>
          </div>
        </div>
      }

      @if (renaming(); as rn) {
        <div class="backdrop" (click)="renaming.set(null)">
          <div class="dialog" role="dialog" aria-modal="true" [attr.aria-label]="'mydata.renameTitle' | t" (click)="$event.stopPropagation()">
            <h2>{{ 'mydata.renameTitle' | t }}</h2>
            <label>{{ 'mydata.name' | t }}
              <input [value]="rn.name" (input)="renaming.set({ ...rn, name: $any($event.target).value })" maxlength="200">
            </label>
            @if (message()) { <p class="message" role="alert">{{ message() }}</p> }
            <p class="row">
              <button type="button" (click)="applyRename()">{{ 'mydata.save' | t }}</button>
              <button type="button" class="secondary" (click)="renaming.set(null)">{{ 'common.cancel' | t }}</button>
            </p>
          </div>
        </div>
      }
    </section>
  `,
  styles: [`
    .toolbar { display: flex; flex-wrap: wrap; gap: .5rem; align-items: center; margin: .75rem 0; }
    .spacer { flex: 1; }
    .crumbs { display: flex; flex-wrap: wrap; gap: .25rem; align-items: center; margin-bottom: .5rem; }
    button, .button { min-height: 44px; min-width: 44px; padding: .4rem .8rem; }
    button.link { background: none; border: 0; color: inherit; text-decoration: underline; padding: 0; min-height: 44px; }
    button.danger { background: #b42318; color: #fff; }
    table.items { width: 100%; border-collapse: collapse; }
    table.items th, table.items td { text-align: left; padding: .6rem .5rem; border-bottom: 1px solid #d0d5dd; }
    table.items tr { cursor: pointer; }
    table.items tr.selected { background: #dbe6ff; }
    table.items tr:focus-visible { outline: 3px solid #2f5fd0; outline-offset: -3px; }
    .badge { display: inline-block; min-width: 2.6rem; font-size: .75rem; font-weight: 700; border: 1px solid #98a2b3; border-radius: 4px; padding: 0 .25rem; margin-right: .4rem; }
    .actions { margin-top: .75rem; flex-wrap: wrap; gap: .5rem; }
    .backdrop { position: fixed; inset: 0; background: rgba(16, 24, 40, .5); display: flex; align-items: center; justify-content: center; padding: 1rem; z-index: 10; }
    .dialog { background: #fff; color: #101828; border-radius: 10px; padding: 1.25rem; max-width: 420px; width: 100%; max-height: 90vh; overflow: auto; }
    .dialog.wide { max-width: 980px; }
    .dialog label { display: block; margin: .5rem 0; }
    .dialog input { width: 100%; min-height: 44px; box-sizing: border-box; }
    .md-split { display: grid; grid-template-columns: 1fr; gap: .75rem; }
    textarea { width: 100%; min-height: 40vh; font-family: ui-monospace, monospace; box-sizing: border-box; }
    .preview { border: 1px solid #d0d5dd; border-radius: 6px; padding: .75rem; overflow: auto; min-height: 40vh; }
    @media (min-width: 900px) { .md-split { grid-template-columns: 1fr 1fr; } }
    .md-tabs { display: flex; gap: .5rem; margin: .5rem 0; }
    @media (min-width: 900px) { .md-tabs { display: none; } }
    .picker { list-style: none; padding: 0; } .picker li { padding: .25rem 0; }
    .message { color: #b42318; }
  `],
})
export class MyDataPage implements OnInit, OnDestroy {
  private readonly api = inject(HubApi);
  readonly nfc = nfcSupported();

  readonly check = signal<Cipher | null | undefined>(undefined);
  readonly key = signal<CryptoKey | null>(null);
  readonly qr = signal<ProxyQr | null>(null);
  readonly busy = signal(false);
  readonly message = signal('');
  readonly folder = signal<{ id: string; name: string }[]>([]);
  readonly entries = signal<Entry[]>([]);
  readonly selected = signal<Entry | null>(null);
  readonly editor = signal<Editor | null>(null);
  readonly confirmDiscard = signal(false);
  readonly moving = signal<Entry | null>(null);
  readonly destinations = signal<{ id: string | null; label: string }[]>([]);
  readonly renaming = signal<Entry | null>(null);
  readonly trail = computed(() => this.folder());
  readonly previewHtml = computed(() => renderMarkdown(this.editor()?.text ?? ''));

  private abort: AbortController | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly lockOnActivity = (): void => this.arm(IDLE_MS);
  private readonly onVisibility = (): void => this.arm(document.hidden ? HIDDEN_MS : IDLE_MS);

  async ngOnInit(): Promise<void> {
    document.addEventListener('pointerdown', this.lockOnActivity);
    document.addEventListener('keydown', this.lockOnActivity);
    document.addEventListener('visibilitychange', this.onVisibility);
    try {
      const data = await this.api.request<{ vaultCheck: Cipher | null }>(VAULT_CHECK);
      this.check.set(data.vaultCheck);
    } catch (error) {
      this.message.set(messageFor(error));
    }
  }

  ngOnDestroy(): void {
    document.removeEventListener('pointerdown', this.lockOnActivity);
    document.removeEventListener('keydown', this.lockOnActivity);
    document.removeEventListener('visibilitychange', this.onVisibility);
    if (this.timer) clearTimeout(this.timer);
    this.abort?.abort();
  }

  /** Locks after the idle time. The timer restarts on every key or pointer press. */
  private arm(ms: number): void {
    if (this.key() === null) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.lock(), ms);
  }

  async unlockByPhone(): Promise<void> {
    this.message.set('');
    this.abort?.abort();
    this.abort = new AbortController();
    this.busy.set(true);
    try {
      const raw = await requestKeyByPhone(this.api, 'vault', (q) => this.qr.set(q), this.abort.signal);
      await this.unlock(await keyFromRaw(raw));
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) this.message.set(messageFor(error));
    } finally {
      this.qr.set(null);
      this.busy.set(false);
    }
  }

  async unlockWithTag(): Promise<void> {
    this.message.set('');
    this.abort?.abort();
    this.abort = new AbortController();
    this.busy.set(true);
    try {
      const url = await readTagUrl(this.abort.signal);
      const proof = proofFromTagUrl(url, location.origin);
      if (!proof) throw new Error(t('errors.tagNotForService'));
      await this.unlock(await deriveVaultKey(proof.secret));
    } catch (error) {
      if (!(error instanceof NfcCancelled)) this.message.set(messageFor(error));
    } finally {
      this.busy.set(false);
    }
  }

  private async unlock(key: CryptoKey): Promise<void> {
    const check = this.check();
    if (!check) throw new Error(t('mydata.setUpVaultFirst'));
    if (!(await keyMatchesCheck(key, check))) throw new Error(t('vault.wrongKey'));
    this.key.set(key);
    this.folder.set([]);
    await this.load();
    this.arm(IDLE_MS);
  }

  lock(): void {
    if (this.editor()?.dirty) {
      // A lock with unsaved text keeps the text in memory, so the owner can unlock and carry on.
      this.arm(IDLE_MS);
      return;
    }
    this.key.set(null);
    this.entries.set([]);
    this.selected.set(null);
    this.editor.set(null);
    if (this.timer) clearTimeout(this.timer);
  }

  private currentParent(): string | null {
    const f = this.folder();
    return f.length ? f[f.length - 1].id : null;
  }

  async load(): Promise<void> {
    const key = this.key();
    if (!key) return;
    try {
      const data = await this.api.request<{ myDataList: Row[] }>(MY_DATA_LIST, { parentId: this.currentParent() });
      const rows = await Promise.all(data.myDataList.map((r) => this.open(key, r)));
      rows.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'folder' ? -1 : 1));
      this.entries.set(rows);
      this.selected.set(null);
    } catch (error) {
      this.message.set(messageFor(error));
    }
  }

  private async open(key: CryptoKey, r: Row): Promise<Entry> {
    try {
      const s = JSON.parse(await decryptText(key, r.metaIv, r.metaCt)) as Sealed;
      return { ...r, name: s.name, note: s.note, size: s.size, type: r.kind === 'folder' ? 'folder' : s.type, ok: true };
    } catch {
      return { ...r, name: '', note: '', size: 0, type: 'other', ok: false };
    }
  }

  goTo(index: number): void {
    this.folder.update((f) => f.slice(0, index + 1));
    void this.load();
  }

  select(e: Entry): void {
    this.selected.set(e);
  }

  async openEntry(e: Entry): Promise<void> {
    if (e.kind === 'folder') {
      if (!e.ok) return;
      this.folder.update((f) => [...f, { id: e.id, name: e.name }]);
      await this.load();
      return;
    }
    if (!e.ok) return;
    if (e.type === 'other') {
      await this.download(e);
      return;
    }
    await this.openText(e);
  }

  private async openText(e: Entry): Promise<void> {
    const key = this.key();
    if (!key) return;
    try {
      const body = await this.api.request<{ myDataBody: Cipher }>(MY_DATA_BODY, { id: e.id });
      const text = dec.decode(await decryptBytes(key, body.myDataBody.iv, body.myDataBody.ct));
      this.editor.set({ isNew: false, id: e.id, parentId: e.parentId, type: e.type as 'txt' | 'md', name: e.name, note: e.note, text, dirty: false, preview: false, original: text });
      this.message.set('');
    } catch (error) {
      this.message.set(messageFor(error));
    }
  }

  newFolder(): void {
    const name = prompt(t('mydata.folderPrompt'));
    if (name === null) return;
    void this.saveNew(name);
  }

  newText(type: 'txt' | 'md'): void {
    this.editor.set({ isNew: true, id: null, parentId: this.currentParent(), type, name: '', note: '', text: '', dirty: false, preview: false, original: '' });
    this.message.set('');
  }

  editorField(field: 'name' | 'note' | 'text', value: string): void {
    const ed = this.editor();
    if (!ed) return;
    const next = { ...ed, [field]: value } as Editor;
    next.dirty = next.text !== next.original || (next.isNew && (next.name !== '' || next.text !== '')) || (!next.isNew && (next.name !== ed.name || next.note !== ed.note));
    this.editor.set(next);
  }

  setPreview(on: boolean): void {
    const ed = this.editor();
    if (ed) this.editor.set({ ...ed, preview: on });
  }

  closeEditorAsked(): void {
    if (this.editor()?.dirty) this.confirmDiscard.set(true);
    else this.editor.set(null);
  }

  discardEditor(): void {
    this.confirmDiscard.set(false);
    this.editor.set(null);
  }

  async saveEditor(): Promise<void> {
    const ed = this.editor();
    if (!ed) return;
    const name = ed.name.trim();
    if (name === '' || name.length > 200) {
      this.message.set(t('mydata.nameRules'));
      return;
    }
    const fileName = /\.(txt|md)$/i.test(name) ? name : `${name}.${ed.type}`;
    const bytes = enc.encode(ed.text);
    if (bytes.byteLength > MAX_UPLOAD) {
      this.message.set(t('mydata.tooBig'));
      return;
    }
    await this.write(ed.isNew ? null : ed.id, ed.isNew ? ed.parentId : null, fileName, ed.note, ed.type, bytes, () => {
      this.editor.set(null);
    });
  }

  /** Writes a file with new contents. The body is sealed before it leaves the browser. */
  private async write(id: string | null, parentId: string | null, name: string, note: string, type: Sealed['type'], bytes: Uint8Array, done: () => void): Promise<void> {
    const key = this.key();
    if (!key) return;
    this.busy.set(true);
    try {
      const meta = await encryptText(key, JSON.stringify({ name, note, size: bytes.byteLength, type } satisfies Sealed));
      const body = await encryptBytes(key, bytes);
      await this.api.request(SAVE_MY_DATA_ITEM, {
        id, parentId, kind: 'file', metaIv: meta.iv, metaCt: meta.ct, bodyIv: body.iv, bodyCt: body.ct,
      });
      done();
      await this.load();
    } catch (error) {
      this.message.set(messageFor(error));
    } finally {
      this.busy.set(false);
    }
  }

  private async saveNew(name: string): Promise<void> {
    const key = this.key();
    if (!key) return;
    const trimmed = name.trim();
    if (trimmed === '' || trimmed.length > 200) {
      this.message.set(t('mydata.nameRules'));
      return;
    }
    try {
      const meta = await encryptText(key, JSON.stringify({ name: trimmed, note: '', size: 0, type: 'other' } satisfies Sealed));
      await this.api.request(SAVE_MY_DATA_ITEM, { parentId: this.currentParent(), kind: 'folder', metaIv: meta.iv, metaCt: meta.ct });
      await this.load();
    } catch (error) {
      this.message.set(messageFor(error));
    }
  }

  async upload(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    if (file.size > MAX_UPLOAD) {
      this.message.set(t('mydata.tooBig'));
      return;
    }
    const lower = file.name.toLowerCase();
    const type: Sealed['type'] = lower.endsWith('.txt') ? 'txt' : lower.endsWith('.md') ? 'md' : 'other';
    const bytes = new Uint8Array(await file.arrayBuffer());
    await this.write(null, this.currentParent(), file.name.slice(0, 200), '', type, bytes, () => undefined);
  }

  async download(e: Entry): Promise<void> {
    const key = this.key();
    if (!key || e.kind !== 'file') return;
    try {
      const body = await this.api.request<{ myDataBody: Cipher }>(MY_DATA_BODY, { id: e.id });
      const bytes = await decryptBytes(key, body.myDataBody.iv, body.myDataBody.ct);
      const url = URL.createObjectURL(new Blob([bytes as BlobPart]));
      const a = document.createElement('a');
      a.href = url;
      a.download = e.name.replace(/[\\/:*?"<>|\x00-\x1F]/g, '_').slice(0, 200) || 'file';
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      this.message.set(messageFor(error));
    }
  }

  rename(e: Entry): void {
    this.renaming.set({ ...e });
    this.message.set('');
  }

  async applyRename(): Promise<void> {
    const rn = this.renaming();
    const key = this.key();
    if (!rn || !key) return;
    const name = rn.name.trim();
    if (name === '' || name.length > 200) {
      this.message.set(t('mydata.nameRules'));
      return;
    }
    try {
      // No body is sent, so the server keeps the file's contents as they are.
      const meta = await encryptText(key, JSON.stringify({ name, note: rn.note, size: rn.size, type: rn.type === 'folder' ? 'other' : rn.type } satisfies Sealed));
      await this.api.request(SAVE_MY_DATA_ITEM, { id: rn.id, parentId: rn.parentId, kind: rn.kind, metaIv: meta.iv, metaCt: meta.ct });
      this.renaming.set(null);
      await this.load();
    } catch (error) {
      this.message.set(messageFor(error));
    }
  }

  /** Lists every folder the user has, with its path, so the picker can show destinations. */
  async pickMove(e: Entry): Promise<void> {
    this.moving.set(e);
    this.destinations.set(await this.allFolders());
  }

  async moveHere(parentId: string | null): Promise<void> {
    const e = this.moving();
    if (!e) return;
    try {
      await this.api.request(MOVE_MY_DATA_ITEM, { id: e.id, parentId });
      this.moving.set(null);
      await this.load();
    } catch (error) {
      this.message.set(messageFor(error));
    }
  }

  private async allFolders(): Promise<{ id: string | null; label: string }[]> {
    const key = this.key();
    const out: { id: string | null; label: string }[] = [{ id: null, label: t('mydata.home') }];
    if (!key) return out;
    const walk = async (parentId: string | null, path: string): Promise<void> => {
      const data = await this.api.request<{ myDataList: Row[] }>(MY_DATA_LIST, { parentId });
      for (const r of data.myDataList) {
        if (r.kind !== 'folder' || out.length >= 500) continue;
        const opened = await this.open(key, r);
        if (!opened.ok) continue;
        const label = path ? `${path} › ${opened.name}` : opened.name;
        out.push({ id: r.id, label });
        await walk(r.id, label);
      }
    };
    await walk(null, '');
    return out;
  }

  async copy(e: Entry): Promise<void> {
    const key = this.key();
    if (!key) return;
    try {
      const body = await this.api.request<{ myDataBody: Cipher }>(MY_DATA_BODY, { id: e.id });
      const bytes = await decryptBytes(key, body.myDataBody.iv, body.myDataBody.ct);
      await this.write(null, e.parentId, `${e.name} (copy)`.slice(0, 200), e.note, e.type as Sealed['type'], bytes, () => undefined);
      this.message.set('');
    } catch (error) {
      this.message.set(messageFor(error));
    }
  }

  async remove(e: Entry): Promise<void> {
    const count = e.kind === 'folder' ? await this.countBelow(e.id) : 0;
    const question = e.kind === 'folder' && e.ok
      ? t('mydata.confirmDeleteFolder', { name: e.name, count })
      : e.ok ? t('mydata.confirmDelete', { name: e.name }) : t('mydata.confirmDeleteUnreadable');
    if (!confirm(question)) return;
    try {
      await this.api.request(DELETE_MY_DATA_ITEM, { id: e.id });
      await this.load();
    } catch (error) {
      this.message.set(messageFor(error));
    }
  }

  /** How many items a folder holds, counting everything below it. Used only for the delete question. */
  private async countBelow(id: string): Promise<number> {
    let total = 0;
    let frontier: string[] = [id];
    while (frontier.length && total < 5000) {
      const next: string[] = [];
      for (const parent of frontier) {
        const data = await this.api.request<{ myDataList: Row[] }>(MY_DATA_LIST, { parentId: parent });
        total += data.myDataList.length;
        next.push(...data.myDataList.filter((r) => r.kind === 'folder').map((r) => r.id));
      }
      frontier = next;
    }
    return total;
  }

  badge(e: Entry): string {
    if (e.kind === 'folder') return 'DIR';
    if (!e.ok) return '?';
    return e.type === 'txt' ? 'TXT' : e.type === 'md' ? 'MD' : 'FILE';
  }

  sizeText(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  date(ms: number): string {
    return new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  }
}

interface Editor {
  isNew: boolean;
  id: string | null;
  parentId: string | null;
  type: 'txt' | 'md';
  name: string;
  note: string;
  text: string;
  original: string;
  dirty: boolean;
  preview: boolean;
}
