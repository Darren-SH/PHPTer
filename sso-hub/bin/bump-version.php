<?php

declare(strict_types=1);

/**
 * Raises the smallest number of the version in web/src/version.json by one. Run it once per PR. Bigger numbers are
 * changed by hand, on instruction, and the smaller ones then go back to zero.
 */

$file = dirname(__DIR__) . '/web/src/version.json';
$data = json_decode((string) file_get_contents($file), true);
$version = is_array($data) && isset($data['version']) ? (string) $data['version'] : '';
if (preg_match('/\A\d+\.\d+\.\d+\.\d+\z/', $version) !== 1) {
    fwrite(STDERR, "The version in $file is not a four-part number: '$version'.\n");
    exit(1);
}
$parts = array_map('intval', explode('.', $version));
$parts[3]++;
$next = implode('.', $parts);
file_put_contents($file, json_encode(['version' => $next], JSON_PRETTY_PRINT) . "\n");
echo "$version -> $next\n";
