<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Tests;

use GraphQL\GraphQL;
use PHPTer\SsoHub\Admin\WebsiteAdmin;
use PHPTer\SsoHub\Auth\RateLimiter;
use PHPTer\SsoHub\Auth\TagVerifier;
use PHPTer\SsoHub\Auth\SessionService;
use PHPTer\SsoHub\Flow\LoginService;
use PHPTer\SsoHub\Flow\QrFlow;
use PHPTer\SsoHub\Tests\Support\DbTestCase;
use PHPTer\SsoHub\Flow\RegistrationFlow;
use PHPTer\SsoHub\Flow\SiteFlow;
use PHPTer\SsoHub\Graphql\RequestContext;
use PHPTer\SsoHub\Graphql\Schema;

final class GraphqlTest extends DbTestCase
{
    private Schema $schemaFactory;
    private SessionService $sessions;

    private string $webDefaults;

    protected function tearDown(): void
    {
        if (is_file($this->webDefaults)) {
            unlink($this->webDefaults);
        }
        parent::tearDown();
    }

    protected function setUp(): void
    {
        parent::setUp();
        $this->addWebsite();
        $this->addUser();
        $this->sessions = new SessionService($this->pdo, $this->clock, 24);
        $login = new LoginService(
            $this->pdo,
            $this->verifier(),
            $this->sessions,
            new RateLimiter($this->pdo, $this->clock),
            $this->clock,
        );
        $sites = new SiteFlow($this->pdo, $this->clock, self::HUB, 3);
        $this->webDefaults = dirname(__DIR__) . '/var/web-defaults-test-' . getmypid() . '.json';
        $this->schemaFactory = new Schema(
            $this->pdo,
            $this->sessions,
            $login,
            $this->tagUrl(),
            $this->clock,
            $sites,
            new QrFlow($this->pdo, $this->clock, self::HUB, 2),
            new RateLimiter($this->pdo, $this->clock),
            new RegistrationFlow(
                $this->pdo,
                $this->clock,
                self::HUB,
                $this->verifier(),
                $this->peppers(),
                new RateLimiter($this->pdo, $this->clock),
            ),
            new \PHPTer\SsoHub\Flow\ProxyTapFlow($this->pdo, $this->clock, $login, new RateLimiter($this->pdo, $this->clock)),
            new \PHPTer\SsoHub\Flow\PreloadFlow($this->pdo, $this->clock, $this->peppers()),
            null,
            new \PHPTer\SsoHub\Admin\DefaultFolders($this->webDefaults),
        );
    }

    /** @param array<string, mixed> $variables */
    private function execute(string $query, array $variables, RequestContext $ctx): array
    {
        return GraphQL::executeQuery($this->schemaFactory->build(), $query, null, $ctx, $variables)->toArray();
    }

    private function tagInput(string $secret, string $kid = 'a7', int $version = 1): array
    {
        return ['formatVersion' => $version, 'keyId' => $kid, 'secret' => $this->encoded($secret)];
    }

    private function encoded(string $raw): string
    {
        return rtrim(strtr(base64_encode($raw), '+/', '-_'), '=');
    }

    private const VERIFY = 'mutation($input: TagProofInput!, $requestId: ID) {
        verifyTag(input: $input, requestId: $requestId) { signedIn redirectUrl user { id username } }
    }';

    public function testVerifyTagSignsInAndIssuesSessionToken(): void
    {
        $ctx = new RequestContext('203.0.113.5', null);

        $result = $this->execute(self::VERIFY, ['input' => $this->tagInput($this->secret)], $ctx);

        self::assertArrayNotHasKey('errors', $result);
        self::assertTrue($result['data']['verifyTag']['signedIn']);
        self::assertNull($result['data']['verifyTag']['redirectUrl']);
        self::assertSame(['id' => 'u1', 'username' => 'darren'], $result['data']['verifyTag']['user']);
        self::assertNotNull($ctx->issuedSessionToken);
    }

    public function testMeReturnsTheSignedInUser(): void
    {
        $token = $this->sessions->create('u1');

        $result = $this->execute('{ me { id username } }', [], new RequestContext('203.0.113.5', $token));

        self::assertSame(['me' => ['id' => 'u1', 'username' => 'darren']], $result['data']);
    }

    public function testMeIsNullWithoutSession(): void
    {
        $result = $this->execute('{ me { id } }', [], new RequestContext('203.0.113.5', null));

        self::assertSame(['me' => null], $result['data']);
    }

    public function testWrongTagReturnsAuthFailedOnly(): void
    {
        $result = $this->execute(
            self::VERIFY,
            ['input' => $this->tagInput(str_repeat("\x00", 45))],
            new RequestContext('203.0.113.5', null),
        );

        self::assertSame('AUTH_FAILED', $result['errors'][0]['extensions']['code']);
        self::assertSame('Sign-in failed.', $result['errors'][0]['message']);
    }

    public function testMalformedTagLooksLikeAWrongTag(): void
    {
        $bad = ['formatVersion' => 2, 'keyId' => 'A7', 'secret' => 'not base64!'];

        $result = $this->execute(self::VERIFY, ['input' => $bad], new RequestContext('203.0.113.5', null));

        self::assertSame('AUTH_FAILED', $result['errors'][0]['extensions']['code']);
    }

    private const INGEST = 'mutation($batch: LogBatchInput!) { ingestLogs(batch: $batch) { accepted duplicate rejected rejectedEids } }';

    public function testIngestLogsRefusesAnAnonymousRequest(): void
    {
        $ctx = new RequestContext('203.0.113.5', null);
        $batch = ['v' => 1, 'events' => [['eid' => str_repeat('a', 32), 'level' => 'error', 'msg' => 'x']]];
        $result = $this->execute(self::INGEST, ['batch' => $batch], $ctx);
        self::assertSame('AUTH_FAILED', $result['errors'][0]['extensions']['code'] ?? null);
    }

    public function testIngestLogsStoresAnEventFromALogSource(): void
    {
        $ctx = new RequestContext('203.0.113.5', null);
        $ctx->logSource = 'phlebas';
        $batch = ['v' => 1, 'events' => [['eid' => str_repeat('b', 32), 'level' => 'error', 'msg' => 'x']]];
        $result = $this->execute(self::INGEST, ['batch' => $batch], $ctx);
        self::assertSame(['accepted' => 1, 'duplicate' => 0, 'rejected' => 0, 'rejectedEids' => []], $result['data']['ingestLogs']);
    }

    public function testIngestLogsRefusesAnOversizedBatch(): void
    {
        $ctx = new RequestContext('203.0.113.5', null);
        $ctx->logSource = 'phlebas';
        $events = array_fill(0, 41, ['eid' => str_repeat('c', 32), 'level' => 'error', 'msg' => 'x']);
        $result = $this->execute(self::INGEST, ['batch' => ['v' => 1, 'events' => $events]], $ctx);
        self::assertSame('BATCH_TOO_LARGE', $result['errors'][0]['extensions']['code'] ?? null);
    }

    public function testLogoutClearsTheSessionCookie(): void
    {
        $token = $this->sessions->create('u1');
        $ctx = new RequestContext('203.0.113.5', $token);

        $result = $this->execute('mutation { logout }', [], $ctx);

        self::assertTrue($result['data']['logout']);
        self::assertTrue($ctx->clearSession);
        self::assertNull($this->sessions->userIdFor($token));
    }

    public function testLoginRequestShowsSiteNameAndExpiredStatus(): void
    {
        $this->addLoginRequest(expiresAt: self::NOW - 1);

        $result = $this->execute(
            'query($id: ID!) { loginRequest(id: $id) { siteName status } }',
            ['id' => 'req1'],
            new RequestContext('203.0.113.5', null),
        );

        self::assertSame(['siteName' => 'Site One', 'status' => 'expired'], $result['data']['loginRequest']);
    }

    public function testLoginRequestDoesNotExposeReturnUrl(): void
    {
        $this->addLoginRequest();

        $result = $this->execute(
            'query($id: ID!) { loginRequest(id: $id) { siteName status } }',
            ['id' => 'req1'],
            new RequestContext('203.0.113.5', null),
        );

        self::assertStringNotContainsString('site.example.net', json_encode($result, JSON_THROW_ON_ERROR));
    }

    public function testVerifyWithRequestRedirects(): void
    {
        $this->addLoginRequest();
        $ctx = new RequestContext('203.0.113.5', null);

        $result = $this->execute(self::VERIFY, ['input' => $this->tagInput($this->secret), 'requestId' => 'req1'], $ctx);

        self::assertStringStartsWith(self::RETURN_URL . '?code=', $result['data']['verifyTag']['redirectUrl']);
    }

    public function testAWebsiteSignInIssuesNoHubSession(): void
    {
        $this->addLoginRequest();
        $ctx = new RequestContext('203.0.113.5', null);

        $result = $this->execute(self::VERIFY, ['input' => $this->tagInput($this->secret), 'requestId' => 'req1'], $ctx);

        self::assertStringStartsWith(self::RETURN_URL . '?code=', $result['data']['verifyTag']['redirectUrl']);
        self::assertNull($ctx->issuedSessionToken);
        self::assertSame(0, $this->rowCount('hub_sessions'));
    }

    public function testContinueWithSessionNeedsASession(): void
    {
        $this->addLoginRequest();
        $result = $this->execute('mutation($id: ID!) { continueWithSession(requestId: $id) { signedIn } }', ['id' => 'req1'], new RequestContext('203.0.113.5', null));

        self::assertSame('UNAUTHENTICATED', $result['errors'][0]['extensions']['code']);
    }

    public function testQrLoginThroughGraphqlFromStartToApproval(): void
    {
        $this->addLoginRequest('req1');
        $desktop = new RequestContext('203.0.113.5', null);
        $started = $this->execute(
            'mutation($id: ID!) { startQrLogin(requestId: $id) { pollToken checkCode qrUrl } }',
            ['id' => 'req1'],
            $desktop,
        );
        $qr = $started['data']['startQrLogin'];
        self::assertSame(self::HUB . '/a/req1', $qr['qrUrl']);

        $info = $this->execute(
            'query($id: ID!) { loginRequest(id: $id) { siteName status checkCode } }',
            ['id' => 'req1'],
            $desktop,
        );
        self::assertSame($qr['checkCode'], $info['data']['loginRequest']['checkCode']);

        $phone = new RequestContext('198.51.100.9', null);
        $approved = $this->execute(
            'mutation($id: ID!, $i: TagProofInput!) { approveQrLogin(requestId: $id, input: $i) }',
            ['id' => 'req1', 'i' => $this->tagInput($this->secret)],
            $phone,
        );
        self::assertTrue($approved['data']['approveQrLogin']);

        $polled = $this->execute(
            'query($id: ID!, $p: String!) { qrStatus(requestId: $id, pollToken: $p) { status redirectUrl } }',
            ['id' => 'req1', 'p' => $qr['pollToken']],
            $desktop,
        );
        self::assertSame('approved', $polled['data']['qrStatus']['status']);
        self::assertStringStartsWith(self::RETURN_URL . '?code=', $polled['data']['qrStatus']['redirectUrl']);
    }

    public function testApproveQrLoginRefusesABadTagWithTheUniformError(): void
    {
        $this->addLoginRequest('req1');
        $this->execute('mutation($id: ID!) { startQrLogin(requestId: $id) { pollToken } }', ['id' => 'req1'], new RequestContext('203.0.113.5', null));

        $result = $this->execute(
            'mutation($id: ID!, $i: TagProofInput!) { approveQrLogin(requestId: $id, input: $i) }',
            ['id' => 'req1', 'i' => $this->tagInput(str_repeat("\x00", 45))],
            new RequestContext('198.51.100.9', null),
        );

        self::assertSame('AUTH_FAILED', $result['errors'][0]['extensions']['code']);
    }

    public function testQrStatusIsRateLimitedPerRequest(): void
    {
        $this->addLoginRequest('req1');
        $started = $this->execute('mutation($id: ID!) { startQrLogin(requestId: $id) { pollToken } }', ['id' => 'req1'], new RequestContext('203.0.113.5', null));
        $token = $started['data']['startQrLogin']['pollToken'];
        $query = 'query($id: ID!, $p: String!) { qrStatus(requestId: $id, pollToken: $p) { status } }';

        $last = null;
        for ($i = 0; $i <= QrFlow::POLL_LIMIT; $i++) {
            $last = $this->execute($query, ['id' => 'req1', 'p' => $token], new RequestContext('203.0.113.5', null));
        }

        self::assertSame('RATE_LIMITED', $last['errors'][0]['extensions']['code']);
    }

    /** A website's new accounts get the folders in the web defaults file, and the invite keeps them. */
    public function testAWebsiteAccountIsGivenTheWebDefaultFolders(): void
    {
        (new \PHPTer\SsoHub\Admin\DefaultFolders($this->webDefaults))->save([
            ['name' => 'Passwords', 'contains' => 'password'],
            ['name' => 'Notes', 'contains' => 'md'],
        ]);
        $this->addWebsite('site9', 'Nine');
        $this->pdo->exec("UPDATE websites SET can_create_users = 1 WHERE id = 'site9'");
        $site = new RequestContext('203.0.113.5', null);
        $site->websiteId = 'site9';

        $created = $this->execute('mutation($u: String!) { createUser(username: $u) { registrationUrl } }', ['u' => 'Grace'], $site);
        self::assertArrayNotHasKey('errors', $created);

        $row = $this->pdo->query('SELECT default_folders FROM registration_invites ORDER BY created_at DESC LIMIT 1')->fetch();
        self::assertSame(['Passwords', 'Notes'], array_column(json_decode((string) $row['default_folders'], true), 'name'));
    }

    public function testWebsiteCreatesAUserAndTheTagThenSignsIn(): void
    {
        $this->addWebsite('site9', 'Nine');
        $this->pdo->exec("UPDATE websites SET can_create_users = 1 WHERE id = 'site9'");
        $site = new RequestContext('203.0.113.5', null);
        $site->websiteId = 'site9';

        $anonymous = $this->execute('mutation { createUser(username: "ada") { registrationUrl } }', [], new RequestContext('203.0.113.5', null));
        self::assertSame('UNAUTHENTICATED', $anonymous['errors'][0]['extensions']['code'] ?? null);

        $created = $this->execute('mutation($u: String!) { createUser(username: $u) { registrationUrl expiresAt } }', ['u' => 'Ada'], $site);
        self::assertArrayNotHasKey('errors', $created);
        $url = $created['data']['createUser']['registrationUrl'];
        $token = substr($url, strrpos($url, '/') + 1);

        $info = $this->execute('query($t: String!) { registrationInvite(token: $t) { username siteName keyId formatVersion } }', ['t' => $token], new RequestContext('203.0.113.5', null));
        self::assertArrayNotHasKey('errors', $info);
        self::assertSame(['username' => 'Ada', 'siteName' => 'Nine', 'keyId' => 'a7', 'formatVersion' => 1], $info['data']['registrationInvite']);

        $secret = random_bytes(591);
        $done = $this->execute(
            'mutation($t: String!, $i: TagRegistrationInput!) { completeRegistration(token: $t, input: $i) { username } }',
            ['t' => $token, 'i' => ['formatVersion' => 1, 'keyId' => 'a7', 'secret' => $this->encoded($secret), 'model' => 'NTAG216']],
            new RequestContext('203.0.113.5', null),
        );
        self::assertArrayNotHasKey('errors', $done);
        self::assertSame('Ada', $done['data']['completeRegistration']['username']);

        $signedIn = $this->execute(self::VERIFY, ['input' => $this->tagInput($secret)], new RequestContext('203.0.113.5', null));
        self::assertArrayNotHasKey('errors', $signedIn);
        self::assertTrue($signedIn['data']['verifyTag']['signedIn']);
    }

    public function testAdminPagesNeedAnAdminAccount(): void
    {
        $this->addWebsite('siteA', 'Site A');
        $this->insertUser('plain', 'plainuser');
        $plain = $this->sessions->create('plain');

        $anonymous = $this->execute('{ adminWebsites { id } }', [], new RequestContext('203.0.113.5', null));
        self::assertSame('UNAUTHENTICATED', $anonymous['errors'][0]['extensions']['code'] ?? null);

        $notAdmin = $this->execute('{ adminUsers { id } }', [], new RequestContext('203.0.113.5', $plain));
        self::assertSame('FORBIDDEN', $notAdmin['errors'][0]['extensions']['code'] ?? null);
    }

    public function testAdminCanSeeAndChangeWebsitesAndUsers(): void
    {
        $this->addWebsite('siteA', 'Site A');
        $this->insertUser('boss', 'boss');
        $this->pdo->exec("UPDATE users SET is_admin = 1 WHERE id = 'boss'");
        $token = $this->sessions->create('boss');
        $ctx = new RequestContext('203.0.113.5', $token);

        $sites = $this->execute('{ adminWebsites { id name canCreateUsers disabled } }', [], $ctx);
        self::assertArrayNotHasKey('errors', $sites);
        $names = array_column($sites['data']['adminWebsites'], 'name');
        self::assertContains('Site A', $names);

        $off = $this->execute('mutation { setWebsiteEnabled(id: "siteA", enabled: false) }', [], $ctx);
        self::assertArrayNotHasKey('errors', $off);
        self::assertSame(1, (int) $this->pdo->query("SELECT COUNT(*) FROM websites WHERE id = 'siteA' AND deleted_at IS NOT NULL")->fetchColumn());

        $users = $this->execute('{ adminUsers { username isAdmin } }', [], $ctx);
        self::assertContains(['username' => 'boss', 'isAdmin' => true], $users['data']['adminUsers']);
    }

    public function testTheLastAdministratorCannotBeRemoved(): void
    {
        $this->addWebsite('siteA', 'Site A');
        $this->insertUser('boss', 'boss');
        $this->pdo->exec("UPDATE users SET is_admin = 1 WHERE id = 'boss'");
        $ctx = new RequestContext('203.0.113.5', $this->sessions->create('boss'));

        $result = $this->execute('mutation { setUserAdmin(userId: "boss", admin: false) }', [], $ctx);
        self::assertSame('BAD_USER_INPUT', $result['errors'][0]['extensions']['code'] ?? null);
    }

    /** A user with its own tag hash, so several can exist in one test. */
    private function insertUser(string $id, string $username): void
    {
        $this->pdo->prepare(
            'INSERT INTO users (id, username, username_norm, website_id, tag_format_version, tag_model, tag_pepper_kid, tag_secret_hash, created_at)
             VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)'
        )->execute([$id, $username, $username, 'siteA', 'NTAG216', 'a7', hash('sha256', $id), 1_700_000_000_000]);
    }

    public function testAdminCanRegisterAWebsiteAndSeeItsSecretOnce(): void
    {
        $this->addWebsite('siteA', 'Site A');
        $this->insertUser('boss', 'boss');
        $this->pdo->exec("UPDATE users SET is_admin = 1 WHERE id = 'boss'");
        $ctx = new RequestContext('203.0.113.5', $this->sessions->create('boss'));

        $result = $this->execute(
            'mutation($n: String!, $u: [String!]!) { addWebsite(name: $n, returnUrls: $u, canCreateUsers: true) { id secret } }',
            ['n' => 'New Site', 'u' => ['https://new.example.net/callback']],
            $ctx,
        );
        self::assertArrayNotHasKey('errors', $result);
        $added = $result['data']['addWebsite'];
        self::assertSame(1, (int) $this->pdo->query("SELECT can_create_users FROM websites WHERE id = '{$added['id']}'")->fetchColumn());

        $bad = $this->execute(
            'mutation($n: String!, $u: [String!]!) { addWebsite(name: $n, returnUrls: $u, canCreateUsers: false) { id } }',
            ['n' => 'Bad', 'u' => ['javascript:alert(1)']],
            $ctx,
        );
        self::assertSame('BAD_USER_INPUT', $bad['errors'][0]['extensions']['code'] ?? null);
    }

    public function testVaultStoresCiphertextAndKeepsUsersApart(): void
    {
        $this->addWebsite('siteA', 'Site A');
        $this->insertUser('alice', 'alice');
        $this->insertUser('bob', 'bob');
        $alice = new RequestContext('203.0.113.5', $this->sessions->create('alice'));
        $bob = new RequestContext('203.0.113.6', $this->sessions->create('bob'));
        $iv = 'AAAAAAAAAAAAAAAA';

        $setup = $this->execute('mutation($iv: String!, $ct: String!) { setVaultCheck(iv: $iv, ct: $ct) }', ['iv' => $iv, 'ct' => 'Y2hlY2tjaXBoZXJ0ZXh0'], $alice);
        self::assertArrayNotHasKey('errors', $setup);
        $again = $this->execute('mutation($iv: String!, $ct: String!) { setVaultCheck(iv: $iv, ct: $ct) }', ['iv' => $iv, 'ct' => 'Y2hlY2tjaXBoZXJ0ZXh0'], $alice);
        self::assertSame('BAD_USER_INPUT', $again['errors'][0]['extensions']['code'] ?? null);

        $saved = $this->execute('mutation($iv: String!, $ct: String!) { saveVaultEntry(iv: $iv, ct: $ct) { id } }', ['iv' => $iv, 'ct' => 'c2VjcmV0Y2lwaGVydGV4dA'], $alice);
        self::assertArrayNotHasKey('errors', $saved);
        $id = $saved['data']['saveVaultEntry']['id'];

        $stored = $this->pdo->query("SELECT ct FROM vault_entries WHERE id = '{$id}'")->fetchColumn();
        self::assertSame('c2VjcmV0Y2lwaGVydGV4dA', $stored);

        $bobSees = $this->execute('{ vaultEntries { total } }', [], $bob);
        self::assertSame(0, $bobSees['data']['vaultEntries']['total']);

        $bobDeletes = $this->execute('mutation($id: ID!) { deleteVaultEntry(id: $id) }', ['id' => $id], $bob);
        self::assertSame('BAD_USER_INPUT', $bobDeletes['errors'][0]['extensions']['code'] ?? null);

        $bad = $this->execute('mutation($iv: String!, $ct: String!) { saveVaultEntry(iv: $iv, ct: $ct) { id } }', ['iv' => 'short', 'ct' => 'x'], $alice);
        self::assertSame('BAD_USER_INPUT', $bad['errors'][0]['extensions']['code'] ?? null);
    }

    public function testAdminCanCreateAHubInviteAndOthersCannot(): void
    {
        $this->addWebsite('siteA', 'Site A');
        $this->insertUser('plain', 'plainuser');
        $this->insertUser('boss', 'boss');
        $this->pdo->exec("UPDATE users SET is_admin = 1 WHERE id = 'boss'");
        $query = 'mutation($u: String!) { createHubInvite(username: $u) { registrationUrl expiresAt } }';

        $denied = $this->execute($query, ['u' => 'newperson'], new RequestContext('203.0.113.5', $this->sessions->create('plain')));
        self::assertSame('FORBIDDEN', $denied['errors'][0]['extensions']['code'] ?? null);

        $ok = $this->execute($query, ['u' => 'newperson'], new RequestContext('203.0.113.5', $this->sessions->create('boss')));
        self::assertArrayNotHasKey('errors', $ok);
        self::assertStringContainsString('/register/', $ok['data']['createHubInvite']['registrationUrl']);
        self::assertSame(1, (int) $this->pdo->query("SELECT COUNT(*) FROM websites WHERE name = '" . WebsiteAdmin::BUILTIN_NAME . "'")->fetchColumn());
    }

    public function testProxyTapHandsTheKeyBackOnceAndOnlyToTheSameUser(): void
    {
        $pc = new RequestContext('203.0.113.5', $this->sessions->create('u1'));
        $phone = new RequestContext('198.51.100.9', null);
        $input = $this->tagInput($this->secret);

        $started = $this->execute('mutation($p: String!) { startProxyTap(purpose: $p) }', ['p' => 'vault'], $pc);
        self::assertArrayNotHasKey('errors', $started);
        $id = $started['data']['startProxyTap'];

        $info = $this->execute('query($id: ID!) { proxyTapInfo(id: $id) }', ['id' => $id], $phone);
        self::assertSame('vault', $info['data']['proxyTapInfo']);

        $none = $this->execute('query($id: ID!) { proxyTapResult(id: $id) }', ['id' => $id], $pc);
        self::assertNull($none['data']['proxyTapResult']);

        $blob = str_repeat('A', 64);
        $wrongTag = $this->execute(
            'mutation($id: ID!, $input: TagProofInput!, $blob: String!) { completeProxyTap(id: $id, input: $input, blob: $blob) }',
            ['id' => $id, 'input' => $this->tagInput(str_repeat('x', 45)), 'blob' => $blob],
            $phone,
        );
        self::assertArrayHasKey('errors', $wrongTag);

        $done = $this->execute(
            'mutation($id: ID!, $input: TagProofInput!, $blob: String!) { completeProxyTap(id: $id, input: $input, blob: $blob) }',
            ['id' => $id, 'input' => $input, 'blob' => $blob],
            $phone,
        );
        self::assertArrayNotHasKey('errors', $done);

        $got = $this->execute('query($id: ID!) { proxyTapResult(id: $id) }', ['id' => $id], $pc);
        self::assertSame($blob, $got['data']['proxyTapResult']);

        $again = $this->execute('query($id: ID!) { proxyTapResult(id: $id) }', ['id' => $id], $pc);
        self::assertSame('FLOW_EXPIRED', $again['errors'][0]['extensions']['code'] ?? null);
    }

    public function testABackupCanBeAuthorisedByADedicatedBackupKeyButNotByAnotherPlainUser(): void
    {
        $backupSecret = str_repeat('y', 45);
        $plainSecret = str_repeat('z', 45);
        $this->pdo->prepare(
            'INSERT INTO users (id, username, username_norm, website_id, tag_format_version, tag_model,
                tag_pepper_kid, tag_secret_hash, created_at, deleted_at, backup_key)
             VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, NULL, ?)'
        )->execute(['bk1', 'backup-1', 'backup-1', 'site1', 'NTAG213', 'a7', TagVerifier::digest($this->pepper, $backupSecret), 1, 1]);
        $this->pdo->prepare(
            'INSERT INTO users (id, username, username_norm, website_id, tag_format_version, tag_model,
                tag_pepper_kid, tag_secret_hash, created_at, deleted_at, backup_key)
             VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, NULL, ?)'
        )->execute(['pl1', 'plain-1', 'plain-1', 'site1', 'NTAG213', 'a7', TagVerifier::digest($this->pepper, $plainSecret), 1, 0]);

        $pc = new RequestContext('203.0.113.5', $this->sessions->create('u1'));
        $phone = new RequestContext('198.51.100.9', null);
        $blob = str_repeat('B', 64);

        $started = $this->execute('mutation($p: String!) { startProxyTap(purpose: $p) }', ['p' => 'backup'], $pc);
        $plainTry = $this->execute(
            'mutation($id: ID!, $input: TagProofInput!, $blob: String!) { completeProxyTap(id: $id, input: $input, blob: $blob) }',
            ['id' => $started['data']['startProxyTap'], 'input' => $this->tagInput($plainSecret), 'blob' => $blob],
            $phone,
        );
        self::assertArrayHasKey('errors', $plainTry, 'a plain user who is not the requester must not authorise a backup');

        $backupTry = $this->execute(
            'mutation($id: ID!, $input: TagProofInput!, $blob: String!) { completeProxyTap(id: $id, input: $input, blob: $blob) }',
            ['id' => $started['data']['startProxyTap'], 'input' => $this->tagInput($backupSecret), 'blob' => $blob],
            $phone,
        );
        self::assertArrayNotHasKey('errors', $backupTry, 'a dedicated backup key may authorise a backup');

        $got = $this->execute('query($id: ID!) { proxyTapResult(id: $id) }', ['id' => $started['data']['startProxyTap']], $pc);
        self::assertSame($blob, $got['data']['proxyTapResult']);
    }

    public function testAnAdminsOwnLoginTagCannotAuthoriseABackup(): void
    {
        $loginSecret = str_repeat('l', 45);
        $this->pdo->prepare(
            'INSERT INTO users (id, username, username_norm, website_id, tag_format_version, tag_model,
                tag_pepper_kid, tag_secret_hash, created_at, deleted_at, backup_key)
             VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, NULL, 0)'
        )->execute(['login-admin', 'login-admin', 'login-admin', 'site1', 'NTAG213', 'a7', TagVerifier::digest($this->pepper, $loginSecret), 1]);

        $pc = new RequestContext('203.0.113.8', $this->sessions->create('login-admin'));
        $phone = new RequestContext('198.51.100.11', null);
        $started = $this->execute('mutation($p: String!) { startProxyTap(purpose: $p) }', ['p' => 'backup'], $pc);
        $try = $this->execute(
            'mutation($id: ID!, $input: TagProofInput!, $blob: String!) { completeProxyTap(id: $id, input: $input, blob: $blob) }',
            ['id' => $started['data']['startProxyTap'], 'input' => $this->tagInput($loginSecret), 'blob' => str_repeat('E', 64)],
            $phone,
        );
        self::assertArrayHasKey('errors', $try, 'a backup needs a backup-key tag, not the requester\'s login tag');
    }

    public function testAMyDataBackupTapCanOnlyBeCompletedByTheAccountsOwnTag(): void
    {
        $ownerSecret = str_repeat('m', 45);
        $otherSecret = str_repeat('n', 45);
        foreach ([['own-md', $ownerSecret], ['other-md', $otherSecret]] as [$id, $secret]) {
            $this->pdo->prepare(
                'INSERT INTO users (id, username, username_norm, website_id, tag_format_version, tag_model,
                    tag_pepper_kid, tag_secret_hash, created_at, deleted_at, backup_key)
                 VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, NULL, 0)'
            )->execute([$id, $id, $id, 'site1', 'NTAG213', 'a7', TagVerifier::digest($this->pepper, $secret), 1]);
        }

        $owner = new RequestContext('203.0.113.7', $this->sessions->create('own-md'));
        $phone = new RequestContext('198.51.100.10', null);
        $blob = str_repeat('D', 64);

        $started = $this->execute('mutation($p: String!) { startProxyTap(purpose: $p) }', ['p' => 'mydata'], $owner);
        self::assertArrayNotHasKey("errors", $started, "the mydata purpose must be accepted");

        $otherTry = $this->execute(
            'mutation($id: ID!, $input: TagProofInput!, $blob: String!) { completeProxyTap(id: $id, input: $input, blob: $blob) }',
            ['id' => $started['data']['startProxyTap'], 'input' => $this->tagInput($otherSecret), 'blob' => $blob],
            $phone,
        );
        self::assertArrayHasKey('errors', $otherTry, 'another account must not complete a My Data backup tap');

        $ownTry = $this->execute(
            'mutation($id: ID!, $input: TagProofInput!, $blob: String!) { completeProxyTap(id: $id, input: $input, blob: $blob) }',
            ['id' => $started['data']['startProxyTap'], 'input' => $this->tagInput($ownerSecret), 'blob' => $blob],
            $phone,
        );
        self::assertArrayNotHasKey('errors', $ownTry, 'the account\'s own tag completes its My Data backup tap');
    }

    public function testAWaitingBrowserCompletesASiteSignInWithATapAndNoHubSession(): void
    {
        $this->addLoginRequest('req1');
        $phone = new RequestContext('203.0.113.5', null);
        $set = $this->execute('mutation($id: ID!) { expectTag(requestId: $id) }', ['id' => 'req1'], $phone);
        self::assertTrue($set['data']['expectTag']);
        self::assertNotNull($phone->issuedExpectation);

        $tag = new RequestContext('203.0.113.5', null);
        $tag->expectationToken = $phone->issuedExpectation;
        $waiting = $this->execute('query { expectedSignIn { siteName } }', [], $tag);
        self::assertNotEmpty($waiting['data']['expectedSignIn']['siteName']);

        $done = $this->execute(
            'mutation($input: TagProofInput!) { completeExpectedSignIn(input: $input) { signedIn redirectUrl } }',
            ['input' => $this->tagInput($this->secret)],
            $tag,
        );
        self::assertStringStartsWith(self::RETURN_URL . '?code=', $done['data']['completeExpectedSignIn']['redirectUrl']);
        self::assertTrue($tag->clearExpectation);
        self::assertSame(0, $this->rowCount('hub_sessions'));
    }

    public function testCompletingWithoutAWaitingBrowserIsRefused(): void
    {
        $this->addLoginRequest('req1');
        $result = $this->execute(
            'mutation($input: TagProofInput!) { completeExpectedSignIn(input: $input) { signedIn } }',
            ['input' => $this->tagInput($this->secret)],
            new RequestContext('203.0.113.5', null),
        );

        self::assertSame('FLOW_EXPIRED', $result['errors'][0]['extensions']['code']);
    }

    public function testMyDataItemsWithMillisecondTimesAreReturned(): void
    {
        $this->addWebsite('siteA', 'Site A');
        $this->insertUser('alice', 'alice');
        $alice = new RequestContext('203.0.113.5', $this->sessions->create('alice'));
        $iv = 'AAAAAAAAAAAAAAAA';
        $this->execute('mutation($iv: String!, $ct: String!) { setVaultCheck(iv: $iv, ct: $ct) }', ['iv' => $iv, 'ct' => 'Y2hlY2tjaXBoZXJ0ZXh0'], $alice);

        $saved = $this->execute(
            'mutation($id: ID, $parentId: ID, $kind: String!, $metaIv: String!, $metaCt: String!, $bodyIv: String, $bodyCt: String) { saveMyDataItem(id: $id, parentId: $parentId, kind: $kind, metaIv: $metaIv, metaCt: $metaCt, bodyIv: $bodyIv, bodyCt: $bodyCt) { id parentId kind metaIv metaCt createdAt updatedAt } }',
            ['id' => null, 'parentId' => null, 'kind' => 'folder', 'metaIv' => $iv, 'metaCt' => 'c2VjcmV0Y2lwaGVydGV4dA'],
            $alice,
        );
        self::assertArrayNotHasKey('errors', $saved, 'saving a folder must not fail on its timestamps');
        $folderId = $saved['data']['saveMyDataItem']['id'];

        $root = $this->execute('query($parentId: ID) { myDataList(parentId: $parentId) { id parentId kind metaIv metaCt createdAt updatedAt } }', ['parentId' => null], $alice);
        self::assertArrayNotHasKey('errors', $root, 'listing the root must not fail on its timestamps');
        self::assertSame($folderId, $root['data']['myDataList'][0]['id']);
        self::assertGreaterThan(2147483647, $root['data']['myDataList'][0]['createdAt'], 'a millisecond time is larger than 32 bits');

        $inside = $this->execute('query($parentId: ID) { myDataList(parentId: $parentId) { id } }', ['parentId' => $folderId], $alice);
        self::assertArrayNotHasKey('errors', $inside, 'a folder can be opened after it is created');
    }

    /** Software keys use the existing fields: saveVaultEntry(itemType: "software") and saveMyDataItem(contains: "software"). */
    public function testSoftwareKeysRoundTripThroughTheExistingVaultAndFolderFields(): void
    {
        $this->addWebsite('siteA', 'Site A');
        $this->insertUser('alice', 'alice');
        $alice = new RequestContext('203.0.113.5', $this->sessions->create('alice'));
        $iv = 'AAAAAAAAAAAAAAAA';
        $this->execute('mutation($iv: String!, $ct: String!) { setVaultCheck(iv: $iv, ct: $ct) }', ['iv' => $iv, 'ct' => 'Y2hlY2tjaXBoZXJ0ZXh0'], $alice);

        $folder = $this->execute(
            'mutation($metaIv: String!, $metaCt: String!) { saveMyDataItem(kind: "folder", metaIv: $metaIv, metaCt: $metaCt, contains: "software") { id contains } }',
            ['metaIv' => $iv, 'metaCt' => 'c2VjcmV0Y2lwaGVydGV4dA'],
            $alice,
        );
        self::assertArrayNotHasKey('errors', $folder);
        self::assertSame('software', $folder['data']['saveMyDataItem']['contains']);

        $entry = $this->execute(
            'mutation($iv: String!, $ct: String!, $parentId: ID) { saveVaultEntry(iv: $iv, ct: $ct, parentId: $parentId, apiKey: false, itemType: "software") { id parentId itemType apiKey expiresOn } }',
            ['iv' => $iv, 'ct' => 'c2VjcmV0Y2lwaGVydGV4dA', 'parentId' => $folder['data']['saveMyDataItem']['id']],
            $alice,
        );
        self::assertArrayNotHasKey('errors', $entry);
        self::assertSame('software', $entry['data']['saveVaultEntry']['itemType']);
        self::assertFalse($entry['data']['saveVaultEntry']['apiKey']);
        self::assertNull($entry['data']['saveVaultEntry']['expiresOn']);

        $listed = $this->execute('{ vaultEntries { total items { id itemType apiKey } } }', [], $alice);
        self::assertArrayNotHasKey('errors', $listed);
        self::assertSame('software', $listed['data']['vaultEntries']['items'][0]['itemType']);
    }
}
