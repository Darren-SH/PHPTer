<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Tests;

use InvalidArgumentException;
use PHPTer\SsoHub\Support\FixedClock;
use PHPTer\SsoHub\Tests\Support\DbTestCase;
use PHPTer\SsoHub\Vault\MyDataStore;

final class MyDataStoreTest extends DbTestCase
{
    private const IV = 'AAAAAAAAAAAAAAAA';
    private const CT = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

    private MyDataStore $store;

    protected function setUp(): void
    {
        parent::setUp();
        $this->store = new MyDataStore($this->pdo, new FixedClock(self::NOW));
        $this->addWebsite('site1', 'Site One');
        $this->addUser('u1');
        $this->pdo->exec("INSERT INTO users (id, username, username_norm, website_id, tag_format_version, tag_model, tag_pepper_kid, tag_secret_hash, created_at)
            VALUES ('u2', 'ana', 'ana', 'site1', 1, 'NTAG213', 'a7', '" . str_repeat('b', 64) . "', 1)");
        $this->pdo->exec("INSERT INTO vault_meta (user_id, check_iv, check_ct, created_at) VALUES ('u1', 'AAAAAAAAAAAAAAAA', 'AAAAAAAAAAAAAAAAAAAAAAAA', 1)");
    }

    private function folder(?string $parent = null, ?string $id = null): string
    {
        return $this->store->save('u1', $id, $parent, 'folder', self::IV, self::CT, null, null)['id'];
    }

    private function file(?string $parent = null): string
    {
        return $this->store->save('u1', null, $parent, 'file', self::IV, self::CT, self::IV, self::CT . 'BODY')['id'];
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

    public function testFoldersAndFilesAreListedByParentAndBodiesAreReadOnlyOnRequest(): void
    {
        $docs = $this->folder();
        $file = $this->file($docs);
        $this->file(); // in the home folder

        $inDocs = $this->store->list('u1', $docs);
        self::assertSame([$file], array_column($inDocs, 'id'));
        self::assertArrayNotHasKey('bodyCt', $inDocs[0], 'the list never carries contents');
        self::assertSame(['folder', 'file'], array_column($this->store->list('u1', null), 'kind'));

        $body = $this->store->body('u1', $file);
        self::assertSame(self::CT . 'BODY', $body['ct']);
    }

    public function testRenameKeepsTheBodyAndAMoveChangesOnlyTheParent(): void
    {
        $docs = $this->folder();
        $file = $this->file();
        $this->store->save('u1', $file, null, 'file', self::IV, self::CT . 'RENAMED', null, null);
        self::assertSame(self::CT . 'BODY', $this->store->body('u1', $file)['ct'], 'a rename must not touch the body');

        $this->store->move('u1', $file, $docs);
        self::assertSame([$file], array_column($this->store->list('u1', $docs), 'id'));
    }

    public function testFoldersMoveButNotIntoThemselves(): void
    {
        $a = $this->folder();
        $b = $this->folder();
        $this->store->move('u1', $a, $b);
        $this->refused(fn () => $this->store->move('u1', $b, $b));
        $this->refused(fn () => $this->store->move('u1', $this->file(), $this->fileAsParentStub()));
    }

    private function fileAsParentStub(): string
    {
        // A file id is not a folder, so it cannot be a destination.
        return $this->file();
    }

    public function testDeletingAFolderTakesItsContentsWithIt(): void
    {
        $outer = $this->folder();
        $inner = $this->folder($outer);
        $this->file($inner);
        $this->file($outer);
        $keep = $this->file();

        self::assertSame(4, $this->store->delete('u1', $outer));
        self::assertCount(1, $this->store->list('u1', null));
        self::assertSame($keep, $this->store->list('u1', null)[0]['id']);
    }

    public function testAnotherUserCannotSeeChangeOrDeleteAnItem(): void
    {
        $file = $this->file();
        self::assertSame([], $this->store->list('u2', null));
        $this->refused(fn () => $this->store->body('u2', $file));
        $this->refused(fn () => $this->store->delete('u2', $file));
        $this->refused(fn () => $this->store->move('u2', $file, null));
    }

    public function testSavingNeedsTheVaultSetUpFirst(): void
    {
        $this->refused(fn () => $this->store->save('u2', null, null, 'folder', self::IV, self::CT, null, null));
    }

    public function testBadCiphertextIsRefused(): void
    {
        $this->refused(fn () => $this->store->save('u1', null, null, 'folder', 'short', self::CT, null, null));
        $this->refused(fn () => $this->store->save('u1', null, null, 'file', self::IV, self::CT, self::IV, str_repeat('A', 7_500_001)));
        $this->refused(fn () => $this->store->save('u1', null, null, 'file', self::IV, self::CT, null, null));
        $this->refused(fn () => $this->store->save('u1', null, null, 'folder', self::IV, self::CT, self::IV, self::CT));
        $this->refused(fn () => $this->store->save('u1', null, null, 'note', self::IV, self::CT, null, null));
    }
}
