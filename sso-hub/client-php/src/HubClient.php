<?php

declare(strict_types=1);

namespace PHPTer\SsoClient;

/**
 * Server-side client for a website that uses the hub (design §6.1, §6.4).
 *
 * Copy this file into a website as it is. It needs PHP 8.3 and no other dependencies.
 * Keep the site secret on the server only. Never send it to a browser or write it to logs.
 */
final class HubClient
{
    /** @var (callable(string, string, array<int, string>): string)|null test seam: url, body, headers => raw JSON */
    private $transport;

    /**
     * @param string $hubOrigin  e.g. https://sso.example.com (no trailing slash)
     * @param callable|null $transport replaces the HTTP call; used by tests
     */
    public function __construct(
        private readonly string $hubOrigin,
        private readonly string $siteId,
        private readonly string $siteSecret,
        ?callable $transport = null,
    ) {
        $this->transport = $transport;
    }

    /**
     * The URL to send the browser to when the person signs out of this website. It ends the hub session too, so
     * the next sign-in asks for the tag again. The hub then returns the browser to $returnUrl, which must be
     * this website's own address. Use this after clearing the website's own session.
     */
    public function signOutUrl(string $returnUrl): string
    {
        return $this->hubOrigin . '/signout?return=' . rawurlencode($returnUrl);
    }

    /**
     * Starts a sign-in. Redirect the browser to loginUrl. Keep $state in the website's own session.
     *
     * @return array{requestId: string, loginUrl: string, expiresAt: string}
     * @throws HubException
     */
    public function createLoginRequest(string $returnUrl, string $state): array
    {
        return $this->call(
            'mutation($returnUrl: String!, $state: String!) {
                createLoginRequest(returnUrl: $returnUrl, state: $state) { requestId loginUrl expiresAt }
            }',
            ['returnUrl' => $returnUrl, 'state' => $state],
            'createLoginRequest',
        );
    }

    /**
     * Creates a registration link for a new user (needs can_create_users). The link is written onto a tag.
     *
     * @return array{registrationUrl: string, expiresAt: string}
     */
    public function createUser(string $username): array
    {
        return $this->call(
            'mutation($username: String!) {
                createUser(username: $username) { registrationUrl expiresAt }
            }',
            ['username' => $username],
            'createUser',
        );
    }

    /**
     * Turns the one-time code from the return URL into the user. Call once per code.
     *
     * @return array{id: string, username: string}
     * @throws HubException FLOW_EXPIRED when the code is unknown, used, or too old
     */
    public function exchangeCode(string $code): array
    {
        return $this->call(
            'mutation($code: String!) { exchangeCode(code: $code) { id username } }',
            ['code' => $code],
            'exchangeCode',
        );
    }

    /** @return array{id: string, username: string}|null null if the user is unknown or disabled */
    public function getUser(string $userId): ?array
    {
        return $this->call(
            'query($userId: ID!) { getUser(userId: $userId) { id username } }',
            ['userId' => $userId],
            'getUser',
        );
    }

    /**
     * Checks the query string the hub sent back to the return URL.
     *
     * @param array<string, mixed> $query usually $_GET
     * @return string the one-time code
     * @throws HubException DENIED, STATE_MISMATCH or MISSING_CODE
     */
    public static function handleReturn(array $query, string $expectedState): string
    {
        if (isset($query['error'])) {
            throw new HubException('DENIED', 'Sign-in was not completed.');
        }
        $state = $query['state'] ?? null;
        if (!is_string($state) || $expectedState === '' || !hash_equals($expectedState, $state)) {
            throw new HubException('STATE_MISMATCH', 'The sign-in response does not match this session.');
        }
        $code = $query['code'] ?? null;
        if (!is_string($code) || $code === '') {
            throw new HubException('MISSING_CODE', 'The sign-in response has no code.');
        }

        return $code;
    }

    /** @param array<string, mixed> $variables */
    private function call(string $query, array $variables, string $field): mixed
    {
        $body = json_encode(['query' => $query, 'variables' => $variables], JSON_THROW_ON_ERROR);
        $headers = [
            'Content-Type: application/json',
            'x-phpter-csrf: 1',
            'Authorization: Bearer ' . $this->siteId . '.' . $this->siteSecret,
        ];
        $url = $this->hubOrigin . '/graphql';

        $raw = $this->transport !== null ? ($this->transport)($url, $body, $headers) : $this->post($url, $body, $headers);

        $json = json_decode($raw, true);
        if (!is_array($json)) {
            throw new HubException('BAD_RESPONSE', 'The hub sent an unreadable response.');
        }
        if (!empty($json['errors'])) {
            $error = $json['errors'][0];
            throw new HubException(
                (string) ($error['extensions']['code'] ?? 'INTERNAL'),
                (string) ($error['message'] ?? ''),
            );
        }

        return $json['data'][$field] ?? null;
    }

    /** @param array<int, string> $headers */
    private function post(string $url, string $body, array $headers): string
    {
        $context = stream_context_create(['http' => [
            'method' => 'POST',
            'header' => implode("\r\n", $headers),
            'content' => $body,
            'timeout' => 10,
            'ignore_errors' => true,
        ]]);
        $raw = @file_get_contents($url, false, $context);
        if ($raw === false) {
            throw new HubException('UNREACHABLE', 'The sign-in service could not be reached.');
        }

        return $raw;
    }
}
