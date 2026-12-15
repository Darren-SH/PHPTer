<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Tests;

use InvalidArgumentException;
use PHPTer\SsoHub\Support\FixedClock;
use PHPTer\SsoHub\Tests\Support\DbTestCase;
use PHPTer\SsoHub\Vault\MyDataStore;
use PHPTer\SsoHub\Vault\SshKeyStore;
use PHPTer\SsoHub\Vault\VaultStore;

/** Passwords and SSH keys can sit in a My Data folder. Both stores must refuse folders the user does not own. */
final class ItemFoldersTest extends DbTestCase
{
    private const PUBLIC_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJr0xOiJb3c5mC9Qn0Yw5rAz1x1c3m6kq0d5w8vQ2r7Z darren@example';
    private const IV = 'AAAAAAAAAAAAAAAA';
    private const CT = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

    private VaultStore $vault;
    private SshKeyStore $ssh;
    private MyDataStore $data;

    protected function setUp(): void
    {
        parent::setUp();
        $clock = new FixedClock(self::NOW);
        $this->vault = new VaultStore($this->pdo, $clock);
        $this->ssh = new SshKeyStore($this->pdo, $clock);
        $this->data = new MyDataStore($this->pdo, $clock);
        $this->addWebsite('site1', 'Site One');
        $this->addUser('u1');
        $this->pdo->exec("INSERT INTO users (id, username, username_norm, website_id, tag_format_version, tag_model, tag_pepper_kid, tag_secret_hash, created_at)
            VALUES ('u2', 'ana', 'ana', 'site1', 1, 'NTAG213', 'a7', '" . str_repeat('b', 64) . "', 1)");
        foreach (['u1', 'u2'] as $user) {
            $this->pdo->exec("INSERT INTO vault_meta (user_id, check_iv, check_ct, created_at) VALUES ('{$user}', 'AAAAAAAAAAAAAAAA', 'AAAAAAAAAAAAAAAAAAAAAAAA', 1)");
        }
    }

    private function folder(string $user = 'u1'): string
    {
        return $this->data->save($user, null, null, 'folder', self::IV, self::CT, null, null)['id'];
    }

    private function file(string $user = 'u1'): string
    {
        return $this->data->save($user, null, null, 'file', self::IV, self::CT, self::IV, self::CT)['id'];
    }

    private function refused(callable $action): void
    {
        try {
            $action();
            self::fail('the request must be refused');
        } catch (InvalidArgumentException) {
            self::assertTrue(true);
        }
    }

    public function testAPasswordCanBeCreatedInAFolderMovedAndKeepsItsFolderOnEdit(): void
    {
        $docs = $this->folder();
        $entry = $this->vault->save('u1', null, self::IV, self::CT, $docs);
        self::assertSame($docs, $entry['parentId']);
        self::assertSame([$docs], array_column($this->vault->page('u1', 0, 20)['items'], 'parentId'));

        $this->vault->save('u1', $entry['id'], self::IV, self::CT . 'X');
        self::assertSame($docs, $this->vault->page('u1', 0, 20)['items'][0]['parentId'], 'an edit must not move the entry');

        $this->vault->move('u1', $entry['id'], null);
        self::assertNull($this->vault->page('u1', 0, 20)['items'][0]['parentId']);
    }

    public function testAnSshKeyCanBeCreatedInAFolderAndMoved(): void
    {
        $docs = $this->folder();
        $key = $this->ssh->save('u1', null, 'laptop', self::PUBLIC_KEY, self::IV, self::CT, $docs);
        self::assertSame($docs, $key['parentId']);

        $this->ssh->move('u1', $key['id'], null);
        self::assertNull($this->ssh->page('u1', 0, 20)['items'][0]['parentId']);
    }

    public function testAFolderMustBeOwnedAndMustBeAFolder(): void
    {
        $theirs = $this->folder('u2');
        $mine = $this->file();
        $entry = $this->vault->save('u1', null, self::IV, self::CT);
        $key = $this->ssh->save('u1', null, 'laptop', self::PUBLIC_KEY, self::IV, self::CT);

        $this->refused(fn () => $this->vault->save('u1', null, self::IV, self::CT, $theirs));
        $this->refused(fn () => $this->vault->save('u1', null, self::IV, self::CT, $mine));
        $this->refused(fn () => $this->vault->move('u1', $entry['id'], $theirs));
        $this->refused(fn () => $this->vault->move('u1', $entry['id'], $mine));
        $this->refused(fn () => $this->ssh->save('u1', null, 'other', self::PUBLIC_KEY, self::IV, self::CT, $theirs));
        $this->refused(fn () => $this->ssh->move('u1', $key['id'], $mine));
        $this->refused(fn () => $this->ssh->move('u1', $key['id'], 'no-such-folder'));
    }

    public function testAnotherUserCannotMoveTheirEntries(): void
    {
        $entry = $this->vault->save('u1', null, self::IV, self::CT);
        $this->refused(fn () => $this->vault->move('u2', $entry['id'], null));
        $key = $this->ssh->save('u1', null, 'laptop', self::PUBLIC_KEY, self::IV, self::CT);
        $this->refused(fn () => $this->ssh->move('u2', $key['id'], null));
    }
    public function testAFolderMovesButNeverIntoItselfOrItsOwnFolders(): void
    {
        $outer = $this->folder();
        $inner = $this->data->save('u1', null, $outer, 'folder', self::IV, self::CT, null, null)['id'];
        $other = $this->folder();

        $this->data->move('u1', $outer, $other);
        $this->refused(fn () => $this->data->move('u1', $outer, $outer));
        $this->refused(fn () => $this->data->move('u1', $outer, $inner));
    }

    public function testDeletingAFolderRemovesThePasswordsAndKeysInside(): void
    {
        $docs = $this->folder();
        $entry = $this->vault->save('u1', null, self::IV, self::CT, $docs);
        $key = $this->ssh->save('u1', null, 'laptop', self::PUBLIC_KEY, self::IV, self::CT, $docs);
        $kept = $this->vault->save('u1', null, self::IV, self::CT);

        $this->data->delete('u1', $docs);

        self::assertSame([$kept['id']], array_column($this->vault->page('u1', 0, 20)['items'], 'id'));
        self::assertSame(0, $this->ssh->page('u1', 0, 20)['total']);
        self::assertNotSame($entry['id'], $kept['id']);
        self::assertNotSame($key['id'], $kept['id']);
    }
}
