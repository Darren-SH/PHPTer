<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Flow;

use PHPTer\SsoHub\Support\AppError;
use PHPTer\SsoHub\Support\Clock;
use PHPTer\SsoHub\Support\Tokens;
use PDO;

/**
 * What a registered website can do (design §6.1, §6.4, §7).
 * Every method is called with the website id that SiteAuth verified.
 */
final class SiteFlow
{
    /** One-time codes are valid for this long after approval (design §8). */
    public const CODE_TTL_MS = 60_000;

    public function __construct(
        private readonly PDO $pdo,
        private readonly Clock $clock,
        private readonly string $hubOrigin,
        private readonly int $requestMinutes,
    ) {
    }

    /**
     * @return array{requestId: string, loginUrl: string, expiresAt: string} expiresAt is ISO-8601 UTC
     * @throws AppError FORBIDDEN for an unregistered return URL or disabled website, BAD_USER_INPUT for a weak state
     */
    public function createLoginRequest(string $websiteId, string $returnUrl, string $state): array
    {
        if (strlen($state) < 16 || strlen($state) > 256 || !preg_match('/\A[\x21-\x7E]+\z/', $state)) {
            throw new AppError('BAD_USER_INPUT', 'state must be 16 to 256 printable characters.');
        }

        $stmt = $this->pdo->prepare('SELECT return_urls, deleted_at FROM websites WHERE id = ?');
        $stmt->execute([$websiteId]);
        $site = $stmt->fetch();
        $allowed = $site === false ? null : json_decode((string) $site['return_urls'], true);
        if ($site === false || $site['deleted_at'] !== null || !is_array($allowed) || !in_array($returnUrl, $allowed, true)) {
            throw new AppError('FORBIDDEN', 'This return URL is not registered for this website.');
        }

        $now = $this->clock->nowMs();
        $requestId = Tokens::random(16);
        $expiresAt = $now + $this->requestMinutes * 60_000;
        $this->pdo->prepare(
            "INSERT INTO login_requests (id, website_id, return_url, state, method, status, created_at, expires_at)
             VALUES (?, ?, ?, ?, 'nfc', 'pending', ?, ?)"
        )->execute([$requestId, $websiteId, $returnUrl, $state, $now, $expiresAt]);

        return [
            'requestId' => $requestId,
            'loginUrl' => $this->hubOrigin . '/login?r=' . $requestId,
            'expiresAt' => gmdate('Y-m-d\TH:i:s\Z', intdiv($expiresAt, 1000)),
        ];
    }

    /**
     * Redeems a one-time code. Single use, bound to the website that started the request.
     *
     * @return array{id: string, username: string, isAdmin: bool}
     * @throws AppError FLOW_EXPIRED for any unusable code, so the reason is not revealed
     */
    public function exchangeCode(string $websiteId, string $code): array
    {
        if (!preg_match('/\A[A-Za-z0-9_-]{43}\z/', $code)) {
            throw new AppError('FLOW_EXPIRED', 'This sign-in code is not valid.');
        }

        $stmt = $this->pdo->prepare(
            'SELECT id, website_id, status, user_id, completed_at FROM login_requests WHERE code_hash = ?'
        );
        $stmt->execute([Tokens::hash($code)]);
        $row = $stmt->fetch();
        $now = $this->clock->nowMs();

        if (
            $row === false
            || $row['website_id'] !== $websiteId
            || $row['status'] !== 'approved'
            || (int) $row['completed_at'] + self::CODE_TTL_MS <= $now
        ) {
            throw new AppError('FLOW_EXPIRED', 'This sign-in code is not valid.');
        }

        $user = $this->activeUser((string) $row['user_id']);
        if ($user === null) {
            throw new AppError('FLOW_EXPIRED', 'This sign-in code is not valid.');
        }

        $mark = $this->pdo->prepare("UPDATE login_requests SET status = 'used' WHERE id = ? AND status = 'approved'");
        $mark->execute([$row['id']]);
        if ($mark->rowCount() !== 1) {
            throw new AppError('FLOW_EXPIRED', 'This sign-in code has already been used.');
        }

        return $user;
    }

    /** @return array{id: string, username: string, isAdmin: bool}|null null for unknown or deleted users */
    public function getUser(string $userId): ?array
    {
        return $this->activeUser($userId);
    }

    /**
     * The user's details for a site. isAdmin is read from the hub's own record only: no request value can set it,
     * and it is true only for hub admins.
     *
     * @return array{id: string, username: string, isAdmin: bool}|null
     */
    private function activeUser(string $userId): ?array
    {
        $stmt = $this->pdo->prepare('SELECT id, username, is_admin FROM users WHERE id = ? AND deleted_at IS NULL');
        $stmt->execute([$userId]);
        $row = $stmt->fetch();

        return $row === false ? null : [
            'id' => (string) $row['id'],
            'username' => (string) $row['username'],
            'isAdmin' => (int) $row['is_admin'] === 1,
        ];
    }
}
