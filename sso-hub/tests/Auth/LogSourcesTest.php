<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Tests\Auth;

use PHPTer\SsoHub\Auth\LogSources;
use PHPTer\SsoHub\Support\FixedClock;
use PHPTer\SsoHub\Tests\Support\DbTestCase;

final class LogSourcesTest extends DbTestCase
{
    private function sources(): LogSources
    {
        return new LogSources($this->pdo, new FixedClock(1_000));
    }

    public function testACreatedCredentialAuthenticatesAsItsName(): void
    {
        $credential = $this->sources()->create('phlebas');
        self::assertSame('phlebas', $this->sources()->authenticate('Bearer ' . $credential));
    }

    public function testAWrongSecretOrUnknownIdIsRefused(): void
    {
        $credential = $this->sources()->create('phlebas');
        [$id] = explode('.', $credential);
        self::assertNull($this->sources()->authenticate('Bearer ' . $id . '.' . str_repeat('A', 43)));
        self::assertNull($this->sources()->authenticate('Bearer ' . str_repeat('A', 22) . '.' . str_repeat('A', 43)));
        self::assertNull($this->sources()->authenticate('Basic abc'));
    }

    public function testADisabledSourceIsRefusedAtOnce(): void
    {
        $credential = $this->sources()->create('cairds');
        self::assertTrue($this->sources()->disable('cairds'));
        self::assertNull($this->sources()->authenticate('Bearer ' . $credential));
    }

    public function testNamesMustBeSimple(): void
    {
        $this->expectException(\InvalidArgumentException::class);
        $this->sources()->create('Bad Name');
    }
}
