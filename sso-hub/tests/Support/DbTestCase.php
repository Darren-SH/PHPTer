<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Tests\Support;

use PHPTer\SsoHub\Auth\TagUrl;
use PHPTer\SsoHub\Auth\TagVerifier;
use PHPTer\SsoHub\Db\Database;
use PHPTer\SsoHub\Db\Migrator;
use PHPTer\SsoHub\Support\Tokens;
use PHPTer\SsoHub\Support\FixedClock;
use PDO;
use PHPUnit\Framework\TestCase;

/**
 * In-memory SQLite database with all migrations applied, a fixed clock and one website and user helper.
 */
abstract class DbTestCase extends TestCase
{
    public const NOW = 1_700_000_000_000;
    public const HUB = 'https://sso.example.com';
    public const RETURN_URL = 'https://site.example.net/return';
    public const PEPPER_KID = 'a7';

    protected PDO $pdo;
    protected FixedClock $clock;
    protected string $pepper;
    protected string $secret;

    protected function setUp(): void
    {
        $this->pdo = Database::sqlite(':memory:');
        (new Migrator($this->pdo, dirname(__DIR__, 2) . '/migrations'))->migrate();
        $this->clock = new FixedClock(self::NOW);
        $this->pepper = str_repeat("\x11", 32);
        $this->secret = implode('', array_map('chr', range(0, 44)));
    }

    /** @return array<string, string> */
    protected function peppers(): array
    {
        return [self::PEPPER_KID => $this->pepper];
    }

    protected function tagUrl(): TagUrl
    {
        return new TagUrl(self::HUB);
    }

    protected function verifier(): TagVerifier
    {
        return new TagVerifier($this->pdo, $this->peppers());
    }

    protected function addWebsite(
        string $id = 'site1',
        string $name = 'Site One',
        array $returnUrls = [self::RETURN_URL],
        ?int $deletedAt = null,
    ): void {
        $this->pdo->prepare(
            'INSERT INTO websites (id, name, secret_hash, return_urls, can_create_users, created_at, deleted_at)
             VALUES (?, ?, ?, ?, 0, ?, ?)'
        )->execute([$id, $name, str_repeat('0', 64), json_encode($returnUrls), self::NOW, $deletedAt]);
    }

    /** A website with a known secret, for SiteAuth and SiteFlow tests. Returns [id, secret]. */
    protected function addSite(string $id = 'siteA', array $returnUrls = [self::RETURN_URL], ?int $deletedAt = null): array
    {
        $secret = str_repeat('s', 43);
        $this->pdo->prepare(
            'INSERT INTO websites (id, name, secret_hash, return_urls, can_create_users, created_at, deleted_at)
             VALUES (?, ?, ?, ?, 0, ?, ?)'
        )->execute([$id, 'Site ' . $id, Tokens::hash($secret), json_encode($returnUrls), self::NOW, $deletedAt]);

        return [$id, $secret];
    }

    protected function addUser(string $id = 'u1', string $username = 'darren', ?int $deletedAt = null): void
    {
        $this->pdo->prepare(
            'INSERT INTO users (id, username, username_norm, website_id, tag_format_version, tag_model,
                tag_pepper_kid, tag_secret_hash, created_at, deleted_at)
             VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?)'
        )->execute([
            $id, $username, strtolower($username), 'site1', 'NTAG213', self::PEPPER_KID,
            TagVerifier::digest($this->pepper, $this->secret), self::NOW, $deletedAt,
        ]);
    }

    protected function addLoginRequest(
        string $id = 'req1',
        string $status = 'pending',
        ?int $expiresAt = null,
        string $returnUrl = self::RETURN_URL,
        string $state = 'state-abc',
    ): void {
        $this->pdo->prepare(
            'INSERT INTO login_requests (id, website_id, return_url, state, method, status, created_at, expires_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        )->execute([$id, 'site1', $returnUrl, $state, 'nfc', $status, self::NOW, $expiresAt ?? self::NOW + 180_000]);
    }

    /** The parsed tag proof for the user added by addUser(). */
    protected function goodProof(): array
    {
        return ['formatVersion' => 1, 'keyId' => self::PEPPER_KID, 'secret' => $this->secret];
    }

    protected function rowCount(string $table): int
    {
        return (int) $this->pdo->query("SELECT COUNT(*) FROM {$table}")->fetchColumn();
    }
}
