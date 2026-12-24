<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Tests\Db;

use PHPTer\SsoHub\Config;
use PHPTer\SsoHub\Db\Database;
use PHPTer\SsoHub\Db\Migrator;
use PDO;
use PDOException;
use PHPUnit\Framework\TestCase;
use RecursiveDirectoryIterator;
use RecursiveIteratorIterator;

/**
 * Migrator behaviour on SQLite. Each test uses a scratch folder under sso-hub/var/ that is deleted afterwards.
 * MySQL is not exercised here; see MigrationParityTest for the MySQL baseline check.
 */
final class MigratorTest extends TestCase
{
    private const REAL_MIGRATIONS = __DIR__ . '/../../migrations';

    /** Entry points that open the database. Each must use the shared helper, not its own relative or local default. */
    private const ENTRY_POINTS = [
        'bin/migrate.php',
        'bin/add-user.php',
        'bin/add-website.php',
        'bin/user-admin.php',
        'bin/website-admin.php',
        'public/index.php',
        'src/Http/App.php',
    ];

    private string $scratch;
    private ?PDO $pdo = null;

    protected function setUp(): void
    {
        $this->scratch = dirname(__DIR__, 2) . '/var/migrator-test-' . bin2hex(random_bytes(4));
        mkdir($this->scratch . '/migrations/sqlite', 0775, true);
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

    public function testAppliesBaselineToFreshDatabase(): void
    {
        $pdo = $this->open();

        $this->assertSame(['0001_baseline.sql', '0002_preloaded_keys.sql', '0003_ssh_keys.sql', '0004_backup_keys.sql', '0005_my_data.sql', '0006_mydata_purpose.sql', '0007_item_folders.sql', '0008_log_events.sql', '0009_log_dedupe.sql', '0010_log_sources.sql', '0011_invite_default_folders.sql', '0014_api_key_expiry.sql', '0015_plain_item_types.sql', '0016_software_keys.sql'], (new Migrator($pdo, self::REAL_MIGRATIONS))->migrate());

        $this->assertSame('users', $pdo->query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'users'")->fetchColumn());
        $row = $pdo->query("SELECT name, checksum FROM schema_migrations WHERE name = '0001_baseline.sql'")->fetch();
        $this->assertSame('0001_baseline.sql', $row['name']);
        $this->assertSame(
            hash_file('sha256', self::REAL_MIGRATIONS . '/sqlite/0001_baseline.sql'),
            $row['checksum'],
        );
    }

    public function testSecondRunAppliesNothing(): void
    {
        $pdo = $this->open();
        $migrator = new Migrator($pdo, self::REAL_MIGRATIONS);
        $migrator->migrate();

        $this->assertSame([], $migrator->migrate());
    }

    public function testChangedAppliedFileIsRefusedAndNamedNotQuoted(): void
    {
        $this->open();
        $this->writeMigration('0001_create_items.sql', 'CREATE TABLE items (id INTEGER PRIMARY KEY);');
        $migrator = new Migrator($this->pdo, $this->scratch . '/migrations');
        $migrator->migrate();

        $this->writeMigration('0001_create_items.sql', 'CREATE TABLE items (id INTEGER PRIMARY KEY, secretcolumn TEXT);');
        $this->writeMigration('0002_add_more.sql', 'CREATE TABLE more (id INTEGER);');

        try {
            $migrator->migrate();
            $this->fail('A changed applied migration must be refused');
        } catch (\RuntimeException $e) {
            $this->assertStringContainsString('0001_create_items.sql', $e->getMessage());
            $this->assertStringNotContainsString('secretcolumn', $e->getMessage());
            $this->assertStringNotContainsString('CREATE TABLE', $e->getMessage());
        }

        $this->assertFalse($this->tableExists('more'), 'nothing may run once a changed file is found');
    }

    public function testFailingFileIsRolledBackWithNoRecordAndNoPartialTable(): void
    {
        $this->open();
        $this->writeMigration('0001_ok.sql', 'CREATE TABLE ok_table (id INTEGER);');
        $this->writeMigration('0002_bad.sql', 'CREATE TABLE partial_table (id INTEGER); INSERT INTO no_such_table VALUES (1);');

        try {
            (new Migrator($this->pdo, $this->scratch . '/migrations'))->migrate();
            $this->fail('The failing migration must raise an error');
        } catch (PDOException) {
            // Expected: the second file fails.
        }

        $this->assertFalse($this->pdo->inTransaction());
        $this->assertFalse($this->tableExists('partial_table'), 'the failed file must leave no partial table');
        $this->assertTrue($this->tableExists('ok_table'));
        $this->assertSame(
            ['0001_ok.sql'],
            $this->pdo->query('SELECT name FROM schema_migrations ORDER BY name')->fetchAll(PDO::FETCH_COLUMN),
        );
    }

    public function testLegacyTableWithoutChecksumGainsTheColumnWithoutRerunning(): void
    {
        $this->open();
        $this->pdo->exec('CREATE TABLE schema_migrations (name VARCHAR(255) NOT NULL PRIMARY KEY, applied_at BIGINT NOT NULL)');
        $this->pdo->exec('CREATE TABLE items (id INTEGER PRIMARY KEY)');
        $this->pdo->exec("INSERT INTO schema_migrations (name, applied_at) VALUES ('0001_create_items.sql', 1)");
        $this->writeMigration('0001_create_items.sql', 'CREATE TABLE items (id INTEGER PRIMARY KEY);');
        $migrator = new Migrator($this->pdo, $this->scratch . '/migrations');

        $this->assertSame([], $migrator->migrate(), 'a recorded file must not run again');

        $row = $this->pdo->query('SELECT checksum FROM schema_migrations')->fetch();
        $this->assertSame(hash_file('sha256', $this->scratch . '/migrations/sqlite/0001_create_items.sql'), $row['checksum']);
        $this->assertSame([], $migrator->migrate());
    }

    public function testDryRunChangesNothing(): void
    {
        $this->open();
        $this->writeMigration('0001_create_items.sql', 'CREATE TABLE items (id INTEGER PRIMARY KEY);');
        $this->writeMigration('0002_add_more.sql', 'CREATE TABLE more (id INTEGER);');

        $states = (new Migrator($this->pdo, $this->scratch . '/migrations'))->status();

        $this->assertSame(['pending', 'pending'], array_column($states, 'state'));
        $this->assertSame(0, (int) $this->pdo->query("SELECT COUNT(*) FROM sqlite_master")->fetchColumn());
    }

    public function testStatusReportsAppliedPendingAndChanged(): void
    {
        $this->open();
        $this->writeMigration('0001_create_items.sql', 'CREATE TABLE items (id INTEGER PRIMARY KEY);');
        $migrator = new Migrator($this->pdo, $this->scratch . '/migrations');
        $migrator->migrate();

        $this->writeMigration('0001_create_items.sql', 'CREATE TABLE items (id INTEGER PRIMARY KEY, extra TEXT);');
        $this->writeMigration('0002_add_more.sql', 'CREATE TABLE more (id INTEGER);');

        $states = $migrator->status();

        $this->assertSame(
            [['0001_create_items.sql', 'changed'], ['0002_add_more.sql', 'pending']],
            array_map(fn (array $m) => [$m['name'], $m['state']], $states),
        );
    }

    public function testCliAndWebResolveTheSameDefaultSqlitePath(): void
    {
        $savedEnv = getenv('SQLITE_PATH');
        $savedServer = $_SERVER['SQLITE_PATH'] ?? null;
        $cwd = getcwd();
        putenv('SQLITE_PATH');
        unset($_SERVER['SQLITE_PATH']);

        try {
            $expected = dirname(__DIR__, 2) . '/var/dev.sqlite';
            $this->assertSame($expected, Config::defaultSqlitePath());
            $this->assertSame($expected, Config::sqlitePath());

            // The default must not depend on the working directory.
            chdir(dirname(__DIR__, 2) . '/var');
            $this->assertSame($expected, Config::sqlitePath());
            chdir($cwd);

            foreach (self::ENTRY_POINTS as $file) {
                $source = (string) file_get_contents(dirname(__DIR__, 2) . '/' . $file);
                $this->assertStringContainsString('Config::sqlitePath()', $source, $file . ' must use the shared default');
                $this->assertStringNotContainsString("'var/dev.sqlite'", $source, $file . ' must not hold a relative default');
            }
        } finally {
            chdir($cwd);
            $savedEnv === false ? putenv('SQLITE_PATH') : putenv('SQLITE_PATH=' . $savedEnv);
            if ($savedServer === null) {
                unset($_SERVER['SQLITE_PATH']);
            } else {
                $_SERVER['SQLITE_PATH'] = $savedServer;
            }
        }
    }

    private function open(): PDO
    {
        $this->pdo = Database::sqlite($this->scratch . '/test.sqlite');

        return $this->pdo;
    }

    private function writeMigration(string $name, string $sql): void
    {
        file_put_contents($this->scratch . '/migrations/sqlite/' . $name, $sql);
    }

    private function tableExists(string $table): bool
    {
        $stmt = $this->pdo->prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?");
        $stmt->execute([$table]);

        return $stmt->fetchColumn() !== false;
    }
}
