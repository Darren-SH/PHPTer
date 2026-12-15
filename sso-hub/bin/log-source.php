<?php

declare(strict_types=1);

/**
 * Usage:
 *   php bin/log-source.php add <name>      create a log-source credential for an app (shown once)
 *   php bin/log-source.php disable <name>  turn a source off at once
 */

require __DIR__ . '/../vendor/autoload.php';

use PHPTer\SsoHub\Auth\LogSources;
use PHPTer\SsoHub\Config;
use PHPTer\SsoHub\Db\Database;
use PHPTer\SsoHub\Support\SystemClock;

$command = $argv[1] ?? '';
$name = $argv[2] ?? '';
if ($name === '' || !in_array($command, ['add', 'disable'], true)) {
    fwrite(STDERR, "usage: php bin/log-source.php add|disable <name>\n");
    exit(2);
}

$mysqlDsn = Config::setting('MYSQL_DSN');
$pdo = $mysqlDsn !== ''
    ? Database::mysql($mysqlDsn, Config::setting('MYSQL_USER'), Config::setting('MYSQL_PASSWORD'))
    : Database::sqlite(Config::sqlitePath());
$sources = new LogSources($pdo, new SystemClock());

if ($command === 'disable') {
    echo $sources->disable($name) ? "Disabled {$name}.\n" : "No source named {$name}.\n";
    exit(0);
}

try {
    $credential = $sources->create($name);
} catch (\InvalidArgumentException $e) {
    fwrite(STDERR, $e->getMessage() . "\n");
    exit(2);
}
echo "Log source registered. Store this now; it is not shown again.\n";
echo "LOG_HUB_CREDENTIAL={$credential}\n";
