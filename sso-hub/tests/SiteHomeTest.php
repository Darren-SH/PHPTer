<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Tests;

use PHPTer\SsoHub\Auth\RateLimiter;
use PHPTer\SsoHub\Auth\SessionService;
use PHPTer\SsoHub\Flow\LoginService;
use PHPTer\SsoHub\Flow\SiteHome;
use PHPTer\SsoHub\Support\AppError;
use PHPTer\SsoHub\Support\FixedClock;
use PHPTer\SsoHub\Tests\Support\DbTestCase;

final class SiteHomeTest extends DbTestCase
{
    private SiteHome $home;
    private FixedClock $homeClock;

    protected function setUp(): void
    {
        parent::setUp();
        $this->homeClock = new FixedClock(self::NOW);
        $this->home = new SiteHome($this->pdo, $this->homeClock);
        $this->addWebsite('site1', 'Site One');
        $this->addUser('u1', 'darren');
        $this->link('u1', 'site1');
        $this->pdo->exec("UPDATE websites SET start_url = 'https://site.example.net/login.php' WHERE id = 'site1'");
    }

    private function link(string $userId, string $websiteId): void
    {
        $this->pdo->prepare('INSERT INTO user_websites (user_id, website_id, created_at) VALUES (?, ?, ?)')
            ->execute([$userId, $websiteId, self::NOW]);
    }

    public function testHomeListsOnlyLinkedActiveSitesThatHaveAStartUrl(): void
    {
        $this->addWebsite('site2', 'Not Linked');
        $this->pdo->exec("UPDATE websites SET start_url = 'https://other.example/login' WHERE id = 'site2'");
        $this->addWebsite('site3', 'No Start');
        $this->link('u1', 'site3');
        $this->addWebsite('site4', 'Disabled');
        $this->pdo->exec("UPDATE websites SET start_url = 'https://d.example/login', deleted_at = 1 WHERE id = 'site4'");
        $this->link('u1', 'site4');

        self::assertSame(
            [['id' => 'site1', 'name' => 'Site One', 'startUrl' => 'https://site.example.net/login.php', 'homeUrl' => null]],
            $this->home->sites('u1'),
        );
    }

    public function testOpeningASiteNeedsAFreshTapAndReturnsItsStartUrl(): void
    {
        self::assertSame('https://site.example.net/login.php', $this->home->open('u1', 'site1', self::NOW));

        try {
            $this->home->open('u1', 'site1', self::NOW - SiteHome::OPEN_WINDOW_MS - 1);
            self::fail('a tap older than the window must not open a site');
        } catch (AppError $e) {
            self::assertSame('FORBIDDEN', $e->getExtensions()['code'] ?? null);
        }
    }

    public function testAPersonCannotOpenAWebsiteTheyAreNotLinkedTo(): void
    {
        $this->addWebsite('site2', 'Other');
        $this->pdo->exec("UPDATE websites SET start_url = 'https://other.example/login' WHERE id = 'site2'");
        try {
            $this->home->open('u1', 'site2', self::NOW);
            self::fail('an unlinked website must not open');
        } catch (AppError $e) {
            self::assertSame('FORBIDDEN', $e->getExtensions()['code'] ?? null);
        }
    }

    public function testAnOpenIsUsedOnceAndOnlyWhileItIsFresh(): void
    {
        $this->home->open('u1', 'site1', self::NOW);
        self::assertTrue($this->home->hasOpen('u1', 'site1'));
        self::assertTrue($this->home->useOpen('u1', 'site1'));
        self::assertFalse($this->home->useOpen('u1', 'site1'));

        $this->home->open('u1', 'site1', self::NOW);
        $this->homeClock->advance(SiteHome::OPEN_WINDOW_MS + 1);
        self::assertFalse($this->home->hasOpen('u1', 'site1'));
        self::assertFalse($this->home->useOpen('u1', 'site1'));
    }

    public function testASiteSignInNeedsAnOpenForThatSite(): void
    {
        $this->addLoginRequest('req1');
        $login = new LoginService($this->pdo, $this->verifier(), new SessionService($this->pdo, $this->homeClock, 24), new RateLimiter($this->pdo, $this->homeClock), $this->homeClock);

        try {
            $login->continueWithSession('req1', 'u1', $this->home);
            self::fail('a sign-in with no open must not complete');
        } catch (AppError $e) {
            self::assertSame('FORBIDDEN', $e->getExtensions()['code'] ?? null);
        }

        $this->home->open('u1', 'site1', self::NOW);
        self::assertStringStartsWith(self::RETURN_URL . '?code=', $login->continueWithSession('req1', 'u1', $this->home));
        self::assertFalse($this->home->hasOpen('u1', 'site1'));
    }
}
