<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Flow;

use PHPTer\SsoHub\Support\Clock;
use PHPTer\SsoHub\Support\Tokens;
use PDO;

/**
 * "The browser is waiting for a tag": set when a website's sign-in opens on a phone that cannot read tags in the page
 * (iPhone). The tag's link then opens in the same browser, and the hub finds this record through the browser's cookie.
 * The tag tap still proves who is signing in, and the person confirms the site before anything is approved.
 */
final class SignInExpectation
{
    public const LIFETIME_MS = 300_000;

    public function __construct(private readonly PDO $pdo, private readonly Clock $clock)
    {
    }

    /** Returns the cookie value (the record holds only its hash). */
    public function create(string $requestId): string
    {
        $token = Tokens::random();
        $now = $this->clock->nowMs();
        $this->pdo->prepare('INSERT INTO sign_in_expectations (id_hash, request_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
            ->execute([Tokens::hash($token), $requestId, $now, $now + self::LIFETIME_MS]);

        return $token;
    }

    /** The request this browser is waiting on, or null. */
    public function requestFor(?string $token): ?string
    {
        if ($token === null || $token === '') {
            return null;
        }
        $stmt = $this->pdo->prepare('SELECT request_id FROM sign_in_expectations WHERE id_hash = ? AND expires_at > ?');
        $stmt->execute([Tokens::hash($token), $this->clock->nowMs()]);
        $id = $stmt->fetchColumn();

        return $id === false ? null : (string) $id;
    }

    public function forget(?string $token): void
    {
        if ($token === null || $token === '') {
            return;
        }
        $this->pdo->prepare('DELETE FROM sign_in_expectations WHERE id_hash = ?')->execute([Tokens::hash($token)]);
    }
}
