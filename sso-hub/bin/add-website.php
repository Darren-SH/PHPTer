<?php

declare(strict_types=1);

// Registers a website and prints its credentials once. Only the secret's hash is stored.
// Usage: php bin/add-website.php --name="Name" --return-url=https://site/callback [--return-url=...] [--can-create-users]
// Uses the same database as the hub: HUB_ENV_FILE, or SQLITE_PATH (absolute path) or MYSQL_DSN, MYSQL_USER, MYSQL_PASSWORD.

require dirname(__DIR__) . '/vendor/autoload.php';

use PHPTer\SsoHub\Config;
use PHPTer\SsoHub\Db\Database;
use PHPTer\SsoHub\Support\Tokens;

$options = getopt('', ['name:', 'return-url:', 'can-create-users']);
$name = $options['name'] ?? null;
$returnUrls = array_values(array_map('strval', (array) ($options['return-url'] ?? [])));
if (!is_string($name) || $name === '' || $returnUrls === []) {
    fwrite(STDERR, "Usage: php bin/add-website.php --name=NAME --return-url=URL [--return-url=URL] [--can-create-users]\n");
    exit(2);
}
foreach ($returnUrls as $url) {
    if (!preg_match('#\Ahttps?://[^/?\#]+(/[^?\#]*)?\z#', $url)) {
        fwrite(STDERR, "Return URL must be an absolute http(s) URL: {$url}\n");
        exit(2);
    }
}

Config::loadSettings();
$mysqlDsn = Config::setting('MYSQL_DSN');
$pdo = $mysqlDsn !== ''
    ? Database::mysql($mysqlDsn, Config::setting('MYSQL_USER'), Config::setting('MYSQL_PASSWORD'))
    : Database::sqlite(Config::sqlitePath());

$id = Tokens::random(16);
$secret = Tokens::random(32);
$pdo->prepare(
    'INSERT INTO websites (id, name, secret_hash, return_urls, can_create_users, created_at) VALUES (?, ?, ?, ?, ?, ?)'
)->execute([
    $id,
    $name,
    Tokens::hash($secret),
    json_encode($returnUrls, JSON_UNESCAPED_SLASHES),
    isset($options['can-create-users']) ? 1 : 0,
    (int) round(microtime(true) * 1000),
]);

echo "Website registered. Store these now; the secret is not shown again.\n";
echo "SITE_ID={$id}\n";
echo "SITE_SECRET={$secret}\n";
