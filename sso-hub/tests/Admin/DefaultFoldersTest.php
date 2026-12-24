<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Tests\Admin;

use InvalidArgumentException;
use PHPTer\SsoHub\Admin\DefaultFolders;
use PHPUnit\Framework\TestCase;
use RecursiveDirectoryIterator;
use RecursiveIteratorIterator;

final class DefaultFoldersTest extends TestCase
{
    private string $dir;

    protected function setUp(): void
    {
        $this->dir = dirname(__DIR__, 2) . '/var/default-folders-test-' . bin2hex(random_bytes(4));
        mkdir($this->dir, 0775, true);
    }

    protected function tearDown(): void
    {
        if (is_dir($this->dir)) {
            $items = new RecursiveIteratorIterator(
                new RecursiveDirectoryIterator($this->dir, RecursiveDirectoryIterator::SKIP_DOTS),
                RecursiveIteratorIterator::CHILD_FIRST,
            );
            foreach ($items as $item) {
                $item->isDir() ? rmdir($item->getPathname()) : unlink($item->getPathname());
            }
            rmdir($this->dir);
        }
    }

    private function store(): DefaultFolders
    {
        return new DefaultFolders($this->dir . '/default-folders.json');
    }

    public function testTheStarterListIsUsedUntilAnAdminSavesOne(): void
    {
        self::assertSame(DefaultFolders::starter(), $this->store()->load());
        self::assertFileDoesNotExist($this->dir . '/default-folders.json');
    }

    public function testSavingWritesAFileThatLoadsBack(): void
    {
        $store = $this->store();
        $saved = $store->save([
            ['name' => '  Logins  ', 'contains' => 'password'],
            ['name' => 'Scans', 'contains' => 'any'],
        ]);

        self::assertSame([['name' => 'Logins', 'contains' => 'password'], ['name' => 'Scans', 'contains' => 'any']], $saved);
        self::assertSame($saved, $this->store()->load());
        self::assertFileExists($this->dir . '/default-folders.json');
    }

    public function testNamesMustBeUniqueWhateverTheCase(): void
    {
        $this->expectException(InvalidArgumentException::class);
        $this->store()->save([['name' => 'Work', 'contains' => 'any'], ['name' => 'work', 'contains' => 'md']]);
    }

    public function testAContentsChoiceOutsideTheListIsRefused(): void
    {
        $this->expectException(InvalidArgumentException::class);
        $this->store()->save([['name' => 'Work', 'contains' => 'folders']]);
    }

    public function testASoftwareKeysContentsChoiceIsAccepted(): void
    {
        $saved = $this->store()->save([['name' => 'Licences', 'contains' => 'software']]);

        self::assertSame([['name' => 'Licences', 'contains' => 'software']], $saved);
    }

    public function testAnUnknownSoftwareLikeContentsChoiceIsRefused(): void
    {
        $this->expectException(InvalidArgumentException::class);
        $this->expectExceptionMessage('Unknown contents choice.');
        $this->store()->save([['name' => 'Licences', 'contains' => 'software2']]);
    }

    public function testAnEmptyOrTooLongNameIsRefused(): void
    {
        $store = $this->store();
        foreach (['   ', str_repeat('x', 61)] as $name) {
            try {
                $store->save([['name' => $name, 'contains' => 'any']]);
                self::fail('Expected a refusal for name length ' . strlen($name));
            } catch (InvalidArgumentException) {
                // expected
            }
        }
        self::assertFileDoesNotExist($this->dir . '/default-folders.json');
    }

    public function testTooManyFoldersAreRefused(): void
    {
        $rows = [];
        for ($i = 0; $i <= DefaultFolders::MAX_FOLDERS; $i++) {
            $rows[] = ['name' => 'Folder ' . $i, 'contains' => 'any'];
        }
        $this->expectException(InvalidArgumentException::class);
        $this->store()->save($rows);
    }

    public function testPickReturnsTheNamedFoldersAsTheyAreNow(): void
    {
        $store = $this->store();
        $store->save([['name' => 'Logins', 'contains' => 'password'], ['name' => 'Scans', 'contains' => 'any']]);

        self::assertSame([['name' => 'Scans', 'contains' => 'any']], $store->pick(['Scans']));
    }

    public function testPickRefusesAFolderThatIsNotInTheList(): void
    {
        $store = $this->store();
        $store->save([['name' => 'Logins', 'contains' => 'password']]);

        $this->expectException(InvalidArgumentException::class);
        $store->pick(['Logins', 'Made up']);
    }
}
