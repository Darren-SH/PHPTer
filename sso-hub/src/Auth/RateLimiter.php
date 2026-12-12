<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Auth;

use PHPTer\SsoHub\Db\Database;
use PHPTer\SsoHub\Support\Clock;
use PDO;

/**
 * Fixed-window rate limiter kept in the database (plan §7.6), so every PHP worker shares the counts.
 */
final class RateLimiter
{
    public function __construct(
        private readonly PDO $pdo,
        private readonly Clock $clock,
    ) {
    }

    /**
     * Records one hit against $key.
     *
     * @return int|null null if the hit is allowed, otherwise milliseconds until the window resets
     */
    public function hit(string $key, int $limit, int $windowMs): ?int
    {
        $now = $this->clock->nowMs();
        $windowIndex = intdiv($now, $windowMs);
        $windowStart = $windowIndex * $windowMs;
        $bucket = $key . '|' . $windowIndex;

        $upsert = Database::dialect($this->pdo) === 'sqlite'
            ? 'INSERT INTO rate_limits (bucket_key, window_start, count) VALUES (?, ?, 1) '
              . 'ON CONFLICT(bucket_key) DO UPDATE SET count = count + 1'
            : 'INSERT INTO rate_limits (bucket_key, window_start, `count`) VALUES (?, ?, 1) '
              . 'ON DUPLICATE KEY UPDATE `count` = `count` + 1';
        $this->pdo->prepare($upsert)->execute([$bucket, $windowStart]);

        $stmt = $this->pdo->prepare('SELECT count FROM rate_limits WHERE bucket_key = ?');
        $stmt->execute([$bucket]);
        $count = (int) $stmt->fetchColumn();

        return $count > $limit ? $windowStart + $windowMs - $now : null;
    }
}
