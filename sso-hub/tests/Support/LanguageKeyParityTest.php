<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Tests\Support;

use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;

/**
 * Every locale file in a set must hold the same keys. Each file is reduced to its key count and a rolling SHA-1
 * over its sorted keys, so a key added or removed in one locale makes that file's count and hash differ.
 * This does not check that the wording is translated, only that the keys line up.
 */
final class LanguageKeyParityTest extends TestCase
{
    private const WEB_DIR = __DIR__ . '/../../web/src/lang';
    private const HUB_DIR = __DIR__ . '/../../lang';

    /** @return iterable<string, array{string, string, string}> */
    public static function sets(): iterable
    {
        yield 'web app' => [self::WEB_DIR, 'json', 'en-GB'];
        yield 'hub messages' => [self::HUB_DIR, 'php', 'en-GB'];
    }

    #[DataProvider('sets')]
    public function testEveryLocaleHasTheSameKeyCountAndHash(string $dir, string $extension, string $reference): void
    {
        $locales = $this->locales($dir, $extension);
        self::assertContains($reference, array_keys($locales), 'the reference locale is missing');

        $expected = $this->fingerprint($locales[$reference]);
        foreach ($locales as $locale => $keys) {
            $actual = $this->fingerprint($keys);
            self::assertSame($expected['count'], $actual['count'], "$locale has a different number of keys from $reference");
            self::assertSame($expected['hash'], $actual['hash'], "$locale has different keys from $reference");
        }
    }

    /** @return array<string, list<string>> sorted key names per locale */
    private function locales(string $dir, string $extension): array
    {
        $locales = [];
        foreach (glob($dir . '/*.' . $extension) ?: [] as $file) {
            $locale = basename($file, '.' . $extension);
            $catalogue = $extension === 'json'
                ? json_decode((string) file_get_contents($file), true, 512, JSON_THROW_ON_ERROR)
                : require $file;
            self::assertIsArray($catalogue, "$file is not a key/value list");
            $keys = array_keys($catalogue);
            sort($keys, SORT_STRING);
            $locales[$locale] = array_map('strval', $keys);
        }
        ksort($locales);

        return $locales;
    }

    /**
     * @param list<string> $keys sorted
     * @return array{count: int, hash: string}
     */
    private function fingerprint(array $keys): array
    {
        $hash = sha1('');
        foreach ($keys as $key) {
            $hash = sha1($hash . "\n" . $key);
        }

        return ['count' => count($keys), 'hash' => $hash];
    }
}
