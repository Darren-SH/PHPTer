<?php

declare(strict_types=1);

// Usage:
//   php bin/migrate.php                apply pending migrations
//   php bin/migrate.php --dry-run      list what would be applied; change nothing
//   php bin/migrate.php status         list each migration as applied, pending or changed; change nothing
// Reads HUB_ENV_FILE (the deployment's env file), or SQLITE_PATH / MYSQL_DSN, MYSQL_USER, MYSQL_PASSWORD from the environment.
// Exit status: 0 on success, 1 when a migration is refused or fails, 2 on a usage error.

require dirname(__DIR__) . '/vendor/autoload.php';

use PHPTer\SsoHub\Config;
use PHPTer\SsoHub\Db\Database;
use PHPTer\SsoHub\Db\Migrator;

$args = array_slice($argv, 1);
$flags = array_filter($args, fn (string $a) => str_starts_with($a, '--'));
$words = array_values(array_diff($args, $flags));
$dryRun = in_array('--dry-run', $flags, true);
$command = $words[0] ?? 'up';
$unknownFlags = array_diff($flags, ['--dry-run']);
if ($unknownFlags !== [] || count($words) > 1 || !in_array($command, ['up', 'status'], true)) {
    fwrite(STDERR, "Usage: php bin/migrate.php [--dry-run] | status\n");
    exit(2);
}

Config::loadSettings();
$mysqlDsn = Config::setting('MYSQL_DSN');
$pdo = $mysqlDsn !== ''
    ? Database::mysql($mysqlDsn, Config::setting('MYSQL_USER'), Config::setting('MYSQL_PASSWORD'))
    : Database::sqlite(Config::sqlitePath());
$target = $mysqlDsn !== '' ? 'MySQL (from MYSQL_DSN)' : 'SQLite ' . Config::sqlitePath();

$migrator = new Migrator($pdo, dirname(__DIR__) . '/migrations');

try {
    if ($command === 'status' || $dryRun) {
        $states = $migrator->status();
        echo "Database: {$target}\n";
        foreach ($states as $m) {
            printf("%-8s %s%s\n", $m['state'], $m['name'], $m['note'] !== '' ? "  ({$m['note']})" : '');
        }
        if ($command === 'status') {
            exit(0);
        }
        if ($migrator->legacyAdoptionPending()) {
            echo "Dry run, would adopt (recorded as applied, not run): 0001_baseline.sql from the legacy chain.\n";
        }
        $pending = array_column(array_filter($states, fn (array $m) => $m['state'] === 'pending'), 'name');
        $changed = array_column(array_filter($states, fn (array $m) => $m['state'] === 'changed'), 'name');
        echo $pending === [] ? "Dry run: nothing to apply.\n" : 'Dry run, would apply: ' . implode(', ', $pending) . "\n";
        if ($changed !== []) {
            fwrite(STDERR, 'Dry run: a real run would refuse, changed since applied: ' . implode(', ', $changed) . "\n");
            exit(1);
        }
        exit(0);
    }

    $applied = $migrator->migrate();
    $adopted = $migrator->adoptedByLastRun();
    if ($adopted !== []) {
        echo 'Adopted (recorded as applied, not run): ' . implode(', ', $adopted) . "\n";
    }
    echo $applied === [] ? "No new migrations.\n" : 'Applied: ' . implode(', ', $applied) . "\n";
} catch (Throwable $e) {
    fwrite(STDERR, 'migrate: ' . $e->getMessage() . "\n");
    exit(1);
}
