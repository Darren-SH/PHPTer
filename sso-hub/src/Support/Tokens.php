<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Support;

final class Tokens
{
    /** Random bytes as base64url without padding. */
    public static function random(int $bytes = 32): string
    {
        return rtrim(strtr(base64_encode(random_bytes($bytes)), '+/', '-_'), '=');
    }

    /** Storage form of a token: SHA-256 in hex. Raw tokens are never stored. */
    public static function hash(string $token): string
    {
        return hash('sha256', $token);
    }
}
