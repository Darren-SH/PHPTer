<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Tests;

use InvalidArgumentException;
use PHPTer\SsoHub\Config;
use PHPUnit\Framework\TestCase;

final class ConfigTest extends TestCase
{
    protected function setUp(): void
    {
        $this->clearSecrets();
    }

    protected function tearDown(): void
    {
        $this->clearSecrets();
    }

    private function clearSecrets(): void
    {
        putenv('HUB_ORIGIN');
        putenv('TAG_PEPPERS');
        putenv('HUB_ENV_FILE');
        unset($_SERVER['HUB_ENV_FILE']);
    }

    public function testRefusesAPlaceholderPepperAndNamesTheVariableNotTheValue(): void
    {
        putenv('HUB_ORIGIN=https://sso.example.com');
        putenv('TAG_PEPPERS=<paste-the-generated-value-here>');

        $this->expectException(InvalidArgumentException::class);
        $this->expectExceptionMessage('TAG_PEPPERS');
        try {
            Config::fromEnv();
        } catch (InvalidArgumentException $e) {
            self::assertStringNotContainsString('paste-the-generated', $e->getMessage());
            throw $e;
        }
    }

    public function testRefusesAPepperEntryThatStillReadsGenerate(): void
    {
        putenv('HUB_ORIGIN=https://sso.example.com');
        putenv('TAG_PEPPERS={"a7":"generate-me-with-install"}');

        try {
            Config::fromEnv();
            self::fail('expected a placeholder to be refused');
        } catch (InvalidArgumentException $e) {
            self::assertStringContainsString('placeholder', $e->getMessage());
            self::assertStringContainsString("'a7'", $e->getMessage());
            self::assertStringNotContainsString('generate-me-with-install', $e->getMessage());
        }
    }

    public function testRefusesAMissingPepper(): void
    {
        putenv('HUB_ORIGIN=https://sso.example.com');
        putenv('TAG_PEPPERS=');

        $this->expectException(InvalidArgumentException::class);
        $this->expectExceptionMessage('TAG_PEPPERS is not set');
        Config::fromEnv();
    }

    public function testRefusesAPlaceholderHubOrigin(): void
    {
        putenv('HUB_ORIGIN=<set-hub-origin>');
        putenv('TAG_PEPPERS=' . json_encode(['a7' => str_repeat('A', 43)]));

        $this->expectException(InvalidArgumentException::class);
        $this->expectExceptionMessage('HUB_ORIGIN still holds a placeholder');
        Config::fromEnv();
    }
}
