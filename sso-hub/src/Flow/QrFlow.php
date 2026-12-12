<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Flow;

use PHPTer\SsoHub\Support\AppError;
use PHPTer\SsoHub\Support\Clock;
use PHPTer\SsoHub\Support\Tokens;
use PDO;

/**
 * Sign-in for a computer with no NFC reader (design §6.3).
 *
 * The computer starts a QR request and gets a poll token, which it keeps. An Android phone scans the QR,
 * checks the two-character code, taps its tag and approves. Only the computer that holds the poll token
 * can collect the one-time code.
 */
final class QrFlow
{
    /** Alphabet without look-alikes (0/O, 1/I). */
    private const CHECK_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    public const POLL_LIMIT = 60;
    public const POLL_WINDOW_MS = 60_000;

    public function __construct(
        private readonly PDO $pdo,
        private readonly Clock $clock,
        private readonly string $hubOrigin,
        private readonly int $qrMinutes,
    ) {
    }

    /**
     * Starts a QR sign-in to the hub itself: no website, so approval signs the computer in to the hub (design §6.6).
     *
     * @return array{pollToken: string, checkCode: string, qrUrl: string}
     */
    public function startHub(): array
    {
        $now = $this->clock->nowMs();
        $requestId = Tokens::random(16);
        $this->pdo->prepare(
            "INSERT INTO login_requests (id, website_id, return_url, state, method, status, created_at, expires_at)
             VALUES (?, NULL, NULL, NULL, 'qr', 'pending', ?, ?)"
        )->execute([$requestId, $now, $now + $this->qrMinutes * 60_000]);

        return $this->start($requestId);
    }

    /**
     * Starts QR sign-in for a pending website request.
     *
     * @return array{pollToken: string, checkCode: string, qrUrl: string}
     * @throws AppError FLOW_EXPIRED for an unknown, used or expired request
     */
    public function start(string $requestId): array
    {
        $now = $this->clock->nowMs();
        $row = $this->load($requestId);
        if ($row === null || $row['status'] !== 'pending' || (int) $row['expires_at'] <= $now) {
            throw new AppError('FLOW_EXPIRED', 'This sign-in link has expired or was already used.');
        }

        $pollToken = Tokens::random();
        $checkCode = '';
        for ($i = 0; $i < 2; $i++) {
            $checkCode .= self::CHECK_ALPHABET[random_int(0, strlen(self::CHECK_ALPHABET) - 1)];
        }
        $expiresAt = min((int) $row['expires_at'], $now + $this->qrMinutes * 60_000);

        $this->pdo->prepare(
            "UPDATE login_requests SET method = 'qr', poll_token_hash = ?, check_code = ?, expires_at = ?
             WHERE id = ? AND status = 'pending'"
        )->execute([Tokens::hash($pollToken), $checkCode, $expiresAt, $requestId]);

        return [
            'pollToken' => $pollToken,
            'checkCode' => $checkCode,
            'qrUrl' => $this->hubOrigin . '/a/' . $requestId,
        ];
    }

    /**
     * The phone approves after its tag tap. Nothing is returned to the phone; the computer collects the code.
     *
     * @param array{formatVersion: int, keyId: string, secret: string} $proof already verified by the caller
     * @throws AppError FLOW_EXPIRED when the request is not a pending QR request
     */
    public function approve(string $requestId, string $userId): void
    {
        $now = $this->clock->nowMs();
        $row = $this->load($requestId);
        if ($row === null || $row['method'] !== 'qr' || $row['status'] !== 'pending' || (int) $row['expires_at'] <= $now) {
            throw new AppError('FLOW_EXPIRED', 'This sign-in link has expired or was already used.');
        }
        if ($row['website_id'] !== null) {
            $site = $this->pdo->prepare('SELECT deleted_at FROM websites WHERE id = ?');
            $site->execute([$row['website_id']]);
            $deletedAt = $site->fetchColumn();
            if ($deletedAt === false || $deletedAt !== null) {
                throw new AppError('FORBIDDEN', 'This website cannot sign people in.');
            }
        }

        $update = $this->pdo->prepare(
            "UPDATE login_requests SET status = 'approved', user_id = ?, completed_at = ?
             WHERE id = ? AND status = 'pending' AND method = 'qr'"
        );
        $update->execute([$userId, $now, $requestId]);
        if ($update->rowCount() !== 1) {
            throw new AppError('FLOW_EXPIRED', 'This sign-in link has already been used.');
        }
    }

    /**
     * Polled by the computer every two seconds. Issues the one-time code once, to the holder of the poll token.
     *
     * @return array{status: string, redirectUrl: ?string}
     * @throws AppError FLOW_EXPIRED for an unknown request or a wrong poll token
     */
    public function poll(string $requestId, string $pollToken): array
    {
        $row = $this->load($requestId);
        if ($row === null || $row['poll_token_hash'] === null || !hash_equals((string) $row['poll_token_hash'], Tokens::hash($pollToken))) {
            throw new AppError('FLOW_EXPIRED', 'This sign-in link is not valid.');
        }

        $now = $this->clock->nowMs();
        if ($row['status'] === 'pending') {
            return (int) $row['expires_at'] <= $now
                ? ['status' => 'expired', 'redirectUrl' => null]
                : ['status' => 'pending', 'redirectUrl' => null];
        }
        if ($row['status'] !== 'approved') {
            return ['status' => 'used', 'redirectUrl' => null];
        }
        if ($row['website_id'] === null) {
            // Hub sign-in: the computer collects its session with completeHub(), not a one-time code.
            return ['status' => 'approved', 'redirectUrl' => null];
        }
        if ($row['code_hash'] !== null) {
            return ['status' => 'used', 'redirectUrl' => null];
        }

        $code = Tokens::random();
        $issue = $this->pdo->prepare('UPDATE login_requests SET code_hash = ? WHERE id = ? AND code_hash IS NULL');
        $issue->execute([Tokens::hash($code), $requestId]);
        if ($issue->rowCount() !== 1) {
            return ['status' => 'used', 'redirectUrl' => null];
        }

        return [
            'status' => 'approved',
            'redirectUrl' => LoginService::appendQuery((string) $row['return_url'], ['code' => $code, 'state' => (string) $row['state']]),
        ];
    }

    /**
     * The computer that holds the poll token collects the hub session for an approved hub request. Once only.
     *
     * @return string the user id to sign in
     * @throws AppError FLOW_EXPIRED unless the poll token matches an approved hub request
     */
    public function completeHub(string $requestId, string $pollToken): string
    {
        $row = $this->load($requestId);
        if ($row === null || $row['website_id'] !== null || $row['poll_token_hash'] === null
            || !hash_equals((string) $row['poll_token_hash'], Tokens::hash($pollToken))) {
            throw new AppError('FLOW_EXPIRED', 'This sign-in link is not valid.');
        }

        $claim = $this->pdo->prepare(
            "UPDATE login_requests SET status = 'used' WHERE id = ? AND status = 'approved' AND website_id IS NULL AND user_id IS NOT NULL"
        );
        $claim->execute([$requestId]);
        if ($claim->rowCount() !== 1) {
            throw new AppError('FLOW_EXPIRED', 'This sign-in link has already been used.');
        }

        return (string) $row['user_id'];
    }

    /** @return array<string, mixed>|null */
    private function load(string $requestId): ?array
    {
        $stmt = $this->pdo->prepare(
            'SELECT id, website_id, return_url, state, method, status, expires_at, poll_token_hash, code_hash, check_code, user_id
             FROM login_requests WHERE id = ?'
        );
        $stmt->execute([$requestId]);
        $row = $stmt->fetch();

        return $row === false ? null : $row;
    }
}
