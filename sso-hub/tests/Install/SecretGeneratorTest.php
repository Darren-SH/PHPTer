<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Tests\Install;

use PHPTer\SsoHub\Config;
use PHPTer\SsoHub\Install\SecretGenerator;
use PHPUnit\Framework\TestCase;
use RuntimeException;

final class SecretGeneratorTest extends TestCase
{
    private string $dir;

    protected function setUp(): void
    {
        // Scratch files live under the project's var/ folder, never in the system temp folder.
        $this->dir = dirname(__DIR__, 2) . '/var/test-install/' . bin2hex(random_bytes(4));
        mkdir($this->dir, 0700, true);
        putenv('HUB_ORIGIN');
        putenv('TAG_PEPPERS');
        putenv('HUB_ENV_FILE');
        unset($_SERVER['HUB_ENV_FILE']);
    }

    protected function tearDown(): void
    {
        foreach (glob($this->dir . '/{,.}*', GLOB_BRACE) ?: [] as $file) {
            if (is_file($file)) {
                unlink($file);
            }
        }
        rmdir($this->dir);
        @rmdir(dirname($this->dir)); // only succeeds when no other test is using var/test-install
        putenv('HUB_ORIGIN');
        putenv('TAG_PEPPERS');
        putenv('HUB_ENV_FILE');
        unset($_SERVER['HUB_ENV_FILE']);
    }

    public function testGeneratesExactlyTheDocumentedVariablesWithValidFormats(): void
    {
        $values = SecretGenerator::generate();

        self::assertSame(SecretGenerator::VARIABLES, array_keys($values));
        self::assertCount(1, $values);

        $map = json_decode($values['TAG_PEPPERS'], true, 512, JSON_THROW_ON_ERROR);
        self::assertIsArray($map);
        self::assertCount(1, $map);
        [$kid, $encoded] = [array_key_first($map), $map[array_key_first($map)]];
        self::assertMatchesRegularExpression('/\A[0-9a-z]{2}\z/', (string) $kid);
        self::assertMatchesRegularExpression('/\A[A-Za-z0-9_-]{43}\z/', $encoded);
        $raw = base64_decode(strtr($encoded, '-_', '+/'), true);
        self::assertSame(SecretGenerator::PEPPER_BYTES, strlen((string) $raw));
    }

    public function testEachRunGeneratesNewSecrets(): void
    {
        self::assertNotSame(SecretGenerator::generate()['TAG_PEPPERS'], SecretGenerator::generate()['TAG_PEPPERS']);
    }

    public function testWritesEnvFileWithMode0600ThatConfigAccepts(): void
    {
        $path = $this->dir . '/hub.env';
        $result = SecretGenerator::writeEnvFile($path, false);

        self::assertSame($path, $result['path']);
        self::assertNull($result['backup']);
        self::assertSame(['TAG_PEPPERS'], $result['variables']);
        self::assertSame(0600, fileperms($path) & 0777);

        $text = file_get_contents($path);
        self::assertMatchesRegularExpression('/^TAG_PEPPERS=\{"[0-9a-z]{2}":"[A-Za-z0-9_-]{43}"\}$/m', $text);

        // The file works as HUB_ENV_FILE: Config reads the generated pepper.
        putenv('HUB_ORIGIN=https://sso.example.com');
        $_SERVER['HUB_ENV_FILE'] = $path;
        $config = Config::fromEnv();
        self::assertCount(1, $config->peppers);
        self::assertSame(32, strlen(array_values($config->peppers)[0]));
    }

    public function testRefusesToOverwriteWithoutForceAndLeavesFileAlone(): void
    {
        $path = $this->dir . '/hub.env';
        file_put_contents($path, "TAG_PEPPERS=old\n");
        chmod($path, 0600);

        try {
            SecretGenerator::writeEnvFile($path, false);
            self::fail('expected a refusal');
        } catch (RuntimeException $e) {
            self::assertStringContainsString('--force', $e->getMessage());
        }

        self::assertSame("TAG_PEPPERS=old\n", file_get_contents($path));
        self::assertSame([], glob($this->dir . '/*.bak-*'));
    }

    public function testForceBacksUpTheOldFileThenReplacesIt(): void
    {
        $path = $this->dir . '/hub.env';
        file_put_contents($path, "TAG_PEPPERS=old\n");
        chmod($path, 0600);

        $result = SecretGenerator::writeEnvFile($path, true);

        self::assertNotNull($result['backup']);
        self::assertStringStartsWith($path . '.bak-', $result['backup']);
        self::assertMatchesRegularExpression('/\.bak-\d{8}-\d{6}/', $result['backup']);
        self::assertSame("TAG_PEPPERS=old\n", file_get_contents($result['backup']));
        self::assertSame(0600, fileperms($result['backup']) & 0777);

        self::assertNotSame("TAG_PEPPERS=old\n", file_get_contents($path));
        self::assertSame(0600, fileperms($path) & 0777);
    }

    public function testFailsWhenTheFolderDoesNotExist(): void
    {
        $this->expectException(RuntimeException::class);
        SecretGenerator::writeEnvFile($this->dir . '/missing/hub.env', false);
    }
}
