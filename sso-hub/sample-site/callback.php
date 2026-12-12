<?php

declare(strict_types=1);

require __DIR__ . '/config.php';

use PHPTer\SsoClient\HubClient;
use PHPTer\SsoClient\HubException;

session_start();

try {
    $code = HubClient::handleReturn($_GET, (string) ($_SESSION['state'] ?? ''));
    unset($_SESSION['state']);
    $_SESSION['user'] = hub()->exchangeCode($code);
    session_regenerate_id(true);
    header('Location: index.php');
} catch (HubException $e) {
    http_response_code(400);
    echo 'Sign-in failed: ' . htmlspecialchars($e->getMessage(), ENT_QUOTES);
}
