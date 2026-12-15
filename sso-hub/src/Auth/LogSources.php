<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Auth;

use PDO;
use PHPTer\SsoHub\Support\Clock;
use PHPTer\SsoHub\Support\Tokens;

/**
 * Credentials for apps that send their logs to the hub. Each app has its own, separate from its SSO site credential,
 * so a leaked log credential cannot sign anyone in. The secret is stored only as a hash.
 */
final class LogSources
{
    private const NAME = '/\A[a-z0-9][a-z0-9-]{0,63}\z/';

    public function __construct(private readonly PDO $pdo, private readonly Clock $clock)
    {
    }

    /** Creates a source and returns its credential, "<id>.<secret>". The secret is not shown again. */
    public function create(string $name): string
    {
        if (!preg_match(self::NAME, $name)) {
            throw new \InvalidArgumentException('name must be lowercase letters, digits and dashes, up to 64 characters');
        }
        $id = Tokens::random(16);
        $secret = Tokens::random(32);
        $this->pdo->prepare(
            'INSERT INTO log_sources (id, name, secret_hash, enabled, created_t) VALUES (?, ?, ?, 1, ?)'
        )->execute([$id, $name, Tokens::hash($secret), $this->clock->nowMs()]);

        return $id . '.' . $secret;
    }

    /** The source name for a valid, enabled credential, or null. Never says which part was wrong. */
    public function authenticate(string $authorization): ?string
    {
        if (!preg_match('/\ABearer ([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})\z/', $authorization, $m)) {
            return null;
        }
        [, $id, $secret] = $m;
        $stmt = $this->pdo->prepare('SELECT name, secret_hash FROM log_sources WHERE id = ? AND enabled = 1 AND deleted_at IS NULL');
        $stmt->execute([$id]);
        $row = $stmt->fetch();
        if ($row === false || !hash_equals((string) $row['secret_hash'], Tokens::hash($secret))) {
            return null;
        }
        $this->pdo->prepare('UPDATE log_sources SET last_seen_t = ? WHERE id = ?')->execute([$this->clock->nowMs(), $id]);

        return (string) $row['name'];
    }

    /** Turns a source off. Its credential stops working at once. Returns whether a source was changed. */
    public function disable(string $name): bool
    {
        $stmt = $this->pdo->prepare('UPDATE log_sources SET enabled = 0 WHERE name = ? AND deleted_at IS NULL');
        $stmt->execute([$name]);

        return $stmt->rowCount() > 0;
    }
}
