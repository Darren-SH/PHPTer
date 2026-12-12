<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Support;

/** UUID version 7 (RFC 9562): a millisecond timestamp, then random bits. Sorts by creation time and does not clash. */
final class Uuid7
{
    public const PATTERN = '/\A[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\z/';

    public static function generate(?int $unixMs = null): string
    {
        $unixMs ??= (int) floor(microtime(true) * 1000);
        $bytes = substr(pack('J', $unixMs), 2, 6) . random_bytes(10);
        $bytes[6] = chr((ord($bytes[6]) & 0x0f) | 0x70);
        $bytes[8] = chr((ord($bytes[8]) & 0x3f) | 0x80);
        $hex = bin2hex($bytes);

        return substr($hex, 0, 8) . '-' . substr($hex, 8, 4) . '-' . substr($hex, 12, 4) . '-'
            . substr($hex, 16, 4) . '-' . substr($hex, 20, 12);
    }

    public static function isValid(string $id): bool
    {
        return preg_match(self::PATTERN, $id) === 1;
    }
}
