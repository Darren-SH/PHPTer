import { Routes } from '@angular/router';
import { LoginPage } from './login.page';
import { QrApprovePage } from './qr-approve.page';
import { AdminPage } from './admin.page';
import { AdminBackupPage } from './admin-backup.page';
import { AdminRestorePage } from './admin-restore.page';
import { AdminInvitePage } from './admin-invite.page';
import { AdminKeysPage } from './admin-keys.page';
import { AdminDefaultsPage } from './admin-defaults.page';
import { AdminLogsAppPage, AdminLogsPage } from './admin-logs.page';
import { ProxyTapPage } from './proxy-tap.page';
import { TagBackupPage } from './tag-backup.page';
import { RegisterPage } from './register.page';
import { TagLandingPage } from './tag-landing.page';

export const routes: Routes = [
  { path: 'login', component: LoginPage },
  { path: 't/:fmt', component: TagLandingPage },
  { path: 'a/:id', component: QrApprovePage },
  { path: 'register/:token', component: RegisterPage },
  { path: 'admin', component: AdminPage },
  // The password and SSH key pages are now part of My Data. Old links still work.
  { path: 'vault', redirectTo: 'my-data', pathMatch: 'full' },
  { path: 'ssh-keys', redirectTo: 'my-data', pathMatch: 'full' },
  { path: 'my-data', loadComponent: () => import('./my-data.page').then((m) => m.MyDataPage) },
  { path: 'admin/backup', component: AdminBackupPage },
  { path: 'admin/restore', component: AdminRestorePage },
  { path: 'admin/invite', component: AdminInvitePage },
  { path: 'admin/keys', component: AdminKeysPage },
  { path: 'admin/defaults', component: AdminDefaultsPage },
  { path: 'admin/defaults/web', component: AdminDefaultsPage, data: { scope: 'web' } },
  { path: 'admin/logs', component: AdminLogsPage },
  { path: 'admin/logs/:app', component: AdminLogsAppPage },
  { path: 'p/:id', component: ProxyTapPage },
  { path: 'backup', component: TagBackupPage },
  { path: '', pathMatch: 'full', redirectTo: 'login' },
  { path: '**', redirectTo: 'login' },
];
