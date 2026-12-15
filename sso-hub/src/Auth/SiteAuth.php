<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Auth;

use PHPTer\SsoHub\Support\Tokens;
use PDO;

/**
 * Authenticates a website's server-to-server calls (design §4, §7).
 *
 * Header: "Authorization: Bearer <websiteId>.<secret>". The secret is stored as SHA-256 only.
 */
final class SiteAuth
{
    private const DUMMY = '0000000000000000000000000000000000000000000000000000000000000000';

    public function __construct(private readonly PDO $pdo)
    {
    }

    /** The website id for valid credentials, or null. Never says which part was wrong. */
    public function authenticate(string $authorization): ?string
    {
        if (!preg_match('/\ABearer ([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})\z/', $authorization, $m)) {
            return null;
        }
        [, $websiteId, $secret] = $m;

        $stmt = $this->pdo->prepare('SELECT secret_hash FROM websites WHERE id = ? AND deleted_at IS NULL');
        $stmt->execute([$websiteId]);
        $stored = $stmt->fetchColumn();
        if ($stored === false) {
            hash_equals(self::DUMMY, Tokens::hash($secret)); // timing pad
            return null;
        }

        return hash_equals((string) $stored, Tokens::hash($secret)) ? $websiteId : null;
    }

    /** The name a website was registered with, or null when it is gone. Used as the app name for its logs. */
    public function nameOf(string $websiteId): ?string
    {
        $stmt = $this->pdo->prepare('SELECT name FROM websites WHERE id = ? AND deleted_at IS NULL');
        $stmt->execute([$websiteId]);
        $name = $stmt->fetchColumn();

        return $name === false ? null : (string) $name;
    }
}
