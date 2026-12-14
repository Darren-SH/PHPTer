import { HubApi } from './hub-api';
import { BACKUP_KEY_TAG } from './queries';
import { TagProof } from './tag-proof';
import { t } from './i18n';

/** A tag that is not a backup key: the admin backup and restore only accept a backup-key tag. */
export class NotBackupKey extends Error {}

/** Asks the hub whether this tag is a backup key. Throws NotBackupKey when it is not, before any key is derived. */
export async function requireBackupKeyTag(api: HubApi, proof: TagProof): Promise<void> {
  const result = await api.request<{ backupKeyTag: boolean }>(BACKUP_KEY_TAG, {
    input: { formatVersion: proof.formatVersion, keyId: proof.keyId, secret: proof.secret },
  });
  if (!result.backupKeyTag) {
    throw new NotBackupKey(t('backup.notBackupKey'));
  }
}
