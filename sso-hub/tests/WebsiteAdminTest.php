<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Tests;

use InvalidArgumentException;
use PHPTer\SsoHub\Admin\WebsiteAdmin;
use PHPTer\SsoHub\Auth\RateLimiter;
use PHPTer\SsoHub\Config;
use PHPTer\SsoHub\Flow\RegistrationFlow;
use PHPTer\SsoHub\Auth\TagVerifier;
use PHPTer\SsoHub\Support\AppError;
use PHPTer\SsoHub\Support\FixedClock;
use PHPTer\SsoHub\Tests\Support\DbTestCase;

final class WebsiteAdminTest extends DbTestCase
{
    private WebsiteAdmin $admin;
    private FixedClock $adminClock;

    protected function setUp(): void
    {
        parent::setUp();
        $this->adminClock = new FixedClock(self::NOW);
        $this->admin = new WebsiteAdmin($this->pdo, $this->adminClock);
        $this->addWebsite('site1', 'Site One');
        $this->pdo->exec("UPDATE websites SET can_create_users = 1 WHERE id = 'site1'");
    }

    private function invites(): RegistrationFlow
    {
        return new RegistrationFlow($this->pdo, $this->adminClock, self::HUB, $this->verifier(), $this->peppers(), new RateLimiter($this->pdo, $this->adminClock));
    }

    public function testListShowsPermissionAndStatus(): void
    {
        $this->addWebsite('site2', 'Site Two');
        $this->admin->disable('site2');

        self::assertSame([
            ['id' => 'site1', 'name' => 'Site One', 'returnUrls' => [self::RETURN_URL], 'startUrl' => null, 'homeUrl' => null, 'canCreateUsers' => true, 'disabled' => false],
            ['id' => 'site2', 'name' => 'Site Two', 'returnUrls' => [self::RETURN_URL], 'startUrl' => null, 'homeUrl' => null, 'canCreateUsers' => false, 'disabled' => true],
        ], $this->admin->list());
    }

    public function testDisablingStopsASiteCreatingUsersAndEnablingRestoresIt(): void
    {
        $this->admin->disable('site1');
        try {
            $this->invites()->createInvite('site1', 'someone');
            self::fail('a disabled website must not create users');
        } catch (AppError $e) {
            self::assertSame('FORBIDDEN', $e->getExtensions()['code'] ?? null);
        }

        $this->admin->enable('site1');
        self::assertArrayHasKey('registrationUrl', $this->invites()->createInvite('site1', 'someone'));
    }

    public function testHomeUrlIsSetAndValidated(): void
    {
        $this->admin->setHomeUrl('site1', 'https://a.example/app/');
        $site = array_values(array_filter($this->admin->list(), static fn (array $s): bool => $s['id'] === 'site1'))[0];
        self::assertSame('https://a.example/app/', $site['homeUrl']);

        try {
            $this->admin->setHomeUrl('site1', 'javascript:alert(1)');
            self::fail('a non-http home URL must be refused');
        } catch (InvalidArgumentException) {
        }

        $this->admin->setHomeUrl('site1', null);
        $site = array_values(array_filter($this->admin->list(), static fn (array $s): bool => $s['id'] === 'site1'))[0];
        self::assertNull($site['homeUrl']);
    }

    public function testRemovingPermissionStopsCreatingUsers(): void
    {
        $this->admin->setCanCreateUsers('site1', false);

        $this->expectException(AppError::class);
        $this->expectExceptionMessage('may not create users');
        $this->invites()->createInvite('site1', 'someone');
    }

    public function testUnknownWebsiteIsAnError(): void
    {
        $this->expectException(InvalidArgumentException::class);
        $this->admin->disable('nope');
    }

    public function testDisabledWebsiteStillKeepsItsUsers(): void
    {
        $this->addUser('u1', 'darren');
        $this->pdo->exec("UPDATE users SET website_id = 'site1'");
        $this->admin->disable('site1');

        self::assertSame(1, $this->rowCount('users'));
        self::assertNotNull($this->verifier()->verify($this->goodProof()));
    }

    public function testReturnUrlsCanBeReplacedAndAreValidated(): void
    {
        $this->admin->setReturnUrls('site1', ['https://a.example/api/hub-callback.php', 'https://a.example/test/api/hub-callback.php']);
        self::assertSame(
            ['https://a.example/api/hub-callback.php', 'https://a.example/test/api/hub-callback.php'],
            $this->admin->list()[0]['returnUrls'],
        );

        try {
            $this->admin->setReturnUrls('site1', ['javascript:alert(1)']);
            self::fail('a non-http return URL must be refused');
        } catch (InvalidArgumentException) {
        }
        // Return URLs are optional: an empty list clears them.
        $this->admin->setReturnUrls('site1', ['  ']);
        self::assertSame([], $this->admin->list()[0]['returnUrls']);
    }

    public function testAWebsiteCanBeAddedWithoutReturnUrls(): void
    {
        $this->admin->add('ExampleSite', [], false);
        $sites = array_values(array_filter($this->admin->list(), static fn (array $s): bool => $s['name'] === 'ExampleSite'));
        self::assertCount(1, $sites);
        self::assertSame([], $sites[0]['returnUrls']);
    }

    public function testAUserCreatedWebsiteCannotUseTheBuiltInName(): void
    {
        foreach ([WebsiteAdmin::BUILTIN_NAME, '  sso hub  ', 'SSO HUB'] as $name) {
            try {
                $this->admin->add($name, [], false);
                self::fail("the reserved name '{$name}' must be refused");
            } catch (InvalidArgumentException $e) {
                self::assertStringContainsString('reserved', $e->getMessage());
            }
        }
        self::assertSame(1, $this->rowCount('websites'), 'no website row is created for a reserved name');
    }

    public function testAWebsiteWithNothingReferringToItCanBeDeleted(): void
    {
        $this->addWebsite('site2', 'Old Site');
        $this->admin->delete('site2');

        self::assertSame(['site1'], array_column($this->admin->list(), 'id'));
    }

    public function testAWebsiteWithUsersCannotBeDeletedAndKeepsThem(): void
    {
        $this->addWebsite('site2', 'Busy Site');
        $this->addUser('u1', 'darren');
        $this->pdo->exec("UPDATE users SET website_id = 'site2' WHERE id = 'u1'");

        try {
            $this->admin->delete('site2');
            self::fail('a website with users must not be deleted');
        } catch (InvalidArgumentException) {
        }
        self::assertContains('site2', array_column($this->admin->list(), 'id'));
        self::assertSame(1, $this->rowCount('users'));
    }

    protected function tearDown(): void
    {
        putenv('HUB_DISPLAY_NAME');
        parent::tearDown();
    }

    public function testTheBuiltInHubWebsiteCannotBeDeleted(): void
    {
        $this->addWebsite('hub', WebsiteAdmin::BUILTIN_NAME);
        try {
            $this->admin->delete('hub');
            self::fail('the built-in hub website must not be deleted');
        } catch (InvalidArgumentException $e) {
            self::assertStringContainsString(Config::DEFAULT_DISPLAY_NAME, $e->getMessage());
            self::assertStringNotContainsString(WebsiteAdmin::BUILTIN_NAME, $e->getMessage());
        }
        self::assertContains('hub', array_column($this->admin->list(), 'id'));
    }

    public function testBuiltInWebsiteIsFoundByConstantAndShownWithTheDisplayName(): void
    {
        $id = $this->admin->hubSiteId();
        self::assertSame($id, $this->admin->hubSiteId(), 'the built-in website is created once');
        $row = $this->pdo->query("SELECT name FROM websites WHERE id = '{$id}'")->fetch();
        self::assertSame(WebsiteAdmin::BUILTIN_NAME, $row['name'], 'the stored name is the constant');

        $shown = array_values(array_filter($this->admin->list(), static fn (array $s): bool => $s['id'] === $id));
        self::assertSame(Config::DEFAULT_DISPLAY_NAME, $shown[0]['name']);
    }

    public function testHubDisplayNameFromTheEnvironmentIsUsedForTheBuiltInWebsite(): void
    {
        putenv('HUB_DISPLAY_NAME=Acme Login');
        $id = $this->admin->hubSiteId();

        $shown = array_values(array_filter($this->admin->list(), static fn (array $s): bool => $s['id'] === $id));
        self::assertSame('Acme Login', $shown[0]['name']);
        self::assertSame('Site One', array_values(array_filter($this->admin->list(), static fn (array $s): bool => $s['id'] === 'site1'))[0]['name'], 'other websites keep their own names');
    }
}
