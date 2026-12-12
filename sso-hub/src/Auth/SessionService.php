<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Auth;

use PHPTer\SsoHub\Support\Clock;
use PHPTer\SsoHub\Support\Tokens;
use PDO;

/**
 * Hub sessions (design §4, §12 of the plan). One session per sign-in, expiring a fixed time after sign-in.
 * Only the SHA-256 of the cookie token is stored.
 */
final class SessionService
{
    public function __construct(
        private readonly PDO $pdo,
        private readonly Clock $clock,
        private readonly int $hours,
    ) {
    }

    /** Creates a session and returns the raw token for the cookie. */
    public function create(string $userId): string
    {
        $token = Tokens::random();
        $now = $this->clock->nowMs();
        $this->pdo->prepare(
            'INSERT INTO hub_sessions (id_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)'
        )->execute([Tokens::hash($token), $userId, $now, $now + $this->hours * 3600_000]);

        return $token;
    }

    /** When a live session was created (ms), or null if the token is missing or expired. */
    public function createdAtFor(?string $token): ?int
    {
        if ($token === null || $token === '') {
            return null;
        }
        $stmt = $this->pdo->prepare('SELECT created_at FROM hub_sessions WHERE id_hash = ? AND expires_at > ?');
        $stmt->execute([Tokens::hash($token), $this->clock->nowMs()]);
        $created = $stmt->fetchColumn();

        return $created === false ? null : (int) $created;
    }

    /** The user id for a live session, or null if the token is missing, expired, or the user is deleted. */
    public function userIdFor(?string $token): ?string
    {
        if ($token === null || $token === '') {
            return null;
        }
        $stmt = $this->pdo->prepare(
            'SELECT s.user_id FROM hub_sessions s JOIN users u ON u.id = s.user_id '
            . 'WHERE s.id_hash = ? AND s.expires_at > ? AND u.deleted_at IS NULL'
        );
        $stmt->execute([Tokens::hash($token), $this->clock->nowMs()]);
        $userId = $stmt->fetchColumn();

        return $userId === false ? null : (string) $userId;
    }

    public function revoke(?string $token): void
    {
        if ($token === null || $token === '') {
            return;
        }
        $this->pdo->prepare('DELETE FROM hub_sessions WHERE id_hash = ?')->execute([Tokens::hash($token)]);
    }
}
