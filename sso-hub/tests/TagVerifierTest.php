<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Tests;

use PHPTer\SsoHub\Auth\TagUrl;
use PHPTer\SsoHub\Auth\TagVerifier;
use PHPTer\SsoHub\Db\Database;
use PHPTer\SsoHub\Db\Migrator;
use PDO;
use PHPUnit\Framework\TestCase;

final class TagVerifierTest extends TestCase
{
    /** HMAC of pepper 0x11×32 over "PHPTER/v1/secret\0" + bytes 0..44, cross-checked with Python hmac and OpenSSL. */
    private const VECTOR_DIGEST = 'c2d3b71838a4e442b2201394188d6c12b1eb265d07b5bc1fb2000b935ca0024b';

    private PDO $pdo;
    private TagVerifier $verifier;
    private TagUrl $tagUrl;
    private string $pepper;
    private string $secret;

    protected function setUp(): void
    {
        $this->pdo = Database::sqlite(':memory:');
        (new Migrator($this->pdo, dirname(__DIR__) . '/migrations'))->migrate();

        $this->pepper = str_repeat("\x11", 32);
        $this->secret = implode('', array_map('chr', range(0, 44)));
        $this->verifier = new TagVerifier($this->pdo, ['a7' => $this->pepper]);
        $this->tagUrl = new TagUrl('https://sso.example.com');

        $this->pdo->prepare('INSERT INTO websites (id, name, secret_hash, return_urls, created_at) VALUES (?, ?, ?, ?, ?)')
            ->execute(['site1', 'Site One', 'x', '[]', 1]);
    }

    private function addUser(string $id, string $username, ?int $deletedAt = null, string $kid = 'a7'): void
    {
        $digest = TagVerifier::digest($this->pepper, $this->secret);
        $this->pdo->prepare(
            'INSERT INTO users (id, username, username_norm, website_id, tag_format_version, tag_model,
                tag_pepper_kid, tag_secret_hash, created_at, deleted_at)
             VALUES (?, ?, ?, ?, 1, ?, ?, ?, 1, ?)'
        )->execute([$id, $username, strtolower($username), 'site1', 'NTAG213', $kid, $digest, $deletedAt]);
    }

    private function proof(string $url): array
    {
        return $this->tagUrl->parse($url);
    }

    public function testDigestMatchesIndependentVector(): void
    {
        self::assertSame(self::VECTOR_DIGEST, TagVerifier::digest($this->pepper, $this->secret));
    }

    public function testValidTagReturnsUser(): void
    {
        $this->addUser('u1', 'darren');
        $url = $this->tagUrl->build('a7', $this->secret);

        self::assertSame(
            ['id' => 'u1', 'username' => 'darren', 'websiteId' => 'site1'],
            $this->verifier->verify($this->proof($url))
        );
    }

    public function testWrongSecretFails(): void
    {
        $this->addUser('u1', 'darren');
        $wrong = substr($this->secret, 0, 44) . "\x00";

        self::assertNull($this->verifier->verify($this->proof($this->tagUrl->build('a7', $wrong))));
    }

    public function testDeletedUserFails(): void
    {
        $this->addUser('u1', 'darren', deletedAt: 5);

        self::assertNull($this->verifier->verify($this->proof($this->tagUrl->build('a7', $this->secret))));
    }

    public function testUnknownKeyIdFails(): void
    {
        $this->addUser('u1', 'darren');

        self::assertNull($this->verifier->verify($this->proof($this->tagUrl->build('zz', $this->secret))));
    }

    public function testUserStoredUnderAnotherKeyIdFails(): void
    {
        // Same digest, but the row says it was made with a different pepper id.
        $verifier = new TagVerifier($this->pdo, ['a7' => $this->pepper, 'b8' => $this->pepper]);
        $this->addUser('u1', 'darren', kid: 'b8');

        self::assertNull($verifier->verify($this->proof($this->tagUrl->build('a7', $this->secret))));
    }

    public function testFormatVersionMismatchFails(): void
    {
        $this->addUser('u1', 'darren');
        $proof = $this->proof($this->tagUrl->build('a7', $this->secret));
        $proof['formatVersion'] = 2;

        self::assertNull($this->verifier->verify($proof));
    }

    public function testMigrationsAreIdempotent(): void
    {
        $again = (new Migrator($this->pdo, dirname(__DIR__) . '/migrations'))->migrate();

        self::assertSame([], $again);
    }

    public function testTagSecretHashIsUnique(): void
    {
        $this->addUser('u1', 'darren');
        $this->expectException(\PDOException::class);
        $this->addUser('u2', 'other');
    }

    public function testSchemaRejectsUnknownNtagModel(): void
    {
        $this->expectException(\PDOException::class);
        $this->pdo->prepare(
            'INSERT INTO users (id, username, username_norm, website_id, tag_format_version, tag_model,
                tag_pepper_kid, tag_secret_hash, created_at)
             VALUES (?, ?, ?, ?, 1, ?, ?, ?, 1)'
        )->execute(['u9', 'x', 'x', 'site1', 'NTAG999', 'a7', str_repeat('a', 64)]);
    }
}
