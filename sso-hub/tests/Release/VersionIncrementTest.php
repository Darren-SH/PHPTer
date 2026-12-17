<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Tests\Release;

use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;

/**
 * The version in web/src/version.json is shown in the footer, and must go up in every PR. These tests check that the
 * version is a four-part number, and that it is newer than the previous commit's. Two commits in a row may not share a
 * version.
 */
final class VersionIncrementTest extends TestCase
{
    private const FILE = 'web/src/version.json';

    /** The root of sso-hub, where the version file and the git commands run. */
    private static function hub(): string
    {
        return dirname(__DIR__, 2);
    }

    /** Reads a version file's text. A bare integer (the version before four-part numbers) becomes 0.0.0.N. */
    public static function normalise(string $json): string
    {
        $data = json_decode($json, true);
        $version = is_array($data) && isset($data['version']) ? (string) $data['version'] : '';
        if (preg_match('/\A\d+\z/', $version) === 1) {
            return '0.0.0.' . $version;
        }

        return $version;
    }

    public function testTheVersionIsAFourPartNumber(): void
    {
        $version = self::normalise((string) file_get_contents(self::hub() . '/' . self::FILE));

        self::assertMatchesRegularExpression('/\A\d+\.\d+\.\d+\.\d+\z/', $version);
    }

    public function testTheVersionIsNewerThanThePreviousCommits(): void
    {
        $dir = self::hub();
        $previous = [];
        exec('git -C ' . escapeshellarg($dir) . ' show ' . escapeshellarg('HEAD~1:./' . self::FILE) . ' 2>/dev/null', $previous, $code);
        if ($code !== 0) {
            self::markTestSkipped('No previous commit to compare with (not a git checkout, or no parent commit).');
        }
        $old = self::normalise(implode("\n", $previous));
        $new = self::normalise((string) file_get_contents($dir . '/' . self::FILE));

        self::assertNotSame('', $old, 'The previous commit has no readable version.');
        self::assertSame(1, version_compare($new, $old), "The version $new is not newer than the previous commit's $old. Bump it in every PR.");

        // The smallest number goes up by one on its own. A change to a larger number is a manual instruction, so when the
        // larger numbers are the same, the smallest must be exactly one more.
        $oldParts = explode('.', $old);
        $newParts = explode('.', $new);
        if (array_slice($oldParts, 0, 3) === array_slice($newParts, 0, 3)) {
            self::assertSame((int) $oldParts[3] + 1, (int) $newParts[3], "The smallest number should go up by one from $old, to {$oldParts[0]}.{$oldParts[1]}.{$oldParts[2]}." . ((int) $oldParts[3] + 1) . '. A bigger change needs a manual instruction.');
        }
    }

    #[DataProvider('comparisons')]
    public function testComparisonsOrderVersionsAsExpected(string $new, string $old, bool $newer): void
    {
        self::assertSame($newer, version_compare($new, $old) === 1);
    }

    /** @return iterable<string, array{string, string, bool}> */
    public static function comparisons(): iterable
    {
        yield 'a patch step is newer' => ['0.2.0.1', '0.2.0.0', true];
        yield 'the same version is not newer' => ['0.2.0.0', '0.2.0.0', false];
        yield 'an older version is not newer' => ['0.2.0.0', '0.2.0.1', false];
        yield 'a higher middle number wins over a higher last number' => ['0.3.0.0', '0.2.9.9', true];
        yield 'numbers compare as numbers, not text' => ['0.10.0.0', '0.9.0.0', true];
        yield 'any four-part version beats the old integer 0.0.0.4' => ['0.2.0.0', '0.0.0.4', true];
    }

    public function testAnIntegerVersionIsReadAsTheLastNumber(): void
    {
        self::assertSame('0.0.0.4', self::normalise('{"version": 4}'));
        self::assertSame('0.2.0.0', self::normalise('{"version": "0.2.0.0"}'));
    }
}
