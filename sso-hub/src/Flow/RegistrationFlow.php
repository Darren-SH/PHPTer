<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Flow;

use PHPTer\SsoHub\Support\Lang;
use DateTimeImmutable;
use DateTimeZone;
use PHPTer\SsoHub\Auth\RateLimiter;
use PHPTer\SsoHub\Auth\TagVerifier;
use PHPTer\SsoHub\Support\AppError;
use PHPTer\SsoHub\Support\Clock;
use PHPTer\SsoHub\Support\Tokens;
use PDO;

/**
 * Website-created users (design §6.5).
 *
 * A website with can_create_users calls createUser and gets a registration link. The link is
 * written onto a tag. Tapping that tag opens the link, and the page writes a new secret onto the
 * same tag, reads it back, and sends the secret here. Only then is the user row created.
 */
final class RegistrationFlow
{
    public const FORMAT_VERSION = 1;
    public const INVITE_HOURS = 24;
    public const CREATE_LIMIT = 100;          // invites per website
    public const CREATE_WINDOW_MS = 3_600_000; // per hour

    /**
     * Models and the secret sizes they hold (plan §5.3). The same table is in web/src/app/register.page.ts.
     * Keep both in step with tests/fixtures/tag-models.json (TagModelTableTest checks them).
     */
    private const MODEL_BYTES = ['NTAG213' => 45, 'NTAG215' => 309, 'NTAG216' => 591];

    /** @param array<string, string> $peppers */
    public function __construct(
        private readonly PDO $pdo,
        private readonly Clock $clock,
        private readonly string $hubOrigin,
        private readonly TagVerifier $verifier,
        private readonly array $peppers,
        private readonly RateLimiter $limiter,
    ) {
    }

    /** @return array{registrationUrl: string, expiresAt: string} */
    public function createInvite(string $websiteId, string $username, array $defaults = []): array
    {
        $this->assertCanCreateUsers($websiteId);

        $limited = $this->limiter->hit('invite:' . $websiteId, self::CREATE_LIMIT, self::CREATE_WINDOW_MS);
        if ($limited !== null) {
            throw new AppError('RATE_LIMITED', Lang::t('registration.tooManyInvites'), ['retryAfter' => (int) ceil($limited / 1000)]);
        }

        $display = trim($username);
        $norm = mb_strtolower($display);
        if (!preg_match('/\A[a-z0-9][a-z0-9._-]{1,30}[a-z0-9]\z/', $norm)) {
            throw new AppError('BAD_USER_INPUT', Lang::t('registration.usernameRules'));
        }
        // An existing username is allowed here: the invite can then be used to link that account (see link()).
        // A new account still cannot take a taken username (complete() checks).

        $now = $this->clock->nowMs();
        $expiresAt = $now + self::INVITE_HOURS * 3_600_000;
        $token = Tokens::random(32);

        // A newer invite for the same username replaces older unused ones.
        $this->pdo->prepare(
            'UPDATE registration_invites SET expires_at = ? WHERE username_norm = ? AND used_at IS NULL AND expires_at > ?'
        )->execute([$now, $norm, $now]);

        // Only hub admins pass default folders (see Schema). A website's own invites get none.
        $defaultsJson = $defaults === [] ? null : json_encode(array_values($defaults), JSON_UNESCAPED_UNICODE);
        $this->pdo->prepare(
            'INSERT INTO registration_invites (token_hash, website_id, username, username_norm, created_at, expires_at, default_folders)
             VALUES (?, ?, ?, ?, ?, ?, ?)'
        )->execute([Tokens::hash($token), $websiteId, $display, $norm, $now, $expiresAt, $defaultsJson]);

        return [
            'registrationUrl' => rtrim($this->hubOrigin, '/') . '/register/' . $token,
            'expiresAt' => $this->isoTime($expiresAt),
        ];
    }

    /**
     * The default folders this account still has to be given: the newest invite for it that carries a list and has
     * not been applied yet. The browser creates them the next time the vault is unlocked.
     *
     * @return list<array{name: string, contains: string}>
     */
    public function pendingDefaults(string $userId): array
    {
        $stmt = $this->pdo->prepare(
            'SELECT default_folders FROM registration_invites
             WHERE user_id = ? AND defaults_applied = 0 AND default_folders IS NOT NULL
             ORDER BY created_at DESC LIMIT 1'
        );
        $stmt->execute([$userId]);
        $json = $stmt->fetchColumn();
        $rows = is_string($json) ? json_decode($json, true) : null;

        return is_array($rows) ? array_values($rows) : [];
    }

    /** Called once the browser has created the pending folders. */
    public function markDefaultsApplied(string $userId): void
    {
        $this->pdo->prepare(
            'UPDATE registration_invites SET defaults_applied = 1
             WHERE user_id = ? AND defaults_applied = 0 AND default_folders IS NOT NULL'
        )->execute([$userId]);
    }

    /**
     * What the registration page needs to show and to build the tag. Unknown, used, expired and
     * disabled-website invites all look the same.
     *
     * @return array{username: string, siteName: string, expiresAt: string, formatVersion: int, keyId: string}
     */
    public function inspect(string $token): array
    {
        $row = $this->activeInvite($token);
        if ($row === null) {
            throw new AppError('FLOW_EXPIRED', Lang::t('registration.linkExpiredOrUsed'));
        }

        return [
            'username' => (string) $row['username'],
            'siteName' => (string) $row['site_name'],
            'expiresAt' => $this->isoTime((int) $row['expires_at']),
            'formatVersion' => self::FORMAT_VERSION,
            'keyId' => $this->currentKeyId(),
        ];
    }

    /**
     * Creates the user once the page has written and verified the tag.
     *
     * @return array{userId: string, username: string}
     */
    public function complete(string $token, array $proof, string $model): array
    {
        if (!isset(self::MODEL_BYTES[$model]) || strlen($proof['secret']) !== self::MODEL_BYTES[$model]) {
            throw new AppError('BAD_USER_INPUT', Lang::t('registration.tagSizeMismatch'));
        }
        $pepper = $this->peppers[$proof['keyId']] ?? null;
        if ($pepper === null) {
            throw AppError::authFailed();
        }
        $digest = TagVerifier::digest($pepper, $proof['secret']);

        $this->pdo->beginTransaction();
        try {
            $row = $this->activeInvite($token);
            if ($row === null) {
                throw new AppError('FLOW_EXPIRED', Lang::t('registration.linkExpiredOrUsed'));
            }
            if ($this->usernameTaken((string) $row['username_norm'])) {
                throw new AppError('BAD_USER_INPUT', Lang::t('registration.usernameTaken'));
            }

            $userId = Tokens::random(32);
            $now = $this->clock->nowMs();
            $claimed = $this->pdo->prepare(
                'UPDATE registration_invites SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?'
            );
            $claimed->execute([$now, Tokens::hash($token), $now]);
            if ($claimed->rowCount() !== 1) {
                throw new AppError('FLOW_EXPIRED', Lang::t('registration.linkExpiredOrUsed'));
            }

            try {
                $this->pdo->prepare(
                    'INSERT INTO users (id, username, username_norm, website_id, tag_format_version, tag_model, tag_pepper_kid, tag_secret_hash, created_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
                )->execute([
                    $userId, $row['username'], $row['username_norm'], $row['website_id'],
                    1, $model, $proof['keyId'], $digest, $now,
                ]);
            } catch (\PDOException) {
                // The secret is already on another account (or the username was just taken).
                throw new AppError('BAD_USER_INPUT', Lang::t('registration.tagRegistered'));
            }

            $this->pdo->prepare('UPDATE registration_invites SET user_id = ? WHERE token_hash = ?')
                ->execute([$userId, Tokens::hash($token)]);
            $this->addMembership($userId, (string) $row['website_id'], $now);

            $this->pdo->commit();
        } catch (\Throwable $e) {
            $this->pdo->rollBack();
            throw $e;
        }

        return ['userId' => $userId, 'username' => (string) $row['username']];
    }

    /** @return array<string, mixed>|null */
    /**
     * Uses a tag's existing account for this invite's website, instead of creating a new account. The caller
     * has already verified the tag and passes the account's user id. The invite is used up.
     *
     * @return array{userId: string, username: string}
     * @throws AppError FLOW_EXPIRED for an invite that is used or expired; AUTH_FAILED if the account is gone
     */
    public function link(string $token, string $userId): array
    {
        $this->pdo->beginTransaction();
        try {
            $row = $this->activeInvite($token);
            if ($row === null) {
                throw new AppError('FLOW_EXPIRED', Lang::t('registration.linkExpiredOrUsed'));
            }
            $stmt = $this->pdo->prepare('SELECT username FROM users WHERE id = ? AND deleted_at IS NULL');
            $stmt->execute([$userId]);
            $account = $stmt->fetch();
            if ($account === false) {
                throw AppError::authFailed();
            }

            $now = $this->clock->nowMs();
            $claimed = $this->pdo->prepare(
                'UPDATE registration_invites SET used_at = ?, user_id = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?'
            );
            $claimed->execute([$now, $userId, Tokens::hash($token), $now]);
            if ($claimed->rowCount() !== 1) {
                throw new AppError('FLOW_EXPIRED', Lang::t('registration.linkExpiredOrUsed'));
            }
            $this->addMembership($userId, (string) $row['website_id'], $now);

            $this->pdo->commit();
        } catch (\Throwable $e) {
            $this->pdo->rollBack();
            throw $e;
        }

        return ['userId' => $userId, 'username' => (string) $account['username']];
    }

    /** Records that an account is linked to a website. Linking the same pair again changes nothing. */
    private function addMembership(string $userId, string $websiteId, int $now): void
    {
        $stmt = $this->pdo->prepare('SELECT 1 FROM user_websites WHERE user_id = ? AND website_id = ?');
        $stmt->execute([$userId, $websiteId]);
        if ($stmt->fetchColumn() === false) {
            $this->pdo->prepare('INSERT INTO user_websites (user_id, website_id, created_at) VALUES (?, ?, ?)')
                ->execute([$userId, $websiteId, $now]);
        }
    }

    private function activeInvite(string $token): ?array
    {
        $stmt = $this->pdo->prepare(
            'SELECT i.username, i.username_norm, i.website_id, i.expires_at, w.name AS site_name
             FROM registration_invites i JOIN websites w ON w.id = i.website_id
             WHERE i.token_hash = ? AND i.used_at IS NULL AND i.expires_at > ? AND w.deleted_at IS NULL'
        );
        $stmt->execute([Tokens::hash($token), $this->clock->nowMs()]);
        $row = $stmt->fetch();

        return $row === false ? null : $row;
    }

    private function assertCanCreateUsers(string $websiteId): void
    {
        $stmt = $this->pdo->prepare('SELECT can_create_users FROM websites WHERE id = ? AND deleted_at IS NULL');
        $stmt->execute([$websiteId]);
        $row = $stmt->fetch();
        if ($row === false || (int) $row['can_create_users'] !== 1) {
            throw new AppError('FORBIDDEN', Lang::t('registration.siteCannotCreate'));
        }
    }

    /** Taken if any account has the name, including deleted ones: deleted usernames are never reused (design §11). */
    private function usernameTaken(string $norm): bool
    {
        $stmt = $this->pdo->prepare('SELECT 1 FROM users WHERE username_norm = ?');
        $stmt->execute([$norm]);

        return $stmt->fetch() !== false;
    }

    /** New tags use the first key in TAG_PEPPERS. */
    public function currentKeyId(): string
    {
        return (string) array_key_first($this->peppers);
    }

    private function isoTime(int $ms): string
    {
        return (new DateTimeImmutable('@' . intdiv($ms, 1000), new DateTimeZone('UTC')))
            ->format('Y-m-d\TH:i:s\Z');
    }
}
