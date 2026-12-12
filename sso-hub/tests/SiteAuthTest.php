<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Tests;

use PHPTer\SsoHub\Auth\SiteAuth;
use PHPTer\SsoHub\Tests\Support\DbTestCase;
use PHPUnit\Framework\Attributes\DataProvider;

final class SiteAuthTest extends DbTestCase
{
    public function testValidCredentialsReturnTheWebsiteId(): void
    {
        [$id, $secret] = $this->addSite('AAAAAAAAAAAAAAAAAAAAAA');

        self::assertSame($id, (new SiteAuth($this->pdo))->authenticate("Bearer {$id}.{$secret}"));
    }

    public function testWrongSecretIsRefused(): void
    {
        [$id] = $this->addSite('AAAAAAAAAAAAAAAAAAAAAA');

        self::assertNull((new SiteAuth($this->pdo))->authenticate("Bearer {$id}." . str_repeat('x', 43)));
    }

    public function testDisabledWebsiteIsRefused(): void
    {
        [$id, $secret] = $this->addSite('AAAAAAAAAAAAAAAAAAAAAA', deletedAt: self::NOW);

        self::assertNull((new SiteAuth($this->pdo))->authenticate("Bearer {$id}.{$secret}"));
    }

    /** @return iterable<string, array{string}> */
    public static function malformedHeaders(): iterable
    {
        yield 'missing' => [''];
        yield 'basic scheme' => ['Basic abcdef'];
        yield 'no dot' => ['Bearer ' . str_repeat('a', 65)];
        yield 'short id' => ['Bearer abc.' . str_repeat('a', 43)];
    }

    #[DataProvider('malformedHeaders')]
    public function testMalformedHeadersAreRefused(string $header): void
    {
        self::assertNull((new SiteAuth($this->pdo))->authenticate($header));
    }
}
