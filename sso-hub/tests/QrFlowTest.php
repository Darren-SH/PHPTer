<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Tests;

use PHPTer\SsoHub\Flow\QrFlow;
use PHPTer\SsoHub\Flow\SiteFlow;
use PHPTer\SsoHub\Support\AppError;
use PHPTer\SsoHub\Support\Tokens;
use PHPTer\SsoHub\Tests\Support\DbTestCase;

final class QrFlowTest extends DbTestCase
{
    private QrFlow $qr;

    protected function setUp(): void
    {
        parent::setUp();
        $this->addWebsite();
        $this->addUser();
        $this->qr = new QrFlow($this->pdo, $this->clock, self::HUB, 2);
    }

    private function assertExpired(callable $action, string $code = 'FLOW_EXPIRED'): void
    {
        try {
            $action();
            self::fail("expected {$code}");
        } catch (AppError $e) {
            self::assertSame($code, $e->getExtensions()['code']);
        }
    }

    public function testStartGivesPollTokenCheckCodeAndQrUrl(): void
    {
        $this->addLoginRequest('req1');

        $started = $this->qr->start('req1');

        self::assertSame(self::HUB . '/a/req1', $started['qrUrl']);
        self::assertMatchesRegularExpression('/\A[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{2}\z/', $started['checkCode']);
        self::assertSame('qr', $this->pdo->query("SELECT method FROM login_requests WHERE id = 'req1'")->fetchColumn());
    }

    public function testPollTokenIsStoredOnlyAsHash(): void
    {
        $this->addLoginRequest('req1');
        $started = $this->qr->start('req1');

        $stored = $this->pdo->query("SELECT poll_token_hash FROM login_requests WHERE id = 'req1'")->fetchColumn();

        self::assertSame(Tokens::hash($started['pollToken']), $stored);
    }

    public function testStartRefusesExpiredOrUsedRequests(): void
    {
        $this->addLoginRequest('req1', expiresAt: self::NOW - 1);

        $this->assertExpired(fn () => $this->qr->start('req1'));
        $this->assertExpired(fn () => $this->qr->start('nope'));
    }

    public function testQrLoginIsLimitedToTheRequestLifetime(): void
    {
        $this->addLoginRequest('req1', expiresAt: self::NOW + 10 * 60_000);

        $this->qr->start('req1');

        self::assertSame(self::NOW + 2 * 60_000, (int) $this->pdo->query("SELECT expires_at FROM login_requests WHERE id = 'req1'")->fetchColumn());
    }

    public function testPollBeforeApprovalIsPending(): void
    {
        $this->addLoginRequest('req1');
        $started = $this->qr->start('req1');

        self::assertSame(['status' => 'pending', 'redirectUrl' => null], $this->qr->poll('req1', $started['pollToken']));
    }

    public function testApproveAndPollHandsOutOneCodeToTheComputer(): void
    {
        $this->addLoginRequest('req1', state: 'state-qr-0123456789');
        $started = $this->qr->start('req1');

        $this->qr->approve('req1', 'u1');
        $polled = $this->qr->poll('req1', $started['pollToken']);

        self::assertSame('approved', $polled['status']);
        parse_str((string) parse_url((string) $polled['redirectUrl'], PHP_URL_QUERY), $query);
        self::assertSame('state-qr-0123456789', $query['state']);
        self::assertStringStartsWith(self::RETURN_URL . '?', (string) $polled['redirectUrl']);

        // The code is handed out once only.
        self::assertSame(['status' => 'used', 'redirectUrl' => null], $this->qr->poll('req1', $started['pollToken']));

        // And it exchanges like any other code.
        $user = (new SiteFlow($this->pdo, $this->clock, self::HUB, 3))->exchangeCode('site1', (string) $query['code']);
        self::assertSame('u1', $user['id']);
    }

    public function testApproveNeedsAStartedQrRequest(): void
    {
        $this->addLoginRequest('req1'); // method nfc, never started as QR

        $this->assertExpired(fn () => $this->qr->approve('req1', 'u1'));
    }

    public function testApproveTwiceIsRefused(): void
    {
        $this->addLoginRequest('req1');
        $this->qr->start('req1');
        $this->qr->approve('req1', 'u1');

        $this->assertExpired(fn () => $this->qr->approve('req1', 'u1'));
    }

    public function testWrongOrMissingPollTokenIsRefused(): void
    {
        $this->addLoginRequest('req1');
        $this->qr->start('req1');

        $this->assertExpired(fn () => $this->qr->poll('req1', 'guess'));
        $this->assertExpired(fn () => $this->qr->poll('req1', ''));
    }

    public function testExpiredPendingRequestPollsAsExpired(): void
    {
        $this->addLoginRequest('req1');
        $started = $this->qr->start('req1');
        $this->clock->advance(2 * 60_000);

        self::assertSame(['status' => 'expired', 'redirectUrl' => null], $this->qr->poll('req1', $started['pollToken']));
        $this->assertExpired(fn () => $this->qr->approve('req1', 'u1'));
    }

    public function testDisabledWebsiteCannotBeApprovedFor(): void
    {
        $this->addLoginRequest('req1');
        $started = $this->qr->start('req1');
        $this->pdo->exec('UPDATE websites SET deleted_at = ' . self::NOW);

        $this->assertExpired(fn () => $this->qr->approve('req1', 'u1'), 'FORBIDDEN');
        self::assertSame('pending', $this->qr->poll('req1', $started['pollToken'])['status']);
    }

    public function testHubSignInNeedsNoWebsiteAndHandsTheSessionToTheComputerOnce(): void
    {
        $started = $this->qr->startHub();
        $requestId = substr($started['qrUrl'], strrpos($started['qrUrl'], '/') + 1);

        $this->qr->approve($requestId, 'u1');
        self::assertSame(['status' => 'approved', 'redirectUrl' => null], $this->qr->poll($requestId, $started['pollToken']));

        self::assertSame('u1', $this->qr->completeHub($requestId, $started['pollToken']));

        $this->expectException(AppError::class);
        $this->qr->completeHub($requestId, $started['pollToken']);
    }

    public function testHubSessionNeedsThePollToken(): void
    {
        $started = $this->qr->startHub();
        $requestId = substr($started['qrUrl'], strrpos($started['qrUrl'], '/') + 1);
        $this->qr->approve($requestId, 'u1');

        $this->expectException(AppError::class);
        $this->qr->completeHub($requestId, 'not-the-poll-token');
    }

    public function testAWebsiteRequestCannotBeCompletedAsAHubSignIn(): void
    {
        $this->addLoginRequest('req-site');
        $started = $this->qr->start('req-site');
        $this->qr->approve('req-site', 'u1');

        $this->expectException(AppError::class);
        $this->qr->completeHub('req-site', $started['pollToken']);
    }
}
