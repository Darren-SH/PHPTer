import { Component, OnDestroy, OnInit, computed, inject, signal } from '@angular/core';
import { HubApi } from './hub-api';
import { messageFor } from './errors';
import { NfcCancelled, nfcSupported, readTagUrl } from './nfc';
import {
  DELETE_MY_DATA_ITEM, DELETE_SSH_KEY, DELETE_VAULT_ENTRY, MOVE_MY_DATA_ITEM, MOVE_SSH_KEY, MOVE_VAULT_ENTRY,
  MARK_DEFAULT_FOLDERS_APPLIED, PENDING_DEFAULT_FOLDERS, MY_DATA_BODY, MY_DATA_LIST, SAVE_MY_DATA_ITEM, SAVE_SSH_KEY, SAVE_VAULT_ENTRY, SET_VAULT_CHECK, SSH_KEYS,
  VAULT_CHECK, VAULT_ENTRIES, DECLARE_ITEM_TYPE } from './queries';
import { proofFromTagUrl } from './tag-proof';
import { ProxyQr, requestKeyByPhone } from './proxy-tap';
import { keyFromRaw } from './tag-keys';
import {
  decryptBytes, decryptText, deriveVaultKey, encryptBytes, encryptText, keyMatchesCheck, makeCheck,
} from './vault-crypto';
import { renderMarkdown } from './my-data-md';
import { generateStandaloneSecret, standaloneKeyWords, standaloneSecretFromWords } from './standalone-backup-key';
import { generatePassword, passwordStrength, PASSWORD_MAX, PASSWORD_MIN } from './password-gen';
import { CONTAINS, Contains, parseContains, placedFits, Placed } from './folder-types';
import { EXPIRY_CHOICES, ExpiryChoice, choiceFor, expiryFor, isExpired } from './api-key';
import { barcodeSupported, QrScanner, startQrScan } from './qr-scan';
import { prepareZXingModule, readBarcodes } from 'zxing-wasm/reader';
import { generateKey, importPrivateKey, KEY_TYPES, KeyType } from './sshkey-crypto';
import { ViewerService } from './viewer';
import {
  deriveMyDataBackupKey, gatherBackup, openBackup as readBackupParts, readBackup, sealBackup,
} from './mydata-backup';
import { TranslatePipe, t } from './i18n';
import { codeAt, encodeMigration, groupDigits, readSetup, readSetups, secondsLeft, SetupRead, OtpSettings, migrationBatch } from './totp';

type Cipher = { iv: string; ct: string };
/** A file's name, note, size and type are sealed together. */
interface FileSealed { name: string; note: string; size: number; type: 'txt' | 'md' | 'other'; contains?: Contains }
/** The default New action for a folder locked to one type. Any-folders are not listed (they keep the menu). SSH folders also offer Import in a split button. */
const LOCKED_ACTIONS: Partial<Record<Contains, string>> = { password: 'newPassword', apikey: 'newApiKey', otp: 'newOtp', txt: 'newTxt', md: 'newMd', ssh: 'generateKey', software: 'newSoftware' };

interface Row { id: string; parentId: string | null; kind: 'folder' | 'file'; metaIv: string; metaCt: string; createdAt: number; updatedAt: number; contains?: string | null; fileType?: string | null }
interface Entry extends Row { name: string; note: string; size: number; type: FileSealed['type'] | 'folder'; ok: boolean; contains: Contains }
interface Secret { title: string; username: string; password: string; notes: string }
/** An authenticator item: the setup values, sealed with the same key as the rest of My Data. */
interface OtpSecret extends OtpSettings { type: 'otp'; title: string; issuer: string; account: string; secret: string }
/** A software key: the product, its licence key and an optional note, sealed with the same key as the rest of My Data. */
interface SoftwareSecret { type: 'software'; title: string; licenceKey: string; notes: string }
interface PwRow {
  apiKey?: boolean; expiresOn?: string | null; itemType?: string; id: string; parentId: string | null; secret: Secret | null; otp: OtpSecret | null; software: SoftwareSecret | null }
interface SshSealed { privateKey: string; notes: string }
interface KeyRow { id: string; parentId: string | null; name: string; publicKey: string; iv: string; ct: string; sealed: SshSealed | null }
type ItemKind = 'folder' | 'file' | 'password' | 'ssh' | 'otp' | 'software';
/** One line of the list. Folders and files are inside folders; passwords and SSH keys are listed in the home folder. */
interface Item { kind: ItemKind; id: string; name: string; note: string; size: number; updatedAt: number; ok: boolean; badge: string; contains?: Contains; apiKey?: boolean; expiresOn?: string | null }
interface Editor { isNew: boolean; id: string | null; parentId: string | null; type: 'txt' | 'md'; name: string; note: string; text: string; original: string; preview: boolean }
interface PwEdit {
  apiKey?: boolean; choice?: ExpiryChoice; date?: string;
  id: string; secret: Secret; original: string; genLength: number; reveal: boolean }
interface KeyForm { mode: 'generate' | 'import'; name: string; notes: string; type: KeyType; pem: string }
interface KeyView { row: KeyRow; notes: string; original: string }
interface TreeNode { id: string; parentId: string | null; name: string; depth: number; contains: Contains }
interface Destination { id: string | null; label: string; depth: number }
interface OtpForm { paste: string; name: string; issuer: string; error: string; invalid: boolean }
/** The software key dialog. id is null for a new key. original is the snapshot used to tell whether anything changed. */
interface SwEdit { id: string | null; parentId: string | null; product: string; licenceKey: string; note: string; reveal: boolean; original: string }

/** The name for an authenticator item with no name typed: "Issuer (account)", or whichever is there. */
function defaultTitle(issuer: string, account: string): string {
  if (issuer && account) return `${issuer} (${account})`;
  return issuer || account || t('mydata.otp.defaultTitle');
}

function keyOf(item: { kind: ItemKind; id: string }): string {
  return `${item.kind}:${item.id}`;
}

const MAX_UPLOAD = 5 * 1024 * 1024;
const IDLE_MS = 10 * 60 * 1000;
const HIDDEN_MS = 5 * 60 * 1000;
const PAGE = 50;
/** Most items one folder copy may make, so a huge folder cannot run away. */
const COPY_MAX = 500;
const enc = new TextEncoder();
const dec = new TextDecoder();

/** My Data: folders, text and Markdown files, other files, passwords and SSH keys in one encrypted vault. */
/** Reads QR codes from a picture in the browser, with ZXing-C++ (WebAssembly) and its harder search. Null when none is found. */
let zxingReady = false;

async function decodeLocally(file: File): Promise<{ text: string | null; error: string }> {
  try {
    if (!zxingReady) {
      // The reader's .wasm is served from this site, beside the app, so the hub's content policy allows it.
      const wasm = new URL('zxing_reader.wasm', document.baseURI).href;
      prepareZXingModule({ overrides: { locateFile: (path: string, prefix: string) => (path.endsWith('.wasm') ? wasm : prefix + path) } });
      zxingReady = true;
    }
    const results = await readBarcodes(file, { tryHarder: true, formats: ['QRCode'] });
    const texts = results.map((r) => r.text).filter((text) => text !== '');
    return { text: texts.length > 0 ? texts.join('\n') : null, error: texts.length > 0 ? '' : 'no QR code found in the picture' };
  } catch (err) {
    return { text: null, error: err instanceof Error ? err.message : String(err) };
  }
}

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
          <section class="lock-card" role="region" [attr.aria-labelledby]="'mydata-lock-title'">
            <h1 id="mydata-lock-title" tabindex="-1">{{ (check() === null ? 'vault.setupTitle' : 'mydata.lockedTitle') | t }}</h1>
            <p class="mute">{{ (check() === null ? 'vault.setupText' : 'mydata.lockedText') | t }}</p>
            <button type="button" class="primary wide" [disabled]="busy() || !nfc" (click)="unlockWithTag()">{{ busy() ? ('vault.waitingForTag' | t) : ('vault.tapTag' | t) }}</button>
            <button type="button" class="wide" [disabled]="busy()" (click)="unlockByPhone()">{{ 'vault.usePhone' | t }}</button>
            @if (qr(); as q) {
              <div class="qr" role="status">
                <a [href]="q.url" class="qr-link" [title]="'vault.qrOpenLink' | t"><img [src]="q.dataUrl" width="220" height="220" [alt]="'vault.qrAlt' | t"></a>
                <p class="mute">{{ 'vault.iphoneQrHint' | t }}</p>
                <p>{{ 'vault.qrScanHint' | t }}</p>
              </div>
            }
            @if (message()) { <p class="message" role="alert">{{ message() }}</p> }
          </section>
        }
      } @else {
        <div class="win" [attr.inert]="modalOpen() ? '' : null">
          <svg class="sprite" aria-hidden="true" focusable="false">
            <symbol id="i-folder" viewBox="0 0 24 24"><path fill="currentColor" d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4.3l2 2.3h8.7A1.5 1.5 0 0 1 21 8.8v8.7a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z"/></symbol>
            <symbol id="i-file" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="1.6" d="M6 3h8l4 4v13a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z M14 3v4h4"/></symbol>
            <symbol id="i-txt" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="1.6" d="M6 3h8l4 4v13a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z M14 3v4h4 M8.5 12h7 M8.5 15h7 M8.5 18h4"/></symbol>
            <symbol id="i-md" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="1.6" d="M6 3h8l4 4v13a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z M14 3v4h4 M7.5 16.5v-6l2 2.5 2-2.5v6 M14.5 10.5v6 M13 15l1.5 1.5L16 15"/></symbol>
            <symbol id="i-key" viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="1.6" d="M14.5 9.5a4 4 0 1 1-3.6 5.8L4 21v-2.5l1.5-1.5 2 0 0-2 2 0 1.6-1.6A4 4 0 0 1 14.5 9.5z M16.5 7.5h.01"/></symbol>
            <symbol id="i-otp" viewBox="0 0 24 24"><circle cx="12" cy="13" r="8" fill="none" stroke="currentColor" stroke-width="1.6"/><path fill="none" stroke="currentColor" stroke-width="1.6" d="M12 13V8.5 M10 2.5h4"/></symbol>
            <symbol id="i-licence" viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="2" fill="none" stroke="currentColor" stroke-width="1.6"/><path fill="none" stroke="currentColor" stroke-width="1.6" d="M7 10h10 M7 14h6"/></symbol>
            <symbol id="i-term" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2" fill="none" stroke="currentColor" stroke-width="1.6"/><path fill="none" stroke="currentColor" stroke-width="1.6" d="M7 9l3 3-3 3 M12.5 15.5H17"/></symbol>
          </svg>
          <div class="titlebar"><span class="title">{{ 'mydata.title' | t }}</span></div>
          <div class="toolbar" role="toolbar" [attr.aria-label]="'mydata.title' | t">
            @if (lockedThing(); as lt) {
              <div class="locked-bar">
                @if (canSplit(lt.contains)) {
                  <div class="menu-wrap">
                    <div class="split">
                      <button type="button" class="primary" (click)="menuAction(lt.action)">{{ 'mydata.newThing' | t: { thing: thingName(lt.contains) } }}</button>
                      <button type="button" class="primary" [attr.aria-expanded]="splitMenu()" [attr.aria-label]="'mydata.moreNewOptions' | t" (click)="splitMenu.set(!splitMenu())">&#9662;</button>
                    </div>
                    @if (splitMenu()) {
                      <div class="menu" role="menu">
                        @if (lt.contains === 'ssh') { <button type="button" role="menuitem" (click)="menuAction('importKey')">{{ 'mydata.importKey' | t }}</button> }
                        @if (canUpload()) { <label class="menu-item">{{ 'mydata.upload' | t }}<input type="file" hidden (change)="upload($event); splitMenu.set(false)"></label> }
                      </div>
                    }
                  </div>
                } @else {
                  <button type="button" class="primary" (click)="menuAction(lt.action)">{{ 'mydata.newThing' | t: { thing: thingName(lt.contains) } }}</button>
                }
                @if (fitsHere({ kind: 'folder' })) { <button type="button" class="secondary" (click)="menuAction('newFolder')">{{ 'mydata.newFolder' | t }}</button> }
              </div>
            } @else {
            <div class="menu-wrap">
              <button type="button" class="primary" [attr.aria-expanded]="newMenu()" (click)="toggleMenu('new')">{{ 'mydata.new' | t }}</button>
              @if (newMenu()) {
                <div class="menu" role="menu">
                  @if (fitsHere({ kind: 'folder' })) { <button type="button" role="menuitem" (click)="menuAction('newFolder')">{{ 'mydata.newFolder' | t }}</button> }
                  @if (fitsHere({ kind: 'file', type: 'txt' })) { <button type="button" role="menuitem" (click)="menuAction('newTxt')">{{ 'mydata.newText' | t }}</button> }
                  @if (fitsHere({ kind: 'file', type: 'md' })) { <button type="button" role="menuitem" (click)="menuAction('newMd')">{{ 'mydata.newMarkdown' | t }}</button> }
                  @if (fitsHere({ kind: 'password' })) { <button type="button" role="menuitem" (click)="menuAction('newPassword')">{{ 'mydata.newPassword' | t }}</button> }
                  @if (fitsHere({ kind: 'apikey' })) { <button type="button" role="menuitem" (click)="menuAction('newApiKey')">{{ 'mydata.newApiKey' | t }}</button> }
                  @if (fitsHere({ kind: 'otp' })) { <button type="button" role="menuitem" (click)="menuAction('newOtp')">{{ 'mydata.newOtp' | t }}</button> }
                  @if (fitsHere({ kind: 'software' })) { <button type="button" role="menuitem" (click)="menuAction('newSoftware')">{{ 'mydata.newSoftware' | t }}</button> }
                  @if (fitsHere({ kind: 'ssh' })) { <button type="button" role="menuitem" (click)="menuAction('generateKey')">{{ 'mydata.generateKey' | t }}</button> }
                  @if (fitsHere({ kind: 'ssh' })) { <button type="button" role="menuitem" (click)="menuAction('importKey')">{{ 'mydata.importKey' | t }}</button> }
                  <label class="menu-item">{{ 'mydata.upload' | t }}<input type="file" hidden (change)="upload($event); newMenu.set(false)"></label>
                </div>
              }
            </div>
            }
            <button type="button" class="phone-only" [attr.aria-expanded]="moreMenu()" (click)="toggleMenu('more')">{{ 'mydata.more' | t }}</button>
            @if (moreMenu()) {
              <div class="menu more" role="menu">
                @if (perItem(); as s) {
                  @if (s.ok) { <button type="button" role="menuitem" (click)="menuAction('openSelected')">{{ 'mydata.open' | t }}</button> }
                  @if (s.kind === 'file' && s.ok && s.badge === 'FILE') { <button type="button" role="menuitem" (click)="menuAction('downloadSelected')">{{ 'mydata.download' | t }}</button> }
                  @if ((s.kind === 'folder' || s.kind === 'file' || s.kind === 'otp') && s.ok) { <button type="button" role="menuitem" (click)="menuAction('renameSelected')">{{ 'mydata.rename' | t }}</button> }
                  @if (s.ok) {
                    <button type="button" role="menuitem" (click)="menuAction('moveSelected')">{{ 'mydata.move' | t }}</button>
                    <button type="button" role="menuitem" (click)="menuAction('copySelected')">{{ 'mydata.copy' | t }}</button>
                  }
                  <button type="button" role="menuitem" class="danger" (click)="menuAction('deleteSelected')">{{ 'mydata.delete' | t }}</button>
                }
                @if (perItem(); as s) {
                  <button type="button" role="menuitem" (click)="menuAction('details')">{{ 'mydata.details' | t }}</button>
                }
                <button type="button" role="menuitem" (click)="openExport()">{{ 'mydata.otp.exportButton' | t }}</button>
                <button type="button" role="menuitem" (click)="menuAction('backupBackup')">{{ 'mydata.backupButton' | t }}</button>
                <button type="button" role="menuitem" (click)="menuAction('backupRestore')">{{ 'mydata.restoreButton' | t }}</button>
                <button type="button" role="menuitem" (click)="menuAction('lock')">{{ 'mydata.lock' | t }}</button>
              </div>
            }
            @if (perItem(); as s) {
              @if (s.ok) { <button type="button" class="hide-phone" (click)="openSelected()">{{ 'mydata.open' | t }}</button> }
              @if (s.kind === 'file' && s.ok && s.badge === 'FILE') { <button type="button" class="hide-phone" (click)="downloadSelected()">{{ 'mydata.download' | t }}</button> }
              @if ((s.kind === 'folder' || s.kind === 'file' || s.kind === 'otp') && s.ok) { <button type="button" class="hide-phone" (click)="renameSelected()">{{ 'mydata.rename' | t }}</button> }
              @if (s.ok) {
                <button type="button" class="hide-phone" (click)="moveSelected()">{{ 'mydata.move' | t }}</button>
                <button type="button" class="hide-phone" (click)="copySelected()">{{ 'mydata.copy' | t }}</button>
              }
              <button type="button" class="danger hide-phone" (click)="deleteSelected()">{{ 'mydata.delete' | t }}</button>
            }
            <span class="spacer"></span>
            <button type="button" class="hide-phone" (click)="openExport()">{{ 'mydata.otp.exportButton' | t }}</button>
            <button type="button" class="hide-phone" (click)="openBackupDialog('backup')">{{ 'mydata.backupButton' | t }}</button>
            <button type="button" class="hide-phone" (click)="openBackupDialog('restore')">{{ 'mydata.restoreButton' | t }}</button>
            <button type="button" (click)="lock()">{{ 'mydata.lock' | t }}</button>
          </div>

          @if (checkedItems().length > 0) {
            <div class="selbar" role="toolbar" [attr.aria-label]="'mydata.selectionActions' | t">
              <span class="sel-count" role="status">{{ selectionText() }}</span>
              <button type="button" (click)="bulkMove()">{{ 'mydata.move' | t }}</button>
              <button type="button" [attr.aria-disabled]="copyReasons().length > 0 ? 'true' : null" [attr.aria-describedby]="barReasons().length > 0 ? 'bar-reasons' : null" (click)="bulkCopy()">{{ 'mydata.copy' | t }}</button>
              <button type="button" [attr.aria-disabled]="downloadReasons().length > 0 ? 'true' : null" [attr.aria-describedby]="barReasons().length > 0 ? 'bar-reasons' : null" (click)="bulkDownload()">{{ 'mydata.download' | t }}</button>
              <button type="button" class="danger" (click)="openBulkDelete()">{{ 'mydata.delete' | t }}</button>
              <button type="button" class="secondary" (click)="clearChecks()">{{ 'mydata.clearSelection' | t }}</button>
              @if (barReasons().length > 0) {
                <ul id="bar-reasons" class="reasons">
                  @for (r of barReasons(); track r) { <li>{{ r }}</li> }
                </ul>
              }
            </div>
          }

          <nav class="crumbs" [attr.aria-label]="'mydata.location' | t">
            <button type="button" class="link" (click)="goTo(-1)" (dragover)="dragOver($event)" (drop)="dropOn(null, $event)">{{ 'mydata.home' | t }}</button>
            @for (c of folder(); track c.id; let i = $index) {
              <span class="mute" aria-hidden="true">›</span>
              <button type="button" class="link" [attr.aria-current]="i === folder().length - 1 ? 'page' : null" (click)="goTo(i)" (dragover)="dragOver($event)" (drop)="dropOn(c.id, $event)">{{ c.name }}</button>
            }
          </nav>

          @if (message()) { <p class="message" role="status">{{ message() }}</p> }

          <div class="body">
            <nav class="tree" [attr.aria-label]="'mydata.folders' | t">
              <ul>
                <li><button type="button" [attr.aria-current]="folder().length === 0 ? 'true' : null" (click)="goTo(-1)" (dragover)="dragOver($event)" (drop)="dropOn(null, $event)"><svg class="ico folder" aria-hidden="true"><use href="#i-folder"/></svg>{{ 'mydata.home' | t }}</button></li>
                <li><button type="button" [attr.aria-current]="recentOnly() ? 'true' : null" (click)="showRecent()">{{ 'mydata.recent' | t }}</button></li>
                @for (node of tree(); track node.id) {
                  <li [style.padding-left.px]="node.depth * 14">
                    <button type="button" [attr.aria-current]="currentId() === node.id ? 'true' : null" (click)="openFolderNode(node.id)" (dragover)="dragOver($event)" (drop)="dropOn(node.id, $event)"><svg class="ico folder" aria-hidden="true"><use href="#i-folder"/></svg>{{ node.name }}</button>
                  </li>
                }
              </ul>
            </nav>

            <section class="files" [attr.aria-label]="'mydata.files' | t">
              <div class="filterbar" role="search">
                <div class="view-switch" role="group" [attr.aria-label]="'mydata.viewLabel' | t">
                  <button type="button" [attr.aria-pressed]="view() === 'list'" (click)="setView('list')">{{ 'mydata.viewList' | t }}</button>
                  <button type="button" [attr.aria-pressed]="view() === 'tiles'" (click)="setView('tiles')">{{ 'mydata.viewTiles' | t }}</button>
                </div>
                <label class="sort-label">{{ 'mydata.sortBy' | t }}
                  <select name="sort" (change)="setSort(val($event))">
                    @for (k of sortKeys; track k) { <option [value]="k" [selected]="k === sortKey()">{{ 'mydata.sort.' + k | t }}</option> }
                  </select>
                </label>
                <button type="button" class="secondary" [attr.aria-pressed]="sortDesc()" (click)="toggleSortDir()">{{ 'mydata.sortReverse' | t }}</button>
                <label class="filter-label">{{ 'mydata.filter' | t }}
                  <input type="search" name="filter" autocomplete="off" [placeholder]="'mydata.filterPlaceholder' | t" [value]="nameFilter()" (input)="nameFilter.set(val($event))" (keydown.escape)="nameFilter.set('')">
                </label>
              </div>
              @if (view() === 'list') {
                <table (keydown)="rowKey($event); typeAhead($event)">
                  <thead><tr>
                    <th scope="col" class="check-col"><label class="check"><input type="checkbox" [checked]="allChecked()" [indeterminate]="someChecked()" (change)="toggleAll()" [attr.aria-label]="'mydata.selectAll' | t"></label></th>
                    <th scope="col">{{ 'mydata.name' | t }}</th><th scope="col" class="cols-hide">{{ 'mydata.size' | t }}</th><th scope="col" class="cols-hide">{{ 'mydata.updated' | t }}</th>
                  </tr></thead>
                  <tbody>
                    @for (it of visibleItems(); track it.kind + it.id) {
                      <tr class="item-row" tabindex="0" draggable="true" (dragstart)="dragStart(it, $event)" (dragend)="dragEnd()" [attr.aria-selected]="isSelected(it)" [class.selected]="isSelected(it)" [class.expired]="expired(it)"
                          (click)="select(it)" (dblclick)="openItem(it)" (keydown.enter)="openItem(it)" (keydown.space)="rowSpace(it, $event)" [title]="it.note">
                        <td class="check-col" (click)="$event.stopPropagation()"><label class="check"><input type="checkbox" [checked]="isChecked(it)" [attr.aria-label]="selectLabel(it)" (click)="rowCheck(it, $event)"></label></td>
                        <td><span class="visually-hidden">{{ kindLabel(it) }} </span><svg class="ico" [class.folder]="it.kind === 'folder'" aria-hidden="true"><use [attr.href]="'#' + iconId(it)"/></svg>{{ it.ok ? it.name : ('mydata.unreadable' | t) }}@if (expired(it)) { <span class="expired-tag">{{ 'mydata.expiredTag' | t }}</span> }</td>
                        <td class="cols-hide mute">{{ it.kind === 'file' ? sizeText(it.size) : '' }}</td>
                        <td class="cols-hide mute">{{ it.updatedAt ? date(it.updatedAt) : '' }}</td>
                      </tr>
                    } @empty {
                      <tr><td colspan="4" class="mute">{{ loading() ? ('common.loading' | t) : (nameFilter().trim() && items().length > 0 ? ('mydata.noMatches' | t) : (recentOnly() ? ('mydata.recentEmpty' | t) : ('mydata.empty' | t))) }}</td></tr>
                    }
                  </tbody>
                </table>
              } @else {
                <ul class="tiles">
                  @for (it of visibleItems(); track it.kind + it.id) {
                    <li class="tile-wrap">
                      <label class="check tile-check"><input type="checkbox" [checked]="isChecked(it)" [attr.aria-label]="selectLabel(it)" (click)="rowCheck(it, $event)"></label>
                      <button type="button" class="tile" draggable="true" (dragstart)="dragStart(it, $event)" (dragend)="dragEnd()" [attr.aria-selected]="isSelected(it)" [class.selected]="isSelected(it)" [class.expired]="expired(it)" [title]="it.note"
                              (click)="select(it)" (dblclick)="openItem(it)" (keydown.enter)="openItem(it)">
                        <svg class="ico big" [class.folder]="it.kind === 'folder'" aria-hidden="true"><use [attr.href]="'#' + iconId(it)"/></svg>
                        <span class="tile-name"><span class="visually-hidden">{{ kindLabel(it) }} </span>{{ it.ok ? it.name : ('mydata.unreadable' | t) }}@if (expired(it)) { <span class="expired-tag">{{ 'mydata.expiredTag' | t }}</span> }</span>
                      </button>
                    </li>
                  } @empty {
                    <li class="mute">{{ loading() ? ('common.loading' | t) : (nameFilter().trim() && items().length > 0 ? ('mydata.noMatches' | t) : ('mydata.empty' | t)) }}</li>
                  }
                </ul>
              }
            </section>

            <aside class="details" [class.sheet]="detailsSheet()" [attr.aria-label]="'mydata.details' | t" (keydown.escape)="detailsSheet() ? closeSheet() : null">
              @if (detailsSheet()) {
                <button type="button" class="sheet-close" (click)="closeSheet()">{{ 'common.close' | t }}</button>
              }
              @if (selected(); as s) {
                @if (otpOf(s); as otp) {
                  <h2>{{ otp.title }}</h2>
                  <p class="mute">{{ 'mydata.otp.detailsKind' | t }}</p>
                  @if (otpSettingsText(otp); as settings) { <p class="hint">{{ settings }}</p> }
                  <div class="otp">
                    <p class="otp-code">
                      @if (otpRevealed()) {
                        <span aria-live="off">{{ otpGrouped() }}</span>
                      } @else {
                        <span aria-hidden="true">••• •••</span><span class="visually-hidden">{{ 'mydata.otp.hiddenText' | t }}</span>
                      }
                    </p>
                    <div class="otp-bar" [class.warn]="otpSeconds() <= 5" aria-hidden="true"><span [style.width.%]="otpSeconds() / otp.period * 100"></span></div>
                    <p class="otp-count" [class.warn]="otpSeconds() <= 5" aria-hidden="true">{{ otpCountText() }}</p>
                    <div class="details-actions">
                      <button type="button" [attr.aria-pressed]="otpRevealed()" [class.pressed]="otpRevealed()" (click)="toggleOtpReveal()">{{ 'mydata.otp.showCode' | t }}</button>
                      <button type="button" class="primary" aria-describedby="otp-copy-note" (click)="copyOtp()">{{ 'mydata.otp.copyCode' | t }}</button>
                      <button type="button" (click)="readOtpTime()">{{ 'mydata.otp.readTime' | t }}</button>
                    </div>
                    <p id="otp-copy-note" class="hint">{{ copyNote() }}</p>
                    <p class="visually-hidden" role="status" aria-live="polite">{{ otpAnnounce() }}</p>
                    <p class="row"><button type="button" class="secondary" (click)="openSetupKey()">{{ 'mydata.otp.setupKey' | t }}</button></p>
                  </div>
                } @else {
                <h2>{{ s.ok ? s.name : ('mydata.unreadable' | t) }}</h2>
                @if (s.note) {
                  <div class="note-box"><strong>{{ 'mydata.noteHeading' | t }}</strong><p>{{ s.note }}</p></div>
                }
                @if (s.kind === 'password' && s.ok) {
                  <p><button type="button" class="secondary" (click)="copyUsername(s)">{{ 'vault.copyUsername' | t }}</button></p>
                }
                @if (softwareOf(s); as sw) {
                  @if (sw.notes) {
                    <div class="note-box"><strong>{{ 'mydata.noteHeading' | t }}</strong><p>{{ sw.notes }}</p></div>
                  }
                  <dl>
                    <dt>{{ 'vault.softwareLicenceKey' | t }}</dt>
                    <dd><span class="mono">{{ softwareRevealed() ? sw.licenceKey : '•••••' }}</span></dd>
                  </dl>
                  <p><button type="button" class="secondary" [attr.aria-pressed]="softwareRevealed()" (click)="toggleSoftwareReveal()">{{ (softwareRevealed() ? 'vault.hide' : 'vault.show') | t }}</button></p>
                }
                <dl>
                  <dt>{{ 'mydata.kind' | t }}</dt><dd>{{ s.badge }}</dd>
                  @if (s.apiKey) {
                    <dt>{{ 'vault.expires' | t }}</dt><dd>{{ s.expiresOn ?? ('vault.expiry.none' | t) }}@if (expired(s)) { <span class="expired-tag">{{ 'mydata.expiredTag' | t }}</span> }</dd>
                  }
                  @if (s.kind === 'folder') {
                    <dt>{{ 'mydata.folderContents' | t }}</dt><dd>{{ containsLabel(s.contains ?? 'any') }}</dd>
                  }
                  @if (s.kind === 'file' || s.kind === 'folder') {
                    <dt>{{ 'mydata.size' | t }}</dt><dd>{{ s.kind === 'file' ? sizeText(s.size) : '' }}</dd>
                    <dt>{{ 'mydata.updated' | t }}</dt><dd>{{ s.updatedAt ? date(s.updatedAt) : '' }}</dd>
                  }
                </dl>
                <div class="details-actions">
                  @if (s.ok) { <button type="button" class="primary" (click)="openSelected()">{{ 'mydata.open' | t }}</button> }
                  @if ((s.kind === 'folder' || s.kind === 'file') && s.ok) { <button type="button" (click)="renameSelected()">{{ 'mydata.rename' | t }}</button> }
                </div>
                }
              } @else {
                <p class="mute">{{ 'mydata.noSelection' | t }}</p>
              }
            </aside>
          </div>

          <div class="statusbar">
            <span>{{ statusText() }}</span>
            <span role="status" class="progress">{{ progress() }}</span>
            <span class="mute">{{ 'mydata.encryptedShort' | t }}</span>
          </div>
        </div>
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
              <section class="standalone" [attr.aria-label]="'mydata.standaloneTitle' | t">
                <h3>{{ 'mydata.standaloneTitle' | t }}</h3>
                @if (mode === 'backup') {
                  @if (standaloneWords(); as words) {
                    <p class="hint">{{ 'mydata.standaloneText' | t }}</p>
                    <p class="words">{{ words.join(' ') }}</p>
                    <label class="inline"><input type="checkbox" [checked]="standaloneWritten()" (change)="standaloneWritten.set($any($event.target).checked)">{{ 'mydata.standaloneWritten' | t }}</label>
                    <p class="row"><button type="button" [disabled]="!standaloneWritten() || backupBusy()" (click)="useStandaloneKey()">{{ 'mydata.standaloneUse' | t }}</button></p>
                  } @else {
                    <p class="row"><button type="button" class="secondary" (click)="makeStandaloneKey()">{{ 'mydata.standaloneGenerate' | t }}</button></p>
                  }
                } @else {
                  <label>{{ 'mydata.standaloneWordsLabel' | t }}
                    <textarea rows="4" class="mono" [value]="standaloneText()" (input)="standaloneText.set(val($event))"></textarea>
                  </label>
                  <p class="row"><button type="button" class="secondary" [disabled]="!standaloneText().trim()" (click)="useStandaloneWords()">{{ 'mydata.standaloneUseWords' | t }}</button></p>
                }
              </section>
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

      @if (folderForm(); as ff) {
        <div class="backdrop" (click)="closeFolderForm()">
          <form class="dialog" role="dialog" aria-modal="true" [attr.aria-label]="'mydata.newFolder' | t" (click)="$event.stopPropagation()" (submit)="submitFolderForm($event)">
            <h2>{{ 'mydata.newFolder' | t }}</h2>
            <label>{{ 'mydata.name' | t }} <input name="folderName" required maxlength="200" [value]="ff.name" (input)="folderForm.set({ ...ff, name: val($event) })"></label>
            <label>{{ 'mydata.folderContents' | t }}
              <select name="contains" (change)="folderForm.set({ ...ff, contains: contentsValue($event) })">
                @for (c of containsOptions; track c) { <option [value]="c" [selected]="c === ff.contains">{{ containsLabel(c) }}</option> }
              </select>
            </label>
            <p class="hint">{{ 'mydata.folderContentsHint' | t }}</p>
            <p class="row">
              <button type="submit">{{ 'common.save' | t }}</button>
              <button type="button" class="secondary" (click)="closeFolderForm()">{{ 'common.cancel' | t }}</button>
            </p>
          </form>
        </div>
      }

      @if (pwEdit(); as pw) {
        <div class="backdrop" (click)="closeGuarded(pwDirty(), closePassword)">
          <form class="dialog" role="dialog" aria-modal="true" [attr.aria-label]="(pw.apiKey ? (pw.id ? 'vault.editApiKey' : 'vault.newApiKey') : (pw.id ? 'vault.editPassword' : 'vault.newPassword')) | t" (click)="$event.stopPropagation()" (submit)="savePassword($event)">
            <h2>{{ (pw.apiKey ? (pw.id ? 'vault.editApiKey' : 'vault.newApiKey') : (pw.id ? 'vault.editPassword' : 'vault.newPassword')) | t }}</h2>
            <label>{{ 'vault.fieldTitle' | t }} <input name="title" required maxlength="200" [value]="pw.secret.title" (input)="pwField('title', val($event))"></label>
            <label>{{ 'vault.fieldUsername' | t }} <input name="username" maxlength="300" [value]="pw.secret.username" (input)="pwField('username', val($event))"></label>
            <label>{{ (pw.apiKey ? 'vault.fieldApiKey' : 'vault.fieldPassword') | t }}
              <input name="password" [type]="pw.reveal ? 'text' : 'password'" autocomplete="off" maxlength="2000" [value]="pw.secret.password" (input)="pwField('password', val($event))" [attr.aria-describedby]="pw.apiKey ? null : 'pw-strength'">
            </label>
            @if (!pw.apiKey) {
            <p id="pw-strength" class="strength" [attr.data-level]="strengthLevel(pw.secret.password)">
              <span class="meter" aria-hidden="true"><span></span></span>
              <span role="status" aria-live="polite">{{ strengthLabel(pw.secret.password) }}</span>
            </p>
            }
            <p class="row">
              <button type="button" class="secondary" (click)="togglePwReveal()">{{ (pw.reveal ? 'vault.hide' : 'vault.show') | t }}</button>
              <button type="button" class="secondary" (click)="copyPassword()">{{ 'vault.copyPassword' | t }}</button>
              <label class="inline">{{ 'vault.generateLength' | t }} <input name="genLength" type="number" min="12" max="128" [value]="pw.genLength" (input)="pwLength(val($event))" class="short"></label>
              <button type="button" class="secondary" (click)="fillGenerated()">{{ 'vault.generate' | t }}</button>
            </p>
            @if (pw.apiKey) {
              <label>{{ 'vault.expires' | t }}
                <select name="expires" (change)="pwChoice(val($event))">
                  @for (c of expiryChoices; track c) {
                    <option [value]="c" [selected]="c === (pw.choice ?? 'none')">{{ 'vault.expiry.' + c | t }}</option>
                  }
                </select>
              </label>
              @if ((pw.choice ?? 'none') === 'custom') {
                <label>{{ 'vault.expiryDate' | t }} <input name="expiryDate" type="date" [value]="pw.date ?? ''" (input)="pwDate(val($event))"></label>
              }
            }
            <label>{{ 'vault.fieldNotes' | t }} <textarea name="notes" rows="2" maxlength="4000" [value]="pw.secret.notes" (input)="pwField('notes', val($event))"></textarea></label>
            <p class="row">
              <button type="submit" [disabled]="busy()">{{ 'common.save' | t }}</button>
              <button type="button" class="secondary" (click)="closeGuarded(pwDirty(), closePassword)">{{ 'common.cancel' | t }}</button>
            </p>
          </form>
        </div>
      }

      @if (swEdit(); as sw) {
        <div class="backdrop" (click)="closeGuarded(swDirty(), closeSoftware)">
          <form class="dialog" role="dialog" aria-modal="true" [attr.aria-label]="(sw.id ? 'vault.editSoftware' : 'vault.newSoftware') | t" (click)="$event.stopPropagation()" (submit)="saveSoftware($event)">
            <h2>{{ (sw.id ? 'vault.editSoftware' : 'vault.newSoftware') | t }}</h2>
            <label>{{ 'vault.softwareProduct' | t }} <input name="product" required maxlength="200" [value]="sw.product" (input)="swField('product', val($event))"></label>
            <label>{{ 'vault.softwareLicenceKey' | t }} <input name="licenceKey" required maxlength="1000" autocomplete="off" spellcheck="false" [type]="sw.reveal ? 'text' : 'password'" [value]="sw.licenceKey" (input)="swField('licenceKey', val($event))"></label>
            <p class="row"><button type="button" class="secondary" (click)="toggleSwReveal()">{{ (sw.reveal ? 'vault.hide' : 'vault.show') | t }}</button></p>
            <label>{{ 'vault.softwareNote' | t }} <textarea name="note" rows="2" maxlength="2000" [value]="sw.note" (input)="swField('note', val($event))"></textarea></label>
            <p class="row">
              <button type="submit" [disabled]="busy()">{{ 'common.save' | t }}</button>
              <button type="button" class="secondary" (click)="closeGuarded(swDirty(), closeSoftware)">{{ 'common.cancel' | t }}</button>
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
        <div class="backdrop" (click)="closeMove()">
          <div class="dialog" role="dialog" aria-modal="true" aria-labelledby="pick-title" aria-describedby="pick-items pick-note" (click)="$event.stopPropagation()" (keydown.escape)="closeMove()">
            <h2 id="pick-title">{{ pickerTitle(mv.length) }}</h2>
            <p id="pick-note" class="hint">{{ 'mydata.pickerNote' | t }}</p>
            <ul id="pick-items" class="picker" role="tree" [attr.aria-label]="'mydata.moveTitle' | t" (keydown)="treeKey($event)">
              @for (f of destinations(); track f.id ?? 'home'; let i = $index) {
                <li role="none">
                  <button type="button" role="treeitem" class="tree-item" [attr.aria-level]="f.depth + 1" [attr.aria-selected]="chosen() !== undefined && chosen()?.id === f.id ? 'true' : 'false'"
                          [attr.aria-current]="isCurrentFolder(f) ? 'location' : null" [attr.aria-labelledby]="'pk-' + (f.id ?? 'home')" [style.padding-left.px]="f.depth * 14 + 8" (click)="chooseDestination(f)" (focus)="treeIndex.set(i)" [attr.tabindex]="i === treeIndex() ? 0 : -1">
                    <span [id]="'pk-' + (f.id ?? 'home')">{{ f.label }}</span>
                  </button>
                </li>
              }
            </ul>
            @if (message()) { <p class="message" role="alert">{{ message() }}</p> }
            <p class="row">
              <button type="button" id="pick-here" class="primary" [attr.aria-disabled]="chosen() === undefined ? 'true' : null" (click)="chosen() === undefined ? null : commitMove()">{{ 'mydata.moveHere' | t }}</button>
              <button type="button" id="pick-cancel" class="secondary" (click)="closeMove()">{{ 'common.cancel' | t }}</button>
            </p>
          </div>
        </div>
      }

      @if (bulkDelete(); as list) {
        <div class="backdrop" (click)="closeBulkDelete()">
          <div class="dialog" role="alertdialog" aria-modal="true" aria-labelledby="del-title" aria-describedby="del-list del-desc" (click)="$event.stopPropagation()" (keydown.escape)="closeBulkDelete()">
            <h2 id="del-title">{{ deleteTitle(list.length) }}</h2>
            <ul id="del-list">
              @for (i of list; track i.kind + i.id) { <li>{{ i.ok ? i.name : ('mydata.unreadable' | t) }}</li> }
            </ul>
            <p id="del-desc" class="hint">{{ 'mydata.bulkDeleteWarning' | t }}</p>
            @if (message()) { <p class="message" role="alert">{{ message() }}</p> }
            <p class="row">
              <button type="button" id="del-cancel" class="secondary" (click)="closeBulkDelete()">{{ 'common.cancel' | t }}</button>
              <button type="button" class="danger" [disabled]="busy()" (click)="confirmBulkDelete()">{{ 'mydata.delete' | t }}</button>
            </p>
          </div>
        </div>
      }

      @if (otpForm(); as f) {
        <div class="backdrop" (click)="closeOtpForm()">
          <form class="dialog" role="dialog" aria-modal="true" aria-labelledby="otp-title" (click)="$event.stopPropagation()" (keydown.escape)="closeOtpForm()" (submit)="saveOtp($event)">
            <h2 id="otp-title">{{ 'mydata.otp.addTitle' | t }}</h2>
            <p id="otp-paste-hint" class="hint">{{ 'mydata.otp.addHint' | t }}</p>
            <label>{{ 'mydata.otp.linkLabel' | t }}
              <textarea id="otp-paste" name="paste" class="mono" rows="3" spellcheck="false" autocomplete="off"
                        [attr.aria-invalid]="f.invalid ? 'true' : null" [attr.aria-describedby]="f.invalid ? 'otp-paste-hint otp-error' : 'otp-paste-hint'"
                        [value]="f.paste" (input)="otpField('paste', val($event))"></textarea>
            </label>
            @if (scanSupported) {
              <p class="row"><button type="button" class="secondary" (click)="scanning() ? stopOtpScan() : startOtpScan()">{{ (scanning() ? 'mydata.otp.scanStop' : 'mydata.otp.scanButton') | t }}</button></p>
              <video id="otp-scan-video" class="scan-video" playsinline muted [hidden]="!scanning()"></video>
            }
            <p class="row"><label>{{ 'mydata.otp.uploadButton' | t }} <input type="file" accept="image/*" (change)="onQrPicture($event)"></label></p>
            @if (scanError()) {
              <p class="message" role="alert">{{ scanNote() }}</p>
              @if (viewer.viewer()?.isAdmin && scanDebug()) {
                <p class="message" role="alert" data-testid="otp-debug" style="white-space: pre-line">{{ scanDebug() }}</p>
              }
            } @else {
              <p class="hint" role="status">{{ scanNote() }}</p>
            }
            <label>{{ 'mydata.otp.nameLabel' | t }}
              <input name="name" maxlength="200" [value]="f.name" (input)="otpField('name', val($event))">
            </label>
            <label>{{ 'mydata.otp.issuerLabel' | t }}
              <input name="issuer" maxlength="200" [value]="f.issuer" (input)="otpField('issuer', val($event))">
            </label>
            @if (f.error) { <p id="otp-error" class="message" role="alert">{{ f.error }}</p> }
            <p class="row">
              <button type="submit" [disabled]="busy()">{{ 'mydata.otp.save' | t }}</button>
              <button type="button" class="secondary" (click)="closeOtpForm()">{{ 'common.cancel' | t }}</button>
            </p>
          </form>
        </div>
      }

      @if (otpRename(); as rn) {
        <div class="backdrop" (click)="closeOtpRename()">
          <form class="dialog" role="dialog" aria-modal="true" aria-labelledby="otp-rename-title" (click)="$event.stopPropagation()" (keydown.escape)="closeOtpRename()" (submit)="applyOtpRename($event)">
            <h2 id="otp-rename-title">{{ 'mydata.renameTitle' | t }}</h2>
            <label>{{ 'mydata.name' | t }}
              <input id="otp-rename-name" name="name" maxlength="200" [value]="rn.name" [attr.aria-invalid]="rn.error ? 'true' : null" [attr.aria-describedby]="rn.error ? 'otp-rename-error' : null" (input)="otpRenameField(val($event))">
            </label>
            @if (rn.error) { <p id="otp-rename-error" class="message" role="alert">{{ rn.error }}</p> }
            <p class="row">
              <button type="submit" [disabled]="busy()">{{ 'mydata.save' | t }}</button>
              <button type="button" class="secondary" (click)="closeOtpRename()">{{ 'common.cancel' | t }}</button>
            </p>
          </form>
        </div>
      }

      @if (otpExport(); as ex) {
        <div class="backdrop">
          <div class="dialog" role="alertdialog" aria-modal="true" aria-labelledby="export-title" aria-describedby="export-text" (click)="$event.stopPropagation()" (keydown.escape)="closeExport()">
            <h2 id="export-title">{{ 'mydata.otp.exportTitle' | t }}</h2>
            <p id="export-text" class="hint">{{ 'mydata.otp.exportText' | t }}</p>
            <p><strong>{{ 'mydata.otp.exportLink' | t }}</strong></p>
            <p class="setup-key">{{ ex.link }}</p>
            <p class="row"><button type="button" id="export-cancel" class="secondary" (click)="closeExport()">{{ 'common.cancel' | t }}</button></p>
          </div>
        </div>
      }

      @if (otpSetup(); as sk) {
        <div class="backdrop">
          <div class="dialog" role="alertdialog" aria-modal="true" aria-labelledby="setup-title" aria-describedby="setup-text" (click)="$event.stopPropagation()" (keydown.escape)="closeSetupKey()">
            <h2 id="setup-title">{{ 'mydata.otp.setupTitle' | t }}</h2>
            <p id="setup-text" class="hint">{{ 'mydata.otp.setupText' | t }}</p>
            <p><strong>{{ 'mydata.otp.setupKeyLabel' | t }}</strong></p>
            <p class="setup-key">{{ sk.secret }}</p>
            <p class="row"><button type="button" id="setup-cancel" class="secondary" (click)="closeSetupKey()">{{ 'common.cancel' | t }}</button></p>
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
    :host { color-scheme: light dark; --bg:#f3f4f6; --win:#fff; --bar:#e9ebef; --line:#d6d9e0; --ink:#1d2330; --mute:#4f5767; --accent:#2f5fd0; --on-accent:#fff; --sel:#dbe6ff; --danger:#a3261a; }
    @media (prefers-color-scheme: dark) { :host { --bg:#16181d; --win:#1f232b; --bar:#2a2f3a; --line:#3a4150; --ink:#e7eaf0; --mute:#b4bccb; --accent:#2f5fd0; --on-accent:#fff; --sel:#2d3d63; --danger:#ff9b8e; } }
    .mydata { font: 16px/1.45 system-ui, sans-serif; color: var(--ink); max-width: 72rem; margin: 1rem auto; padding: 0 .75rem; }
    .mute { color: var(--mute); }
    .message { color: var(--danger); }
    .hint { color: var(--mute); font-size: .9rem; }
    .spacer { flex: 1; }
    button, .menu-item { font: inherit; min-height: 44px; min-width: 44px; padding: 6px 12px; border: 1px solid var(--line); background: var(--win); color: var(--ink); border-radius: 8px; cursor: pointer; }
    button:disabled { opacity: .5; cursor: default; }
    button.primary { background: var(--accent); color: var(--on-accent); border-color: var(--accent); }
    button.danger { color: var(--danger); }
    button.link { border: 0; background: none; padding: 0 6px; min-height: 44px; text-decoration: underline; }
    button:focus-visible, [tabindex]:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
    input, textarea, select { font: inherit; padding: .4rem; width: 100%; box-sizing: border-box; min-height: 44px; background: var(--win); color: var(--ink); border: 1px solid var(--line); border-radius: 6px; }
    input.short { width: 6rem; }
    input[type=file] { min-height: 0; }
    textarea { min-height: 6rem; }
    label { display: grid; gap: .25rem; }
    label.inline { display: inline-flex; align-items: center; gap: .4rem; }
    .lock-card { max-width: 440px; margin: 2.5rem auto; padding: 24px; border: 1px solid var(--line); border-radius: 12px; background: var(--win); display: grid; gap: 12px; }
    .lock-card h1 { font-size: 1.4rem; margin: 0; }
    .wide { width: 100%; }
    .qr { display: grid; gap: .5rem; justify-items: start; }
    .win { background: var(--win); border: 1px solid var(--line); border-radius: 12px; display: flex; flex-direction: column; min-height: 560px; }
    .titlebar { background: var(--bar); padding: 8px 12px; border-bottom: 1px solid var(--line); border-radius: 12px 12px 0 0; }
    .title { display: block; font-weight: 600; text-align: center; }
    .toolbar { display: flex; flex-wrap: wrap; gap: 8px; padding: 8px 12px; border-bottom: 1px solid var(--line); align-items: center; }
    .menu-wrap { position: relative; }
    .menu { position: absolute; top: calc(100% + 4px); left: 0; z-index: 5; min-width: 240px; background: var(--win); border: 1px solid var(--line); border-radius: 10px; padding: 6px; display: grid; gap: 2px; box-shadow: 0 6px 20px rgba(0,0,0,.18); }
    .menu button, .menu .menu-item { width: 100%; text-align: left; border: 0; background: none; }
    .menu.more { right: 12px; left: auto; top: 52px; }
    .phone-only { display: none; }
    .crumbs { padding: 4px 12px; border-bottom: 1px solid var(--line); display: flex; flex-wrap: wrap; gap: 2px; align-items: center; }
    .body { display: grid; grid-template-columns: 200px 1fr 260px; flex: 1; min-height: 0; }
    .tree { border-right: 1px solid var(--line); padding: 10px; overflow: auto; }
    .tree ul { list-style: none; margin: 0; padding: 0; }
    .tree li button { width: 100%; text-align: left; border: 0; background: none; min-height: 44px; }
    .tree button[aria-current=true] { background: var(--sel); }
    .files { overflow-x: auto; min-width: 0; }
    table { width: 100%; border-collapse: collapse; }
    th, td { text-align: left; padding: 0 12px; border-bottom: 1px solid var(--line); }
    th { color: var(--mute); font-weight: 600; font-size: 14px; height: 40px; }
    tr.item-row { height: 48px; cursor: pointer; }
    tr.item-row[aria-selected=true], tr.item-row.selected { background: var(--sel); }
    tr.item-row:focus-visible { outline: 3px solid var(--accent); outline-offset: -3px; }
    .type { display: inline-block; min-width: 30px; text-align: center; font-size: 12px; font-weight: 700; border: 1px solid var(--line); border-radius: 4px; margin-right: 8px; }
    .details { border-left: 1px solid var(--line); padding: 12px 14px; overflow: auto; }
    .details .sheet-close { display: none; margin-bottom: 8px; }
    .details h2 { font-size: 1.1rem; margin: 0 0 8px; overflow-wrap: anywhere; }
    .details dl { margin: 10px 0; }
    .details dt { color: var(--mute); font-size: 13px; margin-top: 8px; }
    .details dd { margin: 0; }
    .note-box { padding: 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--bar); }
    .note-box p { margin: 4px 0 0; }
    .details-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
    .statusbar { border-top: 1px solid var(--line); padding: 6px 12px; color: var(--mute); font-size: 14px; display: flex; justify-content: space-between; gap: 8px; flex-wrap: wrap; border-radius: 0 0 12px 12px; }
    .dialog-backdrop { position: fixed; inset: 0; background: rgba(0,0,0,.5); display: flex; align-items: center; justify-content: center; padding: 12px; z-index: 10; }
    .dialog { background: var(--win); color: var(--ink); border: 1px solid var(--line); border-radius: 12px; width: min(560px, 100%); box-sizing: border-box; max-height: 94vh; overflow: auto; padding: 16px; display: grid; gap: .6rem; }
    .dialog.wide { width: min(980px, 100%); }
    .md-split { display: grid; grid-template-columns: 1fr; gap: .75rem; }
    .md-split textarea { min-height: 40vh; font-family: ui-monospace, monospace; }
    .preview { border: 1px solid var(--line); border-radius: 6px; padding: .75rem; overflow: auto; min-height: 40vh; }
    .md-tabs { display: flex; gap: .5rem; }
    .mono, textarea.mono { font-family: ui-monospace, monospace; font-size: .8rem; }
    .picker { list-style: none; padding: 0; margin: 0; display: grid; gap: 4px; }
    .picker button { width: 100%; text-align: left; }
    .picker li[role=none] { margin: 0; }
    .tree-item[aria-selected=true] { outline: 2px solid CanvasText; outline-offset: -2px; background: var(--sel); }
    .tree-item[aria-current=location] { font-weight: 700; }
    .check { display: flex; align-items: center; justify-content: center; min-width: 44px; min-height: 44px; cursor: pointer; }
    .check input[type=checkbox] { width: 20px; height: 20px; min-height: 0; padding: 0; margin: 0; accent-color: var(--accent); }
    th.check-col, td.check-col { width: 44px; padding: 0; }
    .selbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; padding: 8px 12px; border-bottom: 1px solid var(--line); background: var(--sel); position: sticky; top: 0; z-index: 3; }
    .selbar .sel-count { font-weight: 600; margin-right: auto; }
    .reasons { flex-basis: 100%; margin: 0; padding-left: 1.1rem; font-size: .9rem; color: var(--mute); }
    button[aria-disabled=true] { opacity: .5; cursor: default; }
    .visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
    .progress:empty { display: none; }
    .otp-code { font-size: 2rem; font-weight: 600; letter-spacing: .08em; font-variant-numeric: tabular-nums; margin: 8px 0; }
    .otp-bar { height: 6px; background: var(--line); border-radius: 3px; overflow: hidden; }
    .otp-bar span { display: block; height: 100%; background: var(--accent); transition: width .25s linear; }
    .otp-bar.warn span { background: var(--danger); }
    .otp-count.warn { color: var(--danger); }
    .otp-count { margin: 4px 0 8px; font-size: .9rem; color: var(--mute); }
    button.pressed { background: var(--sel); border: 2px solid var(--ink); }
    .setup-key { font-family: ui-monospace, monospace; user-select: all; overflow-wrap: anywhere; padding: 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--bar); }
    td { overflow-wrap: break-word; }
    .row { display: flex; flex-wrap: wrap; gap: .5rem; align-items: center; }
    .standalone { border-top: 1px solid var(--line); padding-top: 10px; display: grid; gap: .5rem; }
    .standalone h3 { margin: 0; font-size: 1rem; }
    .words { font-family: ui-monospace, monospace; border: 1px solid var(--line); border-radius: 8px; padding: 10px; background: var(--bar); overflow-wrap: anywhere; margin: 0; }
    label.inline input { width: auto; min-height: 0; }
    @media (min-width: 900px) { .md-split { grid-template-columns: 1fr 1fr; } .md-tabs { display: none; } }
    @media (max-width: 899px) { .body { grid-template-columns: 1fr; } .details, .tree { display: none; } }
    @media (max-width: 760px) {
      .mydata { padding: 0; margin: 0; }
      .mydata > h1 { font-size: 1.25rem; margin: .75rem .75rem .25rem; }
      .mydata > .lock-card { margin: 1rem .75rem; }
      .mydata > p { margin: .75rem; }
      .win { border-radius: 0; border: 0; min-height: 100vh; }
      .titlebar, .statusbar { border-radius: 0; }
      .toolbar { flex-wrap: nowrap; }
      .hide-phone, .cols-hide { display: none; }
      .details { display: none; }
      .details.sheet { display: block; position: fixed; inset: 0; z-index: 20; background: var(--win); padding: 16px; border-left: 0; }
      .details.sheet .sheet-close { display: inline-flex; }
      .phone-only { display: inline-flex; }
      .dialog { width: 100%; max-height: 100vh; height: 100vh; border-radius: 0; }
      .dialog.wide { width: 100%; }
    }
    @media (max-width: 360px) { .dialog button { flex: 1 1 40%; } }
  `],
})
export class MyDataPage implements OnInit, OnDestroy {
  readonly scanSupported = barcodeSupported();
  readonly scanning = signal(false);
  readonly scanNote = signal('');
  readonly scanError = signal(false);
  /** Why the last picture read failed. Shown to admins only; display only. */
  readonly scanDebug = signal('');
  private qrScanner: QrScanner | null = null;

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
  /** Text typed in the filter box. Cleared when the folder changes. */
  readonly nameFilter = signal('');
  /** The New folder dialog: its name and what it may hold. */
  readonly folderForm = signal<{ name: string; contains: Contains } | null>(null);
  /** How the file list is drawn: a table (list) or large icons (tiles). Remembered on this device. */
  readonly view = signal<'list' | 'tiles'>(localStorage.getItem('phpter.mydata.view') === 'tiles' ? 'tiles' : 'list');
  readonly entries = signal<Entry[]>([]);
  readonly passwords = signal<PwRow[]>([]);
  readonly keys = signal<KeyRow[]>([]);
  readonly selected = signal<Item | null>(null);

  readonly editor = signal<Editor | null>(null);
  readonly pwEdit = signal<PwEdit | null>(null);
  readonly swEdit = signal<SwEdit | null>(null);
  readonly softwareRevealed = signal(false);
  readonly keyForm = signal<KeyForm | null>(null);
  readonly keyView = signal<KeyView | null>(null);
  /** Set while a discard question is open: the close action to run if the user discards. */
  readonly confirmDiscard = signal<(() => void) | null>(null);
  readonly moving = signal<Item[] | null>(null);
  readonly chosen = signal<Destination | undefined>(undefined);
  readonly destinations = signal<Destination[]>([]);
  /** The folder the Move tree's single Tab stop is on. Arrow keys move it. */
  readonly treeIndex = signal(0);
  /** Items ticked in the list. Keys are kind:id. */
  readonly checked = signal<ReadonlySet<string>>(new Set());
  readonly anchor = signal<string | null>(null);
  readonly bulkDelete = signal<Item[] | null>(null);
  readonly progress = signal('');
  readonly otpForm = signal<OtpForm | null>(null);
  readonly otpSetup = signal<{ secret: string } | null>(null);
  /** The Google export link for every authenticator item, shown once in a dialog. */
  readonly otpExport = signal<{ link: string; count: number } | null>(null);
  /** Renaming an authenticator code changes only its name; the secret and settings stay as they are. */
  readonly otpRename = signal<{ id: string; name: string; error: string } | null>(null);
  /** The current authenticator code, and whole seconds left in its window. Kept only while an item is open. */
  readonly otpCode = signal('');
  readonly otpSeconds = signal(0);
  readonly otpRevealed = signal(false);
  readonly otpAnnounce = signal('');
  readonly renaming = signal<Entry | null>(null);
  readonly newMenu = signal(false);
  /** The arrow part of the SSH folder's split New button. */
  readonly splitMenu = signal(false);
  readonly moreMenu = signal(false);
  /** On a phone the details panel opens full screen from More, so the note can still be read. */
  readonly detailsSheet = signal(false);
  readonly tree = signal<TreeNode[]>([]);
  readonly currentId = computed(() => {
    const f = this.folder();
    return f.length ? f[f.length - 1].id : null;
  });
  readonly statusText = computed(() => {
    const n = this.items().length;
    const count = this.nameFilter().trim()
      ? t('mydata.countFiltered', { shown: this.visibleItems().length, count: n })
      : n === 1 ? t('mydata.countOne') : t('mydata.countMany', { count: n });
    return this.selected() ? `${count} · ${t('mydata.selectedCount', { count: 1 })}` : count;
  });
  readonly backupMode = signal<'backup' | 'restore' | null>(null);
  readonly backupKey = signal<CryptoKey | null>(null);
  readonly backupQr = signal<ProxyQr | null>(null);
  readonly backupFiles = signal<File[]>([]);
  readonly backupBusy = signal(false);
  readonly backupMessage = signal('');
  /** A key made here, not tied to any account or tag. Shown once as words, then only kept while the dialogue is open. */
  readonly standaloneWords = signal<string[] | null>(null);
  readonly standaloneSecret = signal<string | null>(null);
  readonly standaloneWritten = signal(false);
  readonly standaloneText = signal('');

  readonly previewHtml = computed(() => renderMarkdown(this.editor()?.text ?? ''));
  /** The item the per-item buttons act on. They hide while anything is ticked. */
  readonly perItem = computed(() => (this.checked().size === 0 ? this.selected() : null));
  readonly checkedItems = computed<Item[]>(() => this.items().filter((i) => this.checked().has(keyOf(i))));
  /** Items whose name contains the filter text, case ignored. The filter only narrows the list; checks and actions still use every item. */
  readonly sortKeys = ['name', 'type', 'modified'] as const;
  readonly sortKey = signal<'name' | 'type' | 'modified'>('name');
  readonly sortDesc = signal(false);
  /** Items opened this session, newest first. Kept in memory only, so decrypted names are not written to storage. */
  readonly recentOnly = signal(false);
  private readonly recentList = signal<Item[]>([]);
  private dragging: Item[] = [];
  private typed = '';
  private typedAt = 0;

  readonly visibleItems = computed<Item[]>(() => {
    const q = this.nameFilter().trim().toLocaleLowerCase();
    const base = this.recentOnly() ? this.recentList() : this.items();
    const list = q ? base.filter((i) => i.ok && i.name.toLocaleLowerCase().includes(q)) : base;
    return this.sorted(list);
  });
  readonly allChecked = computed(() => {
    const list = this.visibleItems();
    return list.length > 0 && list.every((i) => this.checked().has(keyOf(i)));
  });
  readonly someChecked = computed(() => this.checked().size > 0 && !this.allChecked());
  readonly modalOpen = computed(() => this.moving() !== null || this.bulkDelete() !== null || this.otpForm() !== null || this.otpSetup() !== null || this.otpExport() !== null || this.otpRename() !== null || this.folderForm() !== null);
  readonly otpGrouped = computed(() => (this.otpCode() ? groupDigits(this.otpCode()) : ''));
  readonly otpCountText = computed(() => {
    const left = this.otpSeconds();
    return left <= 5 ? t('mydata.otp.changingIn', { n: left }) : t('mydata.otp.nextIn', { n: left });
  });
  /** Why Download is off for the ticked items. Empty when it is allowed. */
  readonly downloadReasons = computed<string[]>(() => this.checkedItems().flatMap((i): string[] => {
    if (i.kind === 'folder') return [t('mydata.reasonDownloadFolder', { name: i.name })];
    if (i.kind === 'password') return [t('mydata.reasonDownloadPassword', { name: i.name || t('mydata.unreadable') })];
    if (i.kind === 'ssh') return [t('mydata.reasonDownloadSsh', { name: i.name })];
    if (i.kind === 'otp') return [t('mydata.reasonDownloadOtp', { name: i.name })];
    if (i.kind === 'software') return [t('mydata.reasonDownloadSoftware', { name: i.name })];
    return i.ok ? [] : [t('mydata.reasonDownloadUnreadable')];
  }));
  readonly copyReasons = computed<string[]>(() => (this.checkedItems().some((i) => !i.ok) ? [t('mydata.reasonCopyUnreadable')] : []));
  readonly barReasons = computed<string[]>(() => [...new Set([...this.downloadReasons(), ...this.copyReasons()])]);
  readonly selectionText = computed(() => {
    const n = this.checkedItems().length;
    return n === 1 ? t('mydata.selectedOne') : t('mydata.selectedCount', { count: n });
  });
  private opener: HTMLElement | null = null;
  private otpTimer: ReturnType<typeof setInterval> | null = null;
  private otpRevealTimer: ReturnType<typeof setTimeout> | null = null;
  private otpSettings: OtpSettings | null = null;
  private otpSecretValue = '';
  private otpCounter = -1;
  readonly items = computed<Item[]>(() => {
    const out: Item[] = [];
    for (const e of this.entries()) {
      out.push({
        kind: e.kind, id: e.id, name: e.name, note: e.note, size: e.size, updatedAt: e.updatedAt, ok: e.ok, contains: e.contains,
        badge: e.kind === 'folder' ? 'DIR' : !e.ok ? '?' : e.type === 'txt' ? 'TXT' : e.type === 'md' ? 'MD' : 'FILE',
      });
    }
    const here = this.currentId();
    for (const p of this.passwords()) {
      if (p.parentId !== here) continue;
      if (p.otp) {
        out.push({ kind: 'otp', id: p.id, name: p.otp.title, note: '', size: 0, updatedAt: 0, ok: true, badge: 'OTP' });
        continue;
      }
      if (p.software) {
        // The name filter reads the product name only. The licence key is never shown in the list.
        out.push({ kind: 'software', id: p.id, name: p.software.title, note: '', size: 0, updatedAt: 0, ok: true, badge: 'KEY' });
        continue;
      }
      out.push({ kind: 'password', id: p.id, name: p.secret?.title ?? '', note: '', size: 0, updatedAt: 0, ok: p.secret !== null, badge: p.apiKey ? 'API' : p.secret ? 'PWD' : '?', apiKey: !!p.apiKey, expiresOn: p.expiresOn ?? null });
    }
    for (const k of this.keys()) {
      if (k.parentId !== here) continue;
      out.push({ kind: 'ssh', id: k.id, name: k.name, note: '', size: 0, updatedAt: 0, ok: true, badge: 'SSH' });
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
    this.stopOtpScan();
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
    try {
      await this.applyDefaultFolders(key);
    } catch (error) {
      this.message.set(messageFor(error));
    }
    await this.load();
    this.arm(IDLE_MS);
  }

  /**
   * Creates the folders the hub offered this account when it was invited, at the top level of its vault, then tells
   * the hub they are done. Each folder is encrypted here with the account's own key, so the hub never sees it.
   */
  private async applyDefaultFolders(key: CryptoKey): Promise<void> {
    const data = await this.api.request<{ pendingDefaultFolders: { name: string; contains: string }[] }>(PENDING_DEFAULT_FOLDERS);
    const pending = data.pendingDefaultFolders ?? [];
    if (pending.length === 0) return;
    // An earlier run may have stopped part-way, before the hub was told. Folders it already made are not made again.
    const existing = await this.api.request<{ myDataList: Row[] }>(MY_DATA_LIST, { parentId: null });
    const names = new Set<string>();
    for (const r of existing.myDataList) {
      if (r.kind !== 'folder') continue;
      const e = await this.decodeEntry(key, r);
      if (e.ok) names.add(e.name.trim().toLocaleLowerCase());
    }
    for (const f of pending) {
      const name = f.name.slice(0, 200);
      if (names.has(name.trim().toLocaleLowerCase())) continue;
      const contains = parseContains(f.contains);
      const meta = await encryptText(key, JSON.stringify({ name, note: '', size: 0, type: 'other', contains } satisfies FileSealed));
      await this.api.request(SAVE_MY_DATA_ITEM, { parentId: null, kind: 'folder', metaIv: meta.iv, metaCt: meta.ct, contains });
      names.add(name.trim().toLocaleLowerCase());
    }
    await this.api.request(MARK_DEFAULT_FOLDERS_APPLIED);
  }

  anyDirty(): boolean {
    return this.editorDirty() || this.pwDirty() || this.keyFormDirty() || this.keyViewDirty();
  }

  lock(): void {
    if (this.anyDirty()) {
      this.arm(IDLE_MS);
      return;
    }
    this.stopOtp();
    this.otpForm.set(null);
    this.key.set(null);
    this.entries.set([]);
    this.passwords.set([]);
    this.keys.set([]);
    this.selected.set(null);
    this.clearChecks();
    this.moving.set(null);
    this.bulkDelete.set(null);
    this.editor.set(null);
    this.pwEdit.set(null);
    this.keyForm.set(null);
    this.keyView.set(null);
    this.clearBackup();
    if (this.timer) clearTimeout(this.timer);
    // The lock card is shown now. Move focus to its heading, so a keyboard user is not left on a control that is gone.
    setTimeout(() => document.getElementById('mydata-lock-title')?.focus());
  }

  private clearBackup(): void {
    this.backupMode.set(null);
    this.backupKey.set(null);
    this.backupQr.set(null);
    this.backupFiles.set([]);
    this.backupMessage.set('');
    this.standaloneWords.set(null);
    this.standaloneSecret.set(null);
    this.standaloneWritten.set(false);
    this.standaloneText.set('');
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
      this.passwords.set(await this.loadPasswords(key));
      await this.reconcileTypes(data.myDataList);
      this.keys.set(await this.loadKeys());
      this.selected.set(null);
      this.stopOtp();
      this.checked.set(new Set([...this.checked()].filter((k) => this.items().some((i) => keyOf(i) === k))));
      await this.loadTree();
    } catch (error) {
      this.message.set(messageFor(error));
    } finally {
      this.loading.set(false);
    }
  }

  private async loadPasswords(key: CryptoKey): Promise<PwRow[]> {
    const out: PwRow[] = [];
    for (let offset = 0; offset < 1000; offset += PAGE) {
      const data = await this.api.request<{ vaultEntries: { total: number; items: { id: string; parentId: string | null; iv: string; ct: string; apiKey: boolean; expiresOn: string | null; itemType: string }[] } }>(
        VAULT_ENTRIES, { offset, limit: PAGE },
      );
      for (const item of data.vaultEntries.items) {
        const parentId = item.parentId ?? null;
        try {
          const value = JSON.parse(await decryptText(key, item.iv, item.ct)) as Secret | OtpSecret | SoftwareSecret;
          if ((value as OtpSecret).type === 'otp') out.push({ id: item.id, parentId, secret: null, otp: value as OtpSecret, software: null, apiKey: item.apiKey, expiresOn: item.expiresOn, itemType: item.itemType });
          else if ((value as SoftwareSecret).type === 'software') out.push({ id: item.id, parentId, secret: null, otp: null, software: value as SoftwareSecret, apiKey: item.apiKey, expiresOn: item.expiresOn, itemType: item.itemType });
          else out.push({ id: item.id, parentId, secret: value as Secret, otp: null, software: null, apiKey: item.apiKey, expiresOn: item.expiresOn, itemType: item.itemType });
        } catch {
          out.push({ id: item.id, parentId, secret: null, otp: null, software: null });
        }
      }
      if (offset + PAGE >= data.vaultEntries.total) break;
    }
    return out;
  }

  private async loadKeys(): Promise<KeyRow[]> {
    const out: KeyRow[] = [];
    for (let offset = 0; offset < 1000; offset += PAGE) {
      const data = await this.api.request<{ sshKeys: { total: number; items: { id: string; parentId: string | null; name: string; publicKey: string; iv: string; ct: string }[] } }>(
        SSH_KEYS, { offset, limit: PAGE },
      );
      for (const k of data.sshKeys.items) out.push({ ...k, parentId: k.parentId ?? null, sealed: null });
      if (offset + PAGE >= data.sshKeys.total) break;
    }
    return out;
  }

  /**
   * Declares to the hub the types the browser has worked out, where the hub has none or a different one. Rows from before
   * the hub kept types get theirs here. A failed declare is tried again on the next load.
   */
  private async reconcileTypes(rows: Row[]): Promise<void> {
    const declare = async (kind: 'mydata' | 'vault', id: string, itemType: string): Promise<void> => {
      try {
        await this.api.request(DECLARE_ITEM_TYPE, { kind, id, itemType });
      } catch {
        // Left for the next load.
      }
    };
    for (const r of rows) {
      const e = this.entries().find((x) => x.id === r.id);
      if (!e?.ok) continue;
      if (e.kind === 'folder') {
        if ((r.contains ?? 'any') !== e.contains) await declare('mydata', r.id, e.contains);
      } else if ((r.fileType ?? 'other') !== e.type) {
        await declare('mydata', r.id, e.type);
      }
    }
    for (const p of this.passwords()) {
      if (!p.itemType || (p.secret === null && p.otp === null && p.software === null)) continue;
      const wanted = p.software ? 'software' : p.otp ? 'otp' : p.apiKey ? 'apikey' : 'password';
      if (p.itemType !== wanted) await declare('vault', p.id, wanted);
    }
  }

  private async decodeEntry(key: CryptoKey, r: Row): Promise<Entry> {
    try {
      const s = JSON.parse(await decryptText(key, r.metaIv, r.metaCt)) as FileSealed;
      return { ...r, name: s.name, note: s.note, size: s.size, type: r.kind === 'folder' ? 'folder' : s.type, ok: true, contains: r.kind === 'folder' ? parseContains(s.contains) : 'any' };
    } catch {
      return { ...r, name: '', note: '', size: 0, type: 'other', ok: false, contains: 'any' };
    }
  }

  goTo(index: number): void {
    this.recentOnly.set(false);
    this.folder.update((f) => f.slice(0, index + 1));
    this.clearChecks();
    this.nameFilter.set('');
    void this.load();
  }

  clearChecks(): void {
    this.checked.set(new Set());
    this.anchor.set(null);
  }

  /** Ticks or unticks one row. Shift takes the range from the last row ticked; plain click toggles one. */
  applyCheck(item: Item, range: boolean): void {
    const list = this.items();
    const next = new Set(this.checked());
    const k = keyOf(item);
    const index = list.findIndex((i) => keyOf(i) === k);
    const anchorIndex = list.findIndex((i) => keyOf(i) === this.anchor());
    if (range && anchorIndex >= 0 && index >= 0) {
      const turnOn = !next.has(k);
      const [from, to] = anchorIndex < index ? [anchorIndex, index] : [index, anchorIndex];
      for (let i = from; i <= to; i++) {
        if (turnOn) next.add(keyOf(list[i]));
        else next.delete(keyOf(list[i]));
      }
    } else {
      if (next.has(k)) next.delete(k);
      else next.add(k);
      this.anchor.set(k);
    }
    this.checked.set(next);
  }

  toggleAll(): void {
    if (this.allChecked()) this.clearChecks();
    else this.checked.set(new Set([...this.checked(), ...this.visibleItems().map(keyOf)]));
  }

  /** What a folder holds, by its id (null = Home, which holds anything). */
  private containsOf(parentId: string | null): Contains {
    if (parentId === null) return 'any';
    return this.tree().find((n) => n.id === parentId)?.contains ?? 'any';
  }

  /** Sets a message and returns true when the item may not go in that folder. */
  private refuseIn(parentId: string | null, what: Placed): boolean {
    const contains = this.containsOf(parentId);
    if (placedFits(contains, what)) return false;
    this.message.set(what.kind === 'folder' ? t('mydata.noFoldersHere') : t('mydata.wrongFolder', { kind: t('mydata.takes.' + contains) }));
    return true;
  }

  /** Whether the current folder may take this kind of item. Used to hide menu entries it would refuse. */
  /** In a folder locked to one type, the New action for that type. Null for an any-folder (it keeps the menu). */
  lockedThing(): { contains: Contains; action: string } | null {
    const contains = this.containsOf(this.currentParent());
    const action = LOCKED_ACTIONS[contains];
    return action ? { contains, action } : null;
  }

  thingName(contains: Contains): string {
    return t('mydata.thing.' + contains);
  }

  /** Folders with more than one New action (SSH keys, and files that can be uploaded) get a split button. */
  canSplit(contains: Contains): boolean {
    return contains === 'ssh' || contains === 'txt' || contains === 'md';
  }

  /** Files can be uploaded into text and Markdown folders only. */
  canUpload(): boolean {
    const contains = this.containsOf(this.currentParent());
    return contains === 'txt' || contains === 'md';
  }

  fitsHere(what: Placed): boolean {
    return placedFits(this.containsOf(this.currentParent()), what);
  }

  /** An API key whose expiry date has passed. Shown with a label and a stripe, never by colour alone. */
  expired(it: Item): boolean {
    return isExpired(it.expiresOn);
  }

  private placedOf(item: Item): Placed {
    if (item.kind === 'folder') return { kind: 'folder' };
    if (item.kind === 'password') return item.apiKey ? { kind: 'apikey' } : { kind: 'password' };
    if (item.kind === 'otp') return { kind: 'otp' };
    if (item.kind === 'ssh') return { kind: 'ssh' };
    if (item.kind === 'software') return { kind: 'software' };
    return { kind: 'file', type: item.badge === 'MD' ? 'md' : item.badge === 'TXT' ? 'txt' : 'other' };
  }

  readonly expiryChoices = EXPIRY_CHOICES;
  readonly containsOptions = CONTAINS;
  containsLabel(c: Contains): string {
    return t('mydata.contains.' + c);
  }
  contentsValue(event: Event): Contains {
    return parseContains(this.val(event));
  }

  setView(v: 'list' | 'tiles'): void {
    this.view.set(v);
    try { localStorage.setItem('phpter.mydata.view', v); } catch { /* private mode: the choice lasts this visit only */ }
  }

  /** The sprite symbol for an item: folders, passwords, codes, SSH keys, and text, Markdown or other files. */
  iconId(it: Item): string {
    if (it.kind === 'folder') return 'i-folder';
    if (it.kind === 'password') return 'i-key';
    if (it.kind === 'otp') return 'i-otp';
    if (it.kind === 'software') return 'i-licence';
    if (it.kind === 'ssh') return 'i-term';
    if (!it.ok) return 'i-file';
    return it.badge === 'MD' ? 'i-md' : it.badge === 'TXT' ? 'i-txt' : 'i-file';
  }

  /** 0 for an empty password, else 1 (weak) to 4 (strong). Drives the meter's width. */
  strengthLevel(password: string): number {
    return passwordStrength(password);
  }

  strengthLabel(password: string): string {
    const level = passwordStrength(password);
    if (level === 0) return '';
    return t(['', 'vault.strengthWeak', 'vault.strengthFair', 'vault.strengthGood', 'vault.strengthStrong'][level]);
  }

  isChecked(item: Item): boolean {
    return this.checked().has(keyOf(item));
  }

  selectLabel(item: Item): string {
    return t('mydata.selectItem', { name: item.ok ? item.name : t('mydata.unreadable') });
  }

  kindLabel(item: Item): string {
    const names: Record<string, string> = {
      DIR: 'mydata.kindFolder', PWD: 'mydata.kindPassword', SSH: 'mydata.kindSsh', TXT: 'mydata.kindText',
      MD: 'mydata.kindMarkdown', FILE: 'mydata.kindFile', OTP: 'mydata.kindOtp', API: 'mydata.kindApiKey', KEY: 'mydata.kindSoftware',
    };
    return names[item.badge] ? t(names[item.badge]) : '';
  }

  /** Ticks in the list are for bulk work. Narrow screens also open the details sheet, which takes focus. */
  select(item: Item): void {
    this.opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    this.selected.set(item);
    this.noteRecent(item);
    this.stopOtp();
    this.softwareRevealed.set(false);
    if (item.kind === 'otp') this.startOtp(item);
    if (typeof window !== 'undefined' && window.matchMedia('(max-width: 760px)').matches) {
      this.detailsSheet.set(true);
      setTimeout(() => document.querySelector<HTMLElement>('.details.sheet .sheet-close')?.focus());
    }
  }

  closeSheet(): void {
    this.detailsSheet.set(false);
    this.restoreFocus();
  }

  /** Puts focus back on the control that opened a dialog, once it has closed. */
  private restoreFocus(): void {
    const el = this.opener;
    this.opener = null;
    setTimeout(() => {
      if (el?.isConnected) el.focus();
    });
  }

  /** Focus on the first safe control when a dialog opens (its Cancel button). */
  private focusCancel(id: string): void {
    setTimeout(() => document.getElementById(id)?.focus());
  }

  rowCheck(item: Item, event: MouseEvent): void {
    event.stopPropagation();
    this.applyCheck(item, event.shiftKey);
  }

  /** Space on the row itself. Space on the checkbox is the checkbox's own click, so it is left alone. */
  rowSpace(item: Item, event: Event): void {
    if (event.target !== event.currentTarget || !(event instanceof KeyboardEvent)) return;
    event.preventDefault();
    this.applyCheck(item, event.shiftKey);
  }

  isSelected(item: Item): boolean {
    const s = this.selected();
    return s !== null && s.kind === item.kind && s.id === item.id;
  }


  toggleMenu(which: 'new' | 'more'): void {
    if (which === 'new') {
      this.newMenu.update((v) => !v);
      this.moreMenu.set(false);
    } else {
      this.moreMenu.update((v) => !v);
      this.newMenu.set(false);
    }
  }

  /** One place for every menu entry, so each closes its menu and runs its action on this component. */
  menuAction(name: string): void {
    this.newMenu.set(false);
    this.moreMenu.set(false);
    switch (name) {
      case 'newFolder': this.newFolder(); break;
      case 'newTxt': this.newText('txt'); break;
      case 'newMd': this.newText('md'); break;
      case 'newPassword': this.newPassword(); break;
      case 'newApiKey': this.newApiKey(); break;
      case 'newOtp': this.openOtpForm(); break;
      case 'newSoftware': this.newSoftware(); break;
      case 'generateKey': this.newKey('generate'); break;
      case 'importKey': this.newKey('import'); break;
      case 'openSelected': this.openSelected(); break;
      case 'downloadSelected': this.downloadSelected(); break;
      case 'renameSelected': this.renameSelected(); break;
      case 'moveSelected': this.moveSelected(); break;
      case 'copySelected': this.copySelected(); break;
      case 'deleteSelected': this.deleteSelected(); break;
      case 'backupBackup': this.openBackupDialog('backup'); break;
      case 'backupRestore': this.openBackupDialog('restore'); break;
      case 'details': this.detailsSheet.set(true); break;
      case 'lock': this.lock(); break;
      default: break;
    }
  }

  openSelected(): void {
    const s = this.selected();
    if (s) void this.openItem(s);
  }

  downloadSelected(): void {
    const s = this.selected();
    if (s) void this.download(s);
  }

  renameSelected(): void {
    const s = this.selected();
    if (s) this.rename(s);
  }

  moveSelected(): void {
    const s = this.selected();
    if (s) this.pickMove([s]);
  }

  copySelected(): void {
    const s = this.selected();
    if (s) void this.copyItems([s]);
  }

  deleteSelected(): void {
    const s = this.selected();
    if (s) void this.remove(s);
  }

  /** Opens a folder from the tree: its breadcrumb is every folder from the top down to it. */
  openFolderNode(id: string): void {
    this.recentOnly.set(false);
    this.clearChecks();
    this.nameFilter.set('');
    const byId = new Map(this.tree().map((n) => [n.id, n]));
    const trail: { id: string; name: string }[] = [];
    let cursor: string | null = id;
    for (let guard = 0; cursor !== null && guard < 1000; guard++) {
      const node = byId.get(cursor);
      if (!node) break;
      trail.unshift({ id: node.id, name: node.name });
      cursor = node.parentId;
    }
    this.folder.set(trail);
    void this.load();
  }

  /** The folder tree, in name order, depth first. Walks the folders the user owns. */
  private async loadTree(): Promise<void> {
    const key = this.key();
    if (!key) return;
    const out: TreeNode[] = [];
    const walk = async (parentId: string | null, depth: number): Promise<void> => {
      const data = await this.api.request<{ myDataList: Row[] }>(MY_DATA_LIST, { parentId });
      const folders: Entry[] = [];
      for (const r of data.myDataList) {
        if (r.kind !== 'folder') continue;
        const e = await this.decodeEntry(key, r);
        if (e.ok) folders.push(e);
      }
      folders.sort((a, b) => a.name.localeCompare(b.name));
      for (const f of folders) {
        if (out.length >= 500) return;
        out.push({ id: f.id, parentId: f.parentId, name: f.name, depth, contains: f.contains });
        await walk(f.id, depth + 1);
      }
    };
    await walk(null, 0);
    this.tree.set(out);
  }

  async openItem(item: Item): Promise<void> {
    if (!item.ok && item.kind !== 'ssh') return;
    if (item.kind === 'folder') {
      this.clearChecks();
      this.folder.update((f) => [...f, { id: item.id, name: item.name }]);
      await this.load();
    } else if (item.kind === 'file') {
      const e = this.entries().find((x) => x.id === item.id);
      if (!e) return;
      if (e.type === 'other') await this.download(item);
      else await this.openText(e);
    } else if (item.kind === 'software') {
      const sw = this.softwareOf(item);
      if (sw) this.swEdit.set({ id: item.id, parentId: null, product: sw.title, licenceKey: sw.licenceKey, note: sw.notes, reveal: false, original: this.swSnap(sw.title, sw.licenceKey, sw.notes) });
    } else if (item.kind === 'password') {
      const p = this.passwords().find((x) => x.id === item.id);
      if (p?.secret) {
        const c = choiceFor(p.expiresOn);
        this.pwEdit.set({ id: p.id, secret: { ...p.secret }, original: this.pwSnap(p.secret, c), genLength: 20, reveal: false, apiKey: !!p.apiKey, choice: c.choice, date: c.date });
      }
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
    this.opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    this.folderForm.set({ name: '', contains: 'any' });
  }

  closeFolderForm(): void {
    this.folderForm.set(null);
    this.restoreFocus();
  }

  submitFolderForm(event: Event): void {
    event.preventDefault();
    const f = this.folderForm();
    if (!f) return;
    this.folderForm.set(null);
    void this.saveNewFolder(f.name, f.contains);
  }

  private async saveNewFolder(name: string, contains: Contains): Promise<void> {
    const key = this.key();
    const trimmed = name.trim();
    if (!key) return;
    if (trimmed === '' || trimmed.length > 200) {
      this.message.set(t('mydata.nameRules'));
      return;
    }
    if (this.refuseIn(this.currentParent(), { kind: 'folder' })) return;
    try {
      const meta = await encryptText(key, JSON.stringify({ name: trimmed, note: '', size: 0, type: 'other', contains } satisfies FileSealed));
      await this.api.request(SAVE_MY_DATA_ITEM, { parentId: this.currentParent(), kind: 'folder', metaIv: meta.iv, metaCt: meta.ct, contains });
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
    if (id === null && this.refuseIn(parentId, { kind: 'file', type: type === 'md' ? 'md' : type === 'txt' ? 'txt' : 'other' })) return;
    this.busy.set(true);
    try {
      const meta = await encryptText(key, JSON.stringify({ name, note, size: bytes.byteLength, type } satisfies FileSealed));
      const body = await encryptBytes(key, bytes);
      await this.api.request(SAVE_MY_DATA_ITEM, { id, parentId, kind: 'file', metaIv: meta.iv, metaCt: meta.ct, bodyIv: body.iv, bodyCt: body.ct, fileType: type });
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
    if (item.kind === 'otp') {
      const otp = this.otpOf(item);
      if (!otp) return;
      this.opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      this.otpRename.set({ id: item.id, name: otp.title, error: '' });
      setTimeout(() => document.getElementById('otp-rename-name')?.focus());
      return;
    }
    const e = this.entries().find((x) => x.id === item.id);
    if (e) this.renaming.set({ ...e });
    this.message.set('');
  }

  closeOtpRename(): void {
    this.otpRename.set(null);
    this.restoreFocus();
  }

  otpRenameField(value: string): void {
    const r = this.otpRename();
    if (r) this.otpRename.set({ ...r, name: value, error: '' });
  }

  /** Re-seals the authenticator item with the new name. The secret and settings are copied unchanged. */
  async applyOtpRename(event: Event): Promise<void> {
    event.preventDefault();
    const r = this.otpRename();
    const key = this.key();
    if (!r || !key) return;
    const name = r.name.trim();
    if (name === '' || name.length > 200) {
      this.otpRename.set({ ...r, error: t('mydata.nameRules') });
      setTimeout(() => document.getElementById('otp-rename-name')?.focus());
      return;
    }
    const row = this.passwords().find((x) => x.id === r.id);
    if (!row?.otp) return;
    this.busy.set(true);
    try {
      const sealed = await encryptText(key, JSON.stringify({ ...row.otp, title: name } satisfies OtpSecret));
      await this.api.request(SAVE_VAULT_ENTRY, { id: r.id, iv: sealed.iv, ct: sealed.ct, itemType: 'otp' });
      this.otpRename.set(null);
      this.restoreFocus();
      this.message.set(t('mydata.otp.renamed'));
      await this.load();
    } catch (error) {
      this.otpRename.set({ ...r, error: messageFor(error) });
    } finally {
      this.busy.set(false);
    }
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
      const meta = await encryptText(key, JSON.stringify({ name, note: rn.note, size: rn.size, type: rn.type === 'folder' ? 'other' : rn.type, ...(rn.kind === 'folder' ? { contains: rn.contains } : {}) } satisfies FileSealed));
      await this.api.request(SAVE_MY_DATA_ITEM, { id: rn.id, parentId: rn.parentId, kind: rn.kind, metaIv: meta.iv, metaCt: meta.ct });
      this.renaming.set(null);
      await this.load();
    } catch (error) {
      this.message.set(messageFor(error));
    }
  }

  /** Opens the move picker for these items. */
  pickMove(list: Item[]): void {
    this.opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    this.moving.set(list);
    this.chosen.set(undefined);
    this.destinations.set(this.destinationsFor(list));
    this.treeIndex.set(0);
    this.focusCancel('pick-cancel');
  }

  bulkMove(): void {
    this.pickMove(this.checkedItems());
  }

  /** Picks a destination; Move here commits it. */
  chooseDestination(dest: Destination): void {
    this.chosen.set(dest);
  }

  /** Arrow keys, Home and End move between folders in the Move tree. Enter or Space chooses (the button's click). */
  treeKey(event: KeyboardEvent): void {
    const count = this.destinations().length;
    let next: number | null = null;
    if (event.key === 'ArrowDown') next = this.treeIndex() + 1;
    else if (event.key === 'ArrowUp') next = this.treeIndex() - 1;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = count - 1;
    if (next === null || count === 0) return;
    event.preventDefault();
    next = Math.max(0, Math.min(count - 1, next));
    this.treeIndex.set(next);
    const buttons = (event.currentTarget as HTMLElement).querySelectorAll<HTMLButtonElement>('button[role="treeitem"]');
    buttons[next]?.focus();
  }

  /** Up and Down move between item rows in the list view. */
  rowKey(event: KeyboardEvent): void {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const row = (event.target as HTMLElement).closest('tr.item-row');
    if (!row) return;
    event.preventDefault();
    const rows = Array.from((event.currentTarget as HTMLElement).querySelectorAll<HTMLElement>('tbody tr.item-row'));
    const i = rows.indexOf(row as HTMLElement);
    rows[event.key === 'ArrowDown' ? i + 1 : i - 1]?.focus();
  }

  closeMove(): void {
    this.moving.set(null);
    this.chosen.set(undefined);
    this.restoreFocus();
  }

  /** Moves each item to the chosen folder, then clears the ticks. A folder cannot go into itself (the server checks). */
  /** Moves items to a folder (null is Home), one request each. */
  private async sendMoves(list: Item[], destId: string | null): Promise<void> {
    for (const item of list) {
      const mutation = item.kind === 'password' || item.kind === 'otp' || item.kind === 'software' ? MOVE_VAULT_ENTRY : item.kind === 'ssh' ? MOVE_SSH_KEY : MOVE_MY_DATA_ITEM;
      await this.api.request(mutation, { id: item.id, parentId: destId });
    }
  }

  setSort(value: string): void {
    if ((this.sortKeys as readonly string[]).includes(value)) this.sortKey.set(value as 'name' | 'type' | 'modified');
  }

  toggleSortDir(): void {
    this.sortDesc.update((d) => !d);
  }

  /** Folders first, then by the chosen key. */
  private sorted(list: Item[]): Item[] {
    const dir = this.sortDesc() ? -1 : 1;
    const key = this.sortKey();
    const cmp = (a: Item, b: Item): number => {
      if (key === 'modified') return (a.updatedAt - b.updatedAt) * dir;
      if (key === 'type') return (this.kindLabel(a).localeCompare(this.kindLabel(b)) || a.name.localeCompare(b.name, undefined, { numeric: true })) * dir;
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }) * dir;
    };
    return [...list].sort((a, b) => (a.kind === 'folder' ? 0 : 1) - (b.kind === 'folder' ? 0 : 1) || cmp(a, b));
  }

  /** Focuses the first row whose name starts with the letters typed quickly. Ignored while a field has focus. */
  typeAhead(event: KeyboardEvent): void {
    if (event.key.length !== 1 || event.key === ' ' || event.ctrlKey || event.metaKey || event.altKey) return;
    if ((event.target as HTMLElement).closest('input,textarea,select')) return;
    const now = Date.now();
    this.typed = (now - this.typedAt > 800 ? '' : this.typed) + event.key.toLocaleLowerCase();
    this.typedAt = now;
    const index = this.visibleItems().findIndex((i) => i.ok && i.name.toLocaleLowerCase().startsWith(this.typed));
    if (index < 0) return;
    event.preventDefault();
    const rows = (event.currentTarget as HTMLElement).querySelectorAll<HTMLElement>('tbody tr.item-row');
    rows[index]?.focus();
  }

  showRecent(): void {
    this.clearChecks();
    this.nameFilter.set('');
    this.recentOnly.set(true);
  }

  private noteRecent(item: Item): void {
    const key = keyOf(item);
    this.recentList.update((list) => [item, ...list.filter((i) => keyOf(i) !== key)].slice(0, 25));
  }

  /** Drag starts with the ticked items if the dragged row is ticked, otherwise just that item. */
  dragStart(item: Item, event: DragEvent): void {
    this.dragging = this.checked().has(keyOf(item)) ? this.checkedItems() : [item];
    if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
  }

  dragEnd(): void {
    this.dragging = [];
  }

  dragOver(event: DragEvent): void {
    if (this.dragging.length > 0) event.preventDefault();
  }

  /** Drop on a breadcrumb or tree folder (null is Home). Refused when the folder does not take these items. */
  async dropOn(destId: string | null, event: DragEvent): Promise<void> {
    event.preventDefault();
    const list = this.dragging;
    this.dragging = [];
    if (list.length === 0 || this.busy()) return;
    if (!this.destinationsFor(list).some((d) => d.id === destId)) {
      this.message.set(t('mydata.dropRefused'));
      return;
    }
    this.busy.set(true);
    try {
      await this.sendMoves(list, destId);
      this.clearChecks();
      this.message.set(t('mydata.dropped'));
      await this.load();
    } catch (error) {
      this.message.set(messageFor(error));
    } finally {
      this.busy.set(false);
    }
  }

  async copyUsername(item: Item): Promise<void> {
    const user = this.passwords().find((x) => x.id === item.id)?.secret?.username ?? '';
    if (!user) {
      this.message.set(t('vault.noUsername'));
      return;
    }
    try {
      await navigator.clipboard.writeText(user);
      this.message.set(t('vault.copiedUsername'));
    } catch {
      this.message.set(t('vault.copyFailed'));
    }
  }

  async commitMove(): Promise<void> {
    const list = this.moving();
    const dest = this.chosen();
    if (!list || dest === undefined) return;
    if (list.some((i) => this.refuseIn(dest.id, this.placedOf(i)))) return;
    this.busy.set(true);
    try {
      await this.sendMoves(list, dest.id);
      this.moving.set(null);
      this.chosen.set(undefined);
      this.clearChecks();
      this.restoreFocus();
      await this.load();
    } catch (error) {
      this.message.set(messageFor(error));
    } finally {
      this.busy.set(false);
    }
  }

  /**
   * Every folder with its path and depth, except a moved folder and the folders inside it. Home is always first.
   * Items that are moved are folders only, so the picker never offers a folder inside itself.
   */
  private destinationsFor(list: Item[]): Destination[] {
    const moved = new Set(list.filter((i) => i.kind === 'folder').map((i) => i.id));
    const byId = new Map(this.tree().map((n) => [n.id, n]));
    const under = (id: string): boolean => {
      let cursor: string | null = id;
      for (let guard = 0; cursor !== null && guard < 1000; guard++) {
        if (moved.has(cursor)) return true;
        cursor = byId.get(cursor)?.parentId ?? null;
      }
      return false;
    };
    const path = (id: string): string => {
      const names: string[] = [];
      let cursor: string | null = id;
      for (let guard = 0; cursor !== null && guard < 1000; guard++) {
        const node = byId.get(cursor);
        if (!node) break;
        names.unshift(node.name);
        cursor = node.parentId;
      }
      return names.join(' › ');
    };
    const out: Destination[] = [{ id: null, label: t('mydata.home'), depth: 0 }];
    for (const node of this.tree()) {
      if (!under(node.id) && list.every((i) => placedFits(node.contains, this.placedOf(i)))) out.push({ id: node.id, label: path(node.id), depth: node.depth });
    }
    return out;
  }

  pickerTitle(count: number): string {
    return count === 1 ? t('mydata.pickerTitleOne') : t('mydata.pickerTitleMany', { count });
  }

  /** The folder being shown, for the picker's current-location marker. */
  isCurrentFolder(dest: Destination): boolean {
    return dest.id === this.currentId();
  }

  bulkDownload(): void {
    if (this.downloadReasons().length > 0) return;
    const files = this.checkedItems().filter((i) => i.kind === 'file' && i.ok);
    void (async () => {
      for (const f of files) await this.download(f);
      this.clearChecks();
    })();
  }

  bulkCopy(): void {
    if (this.copyReasons().length > 0) return;
    void this.copyItems(this.checkedItems());
  }

  openBulkDelete(): void {
    this.opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    this.bulkDelete.set(this.checkedItems());
    this.focusCancel('del-cancel');
  }

  closeBulkDelete(): void {
    this.bulkDelete.set(null);
    this.restoreFocus();
  }

  /**
   * Deletes the ticked items. An item inside another ticked folder goes with that folder, so it is not deleted
   * again: the server would report it missing.
   */
  async confirmBulkDelete(): Promise<void> {
    const list = this.bulkDelete();
    if (!list) return;
    const folders = new Set(list.filter((i) => i.kind === 'folder').map((i) => i.id));
    const byId = new Map(this.tree().map((n) => [n.id, n]));
    const inside = (item: Item): boolean => {
      let cursor = this.parentOf(item);
      for (let guard = 0; cursor !== null && guard < 1000; guard++) {
        if (folders.has(cursor)) return true;
        cursor = byId.get(cursor)?.parentId ?? null;
      }
      return false;
    };
    this.busy.set(true);
    try {
      for (const item of list) {
        if (inside(item)) continue;
        if (item.kind === 'password' || item.kind === 'otp' || item.kind === 'software') await this.api.request(DELETE_VAULT_ENTRY, { id: item.id });
        else if (item.kind === 'ssh') await this.api.request(DELETE_SSH_KEY, { id: item.id });
        else await this.api.request(DELETE_MY_DATA_ITEM, { id: item.id });
      }
      this.bulkDelete.set(null);
      this.clearChecks();
      this.restoreFocus();
      await this.load();
    } catch (error) {
      this.message.set(messageFor(error));
    } finally {
      this.busy.set(false);
    }
  }

  deleteTitle(count: number): string {
    return count === 1 ? t('mydata.deleteTitleOne') : t('mydata.deleteTitleMany', { count });
  }
  /** Copies each item into the folder it is in, named "(copy)". A folder copies everything inside it. */
  async copyItems(list: Item[]): Promise<void> {
    const key = this.key();
    if (!key || list.length === 0) return;
    this.busy.set(true);
    this.progress.set(list.length === 1 ? t('mydata.copyingOne') : t('mydata.copyingMany', { count: list.length }));
    try {
      for (const item of list) await this.copyOne(key, item);
      this.message.set('');
      this.clearChecks();
      await this.load();
    } catch (error) {
      this.message.set(messageFor(error));
      await this.load();
    } finally {
      this.busy.set(false);
      this.progress.set('');
    }
  }

  private async copyOne(key: CryptoKey, item: Item): Promise<void> {
    const parent = this.parentOf(item);
    const named = (name: string, max: number): string => `${name} (copy)`.slice(0, max);
    if (item.kind === 'folder' || item.kind === 'file') {
      const e = this.entries().find((x) => x.id === item.id);
      if (!e) return;
      if (e.kind === 'folder') await this.copyFolder(key, e, parent, named(e.name, 200), { left: COPY_MAX });
      else await this.copyFile(key, e, parent, named(e.name, 200));
    } else if (item.kind === 'password') {
      const p = this.passwords().find((x) => x.id === item.id);
      if (p?.secret) await this.storePassword(key, { ...p.secret, title: named(p.secret.title, 200) }, parent, { apiKey: p.apiKey, expiresOn: p.expiresOn });
    } else if (item.kind === 'otp') {
      const p = this.passwords().find((x) => x.id === item.id);
      if (p?.otp) await this.storePassword(key, { ...p.otp, title: named(p.otp.title, 200) }, parent);
    } else if (item.kind === 'software') {
      const p = this.passwords().find((x) => x.id === item.id);
      if (p?.software) await this.storePassword(key, { ...p.software, title: named(p.software.title, 200) }, parent);
    } else {
      const k = this.keys().find((x) => x.id === item.id);
      if (k) await this.copyKey(key, k, parent, named(k.name, 120));
    }
  }

  private parentOf(item: Item): string | null {
    if (item.kind === 'password' || item.kind === 'otp' || item.kind === 'software') return this.passwords().find((x) => x.id === item.id)?.parentId ?? null;
    if (item.kind === 'ssh') return this.keys().find((x) => x.id === item.id)?.parentId ?? null;
    return this.entries().find((x) => x.id === item.id)?.parentId ?? null;
  }

  private async copyFile(key: CryptoKey, e: Entry, parent: string | null, name: string): Promise<void> {
    const body = await this.api.request<{ myDataBody: Cipher }>(MY_DATA_BODY, { id: e.id });
    const bytes = await decryptBytes(key, body.myDataBody.iv, body.myDataBody.ct);
    const meta = await encryptText(key, JSON.stringify({ name, note: e.note, size: bytes.byteLength, type: e.type === 'folder' ? 'other' : e.type } satisfies FileSealed));
    const sealed = await encryptBytes(key, bytes);
    await this.api.request(SAVE_MY_DATA_ITEM, { parentId: parent, kind: 'file', metaIv: meta.iv, metaCt: meta.ct, bodyIv: sealed.iv, bodyCt: sealed.ct, fileType: e.type === 'folder' ? 'other' : e.type });
  }

  /** Makes the new folder first, then fills it. Items that cannot be read are skipped, not copied as junk. */
  private async copyFolder(key: CryptoKey, source: Entry, parent: string | null, name: string, budget: { left: number }): Promise<void> {
    if (--budget.left < 0) throw new Error(t('mydata.copyTooMany'));
    const meta = await encryptText(key, JSON.stringify({ name, note: source.note, size: 0, type: 'other', contains: source.contains } satisfies FileSealed));
    const made = await this.api.request<{ saveMyDataItem: { id: string } }>(SAVE_MY_DATA_ITEM, { parentId: parent, kind: 'folder', metaIv: meta.iv, metaCt: meta.ct, contains: source.contains });
    const newId = made.saveMyDataItem.id;

    const data = await this.api.request<{ myDataList: Row[] }>(MY_DATA_LIST, { parentId: source.id });
    for (const r of data.myDataList) {
      const e = await this.decodeEntry(key, r);
      if (!e.ok) continue;
      if (e.kind === 'folder') await this.copyFolder(key, e, newId, e.name, budget);
      else await this.copyFile(key, e, newId, e.name);
    }
    for (const p of this.passwords()) {
      const value = p.otp ?? p.secret ?? p.software;
      if (p.parentId !== source.id || value === null) continue;
      if (--budget.left < 0) throw new Error(t('mydata.copyTooMany'));
      await this.storePassword(key, value, newId, { apiKey: p.apiKey, expiresOn: p.expiresOn });
    }
    for (const k of this.keys()) {
      if (k.parentId !== source.id) continue;
      if (--budget.left < 0) throw new Error(t('mydata.copyTooMany'));
      await this.copyKey(key, k, newId, k.name);
    }
  }

  /** Seals a password or an authenticator item as one vault entry. */
  private async storePassword(key: CryptoKey, value: Secret | OtpSecret | SoftwareSecret, parent: string | null, meta: { apiKey?: boolean; expiresOn?: string | null } = {}): Promise<void> {
    const sealed = await encryptText(key, JSON.stringify(value));
    // Every save says what kind of entry it is. The hub refuses a folder that does not take that kind, and a save without a
    // kind would make it a plain password.
    const itemType = 'type' in value ? (value.type === 'otp' ? 'otp' : 'software') : meta.apiKey ? 'apikey' : 'password';
    await this.api.request(SAVE_VAULT_ENTRY, { parentId: parent, iv: sealed.iv, ct: sealed.ct, apiKey: !!meta.apiKey, expiresOn: meta.expiresOn ?? null, itemType });
  }

  private async copyKey(key: CryptoKey, k: KeyRow, parent: string | null, name: string): Promise<void> {
    const sealed = k.sealed ?? (JSON.parse(await decryptText(key, k.iv, k.ct)) as SshSealed);
    const again = await encryptText(key, JSON.stringify(sealed satisfies SshSealed));
    await this.api.request(SAVE_SSH_KEY, { parentId: parent, name, publicKey: k.publicKey, iv: again.iv, ct: again.ct });
  }

  // ---- Authenticator codes -----------------------------------------------

  /** Computes the code for the open item, and keeps the countdown. Codes change only when the window changes. */
  private startOtp(item: Item): void {
    const row = this.passwords().find((x) => x.id === item.id);
    if (!row?.otp) return;
    const otp = row.otp;
    this.otpSettings = { algorithm: otp.algorithm, digits: otp.digits, period: otp.period };
    this.otpSecretValue = otp.secret;
    this.otpCounter = -1;
    const tick = (): void => {
      const settings = this.otpSettings;
      if (!settings) return;
      const now = Date.now();
      const counter = Math.floor(now / 1000 / settings.period);
      if (counter !== this.otpCounter) {
        this.otpCounter = counter;
        void codeAt(this.otpSecretValue, settings, now).then((code) => {
          if (counter === this.otpCounter) this.otpCode.set(code);
        });
      }
      const left = secondsLeft(settings, now);
      if (left !== this.otpSeconds()) this.otpSeconds.set(left);
    };
    tick();
    this.otpTimer = setInterval(tick, 250);
  }

  /** Stops the countdown and forgets the code, the seed and any reveal. Used on leaving an item, and on lock. */
  private stopOtp(): void {
    if (this.otpTimer) clearInterval(this.otpTimer);
    if (this.otpRevealTimer) clearTimeout(this.otpRevealTimer);
    this.otpTimer = null;
    this.otpRevealTimer = null;
    this.otpSettings = null;
    this.otpSecretValue = '';
    this.otpCounter = -1;
    this.otpCode.set('');
    this.otpSeconds.set(0);
    this.otpRevealed.set(false);
    this.otpAnnounce.set('');
    this.otpSetup.set(null);
  }

  otpOf(item: Item | null): OtpSecret | null {
    if (!item || item.kind !== 'otp') return null;
    return this.passwords().find((x) => x.id === item.id)?.otp ?? null;
  }

  /** Shown only when the item is not the usual 30 seconds and six digits. */
  otpSettingsText(otp: OtpSecret): string | null {
    if (otp.period === 30 && otp.digits === 6) return null;
    return t('mydata.otp.settings', { digits: otp.digits, n: otp.period });
  }

  copyNote(): string {
    return t('mydata.otp.copyNote', { seconds: this.otpSettings?.period ?? 30 });
  }

  /** Shown dots until revealed. A reveal ends after two minutes, or when the item is left or the vault locks. */
  toggleOtpReveal(): void {
    const on = !this.otpRevealed();
    this.otpRevealed.set(on);
    if (this.otpRevealTimer) clearTimeout(this.otpRevealTimer);
    this.otpRevealTimer = on ? setTimeout(() => this.otpRevealed.set(false), 2 * 60 * 1000) : null;
  }

  /** Puts the six or eight digits on the clipboard, then tries to clear them after 30 seconds. */
  async copyOtp(): Promise<void> {
    const code = this.otpCode();
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      this.otpAnnounce.set(t(code.length === 8 ? 'mydata.otp.copied8' : 'mydata.otp.copied6'));
      setTimeout(async () => {
        try {
          if ((await navigator.clipboard.readText()) === code) await navigator.clipboard.writeText('');
        } catch {
          // The browser does not allow the clipboard to be read or cleared. Nothing more to do.
        }
      }, 30_000);
    } catch {
      this.otpAnnounce.set(t('vault.copyFailed'));
    }
  }

  readOtpTime(): void {
    const left = this.otpSeconds();
    this.otpAnnounce.set(left === 1 ? t('mydata.otp.secondLeft') : t('mydata.otp.secondsLeft', { n: left }));
  }

  openSetupKey(): void {
    const otp = this.otpOf(this.selected());
    if (!otp) return;
    this.opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    this.otpSetup.set({ secret: otp.secret });
    this.focusCancel('setup-cancel');
  }

  closeSetupKey(): void {
    this.otpSetup.set(null);
    this.restoreFocus();
  }

  openOtpForm(): void {
    // Focus goes back to the New button, which stays in place.
    this.opener = document.querySelector<HTMLElement>('.menu-wrap > button');
    this.otpForm.set({ paste: '', name: '', issuer: '', error: '', invalid: false });
    this.message.set('');
    setTimeout(() => document.getElementById('otp-paste')?.focus());
  }

  closeOtpForm(): void {
    this.stopOtpScan();
    this.otpForm.set(null);
    this.restoreFocus();
  }

  otpField(field: 'paste' | 'name' | 'issuer', value: string): void {
    const f = this.otpForm();
    if (!f) return;
    const next: OtpForm = { ...f, [field]: value };
    if (field === 'paste') {
      // A pasted link fills the name and issuer, when they are still empty. Validation waits for Save.
      const reads = readSetups(value);
      const read = reads.length === 1 ? reads[0] : null;
      if (read?.ok) {
        if (next.name === '') next.name = defaultTitle(read.issuer, read.account);
        if (next.issuer === '') next.issuer = read.issuer;
      }
    }
    this.otpForm.set(next);
  }

  /** Reads Google Authenticator export QR codes from the camera. Each code adds one line to the paste box. */
  async startOtpScan(): Promise<void> {
    const video = document.getElementById('otp-scan-video') as HTMLVideoElement | null;
    if (!video || this.qrScanner) return;
    this.clearScanStatus();
    this.scanning.set(true);
    try {
      this.qrScanner = await startQrScan(video, (text) => {
        if (/^otpauth(-migration)?:/i.test(text)) this.addLink(text);
      });
    } catch {
      this.stopOtpScan();
      this.scanError.set(true);
      this.scanNote.set(t('mydata.otp.scanDenied'));
    }
  }

  /** Clears the status from the previous read, so the result of a new read is the only text shown. */
  private clearScanStatus(): void {
    this.scanNote.set('');
    this.scanError.set(false);
    this.scanDebug.set('');
    const f = this.otpForm();
    if (f && f.error) this.otpForm.set({ ...f, error: '', invalid: false });
  }

  /** Adds one setup link to the paste box, once, and says how far the current export has got. */
  private addLink(text: string): void {
    const f = this.otpForm();
    if (!f) return;
    const lines = f.paste.split('\n').map((line) => line.trim()).filter((line) => line !== '');
    if (lines.includes(text)) return;
    lines.push(text);
    this.otpForm.set({ ...f, paste: lines.join('\n'), invalid: false, error: '' });
    this.scanError.set(false);
    const last = [...lines].reverse().map((line) => migrationBatch(line)).find((b) => b !== null);
    if (!last) {
      this.scanNote.set(t('mydata.otp.linkAdded'));
      return;
    }
    const have = new Set(lines.map((line) => migrationBatch(line)).filter((b) => b?.id === last.id).map((b) => b!.index)).size;
    this.scanNote.set(
      have < last.size
        ? t('mydata.otp.batchProgress', { have, need: last.size })
        : t('mydata.otp.batchComplete', { need: last.size }),
    );
  }

  /** Reads a picture of a QR code and adds its setup link to the paste box. The browser reads it first; the hub is tried if that fails. */
  async onQrPicture(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    this.clearScanStatus();
    const local = await decodeLocally(file);
    if (local.text) {
      for (const line of local.text.split('\n')) this.addLink(line);
      return;
    }
    const reasons = [local.error];
    try {
      const response = await fetch('qr-decode', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': file.type || 'application/octet-stream', 'x-phpter-csrf': '1' },
        body: file,
      });
      const json = (await response.json().catch(() => ({}))) as { text?: string; error?: string; code?: string };
      if (!response.ok || !json.text) {
        reasons.push(json.error ?? `HTTP ${response.status}`);
        this.scanDebug.set(reasons.join('\n'));
        this.scanError.set(true);
        this.scanNote.set(t('mydata.otp.uploadFailed'));
        return;
      }
      this.addLink(json.text);
    } catch (err) {
      reasons.push(err instanceof Error ? err.message : String(err));
      this.scanDebug.set(reasons.join('\n'));
      this.scanError.set(true);
      this.scanNote.set(t('mydata.otp.uploadFailed'));
    }
  }

  stopOtpScan(): void {
    this.qrScanner?.stop();
    this.qrScanner = null;
    this.scanning.set(false);
  }

  /**
   * Validates on submit only. The secret is never echoed back in a message. One setup is saved with the name and issuer
   * typed; a Google export can hold several codes, and each one is saved under its own name.
   */
  async saveOtp(event: Event): Promise<void> {
    event.preventDefault();
    const f = this.otpForm();
    const key = this.key();
    if (!f || !key) return;
    if (this.refuseIn(this.currentParent(), { kind: 'otp' })) return;
    const lines = [...new Set(f.paste.split('\n').map((line) => line.trim()).filter((line) => line !== ''))];
    // A Google export spans several QR codes. Every code of an export has to be read before any of it is saved.
    const batches = new Map<number, { size: number; indexes: Set<number> }>();
    for (const line of lines) {
      const b = migrationBatch(line);
      if (!b) continue;
      const entry = batches.get(b.id) ?? { size: b.size, indexes: new Set<number>() };
      entry.indexes.add(b.index);
      batches.set(b.id, entry);
    }
    const incomplete = [...batches.values()].find((entry) => entry.indexes.size < entry.size);
    if (incomplete) {
      this.otpForm.set({ ...f, invalid: true, error: t('mydata.otp.batchMissing', { have: incomplete.indexes.size, need: incomplete.size }) });
      setTimeout(() => document.getElementById('otp-paste')?.focus());
      return;
    }
    const reads = lines.flatMap((line) => readSetups(line));
    const bad = reads.find((r) => !r.ok);
    if (bad && !bad.ok) {
      this.otpForm.set({ ...f, invalid: true, error: t(`mydata.otp.${bad.key}`, { p: bad.p ?? 0, n: bad.n ?? 0, a: bad.a ?? '' }) });
      setTimeout(() => document.getElementById('otp-paste')?.focus());
      return;
    }
    const setups = reads.filter((r): r is Extract<SetupRead, { ok: true }> => r.ok);
    const single = setups.length === 1;
    const values: OtpSecret[] = setups.map((read) => {
      const issuer = single ? (f.issuer.trim() || read.issuer).slice(0, 200) : read.issuer;
      return {
        type: 'otp',
        title: (single && f.name.trim() ? f.name.trim() : defaultTitle(issuer, read.account)).slice(0, 200),
        issuer,
        account: read.account,
        secret: read.secret,
        algorithm: read.algorithm,
        digits: read.digits,
        period: read.period,
      };
    });
    this.busy.set(true);
    try {
      for (const value of values) await this.storePassword(key, value, this.currentParent());
      this.stopOtpScan();
      this.otpForm.set(null);
      this.restoreFocus();
      this.message.set(values.length === 1 ? t('mydata.otp.saved') : t('mydata.otp.savedMany', { n: values.length }));
      await this.load();
    } catch (error) {
      this.message.set(messageFor(error));
    } finally {
      this.busy.set(false);
    }
  }

  /** Export every authenticator item in Google's format. It holds the secrets, so it is shown once, in a dialog. */
  openExport(): void {
    const entries = this.passwords().filter((p) => p.otp !== null).map((p) => p.otp as OtpSecret);
    if (entries.length === 0) {
      this.message.set(t('mydata.otp.noneToExport'));
      return;
    }
    this.opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    this.otpExport.set({ link: encodeMigration(entries), count: entries.length });
    this.focusCancel('export-cancel');
  }

  closeExport(): void {
    this.otpExport.set(null);
    this.restoreFocus();
  }

  // ---- Passwords ---------------------------------------------------------

  newPassword(): void {
    this.pwEdit.set({ id: '', secret: { title: '', username: '', password: '', notes: '' }, original: '', genLength: 20, reveal: false });
  }

  newApiKey(): void {
    this.pwEdit.set({ id: '', secret: { title: '', username: '', password: '', notes: '' }, original: '', genLength: 20, reveal: false, apiKey: true, choice: 'none', date: '' });
  }

  /** The editor's state as text, so a change to the secret or to the expiry counts as unsaved. */
  pwSnap(secret: Secret, c: { choice: ExpiryChoice; date: string }): string {
    return JSON.stringify(secret) + '|' + c.choice + '|' + c.date;
  }

  pwChoice(value: string): void {
    const pw = this.pwEdit();
    if (pw) this.pwEdit.set({ ...pw, choice: (EXPIRY_CHOICES as readonly string[]).includes(value) ? (value as ExpiryChoice) : 'none' });
  }

  pwDate(value: string): void {
    const pw = this.pwEdit();
    if (pw) this.pwEdit.set({ ...pw, date: value });
  }

  pwDirty(): boolean {
    const pw = this.pwEdit();
    if (!pw) return false;
    const now = this.pwSnap(pw.secret, { choice: pw.choice ?? 'none', date: pw.date ?? '' });
    const blank = this.pwSnap({ title: '', username: '', password: '', notes: '' }, { choice: 'none', date: '' });
    return now !== pw.original && (pw.id !== '' || now !== blank);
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
    if (!pw.id && this.refuseIn(this.currentParent(), { kind: pw.apiKey ? 'apikey' : 'password' })) return;
    const expires = pw.apiKey ? expiryFor(pw.choice ?? 'none', new Date(), pw.date ?? '') : null;
    if (expires === undefined) {
      this.message.set(t('vault.expiryDateNeeded'));
      return;
    }
    this.busy.set(true);
    try {
      const sealed = await encryptText(key, JSON.stringify(pw.secret));
      await this.api.request(SAVE_VAULT_ENTRY, { id: pw.id || null, parentId: pw.id ? null : this.currentParent(), iv: sealed.iv, ct: sealed.ct, apiKey: !!pw.apiKey, expiresOn: expires, itemType: pw.apiKey ? 'apikey' : 'password' });
      this.pwEdit.set(null);
      this.message.set(t('vault.saved'));
      await this.load();
    } catch (error) {
      this.message.set(messageFor(error));
    } finally {
      this.busy.set(false);
    }
  }

  // ---- Software keys -----------------------------------------------------

  softwareOf(item: Item | null): SoftwareSecret | null {
    if (!item || item.kind !== 'software') return null;
    return this.passwords().find((x) => x.id === item.id)?.software ?? null;
  }

  toggleSoftwareReveal(): void {
    this.softwareRevealed.update((v) => !v);
  }

  newSoftware(): void {
    if (this.refuseIn(this.currentParent(), { kind: 'software' })) return;
    this.swEdit.set({ id: null, parentId: this.currentParent(), product: '', licenceKey: '', note: '', reveal: false, original: '' });
    this.message.set('');
  }

  /** The dialog's state as text, so a change to any field counts as unsaved. */
  private swSnap(product: string, licenceKey: string, note: string): string {
    return JSON.stringify([product, licenceKey, note]);
  }

  swDirty(): boolean {
    const sw = this.swEdit();
    if (!sw) return false;
    const now = this.swSnap(sw.product, sw.licenceKey, sw.note);
    return now !== sw.original && (sw.id !== null || now !== this.swSnap('', '', ''));
  }

  closeSoftware = (): void => {
    this.swEdit.set(null);
  };

  swField(field: 'product' | 'licenceKey' | 'note', value: string): void {
    const sw = this.swEdit();
    if (sw) this.swEdit.set({ ...sw, [field]: value });
  }

  toggleSwReveal(): void {
    const sw = this.swEdit();
    if (sw) this.swEdit.set({ ...sw, reveal: !sw.reveal });
  }

  /** Seals the product, licence key and note as one software key. Both required fields are trimmed before the check. */
  async saveSoftware(event: Event): Promise<void> {
    event.preventDefault();
    const key = this.key();
    const sw = this.swEdit();
    if (!key || !sw) return;
    const product = sw.product.trim();
    const licenceKey = sw.licenceKey.trim();
    if (product === '') {
      this.message.set(t('vault.softwareNeedsProduct'));
      return;
    }
    if (licenceKey === '') {
      this.message.set(t('vault.softwareNeedsKey'));
      return;
    }
    if (!sw.id && this.refuseIn(this.currentParent(), { kind: 'software' })) return;
    this.busy.set(true);
    try {
      const value = { type: 'software', title: product, licenceKey, notes: sw.note } satisfies SoftwareSecret;
      const sealed = await encryptText(key, JSON.stringify(value));
      await this.api.request(SAVE_VAULT_ENTRY, { id: sw.id || null, parentId: sw.id ? null : this.currentParent(), iv: sealed.iv, ct: sealed.ct, apiKey: false, expiresOn: null, itemType: 'software' });
      this.swEdit.set(null);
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
    if (this.refuseIn(this.currentParent(), { kind: 'ssh' })) return;
    this.busy.set(true);
    try {
      const made = await make();
      const sealed = await encryptText(key, JSON.stringify({ privateKey: made.privateKey, notes } satisfies SshSealed));
      await this.api.request(SAVE_SSH_KEY, { parentId: this.currentParent(), name, publicKey: made.publicKey, iv: sealed.iv, ct: sealed.ct });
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
      if (item.kind === 'password' || item.kind === 'otp' || item.kind === 'software') await this.api.request(DELETE_VAULT_ENTRY, { id: item.id });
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
    const folders = new Set<string>([id]);
    let frontier: string[] = [id];
    while (frontier.length && total < 5000) {
      const next: string[] = [];
      for (const parent of frontier) {
        const data = await this.api.request<{ myDataList: Row[] }>(MY_DATA_LIST, { parentId: parent });
        total += data.myDataList.length;
        for (const r of data.myDataList) {
          if (r.kind !== 'folder') continue;
          next.push(r.id);
          folders.add(r.id);
        }
      }
      frontier = next;
    }
    total += this.passwords().filter((p) => p.parentId !== null && folders.has(p.parentId)).length;
    total += this.keys().filter((k) => k.parentId !== null && folders.has(k.parentId)).length;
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

  /** Makes a backup key that is not tied to the account or the tag. The words are shown once, for the owner to keep. */
  async makeStandaloneKey(): Promise<void> {
    const secret = generateStandaloneSecret();
    this.standaloneSecret.set(secret);
    this.standaloneWritten.set(false);
    this.standaloneWords.set(await standaloneKeyWords(secret));
  }

  /** Uses the key just made, once the owner has confirmed the words are written down. */
  async useStandaloneKey(): Promise<void> {
    const secret = this.standaloneSecret();
    if (!secret || !this.standaloneWritten()) return;
    this.backupKey.set(await deriveMyDataBackupKey(secret));
    this.standaloneSecret.set(null);
    this.standaloneWords.set(null);
    this.standaloneWritten.set(false);
  }

  /** Restores with the words of a backup key. The words are checked before they are used. */
  async useStandaloneWords(): Promise<void> {
    this.backupMessage.set('');
    try {
      const secret = await standaloneSecretFromWords(this.standaloneText());
      this.backupKey.set(await deriveMyDataBackupKey(secret));
      this.standaloneText.set('');
    } catch (error) {
      this.backupMessage.set(backupFailure(error));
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
