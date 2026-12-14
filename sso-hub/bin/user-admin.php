<?php

declare(strict_types=1);

// Operator command: makes a hub account an administrator (or removes that). The first admin is set here.
//   HUB_ENV_FILE=/path/to/hub.env php bin/user-admin.php --username=NAME [--revoke]
//   HUB_ENV_FILE=/path/to/hub.env php bin/user-admin.php --username=NAME --backup-key [--no-backup-key]
//   A backup key's tag may authorise another admin's backup by phone tap (see ProxyTapFlow).

require dirname(__DIR__) . '/vendor/autoload.php';

use PHPTer\SsoHub\Admin\WebsiteAdmin;
use PHPTer\SsoHub\Config;
use PHPTer\SsoHub\Db\Database;
use PHPTer\SsoHub\Support\SystemClock;

Config::loadSettings();
$username = null;
$revoke = false;
$backupKey = null;
foreach (array_slice($argv, 1) as $arg) {
    if (str_starts_with($arg, '--username=')) {
        $username = substr($arg, 11);
    } elseif ($arg === '--revoke') {
        $revoke = true;
    } elseif ($arg === '--backup-key') {
        $backupKey = true;
    } elseif ($arg === '--no-backup-key') {
        $backupKey = false;
    }
}
if (!is_string($username) || $username === '') {
    fwrite(STDERR, "Usage: php bin/user-admin.php --username=NAME [--revoke | --backup-key | --no-backup-key]\n");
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

if ($backupKey !== null) {
    $pdo->prepare('UPDATE users SET backup_key = ? WHERE id = ?')->execute([$backupKey ? 1 : 0, (string) $id]);
    echo ($backupKey ? 'Backup key set: ' : 'Backup key removed: ') . $username . "\n";
    exit(0);
}

try {
    (new WebsiteAdmin($pdo, new SystemClock()))->setAdmin((string) $id, !$revoke);
} catch (InvalidArgumentException $e) {
    fwrite(STDERR, $e->getMessage() . "\n");
    exit(1);
}
echo ($revoke ? 'Admin removed: ' : 'Admin granted: ') . $username . "\n";
