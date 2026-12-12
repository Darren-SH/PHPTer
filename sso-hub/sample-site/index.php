<?php

declare(strict_types=1);

require __DIR__ . '/config.php';

session_start();

if (!isset($_SESSION['user'])) {
    // Not signed in here: start a sign-in with the hub and remember the state for the return.
    $state = rtrim(strtr(base64_encode(random_bytes(24)), '+/', '-_'), '=');
    $_SESSION['state'] = $state;
    $created = hub()->createLoginRequest($siteUrl . '/callback.php', $state);
    header('Location: ' . $created['loginUrl']);
    exit;
}

$name = htmlspecialchars($_SESSION['user']['username'], ENT_QUOTES);
echo "<!doctype html><meta charset=\"utf-8\"><title>Sample site</title>";
echo "<h1>Welcome, {$name}</h1><p>Signed in through the hub.</p>";
echo '<p><a href="logout.php">Sign out of this site</a></p>';
