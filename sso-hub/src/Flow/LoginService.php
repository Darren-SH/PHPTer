<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Flow;

use PHPTer\SsoHub\Auth\RateLimiter;
use PHPTer\SsoHub\Auth\SessionService;
use PHPTer\SsoHub\Auth\TagVerifier;
use PHPTer\SsoHub\Support\AppError;
use PHPTer\SsoHub\Support\Clock;
use PHPTer\SsoHub\Support\Tokens;
use PDO;

/**
 * Signs a person in with a scanned tag (design §6.2).
 *
 * With a login request, the request is approved and the browser is sent back to the website with a one-time code.
 * Without one, the hub session is created and the caller stays on the hub.
 */
final class LoginService
{
    public const TAG_LIMIT_PER_IP = 20;
    public const TAG_WINDOW_MS = 60_000;

    public function __construct(
        private readonly PDO $pdo,
        private readonly TagVerifier $verifier,
        private readonly SessionService $sessions,
        private readonly RateLimiter $limiter,
        private readonly Clock $clock,
    ) {
    }

    /**
     * @param array{formatVersion: int, keyId: string, secret: string} $proof
     * @return array{sessionToken: ?string, userId: string, redirectUrl: ?string}
     * @throws AppError AUTH_FAILED, RATE_LIMITED, FLOW_EXPIRED or FORBIDDEN
     */
    public function loginWithTag(?string $requestId, array $proof, string $ip): array
    {
        $retryMs = $this->limiter->hit('tag-ip:' . $ip, self::TAG_LIMIT_PER_IP, self::TAG_WINDOW_MS);
        if ($retryMs !== null) {
            throw new AppError('RATE_LIMITED', 'Too many attempts. Try again shortly.', [
                'retryAfter' => (int) ceil($retryMs / 1000),
            ]);
        }

        $user = $this->verifier->verify($proof);
        if ($user === null) {
            throw AppError::authFailed();
        }

        // A website sign-in leaves no hub session behind, so it cannot sign the person in anywhere else.
        // Only a sign-in at the hub itself (no request) creates one.
        if ($requestId === null) {
            return ['sessionToken' => $this->sessions->create($user['id']), 'userId' => $user['id'], 'redirectUrl' => null];
        }
        $redirectUrl = $this->approve($requestId, $user['id']);

        return ['sessionToken' => null, 'userId' => $user['id'], 'redirectUrl' => $redirectUrl];
    }

    /**
     * Rate limit and tag check only, for the phone's approval of a QR request.
     *
     * @param array{formatVersion: int, keyId: string, secret: string} $proof
     * @return string the user id
     * @throws AppError AUTH_FAILED or RATE_LIMITED
     */
    public function verifyTagOnly(array $proof, string $ip): string
    {
        $retryMs = $this->limiter->hit('tag-ip:' . $ip, self::TAG_LIMIT_PER_IP, self::TAG_WINDOW_MS);
        if ($retryMs !== null) {
            throw new AppError('RATE_LIMITED', 'Too many attempts. Try again shortly.', [
                'retryAfter' => (int) ceil($retryMs / 1000),
            ]);
        }
        $user = $this->verifier->verify($proof);
        if ($user === null) {
            throw AppError::authFailed();
        }

        return $user['id'];
    }

    /**
     * Completes a website's sign-in for a person who just opened that website from the hub's home page.
     * It needs an unused open for this website, made within the open window. Nothing else signs anyone in silently.
     *
     * @throws AppError FORBIDDEN when there is no open, FLOW_EXPIRED when the request is gone
     */
    public function continueWithSession(string $requestId, string $userId, SiteHome $home): string
    {
        $stmt = $this->pdo->prepare('SELECT website_id FROM login_requests WHERE id = ?');
        $stmt->execute([$requestId]);
        $websiteId = $stmt->fetchColumn();
        if ($websiteId === false) {
            throw new AppError('FLOW_EXPIRED', 'This sign-in link has expired. Start again from the website.');
        }
        if (!$home->useOpen($userId, (string) $websiteId)) {
            throw new AppError('FORBIDDEN', 'Tap your tag to continue.');
        }

        return $this->approve($requestId, $userId);
    }

    /**
     * Completes a website's sign-in with a tag tap, for a browser that was waiting for one (iPhone). No hub session
     * is created: the person is signed in to the website only.
     *
     * @param array{formatVersion: int, keyId: string, secret: string} $proof
     * @throws AppError AUTH_FAILED, RATE_LIMITED or FLOW_EXPIRED
     */
    public function completeExpectedSignIn(string $requestId, array $proof, string $ip): string
    {
        $userId = $this->verifyTagOnly($proof, $ip);

        return $this->approve($requestId, $userId);
    }

    /** Marks a pending request approved and returns the website URL with code and state. */
    private function approve(string $requestId, string $userId): string
    {
        $stmt = $this->pdo->prepare(
            'SELECT lr.website_id, lr.return_url, lr.state, lr.status, lr.expires_at, w.return_urls, w.deleted_at AS website_deleted '
            . 'FROM login_requests lr JOIN websites w ON w.id = lr.website_id WHERE lr.id = ?'
        );
        $stmt->execute([$requestId]);
        $row = $stmt->fetch();
        $now = $this->clock->nowMs();

        if ($row === false || $row['status'] !== 'pending' || (int) $row['expires_at'] <= $now) {
            throw new AppError('FLOW_EXPIRED', 'This sign-in link has expired. Start again from the website.');
        }
        $allowed = json_decode((string) $row['return_urls'], true);
        if ($row['website_deleted'] !== null || !is_array($allowed) || !in_array($row['return_url'], $allowed, true)) {
            throw new AppError('FORBIDDEN', 'This website cannot sign people in.');
        }

        $code = Tokens::random();
        $update = $this->pdo->prepare(
            "UPDATE login_requests SET status = 'approved', user_id = ?, code_hash = ?, completed_at = ? "
            . "WHERE id = ? AND status = 'pending'"
        );
        $update->execute([$userId, Tokens::hash($code), $now, $requestId]);
        if ($update->rowCount() !== 1) {
            throw new AppError('FLOW_EXPIRED', 'This sign-in link has already been used.');
        }
        // Someone who signs in to a website belongs to it, so the hub home page can list it.
        $this->addMembership($userId, (string) $row['website_id'], $now);

        return self::appendQuery((string) $row['return_url'], ['code' => $code, 'state' => (string) $row['state']]);
    }

    private function addMembership(string $userId, string $websiteId, int $now): void
    {
        $stmt = $this->pdo->prepare('SELECT 1 FROM user_websites WHERE user_id = ? AND website_id = ?');
        $stmt->execute([$userId, $websiteId]);
        if ($stmt->fetchColumn() === false) {
            $this->pdo->prepare('INSERT INTO user_websites (user_id, website_id, created_at) VALUES (?, ?, ?)')
                ->execute([$userId, $websiteId, $now]);
        }
    }

    /** @param array<string, string> $params */
    public static function appendQuery(string $url, array $params): string
    {
        $separator = str_contains($url, '?') ? '&' : '?';

        return $url . $separator . http_build_query($params, '', '&', PHP_QUERY_RFC3986);
    }
}
