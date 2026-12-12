<?php

declare(strict_types=1);

namespace PHPTer\SsoClient\Tests;

use PHPTer\SsoClient\HubClient;
use PHPTer\SsoClient\HubException;
use PHPUnit\Framework\TestCase;

final class HubClientTest extends TestCase
{
    /** @var list<array{url: string, body: string, headers: array<int, string>}> */
    private array $sent = [];

    /** @param array<string, mixed> $response */
    private function client(array $response): HubClient
    {
        return new HubClient('https://sso.example.com', 'SITEID', 'SITESECRET', function (string $url, string $body, array $headers) use ($response): string {
            $this->sent[] = ['url' => $url, 'body' => $body, 'headers' => $headers];

            return json_encode($response, JSON_THROW_ON_ERROR);
        });
    }

    public function testCreateLoginRequestSendsCredentialsAndReturnsLoginUrl(): void
    {
        $client = $this->client(['data' => ['createLoginRequest' => [
            'requestId' => 'req1', 'loginUrl' => 'https://sso.example.com/login?r=req1', 'expiresAt' => '2026-12-11T10:45:00Z',
        ]]]);

        $result = $client->createLoginRequest('https://site.example.net/return', 'state-0123456789abcdef');

        self::assertSame('https://sso.example.com/login?r=req1', $result['loginUrl']);
        self::assertSame('https://sso.example.com/graphql', $this->sent[0]['url']);
        self::assertContains('Authorization: Bearer SITEID.SITESECRET', $this->sent[0]['headers']);
        self::assertContains('x-phpter-csrf: 1', $this->sent[0]['headers']);
    }

    public function testCreateUserReturnsTheRegistrationLink(): void
    {
        $client = $this->client(['data' => ['createUser' => [
            'registrationUrl' => 'https://sso.example.com/register/abc', 'expiresAt' => '2026-12-12T10:30:00Z',
        ]]]);

        $result = $client->createUser('ada');

        self::assertSame('https://sso.example.com/register/abc', $result['registrationUrl']);
        self::assertStringContainsString('createUser(username: $username)', $this->sent[0]['body']);
        self::assertContains('Authorization: Bearer SITEID.SITESECRET', $this->sent[0]['headers']);
    }

    public function testExchangeCodeReturnsTheUser(): void
    {
        $client = $this->client(['data' => ['exchangeCode' => ['id' => 'u1', 'username' => 'darren']]]);

        self::assertSame(['id' => 'u1', 'username' => 'darren'], $client->exchangeCode('code'));
    }

    public function testGetUserReturnsNullWhenDisabled(): void
    {
        $client = $this->client(['data' => ['getUser' => null]]);

        self::assertNull($client->getUser('u1'));
    }

    public function testHubErrorsBecomeHubExceptionsWithTheCode(): void
    {
        $client = $this->client(['errors' => [['message' => 'x', 'extensions' => ['code' => 'FLOW_EXPIRED']]]]);

        try {
            $client->exchangeCode('code');
            self::fail('expected HubException');
        } catch (HubException $e) {
            self::assertSame('FLOW_EXPIRED', $e->errorCode);
        }
    }

    public function testUnreadableResponseIsAnError(): void
    {
        $client = new HubClient('https://sso.example.com', 'SITEID', 'SITESECRET', fn () => '<html>oops</html>');

        $this->expectException(HubException::class);
        $client->getUser('u1');
    }

    public function testHandleReturnAcceptsMatchingState(): void
    {
        self::assertSame('abc', HubClient::handleReturn(['code' => 'abc', 'state' => 'S-0123456789abcdef'], 'S-0123456789abcdef'));
    }

    /** @return iterable<string, array{array<string, string>, string}> */
    public static function badReturns(): iterable
    {
        yield 'state mismatch' => [['code' => 'abc', 'state' => 'other'], 'STATE_MISMATCH'];
        yield 'no state' => [['code' => 'abc'], 'STATE_MISMATCH'];
        yield 'no code' => [['state' => 'S-0123456789abcdef'], 'MISSING_CODE'];
        yield 'user denied' => [['error' => 'access_denied', 'state' => 'S-0123456789abcdef'], 'DENIED'];
    }

    /**
     * @param array<string, string> $query
     */
    #[\PHPUnit\Framework\Attributes\DataProvider('badReturns')]
    public function testHandleReturnRejectsBadResponses(array $query, string $code): void
    {
        try {
            HubClient::handleReturn($query, 'S-0123456789abcdef');
            self::fail('expected HubException');
        } catch (HubException $e) {
            self::assertSame($code, $e->errorCode);
        }
    }
}
