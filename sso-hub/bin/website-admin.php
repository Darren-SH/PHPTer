<?php

declare(strict_types=1);

// Operator commands for registered websites. Uses the same database as the hub (HUB_ENV_FILE, or SQLITE_PATH / MYSQL_DSN).
//   php bin/website-admin.php list
//   php bin/website-admin.php disable   --id=SITE_ID
//   php bin/website-admin.php enable    --id=SITE_ID
//   php bin/website-admin.php allow-users  --id=SITE_ID    (may create users)
//   php bin/website-admin.php deny-users   --id=SITE_ID

require dirname(__DIR__) . '/vendor/autoload.php';

use PHPTer\SsoHub\Admin\WebsiteAdmin;
use PHPTer\SsoHub\Config;
use PHPTer\SsoHub\Db\Database;
use PHPTer\SsoHub\Support\SystemClock;

Config::loadSettings();
$command = $argv[1] ?? '';
// getopt() stops at the command word, so read --id by hand from the arguments after it.
$id = null;
foreach (array_slice($argv, 2) as $arg) {
    if (str_starts_with($arg, '--id=')) {
        $id = substr($arg, 5);
    }
}

$mysqlDsn = Config::setting('MYSQL_DSN');
$pdo = $mysqlDsn !== ''
    ? Database::mysql($mysqlDsn, Config::setting('MYSQL_USER'), Config::setting('MYSQL_PASSWORD'))
    : Database::sqlite(Config::sqlitePath());
$admin = new WebsiteAdmin($pdo, new SystemClock());

try {
    switch ($command) {
        case 'list':
            printf("%-24s %-28s %-17s %s\n", 'ID', 'NAME', 'CREATE USERS', 'STATUS');
            foreach ($admin->list() as $site) {
                printf("%-24s %-28s %-17s %s\n", $site['id'], $site['name'], $site['canCreateUsers'] ? 'yes' : 'no', $site['disabled'] ? 'disabled' : 'active');
            }
            break;
        case 'disable':
        case 'enable':
        case 'allow-users':
        case 'deny-users':
            if (!is_string($id) || $id === '') {
                fwrite(STDERR, "--id is required\n");
                exit(2);
            }
            match ($command) {
                'disable' => $admin->disable($id),
                'enable' => $admin->enable($id),
                'allow-users' => $admin->setCanCreateUsers($id, true),
                'deny-users' => $admin->setCanCreateUsers($id, false),
            };
            echo "{$command}: {$id}\n";
            break;
        default:
            fwrite(STDERR, "Usage: php bin/website-admin.php list | disable | enable | allow-users | deny-users [--id=SITE_ID]\n");
            exit(2);
    }
} catch (InvalidArgumentException $e) {
    fwrite(STDERR, $e->getMessage() . "\n");
    exit(1);
}
