<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Tests\Db;

use PHPTer\SsoHub\Db\Database;
use PHPTer\SsoHub\Db\Migrator;
use PDO;
use PHPUnit\Framework\TestCase;
use RecursiveDirectoryIterator;
use RecursiveIteratorIterator;
use RuntimeException;

/**
 * Legacy adoption on SQLite: a database that records the pre-release chain adopts 0001_baseline.sql without running it.
 * Each test uses a scratch folder under sso-hub/var/ that is deleted afterwards.
 */
final class LegacyAdoptionTest extends TestCase
{
    private const REAL_MIGRATIONS = __DIR__ . '/../../migrations';
    private const BASELINE = '0001_baseline.sql';
    private const PRELOADED = '0002_preloaded_keys.sql';
    private const SSH = '0003_ssh_keys.sql';
    private const BACKUP = '0004_backup_keys.sql';
    private const MYDATA = '0005_my_data.sql';
    private const PURPOSE = '0006_mydata_purpose.sql';
    private const ITEMS = '0007_item_folders.sql';
    private const LOG_EVENTS = '0008_log_events.sql';
    private const LOG_DEDUPE = '0009_log_dedupe.sql';
    private const LOG_SOURCES = '0010_log_sources.sql';
    private const INVITE_DEFAULTS = '0011_invite_default_folders.sql';
    private const API_KEY = '0014_api_key_expiry.sql';
    private const PLAIN_TYPES = '0015_plain_item_types.sql';
    private const SOFTWARE = '0016_software_keys.sql';

    private string $scratch;
    private ?PDO $pdo = null;

    protected function setUp(): void
    {
        $this->scratch = dirname(__DIR__, 2) . '/var/legacy-adoption-test-' . bin2hex(random_bytes(4));
        mkdir($this->scratch, 0775, true);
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

    public function testFreshDatabaseAppliesTheBaseline(): void
    {
        $this->open();
        $migrator = new Migrator($this->pdo, self::REAL_MIGRATIONS);

        $this->assertSame([self::BASELINE, self::PRELOADED, self::SSH, self::BACKUP, self::MYDATA, self::PURPOSE, self::ITEMS, self::LOG_EVENTS, self::LOG_DEDUPE, self::LOG_SOURCES, self::INVITE_DEFAULTS, self::API_KEY, self::PLAIN_TYPES, self::SOFTWARE], $migrator->migrate());
        $this->assertSame([], $migrator->adoptedByLastRun());
        $this->assertTrue($this->tableExists('websites'));
        $this->assertTrue($this->tableExists('preloaded_keys'));
        $this->assertTrue($this->tableExists('ssh_keys'));
        $this->assertSame(self::BASELINE, $this->pdo->query('SELECT name FROM schema_migrations')->fetchColumn());
    }

    public function testFullLegacyChainIsAdoptedWithoutRunningTheBaseline(): void
    {
        $this->open();
        (new Migrator($this->pdo, self::REAL_MIGRATIONS))->migrate();
        // Make the database look like the live hub: it has the baseline tables but not preloaded_keys, and only the
        // 13 legacy rows are recorded.
        $this->pdo->exec('DELETE FROM schema_migrations');
        $this->pdo->exec('DROP TABLE preloaded_keys');
        $this->pdo->exec('DROP TABLE ssh_keys');
        $this->pdo->exec('DROP TABLE my_data_items');
        $this->pdo->exec('ALTER TABLE users DROP COLUMN backup_key');
        // The first run also added the folder column to vault_entries, which the legacy hub does not have.
        $this->pdo->exec('DROP INDEX ix_vault_entries_parent');
        $this->pdo->exec('ALTER TABLE vault_entries DROP COLUMN parent_id');
        $this->pdo->exec('DROP TABLE log_events');
        $this->pdo->exec('DROP TABLE log_ingested');
        $this->pdo->exec('DROP TABLE log_sources');
        // Migration 0011 is not in the legacy chain: the live hub has none of its columns yet.
        $this->pdo->exec('ALTER TABLE registration_invites DROP COLUMN defaults_applied');
        $this->pdo->exec('ALTER TABLE registration_invites DROP COLUMN default_folders');
        $this->pdo->exec('ALTER TABLE vault_entries DROP COLUMN expires_on');
        $this->pdo->exec('ALTER TABLE vault_entries DROP COLUMN api_key');
        $this->pdo->exec('ALTER TABLE vault_entries DROP COLUMN item_type');
        $this->insertLegacyRows(Migrator::LEGACY_CHAIN);
        $tablesBefore = $this->tableNames();

        $migrator = new Migrator($this->pdo, self::REAL_MIGRATIONS);
        $this->assertSame([self::PRELOADED, self::SSH, self::BACKUP, self::MYDATA, self::PURPOSE, self::ITEMS, self::LOG_EVENTS, self::LOG_DEDUPE, self::LOG_SOURCES, self::INVITE_DEFAULTS, self::API_KEY, self::PLAIN_TYPES, self::SOFTWARE], $migrator->migrate(), 'only the new migrations are applied; the baseline is not run again');
        $this->assertSame([self::BASELINE], $migrator->adoptedByLastRun());
        $expected = array_merge($tablesBefore, ['preloaded_keys', 'ssh_keys', 'my_data_items', 'log_events', 'log_sources', 'log_ingested']);
        sort($expected);
        $this->assertSame($expected, $this->tableNames(), 'adoption creates only the new tables');

        $states = $migrator->status();
        $byName = array_column($states, 'state', 'name');
        $this->assertSame('applied', $byName[self::BASELINE]);
        foreach (Migrator::LEGACY_CHAIN as $name) {
            $this->assertSame('applied', $byName[$name], $name . ' must show as applied');
        }
        $this->assertCount(27, $states);
        $notes = array_column($states, 'note', 'name');
        $this->assertSame('adopted, not run', $notes[self::BASELINE]);
        $this->assertSame([], $migrator->migrate(), 'a second run adopts and applies nothing');
    }

    public function testPartialLegacyChainIsRefusedAndChangesNothing(): void
    {
        $this->open();
        $this->pdo->exec('CREATE TABLE schema_migrations (name VARCHAR(255) NOT NULL PRIMARY KEY, applied_at BIGINT NOT NULL, checksum VARCHAR(64) NULL)');
        $this->insertLegacyRows(array_slice(Migrator::LEGACY_CHAIN, 0, 12));
        $tablesBefore = $this->tableNames();
        $rowsBefore = $this->pdo->query('SELECT name, applied_at, checksum FROM schema_migrations ORDER BY name')->fetchAll();

        $migrator = new Migrator($this->pdo, self::REAL_MIGRATIONS);
        try {
            $migrator->migrate();
            $this->fail('A partial legacy chain must be refused');
        } catch (RuntimeException $e) {
            $this->assertStringContainsString('12 of 13', $e->getMessage());
            $this->assertStringContainsString('1 legacy row(s) are missing', $e->getMessage());
        }

        $this->assertSame($tablesBefore, $this->tableNames(), 'a refused run must not create or alter tables');
        $this->assertSame(
            $rowsBefore,
            $this->pdo->query('SELECT name, applied_at, checksum FROM schema_migrations ORDER BY name')->fetchAll(),
            'a refused run must not change schema_migrations',
        );
        $this->assertFalse($this->tableExists('websites'), 'the baseline must not run');
        $this->expectException(RuntimeException::class);
        $migrator->status();
    }

    public function testNullChecksumRowsAreAcceptedAsUnknownAndDoNotTriggerAMismatch(): void
    {
        $this->open();
        (new Migrator($this->pdo, self::REAL_MIGRATIONS))->migrate();
        $this->pdo->exec('UPDATE schema_migrations SET checksum = NULL');
        $this->insertLegacyRows(Migrator::LEGACY_CHAIN);

        $migrator = new Migrator($this->pdo, self::REAL_MIGRATIONS);
        $this->assertSame([], $migrator->migrate(), 'NULL checksum rows must not be refused or re-run');
        $this->assertSame([], $migrator->adoptedByLastRun());
        $states = array_column($migrator->status(), 'state', 'name');
        $this->assertSame('applied', $states[self::BASELINE]);
        $this->assertSame([], $migrator->migrate());
    }

    public function testLegacyAdoptionDryRunReportsAndChangesNothing(): void
    {
        $this->open();
        $this->pdo->exec('CREATE TABLE schema_migrations (name VARCHAR(255) NOT NULL PRIMARY KEY, applied_at BIGINT NOT NULL, checksum VARCHAR(64) NULL)');
        $this->insertLegacyRows(Migrator::LEGACY_CHAIN);
        $rowsBefore = $this->pdo->query('SELECT name FROM schema_migrations ORDER BY name')->fetchAll(PDO::FETCH_COLUMN);

        $migrator = new Migrator($this->pdo, self::REAL_MIGRATIONS);
        $this->assertTrue($migrator->legacyAdoptionPending());
        $migrator->status();

        $this->assertSame($rowsBefore, $this->pdo->query('SELECT name FROM schema_migrations ORDER BY name')->fetchAll(PDO::FETCH_COLUMN));
        $this->assertFalse($this->tableExists('websites'));
    }

    private function open(): void
    {
        $this->pdo = Database::sqlite($this->scratch . '/test.sqlite');
    }

    /** @param list<string> $names */
    private function insertLegacyRows(array $names): void
    {
        $stmt = $this->pdo->prepare('INSERT INTO schema_migrations (name, applied_at, checksum) VALUES (?, 1, NULL)');
        foreach ($names as $name) {
            $stmt->execute([$name]);
        }
    }

    /** @return list<string> */
    private function tableNames(): array
    {
        return $this->pdo->query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")->fetchAll(PDO::FETCH_COLUMN);
    }

    private function tableExists(string $table): bool
    {
        return in_array($table, $this->tableNames(), true);
    }
}
