<?php

declare(strict_types=1);

require dirname(__DIR__) . '/vendor/autoload.php';

use PHPTer\SsoHub\Config;
use PHPTer\SsoHub\Db\Database;
use PHPTer\SsoHub\Http\App;
use PHPTer\SsoHub\Support\SystemClock;

$config = Config::fromEnv();
// Database settings also come from HUB_ENV_FILE, so the web server and the CLI tools use the same database.
$mysqlDsn = Config::setting('MYSQL_DSN');
$pdo = $mysqlDsn !== ''
    ? Database::mysql($mysqlDsn, Config::setting('MYSQL_USER'), Config::setting('MYSQL_PASSWORD'))
    : Database::sqlite(Config::sqlitePath());

App::build($config, $pdo, new SystemClock())->run();
