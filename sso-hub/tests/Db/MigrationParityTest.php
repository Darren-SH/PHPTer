<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Tests\Db;

use PHPTer\SsoHub\Db\Database;
use PHPUnit\Framework\TestCase;
use PDO;

/**
 * Checks the two migration folders against each other and checks the baseline schema.
 * The MySQL apply step runs only when MYSQL_DSN is set; it creates and drops a scratch database.
 */
final class MigrationParityTest extends TestCase
{
    /** Tables the baseline must create (the final schema of the unreleased 0001 to 0013 chain). */
    private const TABLES = [
        'hub_sessions',
        'login_requests',
        'preloaded_keys',
        'ssh_keys',
        'my_data_items',
        'proxy_taps',
        'rate_limits',
        'registration_invites',
        'sign_in_expectations',
        'site_opens',
        'user_websites',
        'users',
        'vault_entries',
        'vault_meta',
        'websites',
    ];

    /** Key columns per table: name => [column => notnull (0 or 1)]. */
    private const KEY_COLUMNS = [
        'users' => ['id' => 1, 'username_norm' => 1, 'website_id' => 1, 'tag_secret_hash' => 1, 'is_admin' => 1],
        'websites' => ['id' => 1, 'secret_hash' => 1, 'can_create_users' => 1, 'start_url' => 0, 'home_url' => 0],
        'login_requests' => ['id' => 1, 'website_id' => 0, 'return_url' => 0, 'state' => 0, 'status' => 1, 'check_code' => 0],
        'user_websites' => ['user_id' => 1, 'website_id' => 1, 'created_at' => 1],
        'sign_in_expectations' => ['id_hash' => 0, 'request_id' => 1, 'expires_at' => 1],
        'site_opens' => ['id' => 0, 'user_id' => 1, 'website_id' => 1, 'expires_at' => 1, 'used_at' => 0],
        'registration_invites' => ['token_hash' => 1, 'username_norm' => 1, 'user_id' => 0],
        'hub_sessions' => ['id_hash' => 1, 'user_id' => 1, 'expires_at' => 1],
        'proxy_taps' => ['purpose' => 1, 'blob' => 0, 'used_at' => 0],
        'rate_limits' => ['bucket_key' => 1, 'window_start' => 1, 'count' => 1],
        'vault_meta' => ['user_id' => 1, 'check_iv' => 1, 'check_ct' => 1],
        'vault_entries' => ['id' => 1, 'user_id' => 1, 'iv' => 1, 'ct' => 1, 'parent_id' => 0],
    ];

    private const SQLITE_BASELINE = __DIR__ . '/../../migrations/sqlite/0001_baseline.sql';
    private const MYSQL_BASELINE = __DIR__ . '/../../migrations/mysql/0001_baseline.sql';
    private const SQLITE_PRELOADED = __DIR__ . '/../../migrations/sqlite/0002_preloaded_keys.sql';
    private const MYSQL_PRELOADED = __DIR__ . '/../../migrations/mysql/0002_preloaded_keys.sql';
    private const SQLITE_SSH = __DIR__ . '/../../migrations/sqlite/0003_ssh_keys.sql';
    private const SQLITE_BACKUP = __DIR__ . '/../../migrations/sqlite/0004_backup_keys.sql';
    private const MYSQL_BACKUP = __DIR__ . '/../../migrations/mysql/0004_backup_keys.sql';
    private const MYSQL_SSH = __DIR__ . '/../../migrations/mysql/0003_ssh_keys.sql';
    private const SQLITE_MYDATA = __DIR__ . '/../../migrations/sqlite/0005_my_data.sql';
    private const MYSQL_MYDATA = __DIR__ . '/../../migrations/mysql/0005_my_data.sql';
    private const SQLITE_PURPOSE = __DIR__ . '/../../migrations/sqlite/0006_mydata_purpose.sql';
    private const MYSQL_PURPOSE = __DIR__ . '/../../migrations/mysql/0006_mydata_purpose.sql';
    private const SQLITE_ITEMS = __DIR__ . '/../../migrations/sqlite/0007_item_folders.sql';
    private const MYSQL_ITEMS = __DIR__ . '/../../migrations/mysql/0007_item_folders.sql';

    public function testBothFoldersHaveTheSameFileNames(): void
    {
        $sqlite = $this->fileNames('sqlite');
        $mysql = $this->fileNames('mysql');

        $this->assertSame(['0001_baseline.sql', '0002_preloaded_keys.sql', '0003_ssh_keys.sql', '0004_backup_keys.sql', '0005_my_data.sql', '0006_mydata_purpose.sql', '0007_item_folders.sql', '0008_log_events.sql', '0009_log_dedupe.sql', '0010_log_sources.sql', '0011_invite_default_folders.sql', '0014_api_key_expiry.sql', '0015_plain_item_types.sql'], $sqlite);
        $this->assertSame($sqlite, $mysql);
    }

    public function testNoBaselineUsesInsertIgnore(): void
    {
        foreach ([self::SQLITE_BASELINE, self::MYSQL_BASELINE] as $file) {
            $sql = (string) file_get_contents($file);
            $this->assertDoesNotMatchRegularExpression('/INSERT\s+(OR\s+)?IGNORE/i', $sql, basename(dirname($file)) . ' baseline');
        }
    }

    public function testSqliteBaselineCreatesExpectedSchema(): void
    {
        $pdo = Database::sqlite(':memory:');
        $pdo->exec((string) file_get_contents(self::SQLITE_BASELINE));
        $pdo->exec((string) file_get_contents(self::SQLITE_PRELOADED));
        $pdo->exec((string) file_get_contents(self::SQLITE_SSH));
        $pdo->exec((string) file_get_contents(self::SQLITE_BACKUP));
        $pdo->exec((string) file_get_contents(self::SQLITE_MYDATA));
        $pdo->exec((string) file_get_contents(self::SQLITE_PURPOSE));
        $pdo->exec((string) file_get_contents(self::SQLITE_ITEMS));

        $tables = $pdo->query(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
        )->fetchAll(PDO::FETCH_COLUMN);
        $expected = self::TABLES;
        sort($expected);
        $this->assertSame($expected, $tables);

        foreach (self::KEY_COLUMNS as $table => $columns) {
            $info = [];
            foreach ($pdo->query("PRAGMA table_info('{$table}')") as $row) {
                $info[$row['name']] = (int) $row['notnull'];
            }
            foreach ($columns as $column => $notnull) {
                $this->assertArrayHasKey($column, $info, "sqlite {$table}.{$column} is missing");
                $this->assertSame($notnull, $info[$column], "sqlite {$table}.{$column} NOT NULL flag");
            }
        }

        // Shared-account links are keyed by both ids, so a second link for the same pair is rejected.
        $pdo->exec("INSERT INTO websites (id, name, secret_hash, return_urls, created_at) VALUES ('s', 'S', 'h', '[]', 1)");
        $pdo->exec("INSERT INTO users (id, username, username_norm, website_id, tag_format_version, tag_model, tag_pepper_kid, tag_secret_hash, created_at)
                    VALUES ('u', 'u', 'u', 's', 1, 'NTAG213', 'a7', 'x', 1)");
        $pdo->exec("INSERT INTO user_websites (user_id, website_id, created_at) VALUES ('u', 's', 1)");
        $this->expectException(\PDOException::class);
        $pdo->exec("INSERT INTO user_websites (user_id, website_id, created_at) VALUES ('u', 's', 2)");
    }

    public function testMysqlBaselineAppliesWhenConfigured(): void
    {
        $dsn = getenv('MYSQL_DSN');
        if ($dsn === false || $dsn === '') {
            $this->markTestSkipped('MySQL apply skipped: MYSQL_DSN is not set.');
        }

        $admin = Database::mysql((string) $dsn, (string) (getenv('MYSQL_USER') ?: ''), (string) (getenv('MYSQL_PASSWORD') ?: ''));
        $schema = 'phpter_parity_' . bin2hex(random_bytes(4));
        $admin->exec("CREATE DATABASE `{$schema}` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin");
        try {
            $admin->exec("USE `{$schema}`");
            $admin->exec((string) file_get_contents(self::MYSQL_BASELINE));
            $admin->exec((string) file_get_contents(self::MYSQL_PRELOADED));
            $admin->exec((string) file_get_contents(self::MYSQL_SSH));
            $admin->exec((string) file_get_contents(self::MYSQL_BACKUP));
            $admin->exec((string) file_get_contents(self::MYSQL_MYDATA));
            $admin->exec((string) file_get_contents(self::MYSQL_PURPOSE));
            $admin->exec((string) file_get_contents(self::MYSQL_ITEMS));

            $tables = $admin->query(
                "SELECT table_name FROM information_schema.tables WHERE table_schema = " . $admin->quote($schema)
            )->fetchAll(PDO::FETCH_COLUMN);
            $expected = self::TABLES;
            sort($expected);
            $actual = $tables;
            sort($actual);
            $this->assertSame($expected, $actual);
        } finally {
            $admin->exec("DROP DATABASE IF EXISTS `{$schema}`");
        }
    }

    /** @return list<string> */
    private function fileNames(string $dialect): array
    {
        $files = glob(__DIR__ . "/../../migrations/{$dialect}/*.sql") ?: [];
        $names = array_map('basename', $files);
        sort($names, SORT_STRING);

        return $names;
    }
}
