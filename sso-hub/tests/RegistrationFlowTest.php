<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Tests;

use PHPTer\SsoHub\Auth\RateLimiter;
use PHPTer\SsoHub\Flow\RegistrationFlow;
use PHPTer\SsoHub\Support\AppError;
use PHPTer\SsoHub\Support\FixedClock;
use PHPTer\SsoHub\Tests\Support\DbTestCase;

final class RegistrationFlowTest extends DbTestCase
{
    private RegistrationFlow $flow;
    private FixedClock $regClock;

    protected function setUp(): void
    {
        parent::setUp();
        $this->regClock = new FixedClock(self::NOW);
        $this->flow = new RegistrationFlow(
            $this->pdo,
            $this->regClock,
            self::HUB,
            $this->verifier(),
            $this->peppers(),
            new RateLimiter($this->pdo, $this->regClock),
        );
        $this->addWebsite('site1', 'Site One');
        $this->pdo->exec("UPDATE websites SET can_create_users = 1 WHERE id = 'site1'");
    }

    /** @return array{0: string, 1: array{formatVersion: int, keyId: string, secret: string}} token and proof for a 591-byte NTAG216 secret */
    private function invite(string $username = 'newperson'): array
    {
        $url = $this->flow->createInvite('site1', $username)['registrationUrl'];
        $token = substr($url, strrpos($url, '/') + 1);
        $secret = random_bytes(591);

        return [$token, ['formatVersion' => 1, 'keyId' => 'a7', 'secret' => $secret]];
    }

    public function testInviteLinkIsSingleUseAndShowsTheUsername(): void
    {
        $url = $this->flow->createInvite('site1', 'Newperson')['registrationUrl'];
        self::assertStringStartsWith(self::HUB . '/register/', $url);
        $token = substr($url, strrpos($url, '/') + 1);

        $info = $this->flow->inspect($token);
        self::assertSame('Newperson', $info['username']);
        self::assertSame('Site One', $info['siteName']);
        self::assertSame('a7', $info['keyId']);
        self::assertSame(1, $info['formatVersion']);
        self::assertSame('2023-11-15T22:13:20Z', $info['expiresAt']); // NOW + 24 hours
    }

    public function testCompletingWritesAUserWhoCanSignInWithTheTag(): void
    {
        [$token, $proof] = $this->invite();

        $done = $this->flow->complete($token, $proof, 'NTAG216');

        self::assertSame('newperson', $done['username']);
        $verified = $this->verifier()->verify($proof);
        self::assertNotNull($verified);
        self::assertSame('site1', $verified['websiteId']);
        self::assertSame('newperson', $verified['username']);
    }

    public function testTheInviteCannotBeUsedTwice(): void
    {
        [$token, $proof] = $this->invite();
        $this->flow->complete($token, $proof, 'NTAG216');

        $this->expectException(AppError::class);
        $this->expectExceptionMessage('already used');
        $this->flow->complete($token, ['formatVersion' => 1, 'keyId' => 'a7', 'secret' => random_bytes(591)], 'NTAG216');
    }

    public function testTheInviteExpiresAfterADay(): void
    {
        [$token, $proof] = $this->invite();
        $this->regClock->advance(RegistrationFlow::INVITE_HOURS * 3_600_000 + 1);

        $this->expectException(AppError::class);
        $this->expectExceptionMessage('expired');
        $this->flow->complete($token, $proof, 'NTAG216');
    }

    public function testASecretOfTheWrongSizeForTheModelIsRefused(): void
    {
        [$token] = $this->invite();

        $this->expectException(AppError::class);
        $this->expectExceptionMessage('does not match');
        $this->flow->complete($token, ['formatVersion' => 1, 'keyId' => 'a7', 'secret' => random_bytes(309)], 'NTAG216');
    }

    public function testFailedCompletionDoesNotUseUpTheInvite(): void
    {
        [$token, $proof] = $this->invite();

        try {
            $this->flow->complete($token, ['formatVersion' => 1, 'keyId' => 'a7', 'secret' => random_bytes(309)], 'NTAG216');
        } catch (AppError) {
        }

        self::assertSame('newperson', $this->flow->complete($token, $proof, 'NTAG216')['username']);
    }

    public function testWebsitesWithoutPermissionCannotCreateUsers(): void
    {
        $this->pdo->exec("UPDATE websites SET can_create_users = 0 WHERE id = 'site1'");

        $this->expectException(AppError::class);
        $this->expectExceptionMessage('may not create users');
        $this->flow->createInvite('site1', 'someone');
    }

    public function testDisabledWebsiteInvitesStopWorking(): void
    {
        [$token, $proof] = $this->invite();
        $this->pdo->exec("UPDATE websites SET deleted_at = " . self::NOW . " WHERE id = 'site1'");

        $this->expectException(AppError::class);
        $this->expectExceptionMessage('expired');
        $this->flow->complete($token, $proof, 'NTAG216');
    }

    public function testAnInviteCanNameAnExistingUsernameButANewAccountCannotTakeIt(): void
    {
        $this->addUser('u9', 'Newperson', self::NOW - 1000);
        [$token, $proof] = $this->invite('newperson');

        $this->expectException(AppError::class);
        $this->expectExceptionMessage('taken');
        $this->flow->complete($token, $proof, 'NTAG216');
    }

    public function testADeletedAccountCannotBeLinked(): void
    {
        $this->addUser('u9', 'Newperson', self::NOW - 1000);
        [$token] = $this->invite('newperson');

        try {
            $this->flow->link($token, 'u9');
            self::fail('a deleted account was linked');
        } catch (AppError $e) {
            self::assertSame('AUTH_FAILED', $e->getExtensions()['code']);
        }
    }

    public function testABadUsernameIsRefused(): void
    {
        $this->expectException(AppError::class);
        $this->expectExceptionMessage('3 to 32 characters');
        $this->flow->createInvite('site1', 'x');
    }

    public function testANewerInviteReplacesTheOlderOneForTheSameUsername(): void
    {
        $oldUrl = $this->flow->createInvite('site1', 'newperson')['registrationUrl'];
        $this->flow->createInvite('site1', 'newperson');
        $oldToken = substr($oldUrl, strrpos($oldUrl, '/') + 1);

        $this->expectException(AppError::class);
        $this->expectExceptionMessage('expired');
        $this->flow->inspect($oldToken);
    }

    public function testTheSameSecretCannotRegisterTwoAccounts(): void
    {
        [$first, $proof] = $this->invite('firstperson');
        $this->flow->complete($first, $proof, 'NTAG216');
        $second = $this->flow->createInvite('site1', 'secondperson')['registrationUrl'];

        $this->expectException(AppError::class);
        $this->expectExceptionMessage('already registered');
        $this->flow->complete(substr($second, strrpos($second, '/') + 1), $proof, 'NTAG216');
    }

    public function testAnExistingAccountIsLinkedToAnotherWebsiteInsteadOfNewAccount(): void
    {
        $this->pdo->exec("UPDATE websites SET can_create_users = 1 WHERE id = 'site1'");
        $this->addWebsite('site2', 'Site Two');
        $this->pdo->exec("UPDATE websites SET can_create_users = 1 WHERE id = 'site2'");
        $this->addUser('u1', 'darren');
        $invite = $this->flow->createInvite('site2', 'darren');
        $token = basename($invite['registrationUrl']);

        $result = $this->flow->link($token, 'u1');
        self::assertSame(['userId' => 'u1', 'username' => 'darren'], $result);
        self::assertSame(1, (int) $this->pdo->query("SELECT COUNT(*) FROM user_websites WHERE user_id = 'u1' AND website_id = 'site2'")->fetchColumn());
        self::assertSame(1, (int) $this->pdo->query("SELECT COUNT(*) FROM users WHERE username = 'darren'")->fetchColumn());

        try {
            $this->flow->link($token, 'u1');
            self::fail('an invite was used twice');
        } catch (AppError $e) {
            self::assertSame('FLOW_EXPIRED', $e->getExtensions()['code']);
        }
    }

    public function testDefaultFoldersWaitForTheNewAccountUntilTheyAreMarkedApplied(): void
    {
        $folders = [['name' => 'Logins', 'contains' => 'password'], ['name' => 'Notes', 'contains' => 'md']];
        $url = $this->flow->createInvite('site1', 'withfolders', $folders)['registrationUrl'];
        $token = substr($url, strrpos($url, '/') + 1);
        $done = $this->flow->complete($token, ['formatVersion' => 1, 'keyId' => 'a7', 'secret' => random_bytes(591)], 'NTAG216');

        self::assertSame($folders, $this->flow->pendingDefaults($done['userId']));
        $this->flow->markDefaultsApplied($done['userId']);
        self::assertSame([], $this->flow->pendingDefaults($done['userId']));
    }

    public function testAnInviteWithoutFoldersLeavesNothingPending(): void
    {
        [$token, $proof] = $this->invite('nofolders');
        $done = $this->flow->complete($token, $proof, 'NTAG216');

        self::assertSame([], $this->flow->pendingDefaults($done['userId']));
    }
}
