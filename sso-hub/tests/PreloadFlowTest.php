<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Tests;

use PHPTer\SsoHub\Admin\WebsiteAdmin;
use PHPTer\SsoHub\Flow\PreloadFlow;
use PHPTer\SsoHub\Support\AppError;
use PHPTer\SsoHub\Support\FixedClock;
use PHPTer\SsoHub\Tests\Support\DbTestCase;
use PDO;

final class PreloadFlowTest extends DbTestCase
{
    private PreloadFlow $flow;
    private string $siteId;

    protected function setUp(): void
    {
        parent::setUp();
        $clock = new FixedClock(self::NOW);
        $this->flow = new PreloadFlow($this->pdo, $clock, $this->peppers());
        $this->siteId = (new WebsiteAdmin($this->pdo, $clock))->hubSiteId();
    }

    /** @return array{formatVersion: int, keyId: string, secret: string} */
    private function fullKey(): array
    {
        return ['formatVersion' => 1, 'keyId' => 'a7', 'secret' => random_bytes(PreloadFlow::SECRET_BYTES)];
    }

    public function testAnAdminReservedKeyIsClaimableOnceWithAName(): void
    {
        $key = $this->fullKey();
        $this->flow->reserve($this->siteId, $key, 'NTAG216');
        self::assertTrue($this->flow->isClaimable($key));

        $account = $this->flow->claim($this->siteId, $key, 'ana.lee');
        self::assertSame('ana.lee', $account['username']);
        self::assertFalse($this->flow->isClaimable($key), 'a claimed key is no longer offered');

        $this->expectException(AppError::class);
        $this->flow->claim($this->siteId, $key, 'someone.else');
    }

    public function testTheNameIsNotNeededToReserveAKey(): void
    {
        $key = $this->fullKey();
        $result = $this->flow->reserve($this->siteId, $key, 'NTAG216');

        self::assertArrayHasKey('id', $result);
        $row = $this->pdo->query('SELECT username FROM users')->fetchAll();
        self::assertSame([], $row, 'reserving creates no account until the person gives a name');
    }

    public function testOnlyTheFullLengthKeyIsAccepted(): void
    {
        $this->expectException(AppError::class);
        $this->flow->reserve($this->siteId, ['formatVersion' => 1, 'keyId' => 'a7', 'secret' => random_bytes(45)], 'NTAG213');
    }

    public function testAnUnknownTagIsNotClaimableAndCannotBeClaimed(): void
    {
        $key = $this->fullKey();
        self::assertFalse($this->flow->isClaimable($key));
        $this->expectException(AppError::class);
        $this->flow->claim($this->siteId, $key, 'Nobody');
    }

    public function testRevokedKeyCannotBeClaimed(): void
    {
        $key = $this->fullKey();
        $id = $this->flow->reserve($this->siteId, $key, 'NTAG216')['id'];
        $this->flow->revoke($this->siteId, $id);

        self::assertFalse($this->flow->isClaimable($key));
        $this->expectException(AppError::class);
        $this->flow->claim($this->siteId, $key, 'ana.lee');
    }

    public function testAClaimedKeyCannotBeRevoked(): void
    {
        $key = $this->fullKey();
        $id = $this->flow->reserve($this->siteId, $key, 'NTAG216')['id'];
        $this->flow->claim($this->siteId, $key, 'ana.lee');

        $this->expectException(AppError::class);
        $this->flow->revoke($this->siteId, $id);
    }

    public function testAdminListShowsStatusWithoutKeyMaterial(): void
    {
        $claimed = $this->fullKey();
        $this->flow->reserve($this->siteId, $claimed, 'NTAG216');
        $this->flow->claim($this->siteId, $claimed, 'ana.lee');
        $this->flow->reserve($this->siteId, $this->fullKey(), 'NTAG216');

        $rows = $this->flow->list($this->siteId);
        $statuses = array_column($rows, 'status');
        sort($statuses);
        self::assertSame(['claimed', 'unclaimed'], $statuses);
        foreach ($rows as $row) {
            self::assertArrayNotHasKey('secret', $row);
            self::assertArrayNotHasKey('tagSecretHash', $row);
        }
    }

    public function testTakenUsernameIsRefusedBeforeTheKeyIsUsed(): void
    {
        $this->flow->reserve($this->siteId, $first = $this->fullKey(), 'NTAG216');
        $this->flow->claim($this->siteId, $first, 'ana.lee');

        $second = $this->fullKey();
        $this->flow->reserve($this->siteId, $second, 'NTAG216');
        try {
            $this->flow->claim($this->siteId, $second, 'Ana.Lee');
            self::fail('a taken username must be refused');
        } catch (AppError) {
        }
        self::assertTrue($this->flow->isClaimable($second), 'the key stays unclaimed after a refused name');
    }

    public function testAnAdminCreatedBackupKeyIsAnAccountFlaggedAsBackupKey(): void
    {
        $key = $this->fullKey();
        $result = $this->flow->createBackupKey($this->siteId, $key, 'NTAG216');

        self::assertArrayHasKey('id', $result);
        $row = $this->pdo->query('SELECT backup_key, tag_model, username FROM users')->fetch(PDO::FETCH_ASSOC);
        self::assertSame(1, (int) $row['backup_key']);
        self::assertSame('NTAG216', $row['tag_model']);
        self::assertMatchesRegularExpression('/^backup-[0-9a-f]{8}$/', (string) $row['username'], 'the account gets no name from the person');
    }

    public function testABackupKeyNeedsTheFullLengthKeyAndAFreshTag(): void
    {
        try {
            $this->flow->createBackupKey($this->siteId, ['formatVersion' => 1, 'keyId' => 'a7', 'secret' => random_bytes(45)], 'NTAG213');
            self::fail('a short key was accepted');
        } catch (AppError) {
        }

        $key = $this->fullKey();
        $this->flow->createBackupKey($this->siteId, $key, 'NTAG216');
        $this->expectException(AppError::class);
        $this->flow->createBackupKey($this->siteId, $key, 'NTAG216');
    }

    public function testOnlyABackupKeyTagAnswersYesToTheBackupKeyCheck(): void
    {
        $backupKey = $this->fullKey();
        $this->flow->createBackupKey($this->siteId, $backupKey, 'NTAG216');
        $loginTag = ['formatVersion' => 1, 'keyId' => 'a7', 'secret' => str_repeat('q', 45)];
        $this->pdo->prepare(
            'INSERT INTO users (id, username, username_norm, website_id, tag_format_version, tag_model,
                tag_pepper_kid, tag_secret_hash, created_at, deleted_at, backup_key)
             VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, NULL, 0)'
        )->execute(['login', 'login', 'login', $this->siteId, 'NTAG213', 'a7', \PHPTer\SsoHub\Auth\TagVerifier::digest($this->pepper, $loginTag['secret']), 1]);

        self::assertTrue($this->flow->isBackupKeyTag($backupKey));
        self::assertFalse($this->flow->isBackupKeyTag($loginTag), 'a login tag is not a backup key');
        self::assertFalse($this->flow->isBackupKeyTag(['formatVersion' => 1, 'keyId' => 'zz', 'secret' => $backupKey['secret']]), 'an unknown key id answers no');
    }
}
