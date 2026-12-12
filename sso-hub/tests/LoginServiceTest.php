<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Tests;

use PHPTer\SsoHub\Auth\RateLimiter;
use PHPTer\SsoHub\Auth\SessionService;
use PHPTer\SsoHub\Flow\LoginService;
use PHPTer\SsoHub\Support\AppError;
use PHPTer\SsoHub\Support\Tokens;
use PHPTer\SsoHub\Tests\Support\DbTestCase;

final class LoginServiceTest extends DbTestCase
{
    private LoginService $login;
    private SessionService $sessions;

    protected function setUp(): void
    {
        parent::setUp();
        $this->addWebsite();
        $this->addUser();
        $this->sessions = new SessionService($this->pdo, $this->clock, 24);
        $this->login = new LoginService(
            $this->pdo,
            $this->verifier(),
            $this->sessions,
            new RateLimiter($this->pdo, $this->clock),
            $this->clock,
        );
    }

    private function codeFrom(string $redirectUrl): string
    {
        parse_str((string) parse_url($redirectUrl, PHP_URL_QUERY), $query);

        return (string) $query['code'];
    }

    public function testTapWithoutRequestCreatesSessionOnly(): void
    {
        $result = $this->login->loginWithTag(null, $this->goodProof(), '203.0.113.5');

        self::assertNull($result['redirectUrl']);
        self::assertSame('u1', $result['userId']);
        self::assertSame('u1', $this->sessions->userIdFor($result['sessionToken']));
        self::assertSame(1, $this->rowCount('hub_sessions'));
    }

    public function testTapWithRequestRedirectsWithCodeAndState(): void
    {
        $this->addLoginRequest();

        $result = $this->login->loginWithTag('req1', $this->goodProof(), '203.0.113.5');

        self::assertNotNull($result['redirectUrl']);
        self::assertStringStartsWith(self::RETURN_URL . '?', $result['redirectUrl']);
        parse_str((string) parse_url($result['redirectUrl'], PHP_URL_QUERY), $query);
        self::assertSame('state-abc', $query['state']);
        self::assertNotEmpty($query['code']);
    }

    public function testOnlyTheHashOfTheCodeIsStored(): void
    {
        $this->addLoginRequest();
        $result = $this->login->loginWithTag('req1', $this->goodProof(), '203.0.113.5');
        $code = $this->codeFrom($result['redirectUrl']);

        $row = $this->pdo->query("SELECT status, user_id, code_hash FROM login_requests WHERE id = 'req1'")->fetch();

        self::assertSame('approved', $row['status']);
        self::assertSame('u1', $row['user_id']);
        self::assertSame(Tokens::hash($code), $row['code_hash']);
        self::assertNotSame($code, $row['code_hash']);
    }

    public function testWrongTagFailsWithUniformCodeAndCreatesNoSession(): void
    {
        $this->addLoginRequest();
        $proof = $this->goodProof();
        $proof['secret'] = str_repeat("\x00", 45);

        try {
            $this->login->loginWithTag('req1', $proof, '203.0.113.5');
            self::fail('expected AUTH_FAILED');
        } catch (AppError $e) {
            self::assertSame(['code' => 'AUTH_FAILED'], $e->getExtensions());
        }
        self::assertSame(0, $this->rowCount('hub_sessions'));
        self::assertSame('pending', $this->pdo->query("SELECT status FROM login_requests")->fetchColumn());
    }

    public function testDeletedUserCannotSignIn(): void
    {
        $this->pdo->exec("UPDATE users SET deleted_at = " . self::NOW);

        $this->expectException(AppError::class);
        $this->login->loginWithTag(null, $this->goodProof(), '203.0.113.5');
    }

    public function testExpiredRequestFails(): void
    {
        $this->addLoginRequest(expiresAt: self::NOW - 1);

        try {
            $this->login->loginWithTag('req1', $this->goodProof(), '203.0.113.5');
            self::fail('expected FLOW_EXPIRED');
        } catch (AppError $e) {
            self::assertSame('FLOW_EXPIRED', $e->getExtensions()['code']);
        }
        self::assertSame(0, $this->rowCount('hub_sessions'));
    }

    public function testRequestCanOnlyBeUsedOnce(): void
    {
        $this->addLoginRequest();
        $this->login->loginWithTag('req1', $this->goodProof(), '203.0.113.5');

        try {
            $this->login->loginWithTag('req1', $this->goodProof(), '203.0.113.5');
            self::fail('expected FLOW_EXPIRED');
        } catch (AppError $e) {
            self::assertSame('FLOW_EXPIRED', $e->getExtensions()['code']);
        }
    }

    public function testReturnUrlRemovedFromWebsiteIsRefused(): void
    {
        $this->pdo->exec("UPDATE websites SET return_urls = '[]'");
        $this->addLoginRequest();

        try {
            $this->login->loginWithTag('req1', $this->goodProof(), '203.0.113.5');
            self::fail('expected FORBIDDEN');
        } catch (AppError $e) {
            self::assertSame('FORBIDDEN', $e->getExtensions()['code']);
        }
    }

    public function testDisabledWebsiteIsRefused(): void
    {
        $this->pdo->exec('UPDATE websites SET deleted_at = ' . self::NOW);
        $this->addLoginRequest();

        $this->expectException(AppError::class);
        $this->login->loginWithTag('req1', $this->goodProof(), '203.0.113.5');
    }

    public function testTagAttemptsAreRateLimitedPerIp(): void
    {
        $proof = $this->goodProof();
        $proof['secret'] = str_repeat("\x00", 45);

        for ($i = 0; $i < LoginService::TAG_LIMIT_PER_IP; $i++) {
            try {
                $this->login->loginWithTag(null, $proof, '198.51.100.1');
            } catch (AppError) {
                // expected: wrong tag
            }
        }

        try {
            $this->login->loginWithTag(null, $proof, '198.51.100.1');
            self::fail('expected RATE_LIMITED');
        } catch (AppError $e) {
            self::assertSame('RATE_LIMITED', $e->getExtensions()['code']);
            self::assertGreaterThan(0, $e->getExtensions()['retryAfter']);
        }

        // Another address is not affected.
        self::assertSame('u1', $this->login->loginWithTag(null, $this->goodProof(), '198.51.100.2')['userId']);
    }

    public function testAppendQueryKeepsExistingQuery(): void
    {
        self::assertSame(
            'https://a.example/cb?x=1&code=abc&state=s%201',
            LoginService::appendQuery('https://a.example/cb?x=1', ['code' => 'abc', 'state' => 's 1'])
        );
        self::assertSame(
            'https://a.example/cb?code=abc',
            LoginService::appendQuery('https://a.example/cb', ['code' => 'abc'])
        );
    }

    public function testASignInToAWebsiteRecordsThatThePersonBelongsToIt(): void
    {
        $this->addLoginRequest('req1');
        $this->login->loginWithTag('req1', $this->goodProof(), '203.0.113.5');

        self::assertSame(1, (int) $this->pdo->query("SELECT COUNT(*) FROM user_websites WHERE user_id = 'u1' AND website_id = 'site1'")->fetchColumn());
    }
}
