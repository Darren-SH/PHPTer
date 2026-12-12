<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Vault;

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
            throw new InvalidArgumentException('This vault is already set up.');
        }
        $this->pdo->prepare('INSERT INTO vault_meta (user_id, check_iv, check_ct, created_at) VALUES (?, ?, ?, ?)')
            ->execute([$userId, $iv, $ct, $this->clock->nowMs()]);
    }

    /**
     * @return array{total: int, items: list<array{id: string, iv: string, ct: string}>}
     */
    public function page(string $userId, int $offset, int $limit): array
    {
        $limit = max(1, min(self::PAGE_MAX, $limit));
        $offset = max(0, $offset);

        $count = $this->pdo->prepare('SELECT COUNT(*) FROM vault_entries WHERE user_id = ?');
        $count->execute([$userId]);
        $total = (int) $count->fetchColumn();

        $stmt = $this->pdo->prepare(
            'SELECT id, iv, ct FROM vault_entries WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ' . $limit . ' OFFSET ' . $offset
        );
        $stmt->execute([$userId]);

        return [
            'total' => $total,
            'items' => array_map(static fn (array $r): array => [
                'id' => (string) $r['id'],
                'iv' => (string) $r['iv'],
                'ct' => (string) $r['ct'],
            ], $stmt->fetchAll()),
        ];
    }

    /** @return array{id: string, iv: string, ct: string} */
    public function save(string $userId, ?string $id, string $iv, string $ct): array
    {
        $this->assertCipher($iv, $ct);
        $now = $this->clock->nowMs();

        // The vault_meta lock keeps a concurrent writer from committing between the check and this write.
        $this->pdo->beginTransaction();
        try {
            if (!$this->lockVaultMeta($userId)) {
                throw new InvalidArgumentException('Set up the vault with your tag first.');
            }

            if ($id === null) {
                $id = Tokens::random(16);
                $this->pdo->prepare(
                    'INSERT INTO vault_entries (id, user_id, iv, ct, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
                )->execute([$id, $userId, $iv, $ct, $now, $now]);
            } else {
                $update = $this->pdo->prepare('UPDATE vault_entries SET iv = ?, ct = ?, updated_at = ? WHERE id = ? AND user_id = ?');
                $update->execute([$iv, $ct, $now, $id, $userId]);
                if ($update->rowCount() !== 1) {
                    throw new InvalidArgumentException('That entry does not exist.');
                }
            }

            $this->pdo->commit();
        } catch (\Throwable $e) {
            if ($this->pdo->inTransaction()) {
                $this->pdo->rollBack();
            }
            throw $e;
        }

        return ['id' => $id, 'iv' => $iv, 'ct' => $ct];
    }

    public function delete(string $userId, string $id): void
    {
        $stmt = $this->pdo->prepare('DELETE FROM vault_entries WHERE id = ? AND user_id = ?');
        $stmt->execute([$id, $userId]);
        if ($stmt->rowCount() !== 1) {
            throw new InvalidArgumentException('That entry does not exist.');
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

    /** AES-GCM with a 12-byte IV, base64url. Limits keep a single entry well under the request body limit. */
    private function assertCipher(string $iv, string $ct): void
    {
        if (!preg_match('/\A[A-Za-z0-9_-]{16}\z/', $iv) || !preg_match('/\A[A-Za-z0-9_-]{8,16000}\z/', $ct)) {
            throw new InvalidArgumentException('The encrypted data is not in the expected form.');
        }
    }
}
