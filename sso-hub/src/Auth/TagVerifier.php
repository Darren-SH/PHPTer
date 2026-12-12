<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Auth;

use PDO;

/**
 * Verifies a scanned tag against the users table (plan §6).
 *
 *   digest = HMAC-SHA-256(pepper[kid], "PHPTER/v1/secret" ‖ 0x00 ‖ secret)
 *
 * The digest is looked up through the unique index, then confirmed with hash_equals.
 * A miss still runs one comparison, so hits and misses take similar time.
 */
final class TagVerifier
{
    private const LABEL = "PHPTER/v1/secret\0";

    /** @param array<string, string> $peppers key id => 32-byte pepper */
    public function __construct(
        private readonly PDO $pdo,
        private readonly array $peppers,
    ) {
    }

    public static function digest(string $pepper, string $rawSecret): string
    {
        return hash_hmac('sha256', self::LABEL . $rawSecret, $pepper);
    }

    /**
     * @param array{formatVersion: int, keyId: string, secret: string} $proof from TagUrl::parse()
     * @return array{id: string, username: string, websiteId: string}|null null for any failure
     */
    public function verify(array $proof): ?array
    {
        $kid = $proof['keyId'];
        $secret = $proof['secret'];

        $pepper = $this->peppers[$kid] ?? null;
        if ($pepper === null) {
            hash_equals(self::digest(str_repeat("\0", 32), $secret), str_repeat('0', 64)); // timing pad
            return null;
        }

        $digest = self::digest($pepper, $secret);

        $stmt = $this->pdo->prepare(
            'SELECT id, username, website_id, tag_format_version, tag_pepper_kid, tag_secret_hash '
            . 'FROM users WHERE tag_secret_hash = ? AND deleted_at IS NULL'
        );
        $stmt->execute([$digest]);
        $row = $stmt->fetch();

        if ($row === false) {
            hash_equals($digest, str_repeat('0', 64)); // timing pad for a miss
            return null;
        }
        if (
            !hash_equals((string) $row['tag_secret_hash'], $digest)
            || (int) $row['tag_format_version'] !== $proof['formatVersion']
            || $row['tag_pepper_kid'] !== $kid
        ) {
            return null;
        }

        return [
            'id' => (string) $row['id'],
            'username' => (string) $row['username'],
            'websiteId' => (string) $row['website_id'],
        ];
    }
}
