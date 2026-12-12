<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Flow;

use InvalidArgumentException;
use PHPTer\SsoHub\Auth\RateLimiter;
use PHPTer\SsoHub\Support\AppError;
use PHPTer\SsoHub\Support\Clock;
use PHPTer\SsoHub\Support\Tokens;
use PDO;

/**
 * Tap by proxy: a signed-in PC shows a QR code, and a phone taps the tag for it.
 * The PC's key K is only in the QR code's fragment, so the server never sees it. The phone encrypts the
 * key it derived from the tag to K and sends that ciphertext. The server stores it until the PC reads it once.
 */
final class ProxyTapFlow
{
    public const MINUTES = 5;
    public const PURPOSES = ['backup', 'vault'];
    private const BLOB = '/\A[A-Za-z0-9_-]{16,512}\z/';

    public function __construct(
        private readonly PDO $pdo,
        private readonly Clock $clock,
        private readonly LoginService $login,
        private readonly RateLimiter $limiter,
    ) {
    }

    /** The PC starts a request. Returns its id (the QR code's path). */
    public function start(string $userId, string $purpose): string
    {
        if (!in_array($purpose, self::PURPOSES, true)) {
            throw new AppError('BAD_USER_INPUT', 'Unknown purpose.');
        }
        $retryMs = $this->limiter->hit('proxy-start:' . $userId, 30, 60_000);
        if ($retryMs !== null) {
            throw new AppError('RATE_LIMITED', 'Too many requests. Try again shortly.', ['retryAfter' => (int) ceil($retryMs / 1000)]);
        }
        $now = $this->clock->nowMs();
        $id = Tokens::random(16);
        $this->pdo->prepare(
            'INSERT INTO proxy_taps (id, user_id, purpose, blob, created_at, expires_at) VALUES (?, ?, ?, NULL, ?, ?)'
        )->execute([$id, $userId, $purpose, $now, $now + self::MINUTES * 60_000]);

        return $id;
    }

    /** What the phone should do (the purpose only; nothing secret). */
    public function purpose(string $id): string
    {
        $row = $this->load($id);
        if ($row === null || $this->closed($row)) {
            throw new AppError('FLOW_EXPIRED', 'This request has expired or was already used. Start again on your computer.');
        }

        return (string) $row['purpose'];
    }

    /**
     * The phone's step: checks the tag, and stores the ciphertext of the key for the PC that asked.
     *
     * @param array{formatVersion: int, keyId: string, secret: string} $proof
     */
    public function complete(string $id, array $proof, string $blob, string $ip): void
    {
        if (preg_match(self::BLOB, $blob) !== 1) {
            throw new AppError('BAD_USER_INPUT', 'The phone sent an unexpected result.');
        }
        $userId = $this->login->verifyTagOnly($proof, $ip);

        $row = $this->load($id);
        if ($row === null || $this->closed($row) || $row['blob'] !== null) {
            throw new AppError('FLOW_EXPIRED', 'This request has expired or was already used. Start again on your computer.');
        }
        if ((string) $row['user_id'] !== $userId) {
            throw new AppError('FORBIDDEN', 'That tag is not for this request.');
        }
        $stmt = $this->pdo->prepare('UPDATE proxy_taps SET blob = ? WHERE id = ? AND blob IS NULL AND used_at IS NULL');
        $stmt->execute([$blob, $id]);
        if ($stmt->rowCount() !== 1) {
            throw new AppError('FLOW_EXPIRED', 'This request has expired or was already used. Start again on your computer.');
        }
    }

    /**
     * The PC polls. Returns null while the phone has not finished. Returns the ciphertext once, then the request is used up.
     */
    public function result(string $id, string $userId): ?string
    {
        $row = $this->load($id);
        if ($row === null || (string) $row['user_id'] !== $userId || $this->closed($row)) {
            throw new AppError('FLOW_EXPIRED', 'This request has expired or was already used. Start again.');
        }
        if ($row['blob'] === null) {
            return null;
        }
        $stmt = $this->pdo->prepare('UPDATE proxy_taps SET used_at = ?, blob = NULL WHERE id = ? AND used_at IS NULL AND blob IS NOT NULL');
        $stmt->execute([$this->clock->nowMs(), $id]);
        if ($stmt->rowCount() !== 1) {
            throw new AppError('FLOW_EXPIRED', 'This request has expired or was already used. Start again.');
        }

        return (string) $row['blob'];
    }

    /** @return array<string, mixed>|null */
    private function load(string $id): ?array
    {
        if (!preg_match('/\A[A-Za-z0-9_-]{16,32}\z/', $id)) {
            return null;
        }
        $stmt = $this->pdo->prepare('SELECT user_id, purpose, blob, expires_at, used_at FROM proxy_taps WHERE id = ?');
        $stmt->execute([$id]);
        $row = $stmt->fetch();

        return $row === false ? null : $row;
    }

    /** @param array<string, mixed> $row */
    private function closed(array $row): bool
    {
        return $row['used_at'] !== null || (int) $row['expires_at'] <= $this->clock->nowMs();
    }
}
