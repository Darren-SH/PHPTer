<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Tests;

use InvalidArgumentException;
use PHPTer\SsoHub\Support\FixedClock;
use PHPTer\SsoHub\Tests\Support\DbTestCase;
use PHPTer\SsoHub\Vault\SshKeyStore;

final class SshKeyStoreTest extends DbTestCase
{
    private const PUBLIC_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJr0xOiJb3c5mC9Qn0Yw5rAz1x1c3m6kq0d5w8vQ2r7Z darren@example';
    private const IV = 'AAAAAAAAAAAAAAAA';
    private const CT = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

    private SshKeyStore $store;

    protected function setUp(): void
    {
        parent::setUp();
        $this->store = new SshKeyStore($this->pdo, new FixedClock(self::NOW));
        $this->addWebsite('site1', 'Site One');
        $this->addUser('u1');
        // A second user with its own tag secret hash (the helper gives every user the same one).
        $this->pdo->exec("INSERT INTO users (id, username, username_norm, website_id, tag_format_version, tag_model, tag_pepper_kid, tag_secret_hash, created_at)
            VALUES ('u2', 'ana', 'ana', 'site1', 1, 'NTAG213', 'a7', '" . str_repeat('b', 64) . "', 1)");
        $this->pdo->exec("INSERT INTO vault_meta (user_id, check_iv, check_ct, created_at) VALUES ('u1', 'AAAAAAAAAAAAAAAA', 'AAAAAAAAAAAAAAAAAAAAAAAA', 1)");
    }

    public function testSavesListsAndDeletesOwnKeys(): void
    {
        $saved = $this->store->save('u1', null, 'work laptop', self::PUBLIC_KEY, self::IV, self::CT);
        $page = $this->store->page('u1', 0, 20);

        self::assertSame(1, $page['total']);
        self::assertSame('work laptop', $page['items'][0]['name']);
        self::assertSame(self::PUBLIC_KEY, $page['items'][0]['publicKey']);

        $this->store->delete('u1', $saved['id']);
        self::assertSame(0, $this->store->page('u1', 0, 20)['total']);
    }

    public function testAnotherUserCannotSeeOrChangeAKey(): void
    {
        $saved = $this->store->save('u1', null, 'work laptop', self::PUBLIC_KEY, self::IV, self::CT);

        self::assertSame(0, $this->store->page('u2', 0, 20)['total']);
        $this->expectException(InvalidArgumentException::class);
        $this->store->delete('u2', $saved['id']);
    }

    public function testSavingNeedsTheVaultSetUpFirst(): void
    {
        $this->expectException(InvalidArgumentException::class);
        $this->store->save('u2', null, 'laptop', self::PUBLIC_KEY, self::IV, self::CT);
    }

    public function testAcceptsEveryKeyTypeTheBrowserMakes(): void
    {
        foreach ([
            'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBkf8Hb3e0jA+Zq6Yp2sU7rZ0kX1nV4Qw9tL8mC5bR2d check-ed25519',
            'ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBAbc= check-p256',
            'ecdsa-sha2-nistp384 AAAAE2VjZHNhLXNoYTItbmlzdHAzODQAAAAIbmlzdHAzODQAAABhBAbc= check-p384',
            'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQC7 check-rsa-4096',
        ] as $i => $key) {
            $saved = $this->store->save('u1', null, 'key' . $i, $key, self::IV, self::CT);
            self::assertSame($key, $saved['publicKey']);
        }
        self::assertSame(4, $this->store->page('u1', 0, 20)['total']);
    }

    public function testRejectsBadNamesAndPublicKeys(): void
    {
        foreach (['', str_repeat('x', 121), "bad\nname"] as $name) {
            try {
                $this->store->save('u1', null, $name, self::PUBLIC_KEY, self::IV, self::CT);
                self::fail('name ' . json_encode($name) . ' must be refused');
            } catch (InvalidArgumentException) {
            }
        }
        foreach (['ssh-dss AAAA x', 'not a key', 'ssh-ed25519 AAAA!!bad'] as $key) {
            try {
                $this->store->save('u1', null, 'laptop', $key, self::IV, self::CT);
                self::fail("public key {$key} must be refused");
            } catch (InvalidArgumentException) {
            }
        }
        self::assertSame(0, $this->store->page('u1', 0, 20)['total']);
    }
}
