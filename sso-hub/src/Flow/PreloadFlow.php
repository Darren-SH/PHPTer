<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Flow;

use PHPTer\SsoHub\Auth\TagVerifier;
use PHPTer\SsoHub\Support\AppError;
use PHPTer\SsoHub\Support\Clock;
use PHPTer\SsoHub\Support\Lang;
use PHPTer\SsoHub\Support\Tokens;
use PDO;

/**
 * Preloaded keys for people who cannot write a tag themselves (for example, on an iPhone).
 *
 * A hub admin writes a full-length key (NTAG216) onto a blank tag and the hub records only its digest. The tag
 * is handed over with no name attached. The first time the person taps it, they give a name; only then is the
 * user created. Until then the tag does not sign anyone in, and an admin can revoke an unclaimed key.
 */
final class PreloadFlow
{
    /** NTAG216 holds the longest secret. A preloaded key always uses this model and length. */
    public const MODEL = 'NTAG216';
    public const SECRET_BYTES = 591;

    /** @param array<string, string> $peppers */
    public function __construct(
        private readonly PDO $pdo,
        private readonly Clock $clock,
        private readonly array $peppers,
    ) {
    }

    /**
     * Records a key the admin has just written onto a tag. The tag must read back the same key before this is called.
     *
     * @param array{formatVersion: int, keyId: string, secret: string} $proof
     * @return array{id: string}
     */
    public function reserve(string $siteId, array $proof, string $model): array
    {
        if ($model !== self::MODEL || strlen($proof['secret']) !== self::SECRET_BYTES) {
            throw new AppError('BAD_USER_INPUT', Lang::t('preload.needsFullKey'));
        }
        $digest = $this->digestFor($proof);

        $taken = $this->pdo->prepare('SELECT 1 FROM users WHERE tag_secret_hash = ? UNION SELECT 1 FROM preloaded_keys WHERE tag_secret_hash = ?');
        $taken->execute([$digest, $digest]);
        if ($taken->fetchColumn() !== false) {
            throw new AppError('BAD_USER_INPUT', Lang::t('registration.tagRegistered'));
        }

        $id = Tokens::random(32);
        $this->pdo->prepare(
            'INSERT INTO preloaded_keys (id, website_id, tag_pepper_kid, tag_secret_hash, created_at) VALUES (?, ?, ?, ?, ?)'
        )->execute([$id, $siteId, $proof['keyId'], $digest, $this->clock->nowMs()]);

        return ['id' => $id];
    }

    /**
     * Whether this tag holds a preloaded key that nobody has claimed yet. Says nothing else, so a tag's history is not revealed.
     *
     * @param array{formatVersion: int, keyId: string, secret: string} $proof
     */
    public function isClaimable(array $proof): bool
    {
        $pepper = $this->peppers[$proof['keyId']] ?? null;
        if ($pepper === null) {
            return false;
        }
        $stmt = $this->pdo->prepare(
            'SELECT 1 FROM preloaded_keys WHERE tag_secret_hash = ? AND claimed_at IS NULL AND revoked_at IS NULL'
        );
        $stmt->execute([TagVerifier::digest($pepper, $proof['secret'])]);

        return $stmt->fetchColumn() !== false;
    }

    /**
     * The first use of a preloaded key: the person gives a name, and the account is created for this site.
     *
     * @param array{formatVersion: int, keyId: string, secret: string} $proof
     * @return array{userId: string, username: string}
     */
    public function claim(string $siteId, array $proof, string $username): array
    {
        $display = trim($username);
        $norm = mb_strtolower($display);
        if (!preg_match('/\A[a-z0-9][a-z0-9._-]{1,30}[a-z0-9]\z/', $norm)) {
            throw new AppError('BAD_USER_INPUT', Lang::t('registration.usernameRules'));
        }
        $digest = $this->digestFor($proof);

        $this->pdo->beginTransaction();
        try {
            $taken = $this->pdo->prepare('SELECT 1 FROM users WHERE username_norm = ?');
            $taken->execute([$norm]);
            if ($taken->fetchColumn() !== false) {
                throw new AppError('BAD_USER_INPUT', Lang::t('preload.usernameTaken'));
            }

            $now = $this->clock->nowMs();
            $userId = Tokens::random(32);
            // The user row comes first: the key row points at it, so the foreign key needs it to exist.
            try {
                $this->pdo->prepare(
                    'INSERT INTO users (id, username, username_norm, website_id, tag_format_version, tag_model, tag_pepper_kid, tag_secret_hash, created_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
                )->execute([$userId, $display, $norm, $siteId, 1, self::MODEL, $proof['keyId'], $digest, $now]);
            } catch (\PDOException) {
                // The tag already belongs to an account (claimed before): the same answer as any other used tag.
                throw AppError::authFailed();
            }

            $claimed = $this->pdo->prepare(
                'UPDATE preloaded_keys SET claimed_at = ?, user_id = ?
                 WHERE tag_secret_hash = ? AND claimed_at IS NULL AND revoked_at IS NULL AND website_id = ?'
            );
            $claimed->execute([$now, $userId, $digest, $siteId]);
            if ($claimed->rowCount() !== 1) {
                // Unknown, already claimed or revoked: all look the same to the person, as with other tags.
                throw AppError::authFailed();
            }

            $this->pdo->prepare('INSERT INTO user_websites (user_id, website_id, created_at) VALUES (?, ?, ?)')
                ->execute([$userId, $siteId, $now]);

            $this->pdo->commit();
        } catch (\Throwable $e) {
            $this->pdo->rollBack();
            throw $e;
        }

        return ['userId' => $userId, 'username' => $display];
    }

    /**
     * Admin list: every preloaded key for the site, with its status. No digest or key material is returned.
     *
     * @return list<array{id: string, status: string, createdAt: string, username: ?string}>
     */
    public function list(string $siteId): array
    {
        $stmt = $this->pdo->prepare(
            'SELECT pk.id, pk.created_at, pk.claimed_at, pk.revoked_at, u.username
             FROM preloaded_keys pk LEFT JOIN users u ON u.id = pk.user_id
             WHERE pk.website_id = ? ORDER BY pk.created_at DESC, pk.id'
        );
        $stmt->execute([$siteId]);
        $rows = [];
        foreach ($stmt->fetchAll() as $row) {
            $status = match (true) {
                $row['revoked_at'] !== null => 'revoked',
                $row['claimed_at'] !== null => 'claimed',
                default => 'unclaimed',
            };
            $rows[] = [
                'id' => (string) $row['id'],
                'status' => $status,
                'createdAt' => $this->isoTime((int) $row['created_at']),
                'username' => $row['username'] !== null ? (string) $row['username'] : null,
            ];
        }

        return $rows;
    }

    /**
     * Makes a backup-key account from a freshly written tag. The admin's browser made the secret and wrote it onto the tag;
     * the hub records only its digest. The account has no password and no name the person chose: it exists so that its tag
     * can authorise a backup by phone (ProxyTapFlow) and seal the admin backup. Same model and length as a preloaded key.
     *
     * @param array{formatVersion: int, keyId: string, secret: string} $proof
     * @return array{id: string}
     */
    public function createBackupKey(string $siteId, array $proof, string $model): array
    {
        if ($model !== self::MODEL || strlen($proof['secret']) !== self::SECRET_BYTES) {
            throw new AppError('BAD_USER_INPUT', Lang::t('preload.needsFullKey'));
        }
        $digest = $this->digestFor($proof);

        $taken = $this->pdo->prepare('SELECT 1 FROM users WHERE tag_secret_hash = ? UNION SELECT 1 FROM preloaded_keys WHERE tag_secret_hash = ?');
        $taken->execute([$digest, $digest]);
        if ($taken->fetchColumn() !== false) {
            throw new AppError('BAD_USER_INPUT', Lang::t('registration.tagRegistered'));
        }

        $now = $this->clock->nowMs();
        $userId = Tokens::random(32);
        $name = 'backup-' . bin2hex(random_bytes(4));
        $this->pdo->beginTransaction();
        try {
            $this->pdo->prepare(
                'INSERT INTO users (id, username, username_norm, website_id, tag_format_version, tag_model, tag_pepper_kid, tag_secret_hash, created_at, backup_key)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)'
            )->execute([$userId, $name, $name, $siteId, 1, self::MODEL, $proof['keyId'], $digest, $now]);
            $this->pdo->prepare('INSERT INTO user_websites (user_id, website_id, created_at) VALUES (?, ?, ?)')
                ->execute([$userId, $siteId, $now]);
            $this->pdo->commit();
        } catch (\Throwable $e) {
            $this->pdo->rollBack();
            throw $e;
        }

        return ['id' => $userId];
    }

    /**
     * Whether this tag is a backup key: an account made with createBackupKey, not a person's login tag.
     * Unknown tags, short keys and other accounts all answer false.
     *
     * @param array{formatVersion: int, keyId: string, secret: string} $proof
     */
    public function isBackupKeyTag(array $proof): bool
    {
        $pepper = $this->peppers[$proof['keyId']] ?? null;
        if ($pepper === null) {
            return false;
        }
        $digest = TagVerifier::digest($pepper, $proof['secret']);
        $stmt = $this->pdo->prepare('SELECT 1 FROM users WHERE tag_secret_hash = ? AND backup_key = 1 AND deleted_at IS NULL');
        $stmt->execute([$digest]);

        return $stmt->fetchColumn() !== false;
    }

    /** Revokes a key nobody has claimed yet, so its tag no longer offers an account. */
    public function revoke(string $siteId, string $id): void
    {
        $stmt = $this->pdo->prepare(
            'UPDATE preloaded_keys SET revoked_at = ? WHERE id = ? AND website_id = ? AND claimed_at IS NULL AND revoked_at IS NULL'
        );
        $stmt->execute([$this->clock->nowMs(), $id, $siteId]);
        if ($stmt->rowCount() !== 1) {
            throw new AppError('BAD_USER_INPUT', Lang::t('preload.cannotRevoke'));
        }
    }

    /** @param array{formatVersion: int, keyId: string, secret: string} $proof */
    private function digestFor(array $proof): string
    {
        $pepper = $this->peppers[$proof['keyId']] ?? null;
        if ($pepper === null) {
            throw AppError::authFailed();
        }

        return TagVerifier::digest($pepper, $proof['secret']);
    }

    private function isoTime(int $ms): string
    {
        return (new \DateTimeImmutable('@' . intdiv($ms, 1000)))->setTimezone(new \DateTimeZone('UTC'))->format('Y-m-d\TH:i:s\Z');
    }
}
