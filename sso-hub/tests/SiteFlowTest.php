<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Tests;

use PHPTer\SsoHub\Auth\SessionService;
use PHPTer\SsoHub\Auth\SiteAuth;
use PHPTer\SsoHub\Flow\LoginService;
use PHPTer\SsoHub\Flow\SiteFlow;
use PHPTer\SsoHub\Auth\RateLimiter;
use PHPTer\SsoHub\Support\AppError;
use PHPTer\SsoHub\Support\Tokens;
use PHPTer\SsoHub\Tests\Support\DbTestCase;

final class SiteFlowTest extends DbTestCase
{
    private SiteFlow $sites;
    private LoginService $login;
    private SessionService $sessions;
    private string $siteId;
    private string $siteSecret;
    private const STATE = 'state-0123456789abcdef';

    protected function setUp(): void
    {
        parent::setUp();
        $this->addWebsite();
        [$this->siteId, $this->siteSecret] = $this->addSite();
        $this->addUser();
        $this->sessions = new SessionService($this->pdo, $this->clock, 24);
        $this->login = new LoginService($this->pdo, $this->verifier(), $this->sessions, new RateLimiter($this->pdo, $this->clock), $this->clock);
        $this->sites = new SiteFlow($this->pdo, $this->clock, self::HUB, 3);
    }

    /** Starts a request and approves it with a tag tap. Returns the one-time code. */
    private function approvedCode(): string
    {
        $created = $this->sites->createLoginRequest($this->siteId, self::RETURN_URL, self::STATE);
        $result = $this->login->loginWithTag($created['requestId'], $this->goodProof(), '203.0.113.5');
        parse_str((string) parse_url($result['redirectUrl'], PHP_URL_QUERY), $query);

        return (string) $query['code'];
    }

    private function assertCode(string $code, string $expected): void
    {
        try {
            $this->sites->exchangeCode($this->siteId, $code);
            self::fail("expected {$expected}");
        } catch (AppError $e) {
            self::assertSame($expected, $e->getExtensions()['code']);
        }
    }

    public function testCreateLoginRequestReturnsHubLoginUrl(): void
    {
        $created = $this->sites->createLoginRequest($this->siteId, self::RETURN_URL, self::STATE);

        self::assertSame(self::HUB . '/login?r=' . $created['requestId'], $created['loginUrl']);
        self::assertSame(gmdate('Y-m-d\TH:i:s\Z', intdiv(self::NOW + 3 * 60_000, 1000)), $created['expiresAt']);
        self::assertSame('pending', $this->pdo->query("SELECT status FROM login_requests")->fetchColumn());
    }

    public function testUnregisteredReturnUrlIsRefused(): void
    {
        $this->expectException(AppError::class);
        $this->sites->createLoginRequest($this->siteId, 'https://evil.example.net/return', self::STATE);
    }

    public function testWeakStateIsRefused(): void
    {
        try {
            $this->sites->createLoginRequest($this->siteId, self::RETURN_URL, 'short');
            self::fail('expected BAD_USER_INPUT');
        } catch (AppError $e) {
            self::assertSame('BAD_USER_INPUT', $e->getExtensions()['code']);
        }
    }

    public function testDisabledWebsiteCannotStartRequests(): void
    {
        $this->pdo->exec('UPDATE websites SET deleted_at = ' . self::NOW);

        $this->expectException(AppError::class);
        $this->sites->createLoginRequest($this->siteId, self::RETURN_URL, self::STATE);
    }

    public function testAHubAdminIsMarkedAsAdminAndNobodyElseIs(): void
    {
        $this->pdo->exec("UPDATE users SET is_admin = 1 WHERE id = 'u1'");
        self::assertTrue($this->sites->getUser('u1')['isAdmin']);
        self::assertTrue($this->sites->exchangeCode($this->siteId, $this->approvedCode())['isAdmin']);

        $this->pdo->exec("UPDATE users SET is_admin = 0 WHERE id = 'u1'");
        self::assertFalse($this->sites->getUser('u1')['isAdmin']);
    }

    public function testTheBrowserHandoffCarriesOnlyTheCodeAndState(): void
    {
        $created = $this->sites->createLoginRequest($this->siteId, self::RETURN_URL, self::STATE);
        $result = $this->login->loginWithTag($created['requestId'], $this->goodProof(), '203.0.113.5');
        parse_str((string) parse_url($result['redirectUrl'], PHP_URL_QUERY), $query);

        self::assertSame(['code', 'state'], array_keys($query));
        self::assertSame(self::STATE, $query['state']);
    }

    public function testCodeIsExchangedOnceForTheUser(): void
    {
        $code = $this->approvedCode();

        self::assertSame(['id' => 'u1', 'username' => 'darren', 'isAdmin' => false], $this->sites->exchangeCode($this->siteId, $code));
        $this->assertCode($code, 'FLOW_EXPIRED');
    }

    public function testCodeIsStoredOnlyAsHash(): void
    {
        $code = $this->approvedCode();
        $this->sites->exchangeCode($this->siteId, $code);

        $stored = $this->pdo->query('SELECT code_hash FROM login_requests')->fetchColumn();
        self::assertSame(Tokens::hash($code), $stored);
    }

    public function testCodeOnlyWorksForTheWebsiteThatStartedTheRequest(): void
    {
        $code = $this->approvedCode();
        [$otherId] = $this->addSite('siteB', [self::RETURN_URL]);

        try {
            $this->sites->exchangeCode($otherId, $code);
            self::fail('expected FLOW_EXPIRED');
        } catch (AppError $e) {
            self::assertSame('FLOW_EXPIRED', $e->getExtensions()['code']);
        }
        // Still usable by the right website afterwards.
        self::assertSame('u1', $this->sites->exchangeCode($this->siteId, $code)['id']);
    }

    public function testCodeExpiresAfterSixtySeconds(): void
    {
        $code = $this->approvedCode();
        $this->clock->advance(SiteFlow::CODE_TTL_MS);

        $this->assertCode($code, 'FLOW_EXPIRED');
    }

    public function testCodeIsRefusedIfTheUserWasDeletedMeanwhile(): void
    {
        $code = $this->approvedCode();
        $this->pdo->exec('UPDATE users SET deleted_at = ' . self::NOW);

        $this->assertCode($code, 'FLOW_EXPIRED');
    }

    public function testMalformedAndUnknownCodesLookTheSame(): void
    {
        $this->assertCode('short', 'FLOW_EXPIRED');
        $this->assertCode(str_repeat('a', 43), 'FLOW_EXPIRED');
    }

    public function testGetUserReturnsActiveUsersOnly(): void
    {
        self::assertSame(['id' => 'u1', 'username' => 'darren', 'isAdmin' => false], $this->sites->getUser('u1'));
        self::assertNull($this->sites->getUser('nobody'));

        $this->pdo->exec('UPDATE users SET deleted_at = ' . self::NOW);
        self::assertNull($this->sites->getUser('u1'));
    }
}
