<?php

declare(strict_types=1);

// Settings for the sample website. In a real site these come from the site's own configuration.
require dirname(__DIR__) . '/client-php/src/HubException.php';
require dirname(__DIR__) . '/client-php/src/HubClient.php';

use PHPTer\SsoClient\HubClient;

$hubUrl = getenv('HUB_URL') ?: 'http://127.0.0.1:8080';
$siteId = getenv('SITE_ID') ?: '';
$siteSecret = getenv('SITE_SECRET') ?: '';
if ($siteId === '' || $siteSecret === '') {
    http_response_code(500);
    exit('Set SITE_ID and SITE_SECRET (see bin/add-website.php).');
}

$siteUrl = rtrim(getenv('SITE_URL') ?: 'http://127.0.0.1:8081', '/');

function hub(): HubClient
{
    global $hubUrl, $siteId, $siteSecret;

    return new HubClient($hubUrl, $siteId, $siteSecret);
}
