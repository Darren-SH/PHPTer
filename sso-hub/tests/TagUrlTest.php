<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Tests;

use InvalidArgumentException;
use PHPTer\SsoHub\Auth\TagUrl;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;

final class TagUrlTest extends TestCase
{
    private const PREFIX = 'https://sso.example.com';

    private TagUrl $tagUrl;
    private string $secret45;

    protected function setUp(): void
    {
        $this->tagUrl = new TagUrl(self::PREFIX);
        $this->secret45 = implode('', array_map('chr', range(0, 44)));
    }

    public function testBuildAndParseRoundTrip(): void
    {
        $url = $this->tagUrl->build('a7', $this->secret45);

        self::assertSame(
            'https://sso.example.com/t/1a7#AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8gISIjJCUmJygpKiss',
            $url
        );

        self::assertSame(
            ['formatVersion' => 1, 'keyId' => 'a7', 'secret' => $this->secret45],
            $this->tagUrl->parse($url)
        );
    }

    public function testBasePathIsSupported(): void
    {
        $tagUrl = new TagUrl('https://example.com/sso');
        $url = $tagUrl->build('00', $this->secret45);

        self::assertStringStartsWith('https://example.com/sso/t/100#', $url);
        self::assertSame('00', $tagUrl->parse($url)['keyId']);
    }

    /** @return iterable<string, array{string}> */
    public static function rejectedUrls(): iterable
    {
        $secret = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8gISIjJCUmJygpKiss';
        yield 'http scheme' => ["http://sso.example.com/t/1a7#{$secret}"];
        yield 'other host' => ["https://evil.example.net/t/1a7#{$secret}"];
        yield 'version 2' => ["https://sso.example.com/t/2a7#{$secret}"];
        yield 'uppercase kid' => ["https://sso.example.com/t/1A7#{$secret}"];
        yield 'kid too long' => ["https://sso.example.com/t/1a7x#{$secret}"];
        yield 'query string' => ["https://sso.example.com/t/1a7?x=1#{$secret}"];
        yield 'extra path segment' => ["https://sso.example.com/t/1a7/extra#{$secret}"];
        yield 'no fragment' => ['https://sso.example.com/t/1a7'];
        yield 'padded secret' => ["https://sso.example.com/t/1a7#{$secret}="];
        yield 'standard base64 chars' => ['https://sso.example.com/t/1a7#AAEC+wQF'];
        yield 'secret length not allowed' => ['https://sso.example.com/t/1a7#AAEC'];
        yield 'empty secret' => ['https://sso.example.com/t/1a7#'];
    }

    #[DataProvider('rejectedUrls')]
    public function testRejectsAnythingOutsideFormatV1(string $url): void
    {
        $this->expectException(InvalidArgumentException::class);
        $this->tagUrl->parse($url);
    }

    public function testNonCanonicalBase64IsRejected(): void
    {
        // 'AC' decodes to the same single byte as the canonical 'AA' (trailing bits differ), so it must be rejected.
        $this->assertNull(TagUrl::decodeSecret('AC'));
        $this->assertSame("\x00", TagUrl::decodeSecret('AA'));
    }

    public function testRejectsUnknownSecretSizes(): void
    {
        $tagUrl = new TagUrl(self::PREFIX, [45]);
        $this->expectException(InvalidArgumentException::class);
        $tagUrl->parse($this->tagUrl->build('a7', str_repeat("\x01", 46)));
    }

    public function testRejectsBadKeyIdOnBuild(): void
    {
        $this->expectException(InvalidArgumentException::class);
        $this->tagUrl->build('A7', $this->secret45);
    }

    public function testRejectsPrefixWithTrailingSlash(): void
    {
        $this->expectException(InvalidArgumentException::class);
        new TagUrl('https://sso.example.com/');
    }
}
