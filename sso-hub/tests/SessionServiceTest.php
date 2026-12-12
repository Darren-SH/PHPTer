<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Tests;

use PHPTer\SsoHub\Auth\SessionService;
use PHPTer\SsoHub\Tests\Support\DbTestCase;

final class SessionServiceTest extends DbTestCase
{
    private SessionService $sessions;

    protected function setUp(): void
    {
        parent::setUp();
        $this->addWebsite();
        $this->addUser();
        $this->sessions = new SessionService($this->pdo, $this->clock, 24);
    }

    public function testSessionIsFoundUntilItExpires(): void
    {
        $token = $this->sessions->create('u1');

        self::assertSame('u1', $this->sessions->userIdFor($token));

        $this->clock->advance(24 * 3600_000 - 1);
        self::assertSame('u1', $this->sessions->userIdFor($token));

        $this->clock->advance(1);
        self::assertNull($this->sessions->userIdFor($token));
    }

    public function testOnlyTheHashOfTheTokenIsStored(): void
    {
        $token = $this->sessions->create('u1');
        $stored = $this->pdo->query('SELECT id_hash FROM hub_sessions')->fetchColumn();

        self::assertNotSame($token, $stored);
        self::assertSame(64, strlen((string) $stored));
    }

    public function testRevokeEndsTheSession(): void
    {
        $token = $this->sessions->create('u1');
        $this->sessions->revoke($token);

        self::assertNull($this->sessions->userIdFor($token));
    }

    public function testDeletedUserLosesTheirSessions(): void
    {
        $token = $this->sessions->create('u1');
        $this->pdo->exec('UPDATE users SET deleted_at = ' . self::NOW);

        self::assertNull($this->sessions->userIdFor($token));
    }

    public function testMissingOrUnknownTokenIsNull(): void
    {
        self::assertNull($this->sessions->userIdFor(null));
        self::assertNull($this->sessions->userIdFor(''));
        self::assertNull($this->sessions->userIdFor('not-a-session'));
    }
}
