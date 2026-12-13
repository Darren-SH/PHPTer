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

    /** @return array{total: int, items: list<array{id: string, name: string, publicKey: string, iv: string, ct: string}>} */
    public function page(string $userId, int $offset, int $limit): array
    {
        $limit = max(1, min(self::PAGE_MAX, $limit));
        $offset = max(0, $offset);

        $count = $this->pdo->prepare('SELECT COUNT(*) FROM ssh_keys WHERE user_id = ?');
        $count->execute([$userId]);
        $total = (int) $count->fetchColumn();

        $stmt = $this->pdo->prepare(
            'SELECT id, name, public_key, iv, ct FROM ssh_keys WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT '
            . $limit . ' OFFSET ' . $offset
        );
        $stmt->execute([$userId]);

        return [
            'total' => $total,
            'items' => array_map(static fn (array $r): array => [
                'id' => (string) $r['id'],
                'name' => (string) $r['name'],
                'publicKey' => (string) $r['public_key'],
                'iv' => (string) $r['iv'],
                'ct' => (string) $r['ct'],
            ], $stmt->fetchAll()),
        ];
    }

    /** @return array{id: string, name: string, publicKey: string, iv: string, ct: string} */
    public function save(string $userId, ?string $id, string $name, string $publicKey, string $iv, string $ct): array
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
        if ($id === null) {
            $id = Tokens::random(16);
            $this->pdo->prepare(
                'INSERT INTO ssh_keys (id, user_id, name, public_key, iv, ct, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
            )->execute([$id, $userId, $name, $publicKey, $iv, $ct, $now, $now]);
        } else {
            $update = $this->pdo->prepare(
                'UPDATE ssh_keys SET name = ?, public_key = ?, iv = ?, ct = ?, updated_at = ? WHERE id = ? AND user_id = ?'
            );
            $update->execute([$name, $publicKey, $iv, $ct, $now, $id, $userId]);
            if ($update->rowCount() !== 1) {
                throw new InvalidArgumentException(Lang::t('ssh.missing'));
            }
        }

        return ['id' => $id, 'name' => $name, 'publicKey' => $publicKey, 'iv' => $iv, 'ct' => $ct];
    }

    public function delete(string $userId, string $id): void
    {
        $stmt = $this->pdo->prepare('DELETE FROM ssh_keys WHERE id = ? AND user_id = ?');
        $stmt->execute([$id, $userId]);
        if ($stmt->rowCount() !== 1) {
            throw new InvalidArgumentException(Lang::t('ssh.missing'));
        }
    }
}
