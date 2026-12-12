<?php

declare(strict_types=1);

// Operator command: writes a new hub env file with freshly generated secrets (mode 0600). Secret values are never
// printed. Only the path and the variable names are shown.
//   php bin/install.php /path/to/hub.env [--force]
// Without --force an existing file is refused. With --force the old file is copied to <path>.bak-YYYYMMDD-HHMMSS first.
// Rotating TAG_PEPPERS changes every tag hash, so tags must be registered again. See docs/INSTALL.md.

require dirname(__DIR__) . '/vendor/autoload.php';

use PHPTer\SsoHub\Install\SecretGenerator;

$usage = "Usage: php bin/install.php /path/to/hub.env [--force]\n";

$force = false;
$path = null;
foreach (array_slice($argv, 1) as $arg) {
    if ($arg === '--force') {
        $force = true;
    } elseif (str_starts_with($arg, '--') || $path !== null) {
        fwrite(STDERR, $usage);
        exit(2);
    } else {
        $path = $arg;
    }
}
if ($path === null || $path === '') {
    fwrite(STDERR, $usage);
    exit(2);
}

try {
    $result = SecretGenerator::writeEnvFile($path, $force);
} catch (Throwable $e) {
    fwrite(STDERR, 'Install failed: ' . $e->getMessage() . "\n");
    exit(1);
}

echo "Wrote {$result['path']} (mode 0600).\n";
if ($result['backup'] !== null) {
    echo "Previous file backed up to {$result['backup']}.\n";
}
echo 'Generated: ' . implode(', ', $result['variables']) . "\n";
echo "Next: set HUB_ORIGIN in that file, then point HUB_ENV_FILE at it. Tag hashes depend on TAG_PEPPERS, so existing tags need re-registering after a --force rotation.\n";
exit(0);
