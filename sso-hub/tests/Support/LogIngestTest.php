<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Tests\Support;

use PHPTer\SsoHub\Support\FixedClock;
use PHPTer\SsoHub\Support\LogIngest;
use PHPTer\SsoHub\Support\LogStore;

final class LogIngestTest extends DbTestCase
{
    const T0 = 1_000_000_000_000;
    const EID_A = '0123456789abcdef0123456789abcdef';
    const EID_B = 'fedcba9876543210fedcba9876543210';

    private function ingest(int $now = self::T0): LogIngest
    {
        $clock = new FixedClock($now);

        return new LogIngest($this->pdo, new LogStore($this->pdo, $clock), $clock);
    }

    private static function event(string $eid, array $extra = []): array
    {
        return array_merge(['eid' => $eid, 'level' => 'error', 'msg' => 'boom', 'op' => 'run', 'exc' => 'RuntimeException'], $extra);
    }

    public function testNewEventsAreAcceptedAndStoredUnderTheApp(): void
    {
        $result = $this->ingest()->ingest('phlebas', ['v' => 1, 'events' => [self::event(self::EID_A)]]);
        self::assertSame(['accepted' => 1, 'duplicate' => 0, 'rejected' => 0, 'rejectedEids' => []], $result);
        $rows = (new LogStore($this->pdo, new FixedClock(self::T0 + 1)))->entries('phlebas', 50, null);
        self::assertCount(1, $rows);
        self::assertSame('boom', $rows[0]['msg']);
    }

    public function testARetryOfAnAcceptedEventIsADuplicateAndStoredOnce(): void
    {
        $batch = ['v' => 1, 'events' => [self::event(self::EID_A)]];
        $this->ingest()->ingest('phlebas', $batch);
        $result = $this->ingest()->ingest('phlebas', $batch);
        self::assertSame(['accepted' => 0, 'duplicate' => 1, 'rejected' => 0, 'rejectedEids' => []], $result);
        $rows = (new LogStore($this->pdo, new FixedClock(self::T0 + 1)))->entries('phlebas', 50, null);
        self::assertSame(1, $rows[0]['count'] ?? 1);
    }

    public function testInvalidEventsAreRejectedByEventIdAndOthersStillAccepted(): void
    {
        $result = $this->ingest()->ingest('phlebas', ['v' => 1, 'events' => [
            self::event(self::EID_A),
            self::event('not-hex'),
            self::event(self::EID_B, ['level' => 'info']),
            self::event(self::EID_B, ['msg' => '   ']),
        ]]);
        self::assertSame(1, $result['accepted']);
        self::assertSame(3, $result['rejected']);
        self::assertSame(['not-hex', self::EID_B, self::EID_B], $result['rejectedEids']);
    }

    public function testEventsOlderThanSevenDaysAreRejected(): void
    {
        $old = gmdate('Y-m-d\TH:i:s\Z', intdiv(self::T0 - 8 * 86_400_000, 1000));
        $result = $this->ingest()->ingest('phlebas', ['v' => 1, 'events' => [self::event(self::EID_A, ['t' => $old])]]);
        self::assertSame(1, $result['rejected']);
    }

    public function testAnOutboxDropIsStoredAsAWarning(): void
    {
        $this->ingest()->ingest('phlebas', ['v' => 1, 'dropped' => 7, 'events' => []]);
        $rows = (new LogStore($this->pdo, new FixedClock(self::T0 + 1)))->entries('phlebas', 50, null);
        self::assertCount(1, $rows);
        self::assertSame('warning', $rows[0]['level']);
        self::assertStringContainsString('dropped 7', $rows[0]['msg']);
    }

    public function testRecordsOlderThanEightDaysAreForgotten(): void
    {
        $this->ingest()->ingest('phlebas', ['v' => 1, 'events' => [self::event(self::EID_A)]]);
        $later = self::T0 + 9 * 86_400_000;
        $result = $this->ingest($later)->ingest('phlebas', ['v' => 1, 'events' => [self::event(self::EID_A)]]);
        self::assertSame(1, $result['accepted'], 'an id forgotten after 8 days is accepted again');
    }
}
