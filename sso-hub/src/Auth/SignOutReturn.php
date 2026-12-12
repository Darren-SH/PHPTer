<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Auth;

use PDO;

/**
 * Decides where /signout may send the browser after ending the hub session. Only an origin (scheme, host, port)
 * that a registered website uses for its return URLs is allowed, so the hub cannot be used as an open redirect.
 */
final class SignOutReturn
{
    public function __construct(private readonly PDO $pdo)
    {
    }

    public function allowed(string $url): bool
    {
        $origin = self::originOf($url);
        if ($origin === null) {
            return false;
        }

        foreach ($this->pdo->query('SELECT return_urls FROM websites WHERE deleted_at IS NULL')->fetchAll(PDO::FETCH_COLUMN) as $json) {
            foreach ((array) json_decode((string) $json, true) as $registered) {
                if (is_string($registered) && self::originOf($registered) === $origin) {
                    return true;
                }
            }
        }

        return false;
    }

    /** scheme://host[:port] for an absolute http(s) URL with no user info, or null. */
    private static function originOf(string $url): ?string
    {
        $parts = parse_url($url);
        if (!is_array($parts) || !isset($parts['scheme'], $parts['host']) || isset($parts['user']) || isset($parts['pass'])) {
            return null;
        }
        $scheme = strtolower((string) $parts['scheme']);
        if ($scheme !== 'https' && $scheme !== 'http') {
            return null;
        }

        return $scheme . '://' . strtolower((string) $parts['host']) . (isset($parts['port']) ? ':' . $parts['port'] : '');
    }
}
