<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Vault;

use PHPTer\SsoHub\Support\Lang;
use InvalidArgumentException;
use PHPTer\SsoHub\Db\Database;
use PHPTer\SsoHub\Support\Clock;
use PHPTer\SsoHub\Support\Tokens;
use PDO;

/**
 * Encrypted password entries (design §12). The server stores and returns ciphertext only.
 * Encryption and decryption happen in the browser, with a key derived from the user's tag.
 * Every method takes the user id, so one user never sees another's entries.
 */
final class VaultStore
{
    public const PAGE_MAX = 50;

    public function __construct(private readonly PDO $pdo, private readonly Clock $clock)
    {
    }

    /** @return array{iv: string, ct: string}|null null until the vault is set up */
    public function check(string $userId): ?array
    {
        $stmt = $this->pdo->prepare('SELECT check_iv, check_ct FROM vault_meta WHERE user_id = ?');
        $stmt->execute([$userId]);
        $row = $stmt->fetch();

        return $row === false ? null : ['iv' => (string) $row['check_iv'], 'ct' => (string) $row['check_ct']];
    }

    /** Sets the check value once. It proves the tag opens this vault. */
    public function setCheck(string $userId, string $iv, string $ct): void
    {
        $this->assertCipher($iv, $ct);
        if ($this->check($userId) !== null) {
            throw new InvalidArgumentException(Lang::t('vault.alreadySetUp'));
        }
        $this->pdo->prepare('INSERT INTO vault_meta (user_id, check_iv, check_ct, created_at) VALUES (?, ?, ?, ?)')
            ->execute([$userId, $iv, $ct, $this->clock->nowMs()]);
    }

    /**
     * @return array{total: int, items: list<array{id: string, parentId: ?string, iv: string, ct: string}>}
     */
    public function page(string $userId, int $offset, int $limit): array
    {
        $limit = max(1, min(self::PAGE_MAX, $limit));
        $offset = max(0, $offset);

        $count = $this->pdo->prepare('SELECT COUNT(*) FROM vault_entries WHERE user_id = ?');
        $count->execute([$userId]);
        $total = (int) $count->fetchColumn();

        $stmt = $this->pdo->prepare(
            'SELECT id, parent_id, iv, ct, api_key, expires_on, item_type FROM vault_entries WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ' . $limit . ' OFFSET ' . $offset
        );
        $stmt->execute([$userId]);

        return [
            'total' => $total,
            'items' => array_map(static fn (array $r): array => [
                'id' => (string) $r['id'],
                'parentId' => $r['parent_id'] === null ? null : (string) $r['parent_id'],
                'iv' => (string) $r['iv'],
                'ct' => (string) $r['ct'],
                'apiKey' => (int) $r['api_key'] === 1,
                'itemType' => (string) $r['item_type'],
                'expiresOn' => $r['expires_on'] === null ? null : (string) $r['expires_on'],
            ], $stmt->fetchAll()),
        ];
    }

    /**
     * Creates or changes an entry. A new entry goes in the root (null) or in a folder the user owns. An existing entry
     * keeps its folder: use move() to change it.
     *
     * @return array{id: string, parentId: ?string, iv: string, ct: string, apiKey: bool, expiresOn: ?string}
     */
    public function save(
        string $userId,
        ?string $id,
        string $iv,
        string $ct,
        ?string $parentId = null,
        bool $apiKey = false,
        ?string $expiresOn = null,
        ?string $itemType = null,
    ): array {
        $this->assertCipher($iv, $ct);
        // An API key is a type of its own. The flag and the declared type must agree.
        $type = $itemType ?? ($apiKey ? 'apikey' : 'password');
        if (!in_array($type, ItemTypes::VAULT_TYPES, true) || ($apiKey && $type !== 'apikey')) {
            throw new InvalidArgumentException(Lang::t('mydata.typeRules'));
        }
        $apiKey = $type === 'apikey';
        $this->assertExpiry($apiKey, $expiresOn);
        if ($id === null) {
            ItemTypes::assertFits($this->pdo, $userId, $parentId, 'vault', $type);
        } else {
            ItemTypes::assertFits($this->pdo, $userId, $this->storedFolder($userId, $id), 'vault', $type);
        }
        $now = $this->clock->nowMs();
        if ($id === null && $parentId !== null) {
            $this->requireFolder($userId, $parentId);
        }

        // The vault_meta lock keeps a concurrent writer from committing between the check and this write.
        $this->pdo->beginTransaction();
        try {
            if (!$this->lockVaultMeta($userId)) {
                throw new InvalidArgumentException(Lang::t('vault.setUpFirst'));
            }

            if ($id === null) {
                $id = Tokens::random(16);
                $this->pdo->prepare(
                    'INSERT INTO vault_entries (id, user_id, parent_id, iv, ct, created_at, updated_at, api_key, expires_on, item_type) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
                )->execute([$id, $userId, $parentId, $iv, $ct, $now, $now, $apiKey ? 1 : 0, $expiresOn, $type]);
            } else {
                $update = $this->pdo->prepare('UPDATE vault_entries SET iv = ?, ct = ?, updated_at = ?, api_key = ?, expires_on = ?, item_type = ? WHERE id = ? AND user_id = ?');
                $update->execute([$iv, $ct, $now, $apiKey ? 1 : 0, $expiresOn, $type, $id, $userId]);
                if ($update->rowCount() !== 1) {
                    throw new InvalidArgumentException(Lang::t('vault.entryMissing'));
                }
            }

            $this->pdo->commit();
        } catch (\Throwable $e) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $e;
        }

        $stored = $this->pdo->prepare('SELECT parent_id FROM vault_entries WHERE id = ? AND user_id = ?');
        $stored->execute([$id, $userId]);
        $folder = $stored->fetchColumn();

        return [
            'id' => $id,
            'parentId' => $folder === false || $folder === null ? null : (string) $folder,
            'iv' => $iv,
            'ct' => $ct,
            'apiKey' => $apiKey,
            'expiresOn' => $expiresOn,
            'itemType' => $type,
        ];
    }

    /** Moves an entry to the root (null) or into a folder the user owns. */
    public function move(string $userId, string $id, ?string $parentId): void
    {
        if (!$this->exists($userId, $id)) {
            throw new InvalidArgumentException(Lang::t('vault.entryMissing'));
        }
        if ($parentId !== null) {
            $this->requireFolder($userId, $parentId);
        }
        if ($parentId !== null) {
            ItemTypes::assertFits($this->pdo, $userId, $parentId, 'vault', $this->storedType($userId, $id));
        }
        $this->pdo->prepare('UPDATE vault_entries SET parent_id = ? WHERE id = ? AND user_id = ?')->execute([$parentId, $id, $userId]);
    }

    public function delete(string $userId, string $id): void
    {
        $stmt = $this->pdo->prepare('DELETE FROM vault_entries WHERE id = ? AND user_id = ?');
        $stmt->execute([$id, $userId]);
        if ($stmt->rowCount() !== 1) {
            throw new InvalidArgumentException(Lang::t('vault.entryMissing'));
        }
    }

    /**
     * Locks the user's vault_meta row for the open transaction. MySQL takes a row lock (FOR UPDATE). SQLite has no
     * row locks, so the same SELECT runs without it and the database's write lock covers it.
     * Returns false when the vault is not set up.
     */
    private function lockVaultMeta(string $userId): bool
    {
        $lock = Database::dialect($this->pdo) === 'mysql' ? ' FOR UPDATE' : '';
        $stmt = $this->pdo->prepare('SELECT user_id FROM vault_meta WHERE user_id = ?' . $lock);
        $stmt->execute([$userId]);

        return $stmt->fetchColumn() !== false;
    }

    private function exists(string $userId, string $id): bool
    {
        $stmt = $this->pdo->prepare('SELECT 1 FROM vault_entries WHERE id = ? AND user_id = ?');
        $stmt->execute([$id, $userId]);

        return $stmt->fetchColumn() !== false;
    }

    /** The parent must be a folder this user owns. Missing or someone else's folder is refused the same way. */
    private function requireFolder(string $userId, string $parentId): void
    {
        $stmt = $this->pdo->prepare('SELECT kind FROM my_data_items WHERE id = ? AND user_id = ?');
        $stmt->execute([$parentId, $userId]);
        $kind = $stmt->fetchColumn();
        if ($kind === false) {
            throw new InvalidArgumentException(Lang::t('mydata.missing'));
        }
        if ((string) $kind !== 'folder') {
            throw new InvalidArgumentException(Lang::t('mydata.notAFolder'));
        }
    }

    /** AES-GCM with a 12-byte IV, base64url. Limits keep a single entry well under the request body limit. */
    /** An expiry is only for an API key, and must be a real calendar date (YYYY-MM-DD). */
    private function assertExpiry(bool $apiKey, ?string $expiresOn): void
    {
        if ($expiresOn === null) {
            return;
        }
        if (!$apiKey) {
            throw new InvalidArgumentException('Only an API key can have an expiry date.');
        }
        if (!preg_match('/\A(\d{4})-(\d{2})-(\d{2})\z/', $expiresOn, $m) || !checkdate((int) $m[2], (int) $m[3], (int) $m[1])) {
            throw new InvalidArgumentException('The expiry date must be a date as YYYY-MM-DD.');
        }
    }

    /** The folder an existing entry sits in, or null for Home or a missing entry (the update reports the missing entry). */
    private function storedFolder(string $userId, string $id): ?string
    {
        $stmt = $this->pdo->prepare('SELECT parent_id FROM vault_entries WHERE id = ? AND user_id = ?');
        $stmt->execute([$id, $userId]);
        $folder = $stmt->fetchColumn();

        return $folder === false || $folder === null ? null : (string) $folder;
    }

    private function storedType(string $userId, string $id): string
    {
        $stmt = $this->pdo->prepare('SELECT item_type FROM vault_entries WHERE id = ? AND user_id = ?');
        $stmt->execute([$id, $userId]);
        $type = $stmt->fetchColumn();
        if ($type === false) {
            throw new InvalidArgumentException(Lang::t('vault.entryMissing'));
        }

        return (string) $type;
    }

    private function assertCipher(string $iv, string $ct): void
    {
        if (!preg_match('/\A[A-Za-z0-9_-]{16}\z/', $iv) || !preg_match('/\A[A-Za-z0-9_-]{8,16000}\z/', $ct)) {
            throw new InvalidArgumentException(Lang::t('vault.badData'));
        }
    }
}
