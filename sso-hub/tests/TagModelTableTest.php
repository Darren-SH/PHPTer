<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Tests;

use PHPTer\SsoHub\Flow\RegistrationFlow;
use PHPUnit\Framework\TestCase;
use ReflectionClassConstant;

/**
 * The tag model table is kept twice: the registration page (TypeScript) and RegistrationFlow (PHP). They are
 * different languages, so there is no shared source file. Both must match tests/fixtures/tag-models.json.
 */
final class TagModelTableTest extends TestCase
{
    /** @return array<string, int> */
    private function fixture(): array
    {
        $map = json_decode((string) file_get_contents(__DIR__ . '/fixtures/tag-models.json'), true, 512, JSON_THROW_ON_ERROR);
        self::assertIsArray($map);
        ksort($map);

        return $map;
    }

    public function testRegistrationFlowMatchesTheFixture(): void
    {
        $constant = new ReflectionClassConstant(RegistrationFlow::class, 'MODEL_BYTES');
        $table = $constant->getValue();
        ksort($table);

        self::assertSame($this->fixture(), $table);
    }

    public function testRegisterPageMatchesTheFixture(): void
    {
        $source = (string) file_get_contents(dirname(__DIR__) . '/web/src/app/register.page.ts');
        // Each entry is written as: { name: 'NTAG216', bytes: 591, label: '...' }
        self::assertSame(1, preg_match('/const MODELS:[^=]*=\s*\[(.*?)\];/s', $source, $block), 'MODELS table not found in register.page.ts');
        preg_match_all("/\{\s*name:\s*'([^']+)',\s*bytes:\s*(\d+)/", $block[1], $entries, PREG_SET_ORDER);
        self::assertNotEmpty($entries, 'no model entries found in register.page.ts');

        $table = [];
        foreach ($entries as $entry) {
            $table[$entry[1]] = (int) $entry[2];
        }
        ksort($table);

        self::assertSame($this->fixture(), $table);
    }
}
