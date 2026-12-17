<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Vault;

use InvalidArgumentException;
use PDO;
use PHPTer\SsoHub\Support\Clock;
use PHPTer\SsoHub\Support\Lang;
use PHPTer\SsoHub\Support\Tokens;

/**
 * SSH key vault. The name and the public key are stored as plain text; the private key is sealed in the browser with the
 * vault key (AES-256-GCM) and the server stores only that ciphertext, as for password entries.
 */
final class SshKeyStore
{
    private const PAGE_MAX = 50;
    private const PUBLIC_KEY_MAX = 4096;

    public function __construct(private readonly PDO $pdo, private readonly Clock $clock)
    {
    }

    /** @return array{total: int, items: list<array{id: string, parentId: ?string, name: string, publicKey: string, iv: string, ct: string}>} */
    public function page(string $userId, int $offset, int $limit): array
    {
        $limit = max(1, min(self::PAGE_MAX, $limit));
        $offset = max(0, $offset);

        $count = $this->pdo->prepare('SELECT COUNT(*) FROM ssh_keys WHERE user_id = ?');
        $count->execute([$userId]);
        $total = (int) $count->fetchColumn();

        $stmt = $this->pdo->prepare(
            'SELECT id, parent_id, name, public_key, iv, ct FROM ssh_keys WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT '
            . $limit . ' OFFSET ' . $offset
        );
        $stmt->execute([$userId]);

        return [
            'total' => $total,
            'items' => array_map(static fn (array $r): array => [
                'id' => (string) $r['id'],
                'parentId' => $r['parent_id'] === null ? null : (string) $r['parent_id'],
                'name' => (string) $r['name'],
                'publicKey' => (string) $r['public_key'],
                'iv' => (string) $r['iv'],
                'ct' => (string) $r['ct'],
            ], $stmt->fetchAll()),
        ];
    }

    /**
     * Creates or changes a key. A new key goes in the root (null) or in a folder the user owns. An existing key keeps
     * its folder: use move() to change it.
     *
     * @return array{id: string, parentId: ?string, name: string, publicKey: string, iv: string, ct: string}
     */
    public function save(string $userId, ?string $id, string $name, string $publicKey, string $iv, string $ct, ?string $parentId = null): array
    {
        $name = trim($name);
        if ($name === '' || mb_strlen($name) > 120 || preg_match('/[\x00-\x1F\x7F]/', $name) === 1) {
            throw new InvalidArgumentException(Lang::t('ssh.nameRules'));
        }
        if (strlen($publicKey) > self::PUBLIC_KEY_MAX || preg_match('/\A(ssh-ed25519|ecdsa-sha2-nistp256|ecdsa-sha2-nistp384|ssh-rsa) [A-Za-z0-9+\/=]+( [^\r\n\x00]{0,200})?\z/', $publicKey) !== 1) {
            throw new InvalidArgumentException(Lang::t('ssh.publicKeyRules'));
        }
        if (!preg_match('/\A[A-Za-z0-9_-]{16}\z/', $iv) || !preg_match('/\A[A-Za-z0-9_-]{8,16000}\z/', $ct)) {
            throw new InvalidArgumentException(Lang::t('vault.badData'));
        }

        // The SSH vault uses the password vault's key, so it can only be used once that vault is set up.
        $setUp = $this->pdo->prepare('SELECT 1 FROM vault_meta WHERE user_id = ?');
        $setUp->execute([$userId]);
        if ($setUp->fetchColumn() === false) {
            throw new InvalidArgumentException(Lang::t('vault.setUpFirst'));
        }

        $now = $this->clock->nowMs();
        if ($id === null && $parentId !== null) {
            $this->requireFolder($userId, $parentId);
        }
        // An SSH key goes only in a folder that takes SSH keys (or in Home). An update keeps the folder it is in.
        $folder = $id === null ? $parentId : $this->storedFolder($userId, $id);
        ItemTypes::assertFits($this->pdo, $userId, $folder, 'ssh', 'ssh');
        if ($id === null) {
            $id = Tokens::random(16);
            $this->pdo->prepare(
                'INSERT INTO ssh_keys (id, user_id, parent_id, name, public_key, iv, ct, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
            )->execute([$id, $userId, $parentId, $name, $publicKey, $iv, $ct, $now, $now]);
        } else {
            $update = $this->pdo->prepare(
                'UPDATE ssh_keys SET name = ?, public_key = ?, iv = ?, ct = ?, updated_at = ? WHERE id = ? AND user_id = ?'
            );
            $update->execute([$name, $publicKey, $iv, $ct, $now, $id, $userId]);
            if ($update->rowCount() !== 1) {
                throw new InvalidArgumentException(Lang::t('ssh.missing'));
            }
        }

        $stored = $this->pdo->prepare('SELECT parent_id FROM ssh_keys WHERE id = ? AND user_id = ?');
        $stored->execute([$id, $userId]);
        $folder = $stored->fetchColumn();

        return [
            'id' => $id,
            'parentId' => $folder === false || $folder === null ? null : (string) $folder,
            'name' => $name,
            'publicKey' => $publicKey,
            'iv' => $iv,
            'ct' => $ct,
        ];
    }

    /** Moves a key to the root (null) or into a folder the user owns. */
    public function move(string $userId, string $id, ?string $parentId): void
    {
        $exists = $this->pdo->prepare('SELECT 1 FROM ssh_keys WHERE id = ? AND user_id = ?');
        $exists->execute([$id, $userId]);
        if ($exists->fetchColumn() === false) {
            throw new InvalidArgumentException(Lang::t('ssh.missing'));
        }
        if ($parentId !== null) {
            $this->requireFolder($userId, $parentId);
            ItemTypes::assertFits($this->pdo, $userId, $parentId, 'ssh', 'ssh');
        }
        $this->pdo->prepare('UPDATE ssh_keys SET parent_id = ? WHERE id = ? AND user_id = ?')->execute([$parentId, $id, $userId]);
    }

    public function delete(string $userId, string $id): void
    {
        $stmt = $this->pdo->prepare('DELETE FROM ssh_keys WHERE id = ? AND user_id = ?');
        $stmt->execute([$id, $userId]);
        if ($stmt->rowCount() !== 1) {
            throw new InvalidArgumentException(Lang::t('ssh.missing'));
        }
    }

    /** The parent must be a folder this user owns. Missing or someone else's folder is refused the same way. */
    private function storedFolder(string $userId, string $id): ?string
    {
        $stmt = $this->pdo->prepare('SELECT parent_id FROM ssh_keys WHERE id = ? AND user_id = ?');
        $stmt->execute([$id, $userId]);
        $folder = $stmt->fetchColumn();

        return $folder === false || $folder === null ? null : (string) $folder;
    }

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
}
