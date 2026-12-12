<?php

declare(strict_types=1);

// Operator command: makes a hub account an administrator (or removes that). The first admin is set here.
//   HUB_ENV_FILE=/path/to/hub.env php bin/user-admin.php --username=NAME [--revoke]

require dirname(__DIR__) . '/vendor/autoload.php';

use PHPTer\SsoHub\Admin\WebsiteAdmin;
use PHPTer\SsoHub\Config;
use PHPTer\SsoHub\Db\Database;
use PHPTer\SsoHub\Support\SystemClock;

Config::loadSettings();
$username = null;
$revoke = false;
foreach (array_slice($argv, 1) as $arg) {
    if (str_starts_with($arg, '--username=')) {
        $username = substr($arg, 11);
    } elseif ($arg === '--revoke') {
        $revoke = true;
    }
}
if (!is_string($username) || $username === '') {
    fwrite(STDERR, "Usage: php bin/user-admin.php --username=NAME [--revoke]\n");
    exit(2);
}

$mysqlDsn = Config::setting('MYSQL_DSN');
$pdo = $mysqlDsn !== ''
    ? Database::mysql($mysqlDsn, Config::setting('MYSQL_USER'), Config::setting('MYSQL_PASSWORD'))
    : Database::sqlite(Config::sqlitePath());

$stmt = $pdo->prepare('SELECT id FROM users WHERE username_norm = ? AND deleted_at IS NULL');
$stmt->execute([mb_strtolower(trim($username))]);
$id = $stmt->fetchColumn();
if ($id === false) {
    fwrite(STDERR, "No account named {$username}\n");
    exit(1);
}

try {
    (new WebsiteAdmin($pdo, new SystemClock()))->setAdmin((string) $id, !$revoke);
} catch (InvalidArgumentException $e) {
    fwrite(STDERR, $e->getMessage() . "\n");
    exit(1);
}
echo ($revoke ? 'Admin removed: ' : 'Admin granted: ') . $username . "\n";
