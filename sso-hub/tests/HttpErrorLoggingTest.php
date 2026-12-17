<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Tests;

use GraphQL\Error\Error;
use PHPTer\SsoHub\Http\App;
use PHPTer\SsoHub\Support\AppError;
use PHPTer\SsoHub\Support\FixedClock;
use PHPTer\SsoHub\Support\LogStore;
use PHPTer\SsoHub\Support\Logger;
use PHPTer\SsoHub\Tests\Support\DbTestCase;
use RuntimeException;

final class HttpErrorLoggingTest extends DbTestCase
{
    /** Inside the project (var/ is ignored by git), never /tmp. */
    private string $dir;

    protected function setUp(): void
    {
        parent::setUp();
        $this->dir = dirname(__DIR__) . '/var/log-test/' . bin2hex(random_bytes(6));
    }

    protected function tearDown(): void
    {
        parent::tearDown();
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

    private function run_(Error $error): array
    {
        $logger = new Logger('info', 'file', 'phpter-hub', $this->dir . '/hub.log', new FixedClock(1_797_379_200_000));
        $handler = App::errorsHandler($logger, new LogStore($this->pdo, new FixedClock(1_797_379_200_000)), '0190a000-0000-7000-8000-000000000001', 'saveVaultEntry', dirname(__DIR__) . '/');
        $formatter = static fn (Error $e): array => ['message' => $e->isClientSafe() ? $e->getMessage() : 'Internal server error'];

        return $handler([$error], $formatter);
    }

    public function testUnhandledErrorIsLoggedWithoutItsMessageAndGetsTheRequestId(): void
    {
        $secret = 'INSERT failed for ana@example.org password=hunter2';
        $error = new Error('resolver failed', null, null, null, null, new RuntimeException($secret));

        $out = $this->run_($error);

        self::assertSame('Internal server error', $out[0]['message']);
        self::assertSame('0190a000-0000-7000-8000-000000000001', $out[0]['extensions']['requestId']);

        $lines = file($this->dir . '/hub.log', FILE_IGNORE_NEW_LINES);
        self::assertCount(1, $lines);
        self::assertStringNotContainsString('hunter2', $lines[0]);
        self::assertStringNotContainsString('ana@example.org', $lines[0]);
        $data = json_decode($lines[0], true, 512, JSON_THROW_ON_ERROR);
        self::assertSame('error', $data['level']);
        self::assertSame('saveVaultEntry', $data['op']);
        self::assertSame('0190a000-0000-7000-8000-000000000001', $data['req']);
        self::assertSame(RuntimeException::class, $data['exc']);
        self::assertStringStartsWith('tests/', $data['at'] ?? '');
    }

    public function testADatabaseErrorLogsTheDriverTextButNotTheBoundValues(): void
    {
        $driver = 'SQLSTATE[HY000]: General error: 10 disk I/O error';
        $error = new Error('resolver failed', null, null, null, null, new \PDOException($driver . "\nSQL: INSERT INTO login_requests VALUES ('ana@example.org')"));

        $this->run_($error);

        $lines = file($this->dir . '/hub.log', FILE_IGNORE_NEW_LINES);
        self::assertCount(1, $lines);
        $data = json_decode($lines[0], true, 512, JSON_THROW_ON_ERROR);
        self::assertSame('database error: ' . $driver, $data['msg']);
        self::assertSame(\PDOException::class, $data['exc']);
        self::assertStringNotContainsString('ana@example.org', $lines[0]);
        self::assertStringNotContainsString('INSERT', $lines[0]);
    }

    public function testClientSafeErrorsAreNotLoggedAsUnhandled(): void
    {
        $error = new Error('Bad input', null, null, null, null, new AppError('BAD_USER_INPUT', 'Bad input'));

        $out = $this->run_($error);

        self::assertArrayHasKey('requestId', $out[0]['extensions']);
        self::assertFileDoesNotExist($this->dir . '/hub.log');
    }
}
