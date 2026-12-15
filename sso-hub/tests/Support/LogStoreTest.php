<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Tests\Support;

use PHPTer\SsoHub\Support\FixedClock;
use PHPTer\SsoHub\Support\LogStore;

final class LogStoreTest extends DbTestCase
{
    private function store(int $ms): LogStore
    {
        return new LogStore($this->pdo, new FixedClock($ms));
    }

    public function testErrorsAreKeptAndListedNewestFirst(): void
    {
        $this->store(1_000)->add('phlebas', 'r1', 'run', 'RuntimeException', 'src/A.php:1', 'unhandled error');
        $this->store(3_000)->add('phlebas', 'r2', 'run', 'LogicException', 'src/B.php:2', 'unhandled error');
        $rows = $this->store(5_000)->entries('phlebas', 50, null);
        self::assertSame(['r2', 'r1'], array_column($rows, 'requestId'));
        self::assertSame(3000.0, $rows[0]['time']);
        self::assertSame('LogicException', $rows[0]['exc']);
        self::assertSame('src/B.php:2', $rows[0]['location']);
    }

    public function testAppsAreListedWithTheirLast24HoursCount(): void
    {
        $day = 86_400_000;
        $this->store($day * 2)->add('hub', 'r1', 'op', 'E', 'a:1', 'unhandled error');
        $this->store($day * 2 + 10)->add('cartoonify', 'r2', 'op', 'E', 'a:1', 'unhandled error');
        $this->store($day * 2 + 20)->add('cartoonify', 'r3', 'op', 'E', 'a:1', 'unhandled error');
        $apps = $this->store($day * 2 + 30)->apps();
        self::assertSame(['cartoonify', 'hub'], array_column($apps, 'name'));
        self::assertSame(2, $apps[0]['errorsLast24h']);
        self::assertSame(1, $apps[1]['errorsLast24h']);
    }

    public function testOldErrorsAreKept(): void
    {
        $this->store(1_000)->add('hub', 'r1', 'op', 'E', 'a:1', 'first error');
        $this->store(1_000 + 400 * 86_400_000)->add('hub', 'r2', 'op', 'E', 'a:1', 'second error');
        self::assertCount(2, $this->store(1_000 + 401 * 86_400_000)->entries('hub', 50, null));
    }

    public function testPagingUsesTheTimeBeforeTheLastRow(): void
    {
        $store = $this->store(1_000);
        for ($i = 1; $i <= 5; $i++) {
            $this->store(1_000 * $i)->add('hub', 'r' . $i, 'op', 'E', 'a:1', 'error ' . $i);
        }
        $page1 = $store->entries('hub', 2, null);
        self::assertSame(['r5', 'r4'], array_column($page1, 'requestId'));
        $page2 = $store->entries('hub', 2, $page1[1]['time']);
        self::assertSame(['r3', 'r2'], array_column($page2, 'requestId'));
    }

    public function testClearRemovesOneAppOrEverything(): void
    {
        $store = $this->store(1_000);
        $store->add('hub', 'r1', 'op', 'E', 'a:1', 'unhandled error');
        $store->add('cartoonify', 'r2', 'op', 'E', 'a:1', 'unhandled error');
        self::assertSame(1, $store->clear('hub'));
        self::assertSame(['cartoonify'], array_column($store->apps(), 'name'));
        self::assertSame(1, $store->clear(null));
        self::assertSame([], $store->apps());
    }

    public function testLimitIsCapped(): void
    {
        $store = $this->store(1_000);
        $store->add('hub', 'r1', 'op', 'E', 'a:1', 'unhandled error');
        self::assertCount(1, $store->entries('hub', 100_000, null));
        self::assertCount(1, $store->entries('hub', 0, null));
    }

    public function testRowsSharingAMillisecondAreNotSkippedWhenPaging(): void
    {
        $store = $this->store(1_000);
        foreach (['a', 'b', 'c', 'd'] as $req) {
            $store->add('hub', $req, 'op', 'E', 'a:1', 'error ' . $req);
        }
        $seen = [];
        $page = $store->entries('hub', 2, null);
        while ($page !== []) {
            foreach ($page as $row) {
                $seen[] = $row['requestId'];
            }
            $last = end($page);
            $page = $store->entries('hub', 2, $last['time'], $last['id']);
        }
        sort($seen);
        self::assertSame(['a', 'b', 'c', 'd'], $seen);
    }

    public function testClearWithACutoffKeepsErrorsNewerThanIt(): void
    {
        $this->store(1_000)->add('hub', 'old', 'op', 'E', 'a:1', 'old error');
        $this->store(5_000)->add('hub', 'new', 'op', 'E', 'a:1', 'new error');
        self::assertSame(1, $this->store(9_000)->clear('hub', 1_000.0));
        self::assertSame(['new'], array_column($this->store(9_000)->entries('hub', 50, null), 'requestId'));
        self::assertSame(1, $this->store(9_000)->apps()[0]['errorsTotal']);
    }

    public function testRepeatsOfTheSameErrorAreOneRowWithACount(): void
    {
        $this->store(1_000)->add('hub', 'r1', 'op', 'E', 'a:1', 'same message');
        $this->store(2_000)->add('hub', 'r2', 'op', 'E', 'a:1', 'same message');
        $this->store(3_000)->add('hub', 'r3', 'op', 'E', 'a:1', 'same message');
        $rows = $this->store(4_000)->entries('hub', 50, null);
        self::assertCount(1, $rows);
        self::assertSame(3, $rows[0]['count']);
        self::assertSame(3000.0, $rows[0]['time'], 'time is the last time seen');
        self::assertSame(1000.0, $rows[0]['firstTime']);
        self::assertSame(3, $this->store(4_000)->apps()[0]['errorsTotal']);
    }

    public function testStoredFieldsGoThroughTheSameCleaningAsTheLogLines(): void
    {
        $this->store(1_000)->add("hub\nevil", "req\x00", "op\rname", "Exc\tClass", "a:1\n", "line one\r\nline two " . str_repeat('x', 900));
        $row = $this->store(2_000)->entries(null, 50, null)[0];
        self::assertSame('hub evil', $row['app']);
        self::assertStringNotContainsString("\n", $row['msg']);
        self::assertStringNotContainsString("\r", $row['msg']);
        self::assertLessThanOrEqual(500, mb_strlen($row['msg']));
        self::assertSame('op name', $row['op']);
        self::assertSame('Exc Class', $row['exc']);
    }
}
