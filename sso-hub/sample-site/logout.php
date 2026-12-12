<?php

declare(strict_types=1);

require __DIR__ . '/config.php';

session_start();
$_SESSION = [];
session_destroy();
// End the hub session too, so signing in again asks for the tag. The hub sends the browser back to $siteUrl.
header('Location: ' . hub()->signOutUrl($siteUrl . '/index.php'));
