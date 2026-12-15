<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Tests\Support;

use InvalidArgumentException;
use PHPTer\SsoHub\Support\FixedClock;
use PHPTer\SsoHub\Support\Logger;
use PHPUnit\Framework\TestCase;

final class LoggerTest extends TestCase
{
    /** Inside the project (var/ is ignored by git), never /tmp. */
    private string $dir;

    protected function setUp(): void
    {
        $this->dir = dirname(__DIR__, 2) . '/var/log-test/' . bin2hex(random_bytes(6));
    }

    protected function tearDown(): void
    {
        foreach (glob($this->dir . '/*') ?: [] as $file) {
            unlink($file);
        }
        if (is_dir($this->dir)) {
            rmdir($this->dir);
        }
        $parent = dirname($this->dir);
        if (is_dir($parent) && count(scandir($parent) ?: []) === 2) {
            rmdir($parent);
        }
    }

    private function logger(string $level = 'info', string $sink = 'file', ?string $path = null): Logger
    {
        return new Logger($level, $sink, 'phpter-hub', $path ?? $this->dir . '/hub.log', new FixedClock(1_797_379_200_000));
    }

    public function testOneJsonLineWithTheFixedFields(): void
    {
        $line = $this->logger()->line('error', 'saveVaultEntry', 'unhandled error', 'req-1', 'RuntimeException', 'src/Vault/VaultStore.php:88');
        self::assertNotNull($line);
        self::assertStringNotContainsString("\n", $line);
        $data = json_decode($line, true, 512, JSON_THROW_ON_ERROR);
        self::assertEqualsCanonicalizing([
            't' => '2026-12-16T00:00:00Z',
            'level' => 'error',
            'app' => 'phpter-hub',
            'req' => 'req-1',
            'op' => 'saveVaultEntry',
            'msg' => 'unhandled error',
            'exc' => 'RuntimeException',
            'at' => 'src/Vault/VaultStore.php:88',
        ], $data);
    }

    public function testAbsentOptionalFieldsAreLeftOut(): void
    {
        $data = json_decode((string) $this->logger()->line('info', 'me', 'ok'), true, 512, JSON_THROW_ON_ERROR);
        self::assertArrayNotHasKey('req', $data);
        self::assertArrayNotHasKey('exc', $data);
        self::assertArrayNotHasKey('status', $data);
        self::assertArrayNotHasKey('ms', $data);
        $withStatus = json_decode((string) $this->logger()->line('info', 'me', 'ok', null, null, null, 200, 12), true, 512, JSON_THROW_ON_ERROR);
        self::assertSame(200, $withStatus['status']);
        self::assertSame(12, $withStatus['ms']);
    }

    public function testBelowTheLevelIsNotWritten(): void
    {
        $logger = $this->logger('warning');
        self::assertNull($logger->line('debug', 'x', 'y'));
        self::assertNull($logger->line('info', 'x', 'y'));
        self::assertNotNull($logger->line('warning', 'x', 'y'));
        self::assertNotNull($logger->line('error', 'x', 'y'));
    }

    public function testNewlinesAndControlCharactersCannotBreakALine(): void
    {
        $line = (string) $this->logger()->line('error', "op\nevil", "line one\r\nline two\x00", null, "class\tname");
        self::assertStringNotContainsString("\n", $line);
        self::assertStringNotContainsString("\r", $line);
        $data = json_decode($line, true, 512, JSON_THROW_ON_ERROR);
        self::assertSame('op evil', $data['op']);
        self::assertSame('line one line two', $data['msg']);
    }

    public function testLongMessagesAreCut(): void
    {
        $data = json_decode((string) $this->logger()->line('error', 'x', str_repeat('a', 2000)), true, 512, JSON_THROW_ON_ERROR);
        self::assertLessThanOrEqual(500, mb_strlen($data['msg']));
    }

    public function testFileSinkCreatesA2750FolderAndA0640File(): void
    {
        $path = $this->dir . '/hub.log';
        $logger = $this->logger('info', 'file', $path);
        $logger->info('me', 'first');
        $logger->error('me', 'second');
        self::assertFileExists($path);
        self::assertSame('0640', substr(sprintf('%o', fileperms($path)), -4));
        self::assertSame('2750', substr(sprintf('%o', fileperms($this->dir)), -4));
        $lines = file($path, FILE_IGNORE_NEW_LINES);
        self::assertCount(2, $lines);
        self::assertSame('second', json_decode($lines[1], true)['msg']);
    }

    public function testLocalIsNotASinkName(): void
    {
        $this->expectException(InvalidArgumentException::class);
        $this->logger('info', 'local', $this->dir . '/local.log');
    }

    public function testFileSinkNeedsAPath(): void
    {
        $this->expectException(InvalidArgumentException::class);
        new Logger('info', 'file', 'phpter-hub', null, new FixedClock(1_797_379_200_000));
    }

    public function testErrorLogIsOnlyTheFallbackNotASinkSetting(): void
    {
        $this->expectException(InvalidArgumentException::class);
        $this->logger('info', 'error_log');
    }

    public function testRejectsUnknownSettings(): void
    {
        foreach ([fn () => $this->logger('trace'), fn () => $this->logger('info', 'mail')] as $make) {
            try {
                $make();
                self::fail('expected an exception');
            } catch (InvalidArgumentException) {
                self::assertTrue(true);
            }
        }
    }
}
