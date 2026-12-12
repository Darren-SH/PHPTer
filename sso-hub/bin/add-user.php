<?php

declare(strict_types=1);

// Operator command: creates a registration link for a new hub account. Save the link to a blank NFC tag, then tap
// that tag on an Android phone to finish. Accounts made here belong to the built-in hub website, which
// has no sign-in secret and cannot sign anyone in on its own.
//   HUB_ENV_FILE=/path/to/hub.env php bin/add-user.php --username=NAME

require dirname(__DIR__) . '/vendor/autoload.php';

use PHPTer\SsoHub\Admin\WebsiteAdmin;
use PHPTer\SsoHub\Auth\RateLimiter;
use PHPTer\SsoHub\Auth\TagVerifier;
use PHPTer\SsoHub\Config;
use PHPTer\SsoHub\Db\Database;
use PHPTer\SsoHub\Flow\RegistrationFlow;
use PHPTer\SsoHub\Support\AppError;
use PHPTer\SsoHub\Support\SystemClock;

Config::loadSettings();
$username = null;
foreach (array_slice($argv, 1) as $arg) {
    if (str_starts_with($arg, '--username=')) {
        $username = substr($arg, 11);
    }
}
if (!is_string($username) || $username === '') {
    fwrite(STDERR, "Usage: php bin/add-user.php --username=NAME\n");
    exit(2);
}

$config = Config::fromEnv();
$mysqlDsn = Config::setting('MYSQL_DSN');
$pdo = $mysqlDsn !== ''
    ? Database::mysql($mysqlDsn, Config::setting('MYSQL_USER'), Config::setting('MYSQL_PASSWORD'))
    : Database::sqlite(Config::sqlitePath());
$clock = new SystemClock();

$siteId = (new WebsiteAdmin($pdo, $clock))->hubSiteId();

$flow = new RegistrationFlow($pdo, $clock, $config->hubOrigin, new TagVerifier($pdo, $config->peppers), $config->peppers, new RateLimiter($pdo, $clock));
try {
    $invite = $flow->createInvite((string) $siteId, $username);
} catch (AppError $e) {
    fwrite(STDERR, $e->getMessage() . "\n");
    exit(1);
}

echo "Registration link for {$username} (valid until {$invite['expiresAt']}):\n";
echo $invite['registrationUrl'] . "\n";
echo "Save it to a blank NFC tag, then tap that tag on an Android phone to finish.\n";
