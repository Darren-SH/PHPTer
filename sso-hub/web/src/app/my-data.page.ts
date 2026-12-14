import { Component, OnDestroy, OnInit, computed, inject, signal } from '@angular/core';
import { HubApi } from './hub-api';
import { messageFor } from './errors';
import { NfcCancelled, nfcSupported, readTagUrl } from './nfc';
import {
  DELETE_MY_DATA_ITEM, DELETE_SSH_KEY, DELETE_VAULT_ENTRY, MOVE_MY_DATA_ITEM, MY_DATA_BODY, MY_DATA_LIST,
  SAVE_MY_DATA_ITEM, SAVE_SSH_KEY, SAVE_VAULT_ENTRY, SET_VAULT_CHECK, SSH_KEYS, VAULT_CHECK, VAULT_ENTRIES,
} from './queries';
import { proofFromTagUrl } from './tag-proof';
import { ProxyQr, requestKeyByPhone } from './proxy-tap';
import { keyFromRaw } from './tag-keys';
import {
  decryptBytes, decryptText, deriveVaultKey, encryptBytes, encryptText, keyMatchesCheck, makeCheck,
} from './vault-crypto';
import { renderMarkdown } from './my-data-md';
import { generatePassword, PASSWORD_MAX, PASSWORD_MIN } from './password-gen';
import { generateKey, importPrivateKey, KEY_TYPES, KeyType } from './sshkey-crypto';
import { ViewerService } from './viewer';
import {
  deriveMyDataBackupKey, gatherBackup, openBackup as readBackupParts, readBackup, sealBackup,
} from './mydata-backup';
import { TranslatePipe, t } from './i18n';

type Cipher = { iv: string; ct: string };
/** A file's name, note, size and type are sealed together. */
interface FileSealed { name: string; note: string; size: number; type: 'txt' | 'md' | 'other' }
interface Row { id: string; parentId: string | null; kind: 'folder' | 'file'; metaIv: string; metaCt: string; createdAt: number; updatedAt: number }
interface Entry extends Row { name: string; note: string; size: number; type: FileSealed['type'] | 'folder'; ok: boolean }
interface Secret { title: string; username: string; password: string; notes: string }
interface PwRow { id: string; secret: Secret | null }
interface SshSealed { privateKey: string; notes: string }
interface KeyRow { id: string; name: string; publicKey: string; iv: string; ct: string; sealed: SshSealed | null }
type ItemKind = 'folder' | 'file' | 'password' | 'ssh';
/** One line of the list. Folders and files are inside folders; passwords and SSH keys are listed in the home folder. */
interface Item { kind: ItemKind; id: string; name: string; note: string; size: number; updatedAt: number; ok: boolean; badge: string }
interface Editor { isNew: boolean; id: string | null; parentId: string | null; type: 'txt' | 'md'; name: string; note: string; text: string; original: string; preview: boolean }
interface PwEdit { id: string; secret: Secret; original: string; genLength: number; reveal: boolean }
interface KeyForm { mode: 'generate' | 'import'; name: string; notes: string; type: KeyType; pem: string }
interface KeyView { row: KeyRow; notes: string; original: string }

const MAX_UPLOAD = 5 * 1024 * 1024;
const IDLE_MS = 10 * 60 * 1000;
const HIDDEN_MS = 5 * 60 * 1000;
const PAGE = 50;
const enc = new TextEncoder();
const dec = new TextDecoder();

/** My Data: folders, text and Markdown files, other files, passwords and SSH keys in one encrypted vault. */
@Component({
  selector: 'app-my-data',
  imports: [TranslatePipe],
  template: `
    <section class="page mydata">
      <h1>{{ 'mydata.title' | t }}</h1>
      @if (!viewer.viewer()) {
        <p>{{ 'vault.signInFirst' | t }}</p>
      } @else if (key() === null) {
        @if (check() === undefined) {
          <p>{{ 'common.loading' | t }}</p>
        } @else {
          <div class="card">
            @if (check() === null) {
              <h2>{{ 'vault.setupTitle' | t }}</h2>
              <p>{{ 'vault.setupText' | t }}</p>
            } @else {
              <h2>{{ 'mydata.lockedTitle' | t }}</h2>
              <p>{{ 'mydata.lockedText' | t }}</p>
            }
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
        }
      } @else {
        <div class="toolbar" role="toolbar" [attr.aria-label]="'mydata.title' | t">
          <button type="button" (click)="newFolder()">{{ 'mydata.newFolder' | t }}</button>
          <button type="button" (click)="newText('txt')">{{ 'mydata.newText' | t }}</button>
          <button type="button" (click)="newText('md')">{{ 'mydata.newMarkdown' | t }}</button>
          <button type="button" (click)="newPassword()">{{ 'mydata.newPassword' | t }}</button>
          <button type="button" (click)="newKey('generate')">{{ 'mydata.generateKey' | t }}</button>
          <button type="button" (click)="newKey('import')">{{ 'mydata.importKey' | t }}</button>
          <label class="button secondary">{{ 'mydata.upload' | t }}<input type="file" hidden (change)="upload($event)"></label>
          <button type="button" class="secondary" (click)="openBackupDialog('backup')">{{ 'mydata.backupButton' | t }}</button>
          <button type="button" class="secondary" (click)="openBackupDialog('restore')">{{ 'mydata.restoreButton' | t }}</button>
          <span class="spacer"></span>
          <button type="button" class="secondary" (click)="lock()">{{ 'mydata.lock' | t }}</button>
        </div>

        <nav class="crumbs" [attr.aria-label]="'mydata.location' | t">
          <button type="button" class="link" (click)="goTo(-1)">{{ 'mydata.home' | t }}</button>
          @for (c of folder(); track c.id; let i = $index) {
            <span aria-hidden="true">›</span>
            <button type="button" class="link" (click)="goTo(i)">{{ c.name }}</button>
          }
        </nav>

        @if (message()) { <p class="message" role="status">{{ message() }}</p> }

        <table class="items">
          <thead><tr><th>{{ 'mydata.name' | t }}</th><th>{{ 'mydata.size' | t }}</th><th>{{ 'mydata.updated' | t }}</th></tr></thead>
          <tbody>
            @for (it of items(); track it.kind + it.id) {
              <tr [class.selected]="selected()?.id === it.id && selected()?.kind === it.kind" tabindex="0"
                  (click)="select(it)" (dblclick)="openItem(it)" (keydown.enter)="openItem(it)" [title]="it.note">
                <td><span class="badge">{{ it.badge }}</span> {{ it.ok ? it.name : ('mydata.unreadable' | t) }}</td>
                <td>{{ it.kind === 'folder' || it.kind === 'password' || it.kind === 'ssh' ? '' : sizeText(it.size) }}</td>
                <td>{{ it.updatedAt ? date(it.updatedAt) : '' }}</td>
              </tr>
            } @empty {
              <tr><td colspan="3">{{ loading() ? ('common.loading' | t) : ('mydata.empty' | t) }}</td></tr>
            }
          </tbody>
        </table>

        @if (selected(); as s) {
          <div class="row actions">
            @if (s.ok) { <button type="button" (click)="openItem(s)">{{ 'mydata.open' | t }}</button> }
            @if (s.kind === 'file' && s.ok && s.badge === 'FILE') { <button type="button" (click)="download(s)">{{ 'mydata.download' | t }}</button> }
            @if (s.kind === 'folder' || s.kind === 'file') {
              @if (s.ok) { <button type="button" class="secondary" (click)="rename(s)">{{ 'mydata.rename' | t }}</button> }
            }
            @if (s.kind === 'file' && s.ok) {
              <button type="button" class="secondary" (click)="pickMove(s)">{{ 'mydata.move' | t }}</button>
              <button type="button" class="secondary" (click)="copy(s)">{{ 'mydata.copy' | t }}</button>
            }
            <button type="button" class="danger" (click)="remove(s)">{{ 'mydata.delete' | t }}</button>
          </div>
        }
        <p class="hint">{{ 'mydata.encryptedNote' | t }}</p>
      }

      @if (backupMode(); as mode) {
        <div class="backdrop" (click)="closeBackup()">
          <div class="dialog" role="dialog" aria-modal="true" [attr.aria-label]="(mode === 'backup' ? 'mydata.backupTitle' : 'mydata.restoreTitle') | t" (click)="$event.stopPropagation()">
            <h2>{{ (mode === 'backup' ? 'mydata.backupTitle' : 'mydata.restoreTitle') | t }}</h2>
            @if (backupKey() === null) {
              <p class="hint">{{ 'mydata.backupUnlockText' | t }}</p>
              <p class="row">
                <button type="button" [disabled]="backupBusy() || !nfc" (click)="backupWithTag()">{{ 'vault.tapTag' | t }}</button>
                <button type="button" class="secondary" [disabled]="backupBusy()" (click)="backupByPhone()">{{ 'vault.usePhone' | t }}</button>
              </p>
              @if (backupQr(); as q) {
                <div class="qr" role="status">
                  <a [href]="q.url" class="qr-link" [title]="'vault.qrOpenLink' | t"><img [src]="q.dataUrl" width="220" height="220" [alt]="'vault.qrAlt' | t"></a>
                  <p class="hint">{{ 'vault.iphoneQrHint' | t }}</p>
                </div>
              }
            } @else if (mode === 'backup') {
              <p class="hint">{{ 'mydata.backupHint' | t }}</p>
              <p class="row"><button type="button" [disabled]="backupBusy()" (click)="createBackup()">{{ 'mydata.createBackup' | t }}</button></p>
            } @else {
              <p class="hint">{{ 'mydata.restoreHint' | t }}</p>
              <label>{{ 'mydata.backupFiles' | t }}
                <input type="file" multiple accept=".phpterbak" (change)="chooseBackupFiles($event)">
              </label>
              <p class="hint">{{ 'mydata.restoreWarning' | t }}</p>
              <p class="row"><button type="button" [disabled]="backupBusy() || backupFiles().length === 0" (click)="decryptBackup()">{{ 'mydata.restoreDecrypt' | t }}</button></p>
            }
            @if (backupMessage()) { <p class="message" role="status">{{ backupMessage() }}</p> }
            <p class="row"><button type="button" class="secondary" (click)="closeBackup()">{{ 'common.close' | t }}</button></p>
          </div>
        </div>
      }

      @if (editor(); as ed) {
        <div class="backdrop" (click)="closeGuarded(editorDirty(), closeEditor)">
          <div class="dialog wide" role="dialog" aria-modal="true" [attr.aria-label]="'mydata.editorLabel' | t" (click)="$event.stopPropagation()">
            <h2>{{ ed.isNew ? ('mydata.newFileTitle' | t) : ed.name }}</h2>
            <label>{{ 'mydata.name' | t }}
              <input [value]="ed.name" (input)="editorField('name', val($event))" maxlength="200">
            </label>
            <label>{{ 'mydata.noteLabel' | t }}
              <input [value]="ed.note" (input)="editorField('note', val($event))" maxlength="500">
            </label>
            @if (ed.type === 'md') {
              <div class="md-tabs">
                <button type="button" [class.secondary]="ed.preview" (click)="setPreview(false)">{{ 'mydata.edit' | t }}</button>
                <button type="button" [class.secondary]="!ed.preview" (click)="setPreview(true)">{{ 'mydata.preview' | t }}</button>
              </div>
            }
            <div class="md-split">
              @if (ed.type !== 'md' || !ed.preview) {
                <textarea [value]="ed.text" (input)="editorField('text', val($event))" [attr.aria-label]="'mydata.contents' | t" spellcheck="true"></textarea>
              }
              @if (ed.type === 'md' && ed.preview) {
                <div class="preview" [innerHTML]="previewHtml()"></div>
              }
            </div>
            <p class="hint">{{ editorDirty() ? ('mydata.unsaved' | t) : ('mydata.saved' | t) }}</p>
            @if (message()) { <p class="message" role="alert">{{ message() }}</p> }
            <p class="row">
              <button type="button" [disabled]="busy()" (click)="saveEditor()">{{ 'mydata.save' | t }}</button>
              <button type="button" class="secondary" (click)="closeGuarded(editorDirty(), closeEditor)">{{ 'common.close' | t }}</button>
            </p>
          </div>
        </div>
      }

      @if (pwEdit(); as pw) {
        <div class="backdrop" (click)="closeGuarded(pwDirty(), closePassword)">
          <form class="dialog" role="dialog" aria-modal="true" [attr.aria-label]="'vault.editPassword' | t" (click)="$event.stopPropagation()" (submit)="savePassword($event)">
            <h2>{{ pw.id ? ('vault.editPassword' | t) : ('vault.newPassword' | t) }}</h2>
            <label>{{ 'vault.fieldTitle' | t }} <input name="title" required maxlength="200" [value]="pw.secret.title" (input)="pwField('title', val($event))"></label>
            <label>{{ 'vault.fieldUsername' | t }} <input name="username" maxlength="300" [value]="pw.secret.username" (input)="pwField('username', val($event))"></label>
            <label>{{ 'vault.fieldPassword' | t }}
              <input name="password" [type]="pw.reveal ? 'text' : 'password'" autocomplete="off" maxlength="2000" [value]="pw.secret.password" (input)="pwField('password', val($event))">
            </label>
            <p class="row">
              <button type="button" class="secondary" (click)="togglePwReveal()">{{ (pw.reveal ? 'vault.hide' : 'vault.show') | t }}</button>
              <button type="button" class="secondary" (click)="copyPassword()">{{ 'vault.copyPassword' | t }}</button>
              <label class="inline">{{ 'vault.generateLength' | t }} <input name="genLength" type="number" min="12" max="128" [value]="pw.genLength" (input)="pwLength(val($event))" class="short"></label>
              <button type="button" class="secondary" (click)="fillGenerated()">{{ 'vault.generate' | t }}</button>
            </p>
            <label>{{ 'vault.fieldNotes' | t }} <textarea name="notes" rows="2" maxlength="4000" [value]="pw.secret.notes" (input)="pwField('notes', val($event))"></textarea></label>
            <p class="row">
              <button type="submit" [disabled]="busy()">{{ 'common.save' | t }}</button>
              <button type="button" class="secondary" (click)="closeGuarded(pwDirty(), closePassword)">{{ 'common.cancel' | t }}</button>
            </p>
          </form>
        </div>
      }

      @if (keyForm(); as kf) {
        <div class="backdrop" (click)="closeGuarded(keyFormDirty(), closeKeyForm)">
          <form class="dialog" role="dialog" aria-modal="true" [attr.aria-label]="(kf.mode === 'generate' ? 'ssh.generateTitle' : 'ssh.importTitle') | t" (click)="$event.stopPropagation()" (submit)="submitKeyForm($event)">
            <h2>{{ (kf.mode === 'generate' ? 'ssh.generateTitle' : 'ssh.importTitle') | t }}</h2>
            @if (kf.mode === 'import') { <p class="hint">{{ 'ssh.importHint' | t }}</p> }
            <label>{{ 'ssh.nameLabel' | t }} <input name="name" required maxlength="120" [value]="kf.name" (input)="keyFormField('name', val($event))"></label>
            @if (kf.mode === 'generate') {
              <label>{{ 'ssh.typeLabel' | t }}
                <select name="type" [value]="kf.type" (change)="keyFormField('type', val($event))">
                  @for (type of types; track type) { <option [value]="type">{{ 'ssh.type.' + type | t }}</option> }
                </select>
              </label>
              <p class="hint">{{ 'ssh.typeHint' | t }}</p>
            } @else {
              <label>{{ 'ssh.privateKey' | t }} <textarea name="pem" class="mono" rows="8" required [value]="kf.pem" (input)="keyFormField('pem', val($event))"></textarea></label>
            }
            <label>{{ 'ssh.notesLabel' | t }} <textarea name="notes" rows="3" [value]="kf.notes" (input)="keyFormField('notes', val($event))"></textarea></label>
            <p class="row">
              <button type="submit" [disabled]="busy()">{{ kf.mode === 'generate' ? (busy() ? ('ssh.generating' | t) : ('ssh.generate' | t)) : ('ssh.import' | t) }}</button>
              <button type="button" class="secondary" (click)="closeGuarded(keyFormDirty(), closeKeyForm)">{{ 'common.cancel' | t }}</button>
            </p>
          </form>
        </div>
      }

      @if (keyView(); as kv) {
        <div class="backdrop" (click)="closeGuarded(keyViewDirty(), closeKeyView)">
          <div class="dialog wide" role="dialog" aria-modal="true" [attr.aria-label]="kv.row.name" (click)="$event.stopPropagation()">
            <h2>{{ kv.row.name }}</h2>
            <p><strong>{{ 'ssh.publicKey' | t }}</strong></p>
            <textarea class="mono" rows="2" readonly [value]="kv.row.publicKey"></textarea>
            <p class="row">
              <button type="button" class="secondary" (click)="copyPublic()">{{ 'ssh.copyPublic' | t }}</button>
              <button type="button" class="secondary" (click)="savePublic()">{{ 'ssh.savePublic' | t }}</button>
              <button type="button" class="secondary" [disabled]="busy()" (click)="savePrivate()">{{ 'ssh.savePrivate' | t }}</button>
            </p>
            @if (kv.row.sealed; as s) {
              <p><strong>{{ 'ssh.privateKey' | t }}</strong></p>
              <textarea class="mono" rows="8" readonly [value]="s.privateKey"></textarea>
              <p class="row"><button type="button" class="secondary" (click)="hidePrivate()">{{ 'ssh.hidePrivate' | t }}</button></p>
            } @else {
              <p class="row"><button type="button" class="secondary" [disabled]="busy()" (click)="showPrivate()">{{ 'ssh.showPrivate' | t }}</button></p>
            }
            <label>{{ 'ssh.notesLabel' | t }} <textarea rows="4" [value]="kv.notes" (input)="keyViewNotes(val($event))" [disabled]="!kv.row.sealed"></textarea></label>
            <p class="row">
              <button type="button" [disabled]="busy() || !kv.row.sealed || kv.notes === kv.original" (click)="saveKeyNotes()">{{ 'ssh.saveNotes' | t }}</button>
              <button type="button" class="danger" [disabled]="busy()" (click)="remove(keyItem(kv.row))">{{ 'ssh.delete' | t }}</button>
              <button type="button" class="secondary" (click)="closeGuarded(keyViewDirty(), closeKeyView)">{{ 'common.close' | t }}</button>
            </p>
          </div>
        </div>
      }

      @if (confirmDiscard(); as close) {
        <div class="backdrop">
          <div class="dialog" role="alertdialog" aria-modal="true" [attr.aria-label]="'mydata.discardTitle' | t">
            <h2>{{ 'mydata.discardTitle' | t }}</h2>
            <p>{{ 'mydata.discardText' | t }}</p>
            <p class="row">
              <button type="button" class="danger" (click)="discardAndClose(close)">{{ 'mydata.discard' | t }}</button>
              <button type="button" class="secondary" (click)="confirmDiscard.set(null)">{{ 'mydata.keepEditing' | t }}</button>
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
              @for (f of destinations(); track f.label) {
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
              <input [value]="rn.name" (input)="renameField(val($event))" maxlength="200">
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
    .mydata { max-width: 60rem; margin: 1.5rem auto; padding: 0 1rem; }
    .card { border: 1px solid #d0d5dd; border-radius: 10px; padding: 1rem; margin-bottom: 1rem; display: grid; gap: .6rem; }
    .toolbar { display: flex; flex-wrap: wrap; gap: .5rem; align-items: center; margin: .75rem 0; }
    .spacer { flex: 1; }
    .crumbs { display: flex; flex-wrap: wrap; gap: .25rem; align-items: center; margin-bottom: .5rem; }
    button, .button { min-height: 44px; min-width: 44px; padding: .4rem .8rem; border-radius: 6px; border: 0; background: #1f4fbf; color: #fff; cursor: pointer; font: inherit; }
    button:disabled { opacity: .5; cursor: default; }
    button.secondary, .button.secondary { background: #eee; color: #222; }
    button.danger { background: #b42318; color: #fff; }
    button.link { background: none; color: inherit; text-decoration: underline; padding: 0; min-height: 44px; }
    label { display: grid; gap: .25rem; }
    label.inline { display: inline-flex; align-items: center; gap: .4rem; }
    input, textarea, select { font: inherit; padding: .4rem; width: 100%; box-sizing: border-box; }
    input.short { width: 6rem; }
    .mono, textarea.mono { font-family: monospace; font-size: .8rem; }
    table.items { width: 100%; border-collapse: collapse; }
    table.items th, table.items td { text-align: left; padding: .6rem .5rem; border-bottom: 1px solid #d0d5dd; }
    table.items tr { cursor: pointer; }
    table.items tr.selected { background: #dbe6ff; }
    table.items tr:focus-visible { outline: 3px solid #2f5fd0; outline-offset: -3px; }
    .badge { display: inline-block; min-width: 2.6rem; font-size: .75rem; font-weight: 700; border: 1px solid #98a2b3; border-radius: 4px; padding: 0 .25rem; margin-right: .4rem; }
    .actions { margin-top: .75rem; flex-wrap: wrap; gap: .5rem; }
    .row { display: flex; flex-wrap: wrap; gap: .5rem; align-items: center; }
    .backdrop { position: fixed; inset: 0; background: rgba(16, 24, 40, .5); display: flex; align-items: center; justify-content: center; padding: 1rem; z-index: 10; }
    .dialog { background: #fff; color: #101828; border-radius: 10px; padding: 1.25rem; max-width: 460px; width: 100%; max-height: 90vh; overflow: auto; display: grid; gap: .6rem; }
    .dialog.wide { max-width: 980px; }
    textarea { min-height: 6rem; }
    .md-split { display: grid; grid-template-columns: 1fr; gap: .75rem; }
    .md-split textarea { min-height: 40vh; font-family: ui-monospace, monospace; }
    .preview { border: 1px solid #d0d5dd; border-radius: 6px; padding: .75rem; overflow: auto; min-height: 40vh; }
    @media (min-width: 900px) { .md-split { grid-template-columns: 1fr 1fr; } .md-tabs { display: none; } }
    .md-tabs { display: flex; gap: .5rem; }
    .picker { list-style: none; padding: 0; } .picker li { padding: .25rem 0; }
    .message { color: #b42318; }
    .hint { color: #444; font-size: .9rem; }
    .qr { display: grid; gap: .5rem; justify-items: start; }
  `],
})
export class MyDataPage implements OnInit, OnDestroy {
  private readonly api = inject(HubApi);
  readonly viewer = inject(ViewerService);
  readonly nfc = nfcSupported();
  readonly types = KEY_TYPES;

  readonly check = signal<Cipher | null | undefined>(undefined);
  readonly key = signal<CryptoKey | null>(null);
  readonly qr = signal<ProxyQr | null>(null);
  readonly busy = signal(false);
  readonly loading = signal(false);
  readonly message = signal('');
  readonly folder = signal<{ id: string; name: string }[]>([]);
  readonly entries = signal<Entry[]>([]);
  readonly passwords = signal<PwRow[]>([]);
  readonly keys = signal<KeyRow[]>([]);
  readonly selected = signal<Item | null>(null);

  readonly editor = signal<Editor | null>(null);
  readonly pwEdit = signal<PwEdit | null>(null);
  readonly keyForm = signal<KeyForm | null>(null);
  readonly keyView = signal<KeyView | null>(null);
  /** Set while a discard question is open: the close action to run if the user discards. */
  readonly confirmDiscard = signal<(() => void) | null>(null);
  readonly moving = signal<Entry | null>(null);
  readonly destinations = signal<{ id: string | null; label: string }[]>([]);
  readonly renaming = signal<Entry | null>(null);
  readonly backupMode = signal<'backup' | 'restore' | null>(null);
  readonly backupKey = signal<CryptoKey | null>(null);
  readonly backupQr = signal<ProxyQr | null>(null);
  readonly backupFiles = signal<File[]>([]);
  readonly backupBusy = signal(false);
  readonly backupMessage = signal('');

  readonly previewHtml = computed(() => renderMarkdown(this.editor()?.text ?? ''));
  readonly items = computed<Item[]>(() => {
    const out: Item[] = [];
    for (const e of this.entries()) {
      out.push({
        kind: e.kind, id: e.id, name: e.name, note: e.note, size: e.size, updatedAt: e.updatedAt, ok: e.ok,
        badge: e.kind === 'folder' ? 'DIR' : !e.ok ? '?' : e.type === 'txt' ? 'TXT' : e.type === 'md' ? 'MD' : 'FILE',
      });
    }
    if (this.folder().length === 0) {
      for (const p of this.passwords()) {
        out.push({ kind: 'password', id: p.id, name: p.secret?.title ?? '', note: '', size: 0, updatedAt: 0, ok: p.secret !== null, badge: p.secret ? 'PWD' : '?' });
      }
      for (const k of this.keys()) {
        out.push({ kind: 'ssh', id: k.id, name: k.name, note: '', size: 0, updatedAt: 0, ok: true, badge: 'SSH' });
      }
    }
    const rank = (i: Item): number => (i.kind === 'folder' ? 0 : 1);
    return out.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  });

  private abort: AbortController | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly onActivity = (): void => this.arm(IDLE_MS);
  private readonly onVisibility = (): void => this.arm(document.hidden ? HIDDEN_MS : IDLE_MS);

  async ngOnInit(): Promise<void> {
    await this.viewer.load();
    document.addEventListener('pointerdown', this.onActivity);
    document.addEventListener('keydown', this.onActivity);
    document.addEventListener('visibilitychange', this.onVisibility);
    if (!this.viewer.viewer()) return;
    try {
      const data = await this.api.request<{ vaultCheck: Cipher | null }>(VAULT_CHECK);
      this.check.set(data.vaultCheck);
    } catch (error) {
      this.message.set(messageFor(error));
      this.check.set(null);
    }
  }

  ngOnDestroy(): void {
    document.removeEventListener('pointerdown', this.onActivity);
    document.removeEventListener('keydown', this.onActivity);
    document.removeEventListener('visibilitychange', this.onVisibility);
    if (this.timer) clearTimeout(this.timer);
    this.abort?.abort();
    this.key.set(null);
  }

  val(event: Event): string {
    return (event.target as HTMLInputElement | HTMLTextAreaElement).value;
  }

  /** Locks after the idle time. Activity restarts the timer. Unsaved text keeps the vault open. */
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

  /** The first unlock sets the vault's check value, as the password page did. Later unlocks must match it. */
  private async unlock(key: CryptoKey): Promise<void> {
    let check = this.check();
    if (check === null) {
      const made = await makeCheck(key);
      await this.api.request(SET_VAULT_CHECK, made);
      check = made;
      this.check.set(made);
    } else if (check && !(await keyMatchesCheck(key, check))) {
      throw new Error(t('vault.wrongKey'));
    }
    this.key.set(key);
    this.folder.set([]);
    await this.load();
    this.arm(IDLE_MS);
  }

  anyDirty(): boolean {
    return this.editorDirty() || this.pwDirty() || this.keyFormDirty() || this.keyViewDirty();
  }

  lock(): void {
    if (this.anyDirty()) {
      this.arm(IDLE_MS);
      return;
    }
    this.key.set(null);
    this.entries.set([]);
    this.passwords.set([]);
    this.keys.set([]);
    this.selected.set(null);
    this.editor.set(null);
    this.pwEdit.set(null);
    this.keyForm.set(null);
    this.keyView.set(null);
    this.clearBackup();
    if (this.timer) clearTimeout(this.timer);
  }

  private clearBackup(): void {
    this.backupMode.set(null);
    this.backupKey.set(null);
    this.backupQr.set(null);
    this.backupFiles.set([]);
    this.backupMessage.set('');
  }

  private currentParent(): string | null {
    const f = this.folder();
    return f.length ? f[f.length - 1].id : null;
  }

  async load(): Promise<void> {
    const key = this.key();
    if (!key) return;
    this.loading.set(true);
    try {
      const parentId = this.currentParent();
      const data = await this.api.request<{ myDataList: Row[] }>(MY_DATA_LIST, { parentId });
      this.entries.set(await Promise.all(data.myDataList.map((r) => this.decodeEntry(key, r))));
      if (parentId === null) {
        this.passwords.set(await this.loadPasswords(key));
        this.keys.set(await this.loadKeys());
      }
      this.selected.set(null);
    } catch (error) {
      this.message.set(messageFor(error));
    } finally {
      this.loading.set(false);
    }
  }

  private async loadPasswords(key: CryptoKey): Promise<PwRow[]> {
    const out: PwRow[] = [];
    for (let offset = 0; offset < 1000; offset += PAGE) {
      const data = await this.api.request<{ vaultEntries: { total: number; items: { id: string; iv: string; ct: string }[] } }>(
        VAULT_ENTRIES, { offset, limit: PAGE },
      );
      for (const item of data.vaultEntries.items) {
        try {
          out.push({ id: item.id, secret: JSON.parse(await decryptText(key, item.iv, item.ct)) as Secret });
        } catch {
          out.push({ id: item.id, secret: null });
        }
      }
      if (offset + PAGE >= data.vaultEntries.total) break;
    }
    return out;
  }

  private async loadKeys(): Promise<KeyRow[]> {
    const out: KeyRow[] = [];
    for (let offset = 0; offset < 1000; offset += PAGE) {
      const data = await this.api.request<{ sshKeys: { total: number; items: { id: string; name: string; publicKey: string; iv: string; ct: string }[] } }>(
        SSH_KEYS, { offset, limit: PAGE },
      );
      for (const k of data.sshKeys.items) out.push({ ...k, sealed: null });
      if (offset + PAGE >= data.sshKeys.total) break;
    }
    return out;
  }

  private async decodeEntry(key: CryptoKey, r: Row): Promise<Entry> {
    try {
      const s = JSON.parse(await decryptText(key, r.metaIv, r.metaCt)) as FileSealed;
      return { ...r, name: s.name, note: s.note, size: s.size, type: r.kind === 'folder' ? 'folder' : s.type, ok: true };
    } catch {
      return { ...r, name: '', note: '', size: 0, type: 'other', ok: false };
    }
  }

  goTo(index: number): void {
    this.folder.update((f) => f.slice(0, index + 1));
    void this.load();
  }

  select(item: Item): void {
    this.selected.set(item);
  }

  async openItem(item: Item): Promise<void> {
    if (!item.ok && item.kind !== 'ssh') return;
    if (item.kind === 'folder') {
      this.folder.update((f) => [...f, { id: item.id, name: item.name }]);
      await this.load();
    } else if (item.kind === 'file') {
      const e = this.entries().find((x) => x.id === item.id);
      if (!e) return;
      if (e.type === 'other') await this.download(item);
      else await this.openText(e);
    } else if (item.kind === 'password') {
      const p = this.passwords().find((x) => x.id === item.id);
      if (p?.secret) this.pwEdit.set({ id: p.id, secret: { ...p.secret }, original: JSON.stringify(p.secret), genLength: 20, reveal: false });
    } else {
      const k = this.keys().find((x) => x.id === item.id);
      if (k) this.keyView.set({ row: k, notes: '', original: '' });
    }
  }

  private async openText(e: Entry): Promise<void> {
    const key = this.key();
    if (!key) return;
    try {
      const body = await this.api.request<{ myDataBody: Cipher }>(MY_DATA_BODY, { id: e.id });
      const text = dec.decode(await decryptBytes(key, body.myDataBody.iv, body.myDataBody.ct));
      this.editor.set({ isNew: false, id: e.id, parentId: e.parentId, type: e.type as 'txt' | 'md', name: e.name, note: e.note, text, original: text, preview: false });
      this.message.set('');
    } catch (error) {
      this.message.set(messageFor(error));
    }
  }

  // ---- Folders and files -------------------------------------------------

  newFolder(): void {
    const name = prompt(t('mydata.folderPrompt'));
    if (name === null) return;
    void this.saveNewFolder(name);
  }

  private async saveNewFolder(name: string): Promise<void> {
    const key = this.key();
    const trimmed = name.trim();
    if (!key) return;
    if (trimmed === '' || trimmed.length > 200) {
      this.message.set(t('mydata.nameRules'));
      return;
    }
    try {
      const meta = await encryptText(key, JSON.stringify({ name: trimmed, note: '', size: 0, type: 'other' } satisfies FileSealed));
      await this.api.request(SAVE_MY_DATA_ITEM, { parentId: this.currentParent(), kind: 'folder', metaIv: meta.iv, metaCt: meta.ct });
      await this.load();
    } catch (error) {
      this.message.set(messageFor(error));
    }
  }

  newText(type: 'txt' | 'md'): void {
    this.editor.set({ isNew: true, id: null, parentId: this.currentParent(), type, name: '', note: '', text: '', original: '', preview: false });
    this.message.set('');
  }

  editorDirty(): boolean {
    const ed = this.editor();
    if (!ed) return false;
    if (ed.isNew) return ed.name !== '' || ed.note !== '' || ed.text !== '';
    return ed.text !== ed.original || ed.name !== this.entries().find((e) => e.id === ed.id)?.name || ed.note !== this.entries().find((e) => e.id === ed.id)?.note;
  }

  editorField(field: 'name' | 'note' | 'text', value: string): void {
    const ed = this.editor();
    if (ed) this.editor.set({ ...ed, [field]: value } as Editor);
  }

  setPreview(on: boolean): void {
    const ed = this.editor();
    if (ed) this.editor.set({ ...ed, preview: on });
  }

  closeEditor = (): void => {
    this.editor.set(null);
  };

  closeGuarded(dirty: boolean, close: () => void): void {
    if (dirty) this.confirmDiscard.set(close);
    else close();
  }

  discardAndClose(close: () => void): void {
    this.confirmDiscard.set(null);
    close();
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
    await this.writeFile(ed.isNew ? null : ed.id, ed.isNew ? ed.parentId : null, fileName, ed.note, ed.type, bytes, () => this.editor.set(null));
  }

  /** Writes a file with its contents. The body is sealed in the browser before it leaves. */
  private async writeFile(id: string | null, parentId: string | null, name: string, note: string, type: FileSealed['type'], bytes: Uint8Array, done: () => void): Promise<void> {
    const key = this.key();
    if (!key) return;
    this.busy.set(true);
    try {
      const meta = await encryptText(key, JSON.stringify({ name, note, size: bytes.byteLength, type } satisfies FileSealed));
      const body = await encryptBytes(key, bytes);
      await this.api.request(SAVE_MY_DATA_ITEM, { id, parentId, kind: 'file', metaIv: meta.iv, metaCt: meta.ct, bodyIv: body.iv, bodyCt: body.ct });
      done();
      await this.load();
    } catch (error) {
      this.message.set(messageFor(error));
    } finally {
      this.busy.set(false);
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
    const type: FileSealed['type'] = lower.endsWith('.txt') ? 'txt' : lower.endsWith('.md') ? 'md' : 'other';
    await this.writeFile(null, this.currentParent(), file.name.slice(0, 200), '', type, new Uint8Array(await file.arrayBuffer()), () => undefined);
  }

  async download(item: Item): Promise<void> {
    const key = this.key();
    if (!key) return;
    try {
      const body = await this.api.request<{ myDataBody: Cipher }>(MY_DATA_BODY, { id: item.id });
      const bytes = await decryptBytes(key, body.myDataBody.iv, body.myDataBody.ct);
      saveBytes(bytes, item.name.replace(/[\\/:*?"<>|\x00-\x1F]/g, '_').slice(0, 200) || 'file');
    } catch (error) {
      this.message.set(messageFor(error));
    }
  }

  rename(item: Item): void {
    const e = this.entries().find((x) => x.id === item.id);
    if (e) this.renaming.set({ ...e });
    this.message.set('');
  }

  renameField(value: string): void {
    const rn = this.renaming();
    if (rn) this.renaming.set({ ...rn, name: value });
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
      const meta = await encryptText(key, JSON.stringify({ name, note: rn.note, size: rn.size, type: rn.type === 'folder' ? 'other' : rn.type } satisfies FileSealed));
      await this.api.request(SAVE_MY_DATA_ITEM, { id: rn.id, parentId: rn.parentId, kind: rn.kind, metaIv: meta.iv, metaCt: meta.ct });
      this.renaming.set(null);
      await this.load();
    } catch (error) {
      this.message.set(messageFor(error));
    }
  }

  async pickMove(item: Item): Promise<void> {
    const e = this.entries().find((x) => x.id === item.id);
    if (!e) return;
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

  /** Every folder the user has, with its path, so the picker can show the destinations. */
  private async allFolders(): Promise<{ id: string | null; label: string }[]> {
    const key = this.key();
    const out: { id: string | null; label: string }[] = [{ id: null, label: t('mydata.home') }];
    if (!key) return out;
    const walk = async (parentId: string | null, path: string): Promise<void> => {
      const data = await this.api.request<{ myDataList: Row[] }>(MY_DATA_LIST, { parentId });
      for (const r of data.myDataList) {
        if (r.kind !== 'folder' || out.length >= 500) continue;
        const e = await this.decodeEntry(key, r);
        if (!e.ok) continue;
        const label = path ? `${path} › ${e.name}` : e.name;
        out.push({ id: r.id, label });
        await walk(r.id, label);
      }
    };
    await walk(null, '');
    return out;
  }

  async copy(item: Item): Promise<void> {
    const key = this.key();
    const e = this.entries().find((x) => x.id === item.id);
    if (!key || !e) return;
    try {
      const body = await this.api.request<{ myDataBody: Cipher }>(MY_DATA_BODY, { id: e.id });
      const bytes = await decryptBytes(key, body.myDataBody.iv, body.myDataBody.ct);
      await this.writeFile(null, e.parentId, `${e.name} (copy)`.slice(0, 200), e.note, e.type as FileSealed['type'], bytes, () => undefined);
      this.message.set('');
    } catch (error) {
      this.message.set(messageFor(error));
    }
  }

  // ---- Passwords ---------------------------------------------------------

  newPassword(): void {
    this.pwEdit.set({ id: '', secret: { title: '', username: '', password: '', notes: '' }, original: '', genLength: 20, reveal: false });
  }

  pwDirty(): boolean {
    const pw = this.pwEdit();
    return !!pw && JSON.stringify(pw.secret) !== pw.original && (pw.id !== '' || JSON.stringify(pw.secret) !== JSON.stringify({ title: '', username: '', password: '', notes: '' }));
  }

  closePassword = (): void => {
    this.pwEdit.set(null);
  };

  pwField(field: keyof Secret, value: string): void {
    const pw = this.pwEdit();
    if (pw) this.pwEdit.set({ ...pw, secret: { ...pw.secret, [field]: value } });
  }

  pwLength(value: string): void {
    const pw = this.pwEdit();
    if (pw) this.pwEdit.set({ ...pw, genLength: Number(value) });
  }

  togglePwReveal(): void {
    const pw = this.pwEdit();
    if (pw) this.pwEdit.set({ ...pw, reveal: !pw.reveal });
  }

  fillGenerated(): void {
    const pw = this.pwEdit();
    if (!pw) return;
    if (!Number.isInteger(pw.genLength) || pw.genLength < PASSWORD_MIN || pw.genLength > PASSWORD_MAX) {
      this.message.set(t('vault.generateRange', { min: PASSWORD_MIN, max: PASSWORD_MAX }));
      return;
    }
    this.pwField('password', generatePassword(pw.genLength));
  }

  async copyPassword(): Promise<void> {
    const pw = this.pwEdit();
    if (!pw) return;
    try {
      await navigator.clipboard.writeText(pw.secret.password);
      this.message.set(t('vault.copied'));
    } catch {
      this.message.set(t('vault.copyFailed'));
    }
  }

  async savePassword(event: Event): Promise<void> {
    event.preventDefault();
    const key = this.key();
    const pw = this.pwEdit();
    if (!key || !pw) return;
    this.busy.set(true);
    try {
      const sealed = await encryptText(key, JSON.stringify(pw.secret));
      await this.api.request(SAVE_VAULT_ENTRY, { id: pw.id || null, iv: sealed.iv, ct: sealed.ct });
      this.pwEdit.set(null);
      this.message.set(t('vault.saved'));
      await this.load();
    } catch (error) {
      this.message.set(messageFor(error));
    } finally {
      this.busy.set(false);
    }
  }

  // ---- SSH keys ----------------------------------------------------------

  newKey(mode: 'generate' | 'import'): void {
    this.keyForm.set({ mode, name: '', notes: '', type: 'ed25519', pem: '' });
    this.message.set('');
  }

  keyFormDirty(): boolean {
    const kf = this.keyForm();
    return !!kf && (kf.name !== '' || kf.notes !== '' || kf.pem !== '');
  }

  closeKeyForm = (): void => {
    this.keyForm.set(null);
  };

  keyFormField(field: 'name' | 'notes' | 'pem' | 'type', value: string): void {
    const kf = this.keyForm();
    if (kf) this.keyForm.set({ ...kf, [field]: field === 'type' ? (value as KeyType) : value });
  }

  async submitKeyForm(event: Event): Promise<void> {
    event.preventDefault();
    const kf = this.keyForm();
    if (!kf) return;
    const name = kf.name.trim();
    if (!name) return;
    if (kf.mode === 'generate') {
      await this.storeKey(name, () => generateKey(kf.type, name), kf.notes, () => this.keyForm.set(null));
    } else {
      await this.storeKey(name, () => Promise.resolve(importPrivateKey(kf.pem, name)), kf.notes, () => this.keyForm.set(null));
    }
  }

  private async storeKey(name: string, make: () => Promise<{ publicKey: string; privateKey: string }>, notes: string, done: () => void): Promise<void> {
    const key = this.key();
    if (!key) return;
    this.busy.set(true);
    try {
      const made = await make();
      const sealed = await encryptText(key, JSON.stringify({ privateKey: made.privateKey, notes } satisfies SshSealed));
      await this.api.request(SAVE_SSH_KEY, { name, publicKey: made.publicKey, iv: sealed.iv, ct: sealed.ct });
      done();
      this.message.set(t('ssh.generated'));
      await this.load();
    } catch (error) {
      this.message.set(this.keyFailure(error));
    } finally {
      this.busy.set(false);
    }
  }

  private keyFailure(error: unknown): string {
    if (error instanceof Error && error.message.startsWith('ssh.')) return t(error.message);
    if (error instanceof Error && error.name === 'NotSupportedError') return t('ssh.unsupported');
    return messageFor(error);
  }

  keyItem(row: KeyRow): Item {
    return { kind: 'ssh', id: row.id, name: row.name, note: '', size: 0, updatedAt: 0, ok: true, badge: 'SSH' };
  }

  keyViewDirty(): boolean {
    const kv = this.keyView();
    return !!kv && kv.notes !== kv.original;
  }

  keyViewNotes(value: string): void {
    const kv = this.keyView();
    if (kv) this.keyView.set({ ...kv, notes: value });
  }

  closeKeyView = (): void => {
    this.keyView.set(null);
  };

  async showPrivate(): Promise<void> {
    const kv = this.keyView();
    const key = this.key();
    if (!kv || !key) return;
    this.busy.set(true);
    try {
      const sealed = JSON.parse(await decryptText(key, kv.row.iv, kv.row.ct)) as SshSealed;
      this.keyView.set({ row: { ...kv.row, sealed }, notes: sealed.notes, original: sealed.notes });
    } catch (error) {
      this.message.set(messageFor(error));
    } finally {
      this.busy.set(false);
    }
  }

  hidePrivate(): void {
    const kv = this.keyView();
    if (kv) this.keyView.set({ row: { ...kv.row, sealed: null }, notes: '', original: '' });
  }

  /** Re-seals the key with the edited notes. The private key itself does not change. */
  async saveKeyNotes(): Promise<void> {
    const kv = this.keyView();
    const key = this.key();
    if (!kv || !key || !kv.row.sealed) return;
    this.busy.set(true);
    try {
      const sealed = await encryptText(key, JSON.stringify({ privateKey: kv.row.sealed.privateKey, notes: kv.notes } satisfies SshSealed));
      await this.api.request(SAVE_SSH_KEY, { id: kv.row.id, name: kv.row.name, publicKey: kv.row.publicKey, iv: sealed.iv, ct: sealed.ct });
      this.message.set(t('ssh.saved'));
      this.keyView.set(null);
      await this.load();
    } catch (error) {
      this.message.set(messageFor(error));
    } finally {
      this.busy.set(false);
    }
  }

  async copyPublic(): Promise<void> {
    const kv = this.keyView();
    if (!kv) return;
    await navigator.clipboard.writeText(kv.row.publicKey);
    this.message.set(t('ssh.copied'));
  }

  savePublic(): void {
    const kv = this.keyView();
    if (!kv) return;
    saveText(`${fileName(kv.row.name)}.pub`, kv.row.publicKey + '\n');
    this.message.set(t('ssh.savedFile'));
  }

  async savePrivate(): Promise<void> {
    const kv = this.keyView();
    const key = this.key();
    if (!kv || !key) return;
    this.busy.set(true);
    try {
      const sealed = kv.row.sealed ?? (JSON.parse(await decryptText(key, kv.row.iv, kv.row.ct)) as SshSealed);
      saveText(fileName(kv.row.name), sealed.privateKey);
      this.message.set(t('ssh.savedPrivate'));
    } catch (error) {
      this.message.set(this.keyFailure(error));
    } finally {
      this.busy.set(false);
    }
  }

  // ---- Delete and sizes --------------------------------------------------

  async remove(item: Item): Promise<void> {
    const count = item.kind === 'folder' ? await this.countBelow(item.id) : 0;
    const question = item.kind === 'folder' && item.ok
      ? t('mydata.confirmDeleteFolder', { name: item.name, count })
      : item.ok ? t('mydata.confirmDelete', { name: item.name }) : t('mydata.confirmDeleteUnreadable');
    if (!confirm(question)) return;
    try {
      if (item.kind === 'password') await this.api.request(DELETE_VAULT_ENTRY, { id: item.id });
      else if (item.kind === 'ssh') await this.api.request(DELETE_SSH_KEY, { id: item.id });
      else await this.api.request(DELETE_MY_DATA_ITEM, { id: item.id });
      this.keyView.set(null);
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

  // ---- Backup and restore of My Data -------------------------------------

  openBackupDialog(mode: 'backup' | 'restore'): void {
    this.clearBackup();
    this.backupMode.set(mode);
  }

  closeBackup(): void {
    this.abort?.abort();
    this.clearBackup();
  }

  /** The backup key comes from the account's own tag, through its own label. Nothing is sent to the server. */
  async backupWithTag(): Promise<void> {
    this.backupMessage.set('');
    this.abort?.abort();
    this.abort = new AbortController();
    this.backupBusy.set(true);
    try {
      const url = await readTagUrl(this.abort.signal);
      const proof = proofFromTagUrl(url, location.origin);
      if (!proof) throw new Error(t('errors.tagNotForService'));
      this.backupKey.set(await deriveMyDataBackupKey(proof.secret));
    } catch (error) {
      if (!(error instanceof NfcCancelled)) this.backupMessage.set(messageFor(error));
    } finally {
      this.backupBusy.set(false);
    }
  }

  async backupByPhone(): Promise<void> {
    this.backupMessage.set('');
    this.abort?.abort();
    this.abort = new AbortController();
    this.backupBusy.set(true);
    try {
      const raw = await requestKeyByPhone(this.api, 'mydata', (q) => this.backupQr.set(q), this.abort.signal);
      this.backupKey.set(await keyFromRaw(raw));
      this.backupQr.set(null);
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) this.backupMessage.set(messageFor(error));
    } finally {
      this.backupQr.set(null);
      this.backupBusy.set(false);
    }
  }

  /** Reads the user's rows, seals them with the backup key and saves each part as its own file. */
  async createBackup(): Promise<void> {
    const key = this.backupKey();
    if (!key) return;
    this.backupBusy.set(true);
    this.backupMessage.set('');
    try {
      const now = new Date();
      const payload = await gatherBackup((query, variables) => this.api.request(query, variables), now);
      const parts = await sealBackup(key, payload);
      stamp(now);
      parts.forEach((part, i) => saveBlob(part, `mydata-backup-${stamp(now)}-part${i + 1}.phpterbak`));
      this.backupMessage.set(t('mydata.backupDone', { count: parts.length }));
    } catch (error) {
      this.backupMessage.set(backupFailure(error));
    } finally {
      this.backupBusy.set(false);
    }
  }

  chooseBackupFiles(event: Event): void {
    const input = event.target as HTMLInputElement;
    this.backupFiles.set(Array.from(input.files ?? []));
  }

  /** Opens the parts with the backup key, then saves the plain contents as one file the user keeps. */
  async decryptBackup(): Promise<void> {
    const key = this.backupKey();
    const vault = this.key();
    if (!key || !vault) return;
    const files = this.backupFiles();
    if (files.length === 0) {
      this.backupMessage.set(t('mydata.backupChooseFiles'));
      return;
    }
    this.backupBusy.set(true);
    try {
      const payload = await readBackupParts(key, files);
      const plain = await readBackup(vault, payload);
      const now = new Date();
      saveText(`mydata-restore-${stamp(now)}.json`, JSON.stringify(plain, null, 2));
      this.backupMessage.set(t('mydata.restoreDone'));
    } catch (error) {
      this.backupMessage.set(backupFailure(error));
    } finally {
      this.backupBusy.set(false);
    }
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

function fileName(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120) || 'key';
}

function saveText(name: string, text: string): void {
  saveBytes(enc.encode(text), name);
}

function saveBytes(bytes: Uint8Array, name: string): void {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'application/octet-stream' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** A timestamp for file names, in UTC, e.g. 20261214-1200. */
function stamp(d: Date): string {
  return d.toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
}

function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function backupFailure(error: unknown): string {
  if (error instanceof Error && (error.message.startsWith('mydata.') || error.message.startsWith('backup.'))) return t(error.message);
  return messageFor(error);
}
