<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Tests\Db;

use PDO;
use PDOException;
use PHPTer\SsoHub\Db\Database;
use PHPTer\SsoHub\Db\Migrator;
use PHPTer\SsoHub\Support\FixedClock;
use PHPTer\SsoHub\Vault\MyDataStore;
use PHPUnit\Framework\TestCase;
use RecursiveDirectoryIterator;
use RecursiveIteratorIterator;

/**
 * Upgrade from 0015 to 0016 (Software keys) on SQLite. 0016 rebuilds my_data_items and vault_entries so their CHECK
 * constraints accept 'software'. The rebuild must keep every row, the foreign keys, indexes and STRICT mode, and must
 * still refuse bad values. The MySQL parity check is not run here.
 *
 * The fixture is built on a scratch copy of the SQLite chain without 0016, so the rows exist before the upgrade runs.
 * Each test uses a scratch folder under sso-hub/var/ that is deleted afterwards.
 */
final class SoftwareKeysMigrationTest extends TestCase
{
    private const REAL_MIGRATIONS = __DIR__ . '/../../migrations';
    private const NEW = '0016_software_keys.sql';
    private const IV = 'AAAAAAAAAAAAAAAA';
    private const CT = 'AAAAAAAAAAAAAAAAAAAAAAAA';

    private string $scratch;
    private ?PDO $pdo = null;

    protected function setUp(): void
    {
        $this->scratch = dirname(__DIR__, 2) . '/var/software-keys-migration-test-' . bin2hex(random_bytes(4));
        mkdir($this->scratch . '/sqlite', 0775, true);
    }

    protected function tearDown(): void
    {
        $this->pdo = null;
        if (is_dir($this->scratch)) {
            $items = new RecursiveIteratorIterator(
                new RecursiveDirectoryIterator($this->scratch, RecursiveDirectoryIterator::SKIP_DOTS),
                RecursiveIteratorIterator::CHILD_FIRST,
            );
            foreach ($items as $item) {
                $item->isDir() ? rmdir($item->getPathname()) : unlink($item->getPathname());
            }
            rmdir($this->scratch);
        }
    }

    /** Builds a 0015 database with a user, a three-level folder tree, a file in each level and the old vault types. */
    private function legacyDatabaseWithData(): void
    {
        foreach (glob(self::REAL_MIGRATIONS . '/sqlite/*.sql') as $file) {
            if (basename($file) !== self::NEW) {
                copy($file, $this->scratch . '/sqlite/' . basename($file));
            }
        }
        $this->pdo = Database::sqlite($this->scratch . '/legacy.sqlite');
        (new Migrator($this->pdo, $this->scratch))->migrate();

        $this->pdo->exec("INSERT INTO websites (id, name, secret_hash, return_urls, can_create_users, created_at)
            VALUES ('site1', 'Site One', '" . str_repeat('0', 64) . "', '[]', 0, 1)");
        $this->pdo->exec("INSERT INTO users (id, username, username_norm, website_id, tag_format_version, tag_model, tag_pepper_kid, tag_secret_hash, created_at)
            VALUES ('u1', 'darren', 'darren', 'site1', 1, 'NTAG213', 'a7', '" . str_repeat('a', 64) . "', 1)");
        $this->pdo->exec("INSERT INTO vault_meta (user_id, check_iv, check_ct, created_at) VALUES ('u1', '" . self::IV . "', '" . self::CT . "', 1)");

        $this->myData('root', null, 'folder', 'any', 'other');
        $this->myData('child', 'root', 'folder', 'password', 'other');
        $this->myData('grand', 'child', 'folder', 'txt', 'other');
        $this->myData('file-root', 'root', 'file', 'any', 'md');
        $this->myData('file-grand', 'grand', 'file', 'any', 'txt');

        $this->vault('vault-password', 'child', 'password', 0, null);
        $this->vault('vault-apikey', null, 'apikey', 1, '2030-01-31');
        $this->vault('vault-otp', null, 'otp', 0, null);
    }

    private function myData(string $id, ?string $parent, string $kind, string $contains, string $fileType): void
    {
        $this->pdo->prepare(
            'INSERT INTO my_data_items (id, user_id, parent_id, kind, meta_iv, meta_ct, body_iv, body_ct, created_at, updated_at, contains, file_type)
             VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, 1, 1, ?, ?)'
        )->execute([$id, 'u1', $parent, $kind, self::IV, self::CT, $contains, $fileType]);
    }

    private function vault(string $id, ?string $parent, string $itemType, int $apiKey, ?string $expires): void
    {
        $this->pdo->prepare(
            'INSERT INTO vault_entries (id, user_id, iv, ct, created_at, updated_at, parent_id, api_key, expires_on, item_type)
             VALUES (?, ?, ?, ?, 1, 1, ?, ?, ?, ?)'
        )->execute([$id, 'u1', self::IV, self::CT, $parent, $apiKey, $expires, $itemType]);
    }

    /** @return array{my: list<array<string, mixed>>, vault: list<array<string, mixed>>} */
    private function snapshot(): array
    {
        return [
            'my' => $this->pdo->query('SELECT * FROM my_data_items ORDER BY id')->fetchAll(PDO::FETCH_ASSOC),
            'vault' => $this->pdo->query('SELECT * FROM vault_entries ORDER BY id')->fetchAll(PDO::FETCH_ASSOC),
        ];
    }

    /** The database must refuse the row: a PDOException counts as the assertion; anything else is an error. */
    private function assertDatabaseRefuses(callable $insert): void
    {
        try {
            $insert();
        } catch (PDOException) {
            self::assertTrue(true, 'the database refused the row');

            return;
        }
        self::fail('the database must refuse this row');
    }

    private function upgrade(): void
    {
        (new Migrator($this->pdo, self::REAL_MIGRATIONS))->migrate();
    }

    public function testUpgradeFromLegacy0015KeepsEveryRow(): void
    {
        $this->legacyDatabaseWithData();
        $before = $this->snapshot();

        $this->upgrade();

        self::assertCount(5, $before['my']);
        self::assertCount(3, $before['vault']);
        self::assertSame($before, $this->snapshot());
    }

    public function testSoftwareIsAcceptedAfterTheUpgrade(): void
    {
        $this->legacyDatabaseWithData();
        $this->upgrade();

        $this->myData('software-folder', null, 'folder', 'software', 'other');
        $this->vault('software-key', null, 'software', 0, null);

        self::assertSame('software', $this->pdo->query("SELECT contains FROM my_data_items WHERE id = 'software-folder'")->fetchColumn());
        self::assertSame('software', $this->pdo->query("SELECT item_type FROM vault_entries WHERE id = 'software-key'")->fetchColumn());
    }

    public function testBogusFolderAndVaultTypesAreStillRefusedAfterTheUpgrade(): void
    {
        $this->legacyDatabaseWithData();
        $this->upgrade();

        $this->assertDatabaseRefuses(fn () => $this->myData('bad-folder', null, 'folder', 'bogus', 'other'));
        $this->assertDatabaseRefuses(fn () => $this->vault('bad-entry', null, 'bogus', 0, null));
    }

    public function testForeignKeysAreStillEnforcedAfterTheRebuild(): void
    {
        $this->legacyDatabaseWithData();
        $this->upgrade();

        self::assertSame(1, (int) $this->pdo->query('PRAGMA foreign_keys')->fetchColumn());
        self::assertSame([], $this->pdo->query('PRAGMA foreign_key_check')->fetchAll(), 'no row may point at a missing parent');
        $this->expectException(PDOException::class);
        $this->myData('orphan', 'no-such-folder', 'file', 'any', 'txt');
    }

    public function testIndexesAndStrictModeSurviveTheRebuild(): void
    {
        $this->legacyDatabaseWithData();
        $this->upgrade();

        $indexes = array_column($this->pdo->query("SELECT name, tbl_name FROM sqlite_master WHERE type = 'index'")->fetchAll(PDO::FETCH_ASSOC), 'tbl_name', 'name');
        self::assertSame('my_data_items', $indexes['ix_my_data_parent'] ?? null);
        self::assertSame('vault_entries', $indexes['ix_vault_entries_user'] ?? null);
        self::assertSame('vault_entries', $indexes['ix_vault_entries_parent'] ?? null);

        $strict = array_column($this->pdo->query('PRAGMA table_list')->fetchAll(PDO::FETCH_ASSOC), 'strict', 'name');
        self::assertSame(1, (int) ($strict['my_data_items'] ?? 0), 'my_data_items must stay STRICT');
        self::assertSame(1, (int) ($strict['vault_entries'] ?? 0), 'vault_entries must stay STRICT');
    }

    public function testTheExpiryAndApiKeyChecksSurvive(): void
    {
        $this->legacyDatabaseWithData();
        $this->upgrade();

        $this->assertDatabaseRefuses(fn () => $this->pdo->prepare(
            'INSERT INTO vault_entries (id, user_id, iv, ct, created_at, updated_at, parent_id, api_key, expires_on, item_type)
             VALUES (?, ?, ?, ?, 1, 1, NULL, 0, ?, ?)'
        )->execute(['bad-expiry', 'u1', self::IV, self::CT, 'bad', 'password']));
        $this->assertDatabaseRefuses(fn () => $this->pdo->prepare(
            'INSERT INTO vault_entries (id, user_id, iv, ct, created_at, updated_at, parent_id, api_key, expires_on, item_type)
             VALUES (?, ?, ?, ?, 1, 1, NULL, 2, NULL, ?)'
        )->execute(['bad-flag', 'u1', self::IV, self::CT, 'password']));
    }

    public function testNoLeftoverTableIsKept(): void
    {
        $this->legacyDatabaseWithData();
        $this->upgrade();

        self::assertSame([], $this->pdo->query("SELECT name FROM sqlite_master WHERE name LIKE '%\\_old' ESCAPE '\\'")->fetchAll(PDO::FETCH_COLUMN));
    }

    public function testADeletedFolderTakesItsNestedContentsAfterTheUpgrade(): void
    {
        $this->legacyDatabaseWithData();
        $this->upgrade();

        (new MyDataStore($this->pdo, new FixedClock(1_700_000_000_000)))->delete('u1', 'root');

        self::assertSame([], $this->pdo->query("SELECT id FROM my_data_items WHERE id IN ('root', 'child', 'grand', 'file-root', 'file-grand')")->fetchAll(PDO::FETCH_COLUMN), 'all three levels and their files go');
        self::assertSame(['vault-apikey', 'vault-otp'], $this->pdo->query('SELECT id FROM vault_entries ORDER BY id')->fetchAll(PDO::FETCH_COLUMN), 'the password in the deleted tree goes; entries at the root stay');
    }
}
