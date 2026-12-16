<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Tests;

use PHPTer\SsoHub\Config;
use PHPTer\SsoHub\Http\App;
use PHPTer\SsoHub\Tests\Support\DbTestCase;
use Slim\Psr7\Factory\ServerRequestFactory;
use Slim\Psr7\Factory\StreamFactory;

final class HttpAppTest extends DbTestCase
{
    private const FIXTURE_DIST = __DIR__ . '/fixtures/dist';

    private function app(string $webDist = self::FIXTURE_DIST, bool $secure = true): \Slim\App
    {
        $config = new Config(self::HUB, $this->peppers(), 24, 3, 2, $secure, $webDist);

        return App::build($config, $this->pdo, $this->clock);
    }

    private function graphql(string $json, array $headers = [], array $cookies = [], string $origin = self::HUB): \Psr\Http\Message\ResponseInterface
    {
        $request = (new ServerRequestFactory())->createServerRequest('POST', self::HUB . '/graphql', [
            'REMOTE_ADDR' => '203.0.113.5',
        ])
            ->withHeader('Content-Type', 'application/json')
            ->withBody((new StreamFactory())->createStream($json))
            ->withCookieParams($cookies);

        if ($origin !== '') {
            $request = $request->withHeader('Origin', $origin);
        }
        foreach ($headers as $name => $value) {
            $request = $request->withHeader($name, $value);
        }

        return $this->app()->handle($request);
    }

    private function get(string $path, string $webDist = self::FIXTURE_DIST): \Psr\Http\Message\ResponseInterface
    {
        $request = (new ServerRequestFactory())->createServerRequest('GET', self::HUB . $path, [
            'REMOTE_ADDR' => '203.0.113.5',
        ]);

        return $this->app($webDist)->handle($request);
    }

    private const ME = '{"query":"{ me { id } }"}';

    public function testGraphqlRequiresTheCsrfHeader(): void
    {
        $response = $this->graphql(self::ME);

        self::assertSame(403, $response->getStatusCode());
    }

    public function testAuthenticatedSiteCanCallIngestLogsThroughTheRoute(): void
    {
        [$id, $secret] = $this->addSite('AAAAAAAAAAAAAAAAAAAAAA', ['https://site.example.net/hub-callback.php']);
        $body = json_encode([
            'query' => 'mutation($batch: LogBatchInput!) { ingestLogs(batch: $batch) { accepted duplicate rejected } }',
            'variables' => ['batch' => ['v' => 1, 'events' => [[
                'eid' => str_repeat('d', 32), 'level' => 'error', 'msg' => 'route test',
            ]]]],
        ], JSON_THROW_ON_ERROR);

        $response = $this->graphql((string) $body, ['x-phpter-csrf' => '1', 'Authorization' => "Bearer {$id}.{$secret}"]);

        self::assertSame(200, $response->getStatusCode());
        $decoded = json_decode((string) $response->getBody(), true);
        self::assertArrayNotHasKey('errors', $decoded);
        self::assertSame(['accepted' => 1, 'duplicate' => 0, 'rejected' => 0], $decoded['data']['ingestLogs']);
    }

    public function testQrDecodeNeedsTheCsrfHeader(): void
    {
        $request = (new ServerRequestFactory())->createServerRequest('POST', self::HUB . '/qr-decode', ['REMOTE_ADDR' => '203.0.113.5'])
            ->withHeader('Content-Type', 'image/png')
            ->withBody((new StreamFactory())->createStream('x'));
        self::assertSame(403, $this->app()->handle($request)->getStatusCode());
    }

    public function testQrDecodeNeedsASignedInUser(): void
    {
        $request = (new ServerRequestFactory())->createServerRequest('POST', self::HUB . '/qr-decode', ['REMOTE_ADDR' => '203.0.113.5'])
            ->withHeader('Content-Type', 'image/png')
            ->withHeader('x-phpter-csrf', '1')
            ->withBody((new StreamFactory())->createStream('x'));
        self::assertSame(401, $this->app()->handle($request)->getStatusCode());
    }

    public function testGraphqlRejectsAnotherOrigin(): void
    {
        $response = $this->graphql(self::ME, ['x-phpter-csrf' => '1'], origin: 'https://evil.example.net');

        self::assertSame(403, $response->getStatusCode());
    }

    public function testGraphqlAcceptsSameOriginWithCsrfHeader(): void
    {
        $response = $this->graphql(self::ME, ['x-phpter-csrf' => '1']);

        self::assertSame(200, $response->getStatusCode());
        self::assertSame(['data' => ['me' => null]], json_decode((string) $response->getBody(), true));
        self::assertSame('no-store', $response->getHeaderLine('Cache-Control'));
    }

    public function testGraphqlWithoutOriginHeaderIsAllowedWhenCsrfHeaderIsSet(): void
    {
        // Same-origin GET-style tooling may omit Origin; the custom header still forces a same-site request.
        $response = $this->graphql(self::ME, ['x-phpter-csrf' => '1'], origin: '');

        self::assertSame(200, $response->getStatusCode());
    }

    public function testBodyLimitIsEnforced(): void
    {
        $huge = '{"query":"' . str_repeat('a', 70000) . '"}';

        $response = $this->graphql($huge, ['x-phpter-csrf' => '1']);

        self::assertSame(413, $response->getStatusCode());
    }

    public function testNonGraphqlBodyIsRejected(): void
    {
        $response = $this->graphql('not json', ['x-phpter-csrf' => '1']);

        self::assertSame(400, $response->getStatusCode());
    }

    public function testVerifyTagSetsHttpOnlySessionCookie(): void
    {
        $this->addWebsite();
        $this->addUser();
        $json = json_encode([
            'query' => 'mutation($input: TagProofInput!) { verifyTag(input: $input) { signedIn } }',
            'variables' => ['input' => [
                'formatVersion' => 1,
                'keyId' => 'a7',
                'secret' => rtrim(strtr(base64_encode($this->secret), '+/', '-_'), '='),
            ]],
        ]);

        $response = $this->graphql($json, ['x-phpter-csrf' => '1']);

        $cookie = $response->getHeaderLine('Set-Cookie');
        self::assertStringStartsWith('__Host-phpter_sid=', $cookie);
        self::assertStringContainsString('Path=/', $cookie);
        self::assertStringContainsString('HttpOnly', $cookie);
        self::assertStringContainsString('SameSite=Lax', $cookie);
        self::assertStringContainsString('Secure', $cookie);
        self::assertStringContainsString('Max-Age=86400', $cookie);
    }

    public function testInsecureDevCookieDropsTheHostPrefix(): void
    {
        $config = new Config(self::HUB, $this->peppers(), 24, 3, 2, false, self::FIXTURE_DIST);
        $request = (new ServerRequestFactory())->createServerRequest('POST', self::HUB . '/graphql', [
            'REMOTE_ADDR' => '203.0.113.5',
        ])->withHeader('x-phpter-csrf', '1')
            ->withBody((new StreamFactory())->createStream('{"query":"mutation { logout }"}'));

        $response = App::build($config, $this->pdo, $this->clock)->handle($request);

        self::assertStringStartsWith('phpter_sid=', $response->getHeaderLine('Set-Cookie'));
        self::assertStringNotContainsString('Secure', $response->getHeaderLine('Set-Cookie'));
    }

    public function testGraphqlGetIsNotAllowed(): void
    {
        $request = (new ServerRequestFactory())->createServerRequest('GET', self::HUB . '/graphql');

        self::assertSame(405, $this->app()->handle($request)->getStatusCode());
    }

    public function testLoginPageIsServedWithStrictHeaders(): void
    {
        $response = $this->get('/login');

        self::assertSame(200, $response->getStatusCode());
        self::assertStringContainsString('fixture', (string) $response->getBody());
        self::assertSame('no-store', $response->getHeaderLine('Cache-Control'));
        self::assertSame('no-referrer', $response->getHeaderLine('Referrer-Policy'));
        self::assertStringContainsString("default-src 'self'", $response->getHeaderLine('Content-Security-Policy'));
        self::assertStringContainsString("frame-ancestors 'none'", $response->getHeaderLine('Content-Security-Policy'));
    }

    public function testTagLandingPathIsServedTheSameWay(): void
    {
        $response = $this->get('/t/1a7');

        self::assertSame(200, $response->getStatusCode());
        self::assertStringContainsString('fixture', (string) $response->getBody());
    }

    public function testMissingBuildGivesServiceUnavailable(): void
    {
        $response = $this->get('/login', webDist: '/nonexistent-dist-folder');

        self::assertSame(503, $response->getStatusCode());
    }

    public function testStaticAssetsAreServed(): void
    {
        $response = $this->get('/main.js');

        self::assertSame(200, $response->getStatusCode());
        self::assertSame('text/javascript; charset=utf-8', $response->getHeaderLine('Content-Type'));
    }

    public function testPathTraversalDoesNotEscapeTheBuildFolder(): void
    {
        $response = $this->get('/%2e%2e/%2e%2e/composer.json');

        self::assertStringNotContainsString('"require"', (string) $response->getBody());
        self::assertStringContainsString('fixture', (string) $response->getBody());
    }

    public function testEnvZeroIsAValueNotAFallback(): void
    {
        putenv('HUB_ORIGIN=' . self::HUB);
        putenv('TAG_PEPPERS={"a7":"' . rtrim(strtr(base64_encode($this->pepper), '+/', '-_'), '=') . '"}');
        putenv('SECURE_COOKIES=0');
        putenv('SESSION_HOURS=0');
        try {
            $config = Config::fromEnv();
            self::assertFalse($config->secureCookies);
            self::assertSame(0, $config->sessionHours);
        } finally {
            putenv('HUB_ORIGIN');
            putenv('TAG_PEPPERS');
            putenv('SECURE_COOKIES');
            putenv('SESSION_HOURS');
        }
    }

    public function testHubUnderAPathPrefixServesItsRoutes(): void
    {
        $config = new Config('https://example.test/sso-test', $this->peppers(), 24, 3, 2, true, self::FIXTURE_DIST, 'phpter_sid_test');
        $app = App::build($config, $this->pdo, $this->clock);

        $page = $app->handle((new ServerRequestFactory())->createServerRequest('GET', 'https://example.test/sso-test/login'));
        self::assertSame(200, $page->getStatusCode());
        self::assertStringContainsString('fixture', (string) $page->getBody());

        $asset = $app->handle((new ServerRequestFactory())->createServerRequest('GET', 'https://example.test/sso-test/main.js'));
        self::assertSame(200, $asset->getStatusCode());

        $request = (new ServerRequestFactory())->createServerRequest('POST', 'https://example.test/sso-test/graphql', ['REMOTE_ADDR' => '203.0.113.5'])
            ->withHeader('x-phpter-csrf', '1')
            ->withHeader('Origin', 'https://example.test')
            ->withBody((new StreamFactory())->createStream('{"query":"{ me { id } }"}'));
        $response = $app->handle($request);
        self::assertSame(200, $response->getStatusCode());
        self::assertSame(['data' => ['me' => null]], json_decode((string) $response->getBody(), true));
    }

    public function testDeploymentCookieNameIsConfigurable(): void
    {
        $config = new Config(self::HUB, $this->peppers(), 24, 3, 2, true, self::FIXTURE_DIST, 'phpter_sid_test');
        $this->addWebsite();
        $this->addUser();
        $json = json_encode(['query' => 'mutation($i: TagProofInput!) { verifyTag(input: $i) { signedIn } }', 'variables' => ['i' => [
            'formatVersion' => 1, 'keyId' => 'a7', 'secret' => rtrim(strtr(base64_encode($this->secret), '+/', '-_'), '='),
        ]]]);
        $request = (new ServerRequestFactory())->createServerRequest('POST', self::HUB . '/graphql', ['REMOTE_ADDR' => '203.0.113.5'])
            ->withHeader('x-phpter-csrf', '1')
            ->withBody((new StreamFactory())->createStream($json));

        $cookie = App::build($config, $this->pdo, $this->clock)->handle($request)->getHeaderLine('Set-Cookie');

        self::assertStringStartsWith('__Host-phpter_sid_test=', $cookie);
    }

    public function testEnvFileProvidesSettingsAndSecretsStayOutOfTheServerConfig(): void
    {
        $path = dirname(__DIR__) . '/var/phpunit-hub.env'; // never the real deployment file
        file_put_contents($path, "# test settings\nHUB_ORIGIN=https://example.test/sso-test\nTAG_PEPPERS={\"a7\":\"" . rtrim(strtr(base64_encode($this->pepper), '+/', '-_'), '=') . "\"}\nCOOKIE_NAME=phpter_sid_test\nSQLITE_PATH=/srv/hub/test.sqlite\nWEB_DIST=" . self::FIXTURE_DIST . "\n");
        putenv('HUB_ORIGIN');
        putenv('TAG_PEPPERS');
        putenv('COOKIE_NAME');
        $_SERVER['HUB_ENV_FILE'] = $path;
        try {
            $config = \PHPTer\SsoHub\Config::fromEnv();
            self::assertSame('https://example.test/sso-test', $config->hubOrigin);
            self::assertSame('/sso-test', $config->basePath());
            self::assertSame('phpter_sid_test', $config->cookieName);
            self::assertSame($this->pepper, $config->peppers['a7']);
            self::assertSame('/srv/hub/test.sqlite', \PHPTer\SsoHub\Config::setting('SQLITE_PATH', '/unused'));
        } finally {
            unset($_SERVER['HUB_ENV_FILE']);
            @unlink($path);
        }
    }

    public function testIntrospectionIsOffUnlessTheConfigAllowsIt(): void
    {
        $query = '{"query":"{ __schema { queryType { name } } }"}';

        $off = new Config(self::HUB, $this->peppers(), 24, 3, 2, false, self::FIXTURE_DIST, 'phpter_sid', false);
        $response = (string) App::build($off, $this->pdo, $this->clock)->handle($this->graphqlRequest($query))->getBody();
        self::assertStringContainsString('ntrospection', $response);
        self::assertStringNotContainsString('"queryType"', $response);

        $on = new Config(self::HUB, $this->peppers(), 24, 3, 2, false, self::FIXTURE_DIST, 'phpter_sid', true);
        $response = (string) App::build($on, $this->pdo, $this->clock)->handle($this->graphqlRequest($query))->getBody();
        self::assertStringContainsString('"queryType"', $response);

        App::build($off, $this->pdo, $this->clock); // leave the global rule as production has it
    }

    public function testQueryDepthLimitIsRegistered(): void
    {
        App::build(new Config(self::HUB, $this->peppers(), 24, 3, 2, false, self::FIXTURE_DIST), $this->pdo, $this->clock);

        $rule = \GraphQL\Validator\DocumentValidator::getRule(\GraphQL\Validator\Rules\QueryDepth::class);
        self::assertInstanceOf(\GraphQL\Validator\Rules\QueryDepth::class, $rule);
    }

    private function graphqlRequest(string $json): \Psr\Http\Message\ServerRequestInterface
    {
        return (new ServerRequestFactory())->createServerRequest('POST', self::HUB . '/graphql', ['REMOTE_ADDR' => '203.0.113.5'])
            ->withHeader('x-phpter-csrf', '1')
            ->withBody((new StreamFactory())->createStream($json));
    }

    private function backupRequest(string $method, string $path, array $cookies = [], array $headers = [], string $body = ''): \Psr\Http\Message\ResponseInterface
    {
        $request = (new ServerRequestFactory())->createServerRequest($method, self::HUB . $path, ['REMOTE_ADDR' => '203.0.113.5'])
            ->withBody((new StreamFactory())->createStream($body))
            ->withCookieParams($cookies);
        foreach ($headers as $name => $value) {
            $request = $request->withHeader($name, $value);
        }

        return $this->app()->handle($request);
    }

    /** Points the backup folders at a temp folder for one test, so nothing is written into var/. */
    private function backupFolders(): string
    {
        $dir = dirname(__DIR__) . '/var/test-backups/http-' . bin2hex(random_bytes(4));
        putenv('BACKUP_DIR=' . $dir . '/backups');
        putenv('RESTORE_DIR=' . $dir . '/restores');
        mkdir($dir, 0700, true);
        file_put_contents($dir . '/hub.env', "TAG_PEPPERS={\"a7\":\"test\"}\n");
        putenv('HUB_ENV_FILE=' . $dir . '/hub.env');

        return $dir;
    }

    private function signedInAs(bool $admin): string
    {
        $this->addWebsite('site1', 'Site One');
        $this->addUser('someone', 'someone');
        $this->pdo->exec('UPDATE users SET is_admin = ' . ($admin ? '1' : '0') . " WHERE id = 'someone'");

        return (new \PHPTer\SsoHub\Auth\SessionService($this->pdo, $this->clock, 24))->create('someone');
    }

    public function testBackupRoutesNeedTheCsrfHeaderAndAnAdminSession(): void
    {
        $dir = $this->backupFolders();
        self::assertSame(403, $this->backupRequest('POST', '/backups')->getStatusCode());
        self::assertSame(401, $this->backupRequest('POST', '/backups', [], ['x-phpter-csrf' => '1'])->getStatusCode());
        $token = $this->signedInAs(false);
        self::assertSame(403, $this->backupRequest('POST', '/backups', ['__Host-phpter_sid' => $token], ['x-phpter-csrf' => '1'])->getStatusCode());
        $this->removeTree($dir);
    }

    public function testAdminCanBackUpAndDownloadOnce(): void
    {
        $dir = $this->backupFolders();
        $token = $this->signedInAs(true);
        $cookies = ['__Host-phpter_sid' => $token];
        $made = $this->backupRequest('POST', '/backups', $cookies, ['x-phpter-csrf' => '1']);
        self::assertSame(200, $made->getStatusCode());
        $id = json_decode((string) $made->getBody(), true)['id'];
        self::assertTrue(\PHPTer\SsoHub\Support\Uuid7::isValid($id));

        $got = $this->backupRequest('GET', '/backups/' . $id, $cookies, ['x-phpter-csrf' => '1']);
        self::assertSame(200, $got->getStatusCode());
        self::assertStringStartsWith('PK', (string) $got->getBody());
        self::assertStringContainsString($id . '.zip', $got->getHeaderLine('Content-Disposition'));
        self::assertSame(400, $this->backupRequest('GET', '/backups/' . $id, $cookies, ['x-phpter-csrf' => '1'])->getStatusCode());
        // A path that is not a backup id never reaches the download (it gets the normal page fallback).
        $trick = $this->backupRequest('GET', '/backups/..%2Fsecret', $cookies, ['x-phpter-csrf' => '1']);
        self::assertStringNotContainsString('zip', $trick->getHeaderLine('Content-Type'));

        putenv('BACKUP_DIR');
        putenv('RESTORE_DIR');
        putenv('HUB_ENV_FILE');
        $this->removeTree($dir);
    }

    private function removeTree(string $dir): void
    {
        if (!is_dir($dir)) {
            return;
        }
        $it = new \RecursiveIteratorIterator(new \RecursiveDirectoryIterator($dir, \FilesystemIterator::SKIP_DOTS), \RecursiveIteratorIterator::CHILD_FIRST);
        foreach ($it as $f) {
            $f->isDir() ? rmdir($f->getPathname()) : unlink($f->getPathname());
        }
        rmdir($dir);
    }

    public function testSignOutEndsTheHubSessionAndReturnsToARegisteredWebsite(): void
    {
        $this->addSite('siteA', ['https://site.example.net/hub-callback.php']);
        $request = (new ServerRequestFactory())->createServerRequest('GET', 'https://example.test/signout?return=' . rawurlencode('https://site.example.net/index.php'));
        $response = $this->app()->handle($request);

        self::assertSame(302, $response->getStatusCode());
        self::assertSame('https://site.example.net/index.php', $response->getHeaderLine('Location'));
        self::assertStringContainsString('phpter_sid=;', $response->getHeaderLine('Set-Cookie'));
    }

    public function testSignOutRefusesAnUnregisteredReturnAndGoesToSignIn(): void
    {
        $this->addSite('siteA', ['https://site.example.net/hub-callback.php']);
        $request = (new ServerRequestFactory())->createServerRequest('GET', 'https://example.test/signout?return=' . rawurlencode('https://evil.example/'));
        $response = $this->app()->handle($request);

        self::assertSame(302, $response->getStatusCode());
        self::assertSame('/login', $response->getHeaderLine('Location'));
    }
}
