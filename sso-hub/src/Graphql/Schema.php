<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Graphql;

use PHPTer\SsoHub\Support\Lang;
use GraphQL\Type\Definition\InputObjectType;
use GraphQL\Type\Definition\ObjectType;
use GraphQL\Type\Definition\Type;
use GraphQL\Type\Schema as GraphQLSchema;
use InvalidArgumentException;
use PHPTer\SsoHub\Admin\DefaultFolders;
use PHPTer\SsoHub\Admin\WebsiteAdmin;
use PHPTer\SsoHub\Flow\PreloadFlow;
use PHPTer\SsoHub\Flow\ProxyTapFlow;
use PHPTer\SsoHub\Auth\SessionService;
use PHPTer\SsoHub\Auth\TagUrl;
use PHPTer\SsoHub\Auth\RateLimiter;
use PHPTer\SsoHub\Support\LogIngest;
use PHPTer\SsoHub\Flow\LoginService;
use PHPTer\SsoHub\Flow\QrFlow;
use PHPTer\SsoHub\Flow\SignInExpectation;
use PHPTer\SsoHub\Flow\SiteHome;
use PHPTer\SsoHub\Flow\RegistrationFlow;
use PHPTer\SsoHub\Flow\SiteFlow;
use PHPTer\SsoHub\Support\AppError;
use PHPTer\SsoHub\Support\Clock;
use PHPTer\SsoHub\Support\LogStore;
use PHPTer\SsoHub\Vault\MyDataStore;
use PHPTer\SsoHub\Vault\SshKeyStore;
use PHPTer\SsoHub\Vault\VaultStore;
use PHPTer\SsoHub\Vault\ItemTypes;
use PDO;

/**
 * Browser-facing GraphQL schema (design §7). Website operations come in a later step.
 */
final class Schema
{
    private readonly DefaultFolders $defaultFolders;
    private readonly DefaultFolders $webDefaultFolders;

    public function __construct(
        private readonly PDO $pdo,
        private readonly SessionService $sessions,
        private readonly LoginService $login,
        private readonly TagUrl $tagUrl,
        private readonly Clock $clock,
        private readonly SiteFlow $sites,
        private readonly QrFlow $qr,
        private readonly RateLimiter $limiter,
        private readonly RegistrationFlow $registration,
        private readonly ProxyTapFlow $proxy,
        private readonly PreloadFlow $preload,
        ?DefaultFolders $defaultFolders = null,
        ?DefaultFolders $webDefaultFolders = null,
    ) {
        $this->defaultFolders = $defaultFolders ?? new DefaultFolders(dirname(__DIR__, 2) . '/var/default-folders.json');
        $this->webDefaultFolders = $webDefaultFolders ?? new DefaultFolders(dirname(__DIR__, 2) . '/var/default-folders-web.json');
    }

    public function build(): GraphQLSchema
    {
        $user = new ObjectType([
            'name' => 'User',
            'fields' => [
                'id' => Type::nonNull(Type::id()),
                'username' => Type::nonNull(Type::string()),
                'isAdmin' => Type::nonNull(Type::boolean()),
            ],
        ]);

        $cipher = new ObjectType([
            'name' => 'Cipher',
            'fields' => [
                'iv' => Type::nonNull(Type::string()),
                'ct' => Type::nonNull(Type::string()),
            ],
        ]);

        $vaultEntry = new ObjectType([
            'name' => 'VaultEntry',
            'fields' => [
                'id' => Type::nonNull(Type::id()),
                'parentId' => Type::id(),
                'iv' => Type::nonNull(Type::string()),
                'ct' => Type::nonNull(Type::string()),
                'apiKey' => Type::nonNull(Type::boolean()),
                'expiresOn' => Type::string(),
                'itemType' => Type::string(),
            ],
        ]);

        $vaultPage = new ObjectType([
            'name' => 'VaultPage',
            'fields' => [
                'total' => Type::nonNull(Type::int()),
                'items' => Type::nonNull(Type::listOf(Type::nonNull($vaultEntry))),
            ],
        ]);

        $myDataItem = new ObjectType([
            'name' => 'MyDataItem',
            'fields' => [
                'id' => Type::nonNull(Type::id()),
                'parentId' => Type::id(),
                'kind' => Type::nonNull(Type::string()),
                'metaIv' => Type::nonNull(Type::string()),
                'metaCt' => Type::nonNull(Type::string()),
                // Millisecond times are past the 32-bit range of GraphQL Int, so they are sent as Float (exact to 2^53).
                'createdAt' => Type::nonNull(Type::float()),
                'updatedAt' => Type::nonNull(Type::float()),
                // A folder's contents type, and a file's type. Plain values the hub checks when items are placed.
                'contains' => Type::string(),
                'fileType' => Type::string(),
            ],
        ]);
        $myDataBody = new ObjectType([
            'name' => 'MyDataBody',
            'fields' => [
                'iv' => Type::nonNull(Type::string()),
                'ct' => Type::nonNull(Type::string()),
            ],
        ]);

        $sshKey = new ObjectType([
            'name' => 'SshKey',
            'fields' => [
                'id' => Type::nonNull(Type::id()),
                'parentId' => Type::id(),
                'name' => Type::nonNull(Type::string()),
                'publicKey' => Type::nonNull(Type::string()),
                'iv' => Type::nonNull(Type::string()),
                'ct' => Type::nonNull(Type::string()),
            ],
        ]);

        $sshPage = new ObjectType([
            'name' => 'SshKeyPage',
            'fields' => [
                'total' => Type::nonNull(Type::int()),
                'items' => Type::nonNull(Type::listOf(Type::nonNull($sshKey))),
            ],
        ]);

        $adminWebsite = new ObjectType([
            'name' => 'AdminWebsite',
            'fields' => [
                'id' => Type::nonNull(Type::id()),
                'name' => Type::nonNull(Type::string()),
                'returnUrls' => Type::nonNull(Type::listOf(Type::nonNull(Type::string()))),
                'startUrl' => Type::string(),
                'homeUrl' => Type::string(),
                'canCreateUsers' => Type::nonNull(Type::boolean()),
                'disabled' => Type::nonNull(Type::boolean()),
            ],
        ]);

        $hubSite = new ObjectType([
            'name' => 'HubSite',
            'fields' => [
                'id' => Type::nonNull(Type::id()),
                'name' => Type::nonNull(Type::string()),
                'startUrl' => Type::nonNull(Type::string()),
                'homeUrl' => Type::string(),
            ],
        ]);

        $hubHome = new ObjectType([
            'name' => 'HubHome',
            'fields' => [
                'username' => Type::nonNull(Type::string()),
                'isAdmin' => Type::nonNull(Type::boolean()),
                'sites' => Type::nonNull(Type::listOf(Type::nonNull($hubSite))),
            ],
        ]);

        $expectedSignIn = new ObjectType([
            'name' => 'ExpectedSignIn',
            'fields' => [
                'siteName' => Type::nonNull(Type::string()),
            ],
        ]);

        $continued = new ObjectType([
            'name' => 'Continued',
            'fields' => [
                'signedIn' => Type::nonNull(Type::boolean()),
                'redirectUrl' => Type::nonNull(Type::string()),
            ],
        ]);

        $addedWebsite = new ObjectType([
            'name' => 'AddedWebsite',
            'fields' => [
                'id' => Type::nonNull(Type::id()),
                'secret' => Type::nonNull(Type::string()), // shown once
            ],
        ]);

        $adminUser = new ObjectType([
            'name' => 'AdminUser',
            'fields' => [
                'id' => Type::nonNull(Type::id()),
                'username' => Type::nonNull(Type::string()),
                'websiteName' => Type::string(),
                'isAdmin' => Type::nonNull(Type::boolean()),
            ],
        ]);

        $loginRequestInfo = new ObjectType([
            'name' => 'LoginRequestInfo',
            'fields' => [
                'siteName' => Type::string(), // null for a sign-in to the hub itself (design §6.6)
                'status' => Type::nonNull(Type::string()),
                'checkCode' => Type::string(), // only for QR requests (design §6.3)
            ],
        ]);

        $loginResult = new ObjectType([
            'name' => 'LoginResult',
            'fields' => [
                'signedIn' => Type::nonNull(Type::boolean()),
                'redirectUrl' => Type::string(),
                'user' => [
                    'type' => Type::nonNull($user),
                    'resolve' => fn (array $root): array => $this->userById($root['userId']) ?? [],
                ],
            ],
        ]);

        $siteUser = new ObjectType([
            'name' => 'SiteUser',
            'fields' => [
                'id' => Type::nonNull(Type::id()),
                'username' => Type::nonNull(Type::string()),
                // True only for hub admins. Set by the hub from its own record; a website cannot change it.
                'isAdmin' => Type::nonNull(Type::boolean()),
            ],
        ]);

        // Admin log browser. Times are milliseconds as Float (Int is 32-bit in GraphQL).
        $logApp = new ObjectType([
            'name' => 'LogApp',
            'fields' => [
                'name' => Type::nonNull(Type::string()),
                'errorsLast24h' => Type::nonNull(Type::int()),
                'errorsTotal' => Type::nonNull(Type::int()),
                'latestAt' => Type::nonNull(Type::float()),
            ],
        ]);
        // Apps send their logs with ingestLogs, using a log-source credential (see LogIngest).
        $logEvent = new InputObjectType([
            'name' => 'LogEventInput',
            'fields' => [
                'eid' => Type::nonNull(Type::string()),
                't' => Type::string(),
                'level' => Type::nonNull(Type::string()),
                'req' => Type::string(),
                'op' => Type::string(),
                'status' => Type::int(),
                'ms' => Type::int(),
                'exc' => Type::string(),
                'msg' => Type::nonNull(Type::string()),
                'at' => Type::string(),
            ],
        ]);
        $logBatch = new InputObjectType([
            'name' => 'LogBatchInput',
            'fields' => [
                'v' => Type::nonNull(Type::int()),
                'dropped' => Type::int(),
                'events' => Type::nonNull(Type::listOf(Type::nonNull($logEvent))),
            ],
        ]);
        $ingestResult = new ObjectType([
            'name' => 'IngestLogsResult',
            'fields' => [
                'accepted' => Type::nonNull(Type::int()),
                'duplicate' => Type::nonNull(Type::int()),
                'rejected' => Type::nonNull(Type::int()),
                'rejectedEids' => Type::nonNull(Type::listOf(Type::nonNull(Type::string()))),
            ],
        ]);
        $logEntry = new ObjectType([
            'name' => 'LogEntry',
            'fields' => [
                'id' => Type::nonNull(Type::id()),
                'time' => Type::nonNull(Type::float()),
                'firstTime' => Type::nonNull(Type::float()),
                'count' => Type::nonNull(Type::int()),
                'level' => Type::nonNull(Type::string()),
                'app' => Type::nonNull(Type::string()),
                'requestId' => Type::string(),
                'op' => Type::string(),
                'exc' => Type::string(),
                'msg' => Type::nonNull(Type::string()),
                'location' => Type::string(),
            ],
        ]);

        $createdLoginRequest = new ObjectType([
            'name' => 'CreatedLoginRequest',
            'fields' => [
                'requestId' => Type::nonNull(Type::id()),
                'loginUrl' => Type::nonNull(Type::string()),
                'expiresAt' => Type::nonNull(Type::string()), // ISO-8601 UTC (design §10 DateTime)
            ],
        ]);

        $qrLogin = new ObjectType([
            'name' => 'QrLogin',
            'fields' => [
                'pollToken' => Type::nonNull(Type::string()),
                'checkCode' => Type::nonNull(Type::string()),
                'qrUrl' => Type::nonNull(Type::string()),
            ],
        ]);

        $qrStatus = new ObjectType([
            'name' => 'QrStatus',
            'fields' => [
                'status' => Type::nonNull(Type::string()),
                'redirectUrl' => Type::string(),
            ],
        ]);

        $registrationLink = new ObjectType([
            'name' => 'RegistrationLink',
            'fields' => [
                'registrationUrl' => Type::nonNull(Type::string()),
                'expiresAt' => Type::nonNull(Type::string()),
            ],
        ]);

        $registrationInfo = new ObjectType([
            'name' => 'RegistrationInfo',
            'fields' => [
                'username' => Type::nonNull(Type::string()),
                'siteName' => Type::nonNull(Type::string()),
                'expiresAt' => Type::nonNull(Type::string()),
                'formatVersion' => Type::nonNull(Type::int()),
                'keyId' => Type::nonNull(Type::string()),
            ],
        ]);

        $registrationDone = new ObjectType([
            'name' => 'RegistrationDone',
            'fields' => [
                'username' => Type::nonNull(Type::string()),
            ],
        ]);

        $defaultFolder = new ObjectType([
            'name' => 'DefaultFolder',
            'fields' => [
                'name' => Type::nonNull(Type::string()),
                'contains' => Type::nonNull(Type::string()),
            ],
        ]);
        $defaultFolderInput = new InputObjectType([
            'name' => 'DefaultFolderInput',
            'fields' => [
                'name' => Type::nonNull(Type::string()),
                'contains' => Type::nonNull(Type::string()),
            ],
        ]);
        $tagRegistration = new InputObjectType([
            'name' => 'TagRegistrationInput',
            'fields' => [
                'formatVersion' => Type::nonNull(Type::int()),
                'keyId' => Type::nonNull(Type::string()),
                'secret' => Type::nonNull(Type::string()),
                'model' => Type::nonNull(Type::string()),
            ],
        ]);

        $tagKey = new ObjectType([
            'name' => 'TagKey',
            'fields' => [
                'formatVersion' => Type::nonNull(Type::int()),
                'keyId' => Type::nonNull(Type::string()),
            ],
        ]);

        $preloadedKey = new ObjectType([
            'name' => 'PreloadedKey',
            'fields' => [
                'id' => Type::nonNull(Type::id()),
                'status' => Type::nonNull(Type::string()),
                'createdAt' => Type::nonNull(Type::string()),
                'username' => Type::string(),
            ],
        ]);

        $preloadedAccount = new ObjectType([
            'name' => 'PreloadedAccount',
            'fields' => [
                'userId' => Type::nonNull(Type::id()),
                'username' => Type::nonNull(Type::string()),
            ],
        ]);

        $tagProof = new InputObjectType([
            'name' => 'TagProofInput',
            'fields' => [
                'formatVersion' => Type::nonNull(Type::int()),
                'keyId' => Type::nonNull(Type::string()),
                'secret' => Type::nonNull(Type::string()),
            ],
        ]);

        $query = new ObjectType([
            'name' => 'Query',
            'fields' => [
                'currentTagKey' => [
                    'type' => Type::nonNull($tagKey),
                    'resolve' => fn (mixed $root, array $args): array => [
                        'formatVersion' => RegistrationFlow::FORMAT_VERSION,
                        'keyId' => $this->registration->currentKeyId(),
                    ],
                ],
                'preloadedKeyStatus' => [
                    'type' => Type::nonNull(Type::boolean()),
                    'args' => ['input' => Type::nonNull($tagProof)],
                    'resolve' => fn (mixed $root, array $args): bool => $this->preload->isClaimable($this->proofFrom($args['input'])),
                ],
                'backupKeyTag' => [
                    'type' => Type::nonNull(Type::boolean()),
                    'args' => ['input' => Type::nonNull($tagProof)],
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): bool {
                        $this->requireAdmin($ctx);

                        return $this->preload->isBackupKeyTag($this->proofFrom($args['input']));
                    },
                ],
                'preloadedKeys' => [
                    'type' => Type::nonNull(Type::listOf(Type::nonNull($preloadedKey))),
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): array {
                        $this->requireAdmin($ctx);

                        return $this->preload->list($this->hubSiteId());
                    },
                ],
                'adminDefaultFolders' => [
                    'type' => Type::nonNull(Type::listOf(Type::nonNull($defaultFolder))),
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): array {
                        $this->requireAdmin($ctx);

                        return $this->defaultFolders->load();
                    },
                ],
                'adminWebDefaultFolders' => [
                    'type' => Type::nonNull(Type::listOf(Type::nonNull($defaultFolder))),
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): array {
                        $this->requireAdmin($ctx);

                        return $this->webDefaultFolders->load();
                    },
                ],
                'pendingDefaultFolders' => [
                    'type' => Type::nonNull(Type::listOf(Type::nonNull($defaultFolder))),
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): array {
                        $userId = $this->requireSession($ctx);

                        return $this->registration->pendingDefaults($userId);
                    },
                ],
                'registrationInvite' => [
                    'type' => $registrationInfo,
                    'args' => ['token' => Type::nonNull(Type::string())],
                    'resolve' => fn (mixed $root, array $args): array => $this->registration->inspect((string) $args['token']),
                ],
                'me' => [
                    'type' => $user,
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): ?array {
                        $userId = $this->sessions->userIdFor($ctx->sessionToken);

                        return $userId === null ? null : $this->userById($userId);
                    },
                ],
                'proxyTapInfo' => [
                    'type' => Type::nonNull(Type::string()),
                    'args' => ['id' => Type::nonNull(Type::id())],
                    'resolve' => fn (mixed $root, array $args): string => $this->proxy->purpose((string) $args['id']),
                ],
                'proxyTapResult' => [
                    'type' => Type::string(),
                    'args' => ['id' => Type::nonNull(Type::id())],
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): ?string {
                        return $this->proxy->result((string) $args['id'], $this->requireSession($ctx));
                    },
                ],
                'vaultCheck' => [
                    'type' => $cipher,
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): ?array {
                        return (new VaultStore($this->pdo, $this->clock))->check($this->requireSession($ctx));
                    },
                ],
                'vaultEntries' => [
                    'type' => Type::nonNull($vaultPage),
                    'args' => [
                        'offset' => Type::int(),
                        'limit' => Type::int(),
                    ],
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): array {
                        $userId = $this->requireSession($ctx);

                        return (new VaultStore($this->pdo, $this->clock))->page(
                            $userId,
                            (int) ($args['offset'] ?? 0),
                            (int) ($args['limit'] ?? 20),
                        );
                    },
                ],
                'myDataList' => [
                    'type' => Type::nonNull(Type::listOf(Type::nonNull($myDataItem))),
                    'args' => ['parentId' => Type::id()],
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): array {
                        $userId = $this->requireSession($ctx);

                        return $this->myDataCall(fn (MyDataStore $m) => $m->list($userId, isset($args['parentId']) ? (string) $args['parentId'] : null));
                    },
                ],
                'myDataBody' => [
                    'type' => Type::nonNull($myDataBody),
                    'args' => ['id' => Type::nonNull(Type::id())],
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): array {
                        $userId = $this->requireSession($ctx);

                        return $this->myDataCall(fn (MyDataStore $m) => $m->body($userId, (string) $args['id']));
                    },
                ],
                'sshKeys' => [
                    'type' => Type::nonNull($sshPage),
                    'args' => [
                        'offset' => Type::int(),
                        'limit' => Type::int(),
                    ],
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): array {
                        $userId = $this->requireSession($ctx);

                        return (new SshKeyStore($this->pdo, $this->clock))->page(
                            $userId,
                            (int) ($args['offset'] ?? 0),
                            (int) ($args['limit'] ?? 20),
                        );
                    },
                ],
                'adminWebsites' => [
                    'type' => Type::nonNull(Type::listOf(Type::nonNull($adminWebsite))),
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): array {
                        $this->requireAdmin($ctx);

                        return (new WebsiteAdmin($this->pdo, $this->clock))->list();
                    },
                ],
                'expectedSignIn' => [
                    'type' => $expectedSignIn,
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): ?array {
                        $requestId = (new SignInExpectation($this->pdo, $this->clock))->requestFor($ctx->expectationToken);
                        $name = $requestId === null ? null : $this->pendingSiteName($requestId);

                        return $name === null ? null : ['siteName' => $name];
                    },
                ],
                'hubHome' => [
                    'type' => Type::nonNull($hubHome),
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): array {
                        $userId = $this->requireSession($ctx);
                        $stmt = $this->pdo->prepare('SELECT username, is_admin FROM users WHERE id = ? AND deleted_at IS NULL');
                        $stmt->execute([$userId]);
                        $row = $stmt->fetch();
                        if ($row === false) {
                            throw new AppError('UNAUTHENTICATED', Lang::t('errors.signInFirst'));
                        }

                        return [
                            'username' => (string) $row['username'],
                            'isAdmin' => (int) $row['is_admin'] === 1,
                            'sites' => (new SiteHome($this->pdo, $this->clock))->sites($userId),
                        ];
                    },
                ],
                'logApps' => [
                    'type' => Type::nonNull(Type::listOf(Type::nonNull($logApp))),
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): array {
                        $this->requireAdmin($ctx);

                        return (new LogStore($this->pdo, $this->clock))->apps();
                    },
                ],
                'logEntries' => [
                    'type' => Type::nonNull(Type::listOf(Type::nonNull($logEntry))),
                    'args' => [
                        'app' => Type::nonNull(Type::string()),
                        'limit' => ['type' => Type::int(), 'defaultValue' => 50],
                        'before' => Type::float(),
                        'beforeId' => Type::id(),
                    ],
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): array {
                        $this->requireAdmin($ctx);

                        return (new LogStore($this->pdo, $this->clock))->entries(
                            (string) $args['app'],
                            (int) ($args['limit'] ?? 50),
                            isset($args['before']) ? (float) $args['before'] : null,
                            isset($args['beforeId']) ? (string) $args['beforeId'] : null,
                        );
                    },
                ],
                'adminUsers' => [
                    'type' => Type::nonNull(Type::listOf(Type::nonNull($adminUser))),
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): array {
                        $this->requireAdmin($ctx);

                        return (new WebsiteAdmin($this->pdo, $this->clock))->listUsers();
                    },
                ],
                'getUser' => [
                    'type' => $siteUser,
                    'args' => ['userId' => Type::nonNull(Type::id())],
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): ?array {
                        $this->requireSite($ctx);

                        return $this->sites->getUser((string) $args['userId']);
                    },
                ],
                'qrStatus' => [
                    'type' => Type::nonNull($qrStatus),
                    'args' => [
                        'requestId' => Type::nonNull(Type::id()),
                        'pollToken' => Type::nonNull(Type::string()),
                    ],
                    'resolve' => function (mixed $root, array $args): array {
                        $requestId = (string) $args['requestId'];
                        $retryMs = $this->limiter->hit('qr-poll:' . $requestId, QrFlow::POLL_LIMIT, QrFlow::POLL_WINDOW_MS);
                        if ($retryMs !== null) {
                            throw new AppError('RATE_LIMITED', Lang::t('errors.pollingTooFast'), ['retryAfter' => (int) ceil($retryMs / 1000)]);
                        }

                        return $this->qr->poll($requestId, (string) $args['pollToken']);
                    },
                ],
                'loginRequest' => [
                    'type' => $loginRequestInfo,
                    'args' => ['id' => Type::nonNull(Type::id())],
                    'resolve' => fn (mixed $root, array $args): ?array => $this->loginRequestInfo((string) $args['id']),
                ],
            ],
        ]);

        $mutation = new ObjectType([
            'name' => 'Mutation',
            'fields' => [
                'createUser' => [
                    'type' => Type::nonNull($registrationLink),
                    'args' => ['username' => Type::nonNull(Type::string())],
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): array {
                        $websiteId = $this->requireSite($ctx);

                        // A website's new accounts get the folders in the web defaults file, picked now so a later edit
                        // does not change an invite already sent.
                        $names = array_map(static fn (array $f): string => (string) $f['name'], $this->webDefaultFolders->load());
                        $folders = $names === [] ? [] : $this->webDefaultFolders->pick($names);

                        return $this->registration->createInvite($websiteId, (string) $args['username'], $folders);
                    },
                ],
                'completeRegistration' => [
                    'type' => Type::nonNull($registrationDone),
                    'args' => [
                        'token' => Type::nonNull(Type::string()),
                        'input' => Type::nonNull($tagRegistration),
                    ],
                    'resolve' => function (mixed $root, array $args): array {
                        $input = $args['input'];
                        $proof = $this->proofFrom($input);

                        return $this->registration->complete((string) $args['token'], $proof, (string) $input['model']);
                    },
                ],
                'linkRegistration' => [
                    'type' => Type::nonNull($registrationDone),
                    'args' => [
                        'token' => Type::nonNull(Type::string()),
                        'input' => Type::nonNull($tagProof),
                    ],
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): array {
                        // Same tag check as sign-in (rate limited per address): the tag must already belong to an account.
                        $userId = $this->login->verifyTagOnly($this->proofFrom($args['input']), $ctx->ip);

                        return $this->registration->link((string) $args['token'], $userId);
                    },
                ],
                'verifyTag' => [
                    'type' => Type::nonNull($loginResult),
                    'args' => [
                        'requestId' => Type::id(),
                        'input' => Type::nonNull($tagProof),
                    ],
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): array {
                        $proof = $this->proofFrom($args['input']);

                        $requestId = isset($args['requestId']) ? (string) $args['requestId'] : null;
                        $result = $this->login->loginWithTag($requestId, $proof, $ctx->ip);
                        $ctx->issuedSessionToken = $result['sessionToken'];

                        return [
                            'signedIn' => true,
                            'redirectUrl' => $result['redirectUrl'],
                            'userId' => $result['userId'],
                        ];
                    },
                ],
                'startHubQr' => [
                    'type' => Type::nonNull($qrLogin),
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): array {
                        $retryMs = $this->limiter->hit('hub-qr-start:' . $ctx->ip, 30, 60_000);
                        if ($retryMs !== null) {
                            throw new AppError('RATE_LIMITED', Lang::t('errors.tooManyAttempts'), ['retryAfter' => (int) ceil($retryMs / 1000)]);
                        }

                        return $this->qr->startHub();
                    },
                ],
                'completeHubQr' => [
                    'type' => Type::nonNull($loginResult),
                    'args' => [
                        'requestId' => Type::nonNull(Type::id()),
                        'pollToken' => Type::nonNull(Type::string()),
                    ],
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): array {
                        $userId = $this->qr->completeHub((string) $args['requestId'], (string) $args['pollToken']);
                        $ctx->issuedSessionToken = $this->sessions->create($userId);

                        return ['signedIn' => true, 'redirectUrl' => null, 'userId' => $userId];
                    },
                ],
                'startQrLogin' => [
                    'type' => Type::nonNull($qrLogin),
                    'args' => ['requestId' => Type::nonNull(Type::id())],
                    'resolve' => fn (mixed $root, array $args): array => $this->qr->start((string) $args['requestId']),
                ],
                'approveQrLogin' => [
                    'type' => Type::nonNull(Type::boolean()),
                    'args' => [
                        'requestId' => Type::nonNull(Type::id()),
                        'input' => Type::nonNull($tagProof),
                    ],
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): bool {
                        $proof = $this->proofFrom($args['input']);
                        $userId = $this->login->verifyTagOnly($proof, $ctx->ip);
                        $this->qr->approve((string) $args['requestId'], $userId);

                        return true;
                    },
                ],
                'createLoginRequest' => [
                    'type' => Type::nonNull($createdLoginRequest),
                    'args' => [
                        'returnUrl' => Type::nonNull(Type::string()),
                        'state' => Type::nonNull(Type::string()),
                    ],
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): array {
                        $websiteId = $this->requireSite($ctx);

                        return $this->sites->createLoginRequest($websiteId, (string) $args['returnUrl'], (string) $args['state']);
                    },
                ],
                'exchangeCode' => [
                    'type' => Type::nonNull($siteUser),
                    'args' => ['code' => Type::nonNull(Type::string())],
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): array {
                        $websiteId = $this->requireSite($ctx);

                        return $this->sites->exchangeCode($websiteId, (string) $args['code']);
                    },
                ],
                'startProxyTap' => [
                    'type' => Type::nonNull(Type::id()),
                    'args' => ['purpose' => Type::nonNull(Type::string())],
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): string {
                        return $this->proxy->start($this->requireSession($ctx), (string) $args['purpose']);
                    },
                ],
                'completeProxyTap' => [
                    'type' => Type::nonNull(Type::boolean()),
                    'args' => [
                        'id' => Type::nonNull(Type::id()),
                        'input' => Type::nonNull($tagProof),
                        'blob' => Type::nonNull(Type::string()),
                    ],
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): bool {
                        $this->proxy->complete((string) $args['id'], $this->proofFrom($args['input']), (string) $args['blob'], $ctx->ip);

                        return true;
                    },
                ],
                'saveWebDefaultFolders' => [
                    'type' => Type::nonNull(Type::listOf(Type::nonNull($defaultFolder))),
                    'args' => ['folders' => Type::nonNull(Type::listOf(Type::nonNull($defaultFolderInput)))],
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): array {
                        $this->requireAdmin($ctx);
                        try {
                            return $this->webDefaultFolders->save(array_map(
                                fn (array $f): array => ['name' => (string) $f['name'], 'contains' => (string) $f['contains']],
                                array_values((array) $args['folders']),
                            ));
                        } catch (InvalidArgumentException $e) {
                            throw new AppError('BAD_USER_INPUT', $e->getMessage());
                        } catch (\RuntimeException) {
                            throw new AppError('SERVER_ERROR', 'The default folders could not be saved. See the server log.');
                        }
                    },
                ],
                'saveDefaultFolders' => [
                    'type' => Type::nonNull(Type::listOf(Type::nonNull($defaultFolder))),
                    'args' => ['folders' => Type::nonNull(Type::listOf(Type::nonNull($defaultFolderInput)))],
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): array {
                        $this->requireAdmin($ctx);
                        try {
                            return $this->defaultFolders->save(array_map(
                                fn (array $f): array => ['name' => (string) $f['name'], 'contains' => (string) $f['contains']],
                                array_values((array) $args['folders']),
                            ));
                        } catch (InvalidArgumentException $e) {
                            throw new AppError('BAD_USER_INPUT', $e->getMessage());
                        } catch (\RuntimeException) {
                            throw new AppError('SERVER_ERROR', 'The default folders could not be saved. See the server log.');
                        }
                    },
                ],
                'markDefaultFoldersApplied' => [
                    'type' => Type::nonNull(Type::boolean()),
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): bool {
                        $userId = $this->requireSession($ctx);
                        $this->registration->markDefaultsApplied($userId);

                        return true;
                    },
                ],
                'setVaultCheck' => [
                    'type' => Type::nonNull(Type::boolean()),
                    'args' => ['iv' => Type::nonNull(Type::string()), 'ct' => Type::nonNull(Type::string())],
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): bool {
                        $userId = $this->requireSession($ctx);
                        $this->vaultCall(fn (VaultStore $v) => $v->setCheck($userId, (string) $args['iv'], (string) $args['ct']));

                        return true;
                    },
                ],
                'saveSshKey' => [
                    'type' => Type::nonNull($sshKey),
                    'args' => [
                        'id' => Type::id(),
                        'name' => Type::nonNull(Type::string()),
                        'publicKey' => Type::nonNull(Type::string()),
                        'iv' => Type::nonNull(Type::string()),
                        'ct' => Type::nonNull(Type::string()),
                        'parentId' => Type::id(),
                    ],
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): array {
                        $userId = $this->requireSession($ctx);

                        return $this->sshCall(fn (SshKeyStore $s) => $s->save(
                            $userId,
                            isset($args['id']) ? (string) $args['id'] : null,
                            (string) $args['name'],
                            (string) $args['publicKey'],
                            (string) $args['iv'],
                            (string) $args['ct'],
                            isset($args['parentId']) ? (string) $args['parentId'] : null,
                        ));
                    },
                ],
                'moveSshKey' => [
                    'type' => Type::nonNull(Type::boolean()),
                    'args' => ['id' => Type::nonNull(Type::id()), 'parentId' => Type::id()],
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): bool {
                        $userId = $this->requireSession($ctx);
                        $parent = isset($args['parentId']) ? (string) $args['parentId'] : null;
                        $this->sshCall(fn (SshKeyStore $s) => $s->move($userId, (string) $args['id'], $parent));

                        return true;
                    },
                ],
                'saveMyDataItem' => [
                    'type' => Type::nonNull($myDataItem),
                    'args' => [
                        'id' => Type::id(),
                        'parentId' => Type::id(),
                        'kind' => Type::nonNull(Type::string()),
                        'metaIv' => Type::nonNull(Type::string()),
                        'metaCt' => Type::nonNull(Type::string()),
                        'bodyIv' => Type::string(),
                        'bodyCt' => Type::string(),
                        'contains' => Type::string(),
                        'fileType' => Type::string(),
                    ],
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): array {
                        $userId = $this->requireSession($ctx);

                        return $this->myDataCall(fn (MyDataStore $m) => $m->save(
                            $userId,
                            isset($args['id']) ? (string) $args['id'] : null,
                            isset($args['parentId']) ? (string) $args['parentId'] : null,
                            (string) $args['kind'],
                            (string) $args['metaIv'],
                            (string) $args['metaCt'],
                            isset($args['bodyIv']) ? (string) $args['bodyIv'] : null,
                            isset($args['bodyCt']) ? (string) $args['bodyCt'] : null,
                            isset($args['contains']) ? (string) $args['contains'] : null,
                            isset($args['fileType']) ? (string) $args['fileType'] : null,
                        ));
                    },
                ],
                'declareItemType' => [
                    'type' => Type::nonNull(Type::boolean()),
                    'args' => [
                        'kind' => Type::nonNull(Type::string()),
                        'id' => Type::nonNull(Type::id()),
                        'itemType' => Type::nonNull(Type::string()),
                    ],
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): bool {
                        $userId = $this->requireSession($ctx);
                        $this->vaultCall(fn () => ItemTypes::declare($this->pdo, $userId, (string) $args['kind'], (string) $args['id'], (string) $args['itemType']));

                        return true;
                    },
                ],
                'moveMyDataItem' => [
                    'type' => Type::nonNull(Type::boolean()),
                    'args' => ['id' => Type::nonNull(Type::id()), 'parentId' => Type::id()],
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): bool {
                        $userId = $this->requireSession($ctx);
                        $this->myDataCall(fn (MyDataStore $m) => $m->move($userId, (string) $args['id'], isset($args['parentId']) ? (string) $args['parentId'] : null));

                        return true;
                    },
                ],
                'deleteMyDataItem' => [
                    'type' => Type::nonNull(Type::int()),
                    'args' => ['id' => Type::nonNull(Type::id())],
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): int {
                        $userId = $this->requireSession($ctx);

                        return (int) $this->myDataCall(fn (MyDataStore $m) => $m->delete($userId, (string) $args['id']));
                    },
                ],
                'deleteSshKey' => [
                    'type' => Type::nonNull(Type::boolean()),
                    'args' => ['id' => Type::nonNull(Type::id())],
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): bool {
                        $userId = $this->requireSession($ctx);
                        $this->sshCall(fn (SshKeyStore $s) => $s->delete($userId, (string) $args['id']));

                        return true;
                    },
                ],
                'saveVaultEntry' => [
                    'type' => Type::nonNull($vaultEntry),
                    'args' => [
                        'id' => Type::id(),
                        'iv' => Type::nonNull(Type::string()),
                        'ct' => Type::nonNull(Type::string()),
                        'parentId' => Type::id(),
                        'apiKey' => Type::boolean(),
                        'expiresOn' => Type::string(),
                        'itemType' => Type::string(),
                    ],
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): array {
                        $userId = $this->requireSession($ctx);

                        return $this->vaultCall(fn (VaultStore $v) => $v->save(
                            $userId,
                            isset($args['id']) ? (string) $args['id'] : null,
                            (string) $args['iv'],
                            (string) $args['ct'],
                            isset($args['parentId']) ? (string) $args['parentId'] : null,
                            (bool) ($args['apiKey'] ?? false),
                            isset($args['expiresOn']) ? (string) $args['expiresOn'] : null,
                            isset($args['itemType']) ? (string) $args['itemType'] : null,
                        ));
                    },
                ],
                'moveVaultEntry' => [
                    'type' => Type::nonNull(Type::boolean()),
                    'args' => ['id' => Type::nonNull(Type::id()), 'parentId' => Type::id()],
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): bool {
                        $userId = $this->requireSession($ctx);
                        $parent = isset($args['parentId']) ? (string) $args['parentId'] : null;
                        $this->vaultCall(fn (VaultStore $v) => $v->move($userId, (string) $args['id'], $parent));

                        return true;
                    },
                ],
                'deleteVaultEntry' => [
                    'type' => Type::nonNull(Type::boolean()),
                    'args' => ['id' => Type::nonNull(Type::id())],
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): bool {
                        $userId = $this->requireSession($ctx);
                        $this->vaultCall(fn (VaultStore $v) => $v->delete($userId, (string) $args['id']));

                        return true;
                    },
                ],
                'addWebsite' => [
                    'type' => Type::nonNull($addedWebsite),
                    'args' => [
                        'name' => Type::nonNull(Type::string()),
                        'returnUrls' => Type::nonNull(Type::listOf(Type::nonNull(Type::string()))),
                        'canCreateUsers' => Type::nonNull(Type::boolean()),
                        'startUrl' => Type::string(),
                    ],
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): array {
                        $this->requireAdmin($ctx);
                        try {
                            return (new WebsiteAdmin($this->pdo, $this->clock))->add(
                                (string) $args['name'],
                                array_values((array) $args['returnUrls']),
                                (bool) $args['canCreateUsers'],
                                isset($args['startUrl']) ? (string) $args['startUrl'] : null,
                            );
                        } catch (InvalidArgumentException $e) {
                            throw new AppError('BAD_USER_INPUT', $e->getMessage());
                        }
                    },
                ],
                'createHubInvite' => [
                    'type' => Type::nonNull($registrationLink),
                    'args' => [
                        'username' => Type::nonNull(Type::string()),
                        'defaultFolders' => Type::listOf(Type::nonNull(Type::string())),
                    ],
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): array {
                        $this->requireAdmin($ctx);
                        $siteId = (new WebsiteAdmin($this->pdo, $this->clock))->hubSiteId();
                        $names = array_values((array) ($args['defaultFolders'] ?? []));
                        try {
                            $folders = $names === [] ? [] : $this->defaultFolders->pick(array_map('strval', $names));
                        } catch (InvalidArgumentException $e) {
                            throw new AppError('BAD_USER_INPUT', $e->getMessage());
                        }

                        return $this->registration->createInvite($siteId, (string) $args['username'], $folders);
                    },
                ],
                'reservePreloadedKey' => [
                    'type' => Type::nonNull(Type::boolean()),
                    'args' => ['input' => Type::nonNull($tagRegistration)],
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): bool {
                        $this->requireAdmin($ctx);
                        $input = $args['input'];
                        $this->preload->reserve($this->hubSiteId(), $this->proofFrom($input), (string) $input['model']);

                        return true;
                    },
                ],
                'revokePreloadedKey' => [
                    'type' => Type::nonNull(Type::boolean()),
                    'args' => ['id' => Type::nonNull(Type::id())],
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): bool {
                        $this->requireAdmin($ctx);
                        $this->preload->revoke($this->hubSiteId(), (string) $args['id']);

                        return true;
                    },
                ],
                'createBackupKey' => [
                    'type' => Type::nonNull(Type::boolean()),
                    'args' => ['input' => Type::nonNull($tagRegistration)],
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): bool {
                        $this->requireAdmin($ctx);
                        $input = $args['input'];
                        $this->preload->createBackupKey($this->hubSiteId(), $this->proofFrom($input), (string) $input['model']);

                        return true;
                    },
                ],
                'claimPreloadedKey' => [
                    'type' => Type::nonNull($preloadedAccount),
                    'args' => [
                        'input' => Type::nonNull($tagProof),
                        'username' => Type::nonNull(Type::string()),
                    ],
                    'resolve' => fn (mixed $root, array $args): array => $this->preload->claim(
                        $this->hubSiteId(),
                        $this->proofFrom($args['input']),
                        (string) $args['username'],
                    ),
                ],
                'setWebsiteEnabled' => [
                    'type' => Type::nonNull(Type::boolean()),
                    'args' => ['id' => Type::nonNull(Type::id()), 'enabled' => Type::nonNull(Type::boolean())],
                    'resolve' => fn (mixed $root, array $args, RequestContext $ctx): bool => $this->adminAction($ctx, function (WebsiteAdmin $admin) use ($args): void {
                        $args['enabled'] ? $admin->enable((string) $args['id']) : $admin->disable((string) $args['id']);
                    }),
                ],
                'setWebsiteReturnUrls' => [
                    'type' => Type::nonNull(Type::boolean()),
                    'args' => ['id' => Type::nonNull(Type::id()), 'returnUrls' => Type::nonNull(Type::listOf(Type::nonNull(Type::string())))],
                    'resolve' => fn (mixed $root, array $args, RequestContext $ctx): bool => $this->adminAction($ctx, function (WebsiteAdmin $admin) use ($args): void {
                        $admin->setReturnUrls((string) $args['id'], array_values((array) $args['returnUrls']));
                    }),
                ],
                'ingestLogs' => [
                    'type' => Type::nonNull($ingestResult),
                    'args' => ['batch' => Type::nonNull($logBatch)],
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): array {
                        if ($ctx->logSource === null) {
                            throw AppError::authFailed();
                        }
                        $batch = $args['batch'];
                        if ((int) $batch['v'] !== 1) {
                            throw new AppError('UNSUPPORTED_VERSION', 'Only batch version 1 is accepted.');
                        }
                        if (count($batch['events']) > LogIngest::MAX_EVENTS || strlen((string) json_encode($batch)) > LogIngest::MAX_BYTES) {
                            throw new AppError('BATCH_TOO_LARGE', 'A batch holds at most 40 events and 40 KB.');
                        }
                        $retryMs = $this->limiter->hit('log:' . $ctx->logSource, 30, 60_000);
                        if ($retryMs !== null) {
                            throw new AppError('RATE_LIMITED', 'Too many log batches; retry later.', ['retryAfterMs' => $retryMs]);
                        }

                        return (new LogIngest($this->pdo, new LogStore($this->pdo, $this->clock), $this->clock))
                            ->ingest($ctx->logSource, $batch);
                    },
                ],
                'clearLogEntries' => [
                    'type' => Type::nonNull(Type::int()),
                    'args' => ['app' => Type::string(), 'until' => Type::float()],
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): int {
                        $this->requireAdmin($ctx);

                        return (new LogStore($this->pdo, $this->clock))->clear(
                            isset($args['app']) ? (string) $args['app'] : null,
                            isset($args['until']) ? (float) $args['until'] : null,
                        );
                    },
                ],
                'deleteWebsite' => [
                    'type' => Type::nonNull(Type::boolean()),
                    'args' => ['id' => Type::nonNull(Type::id())],
                    'resolve' => fn (mixed $root, array $args, RequestContext $ctx): bool => $this->adminAction($ctx, function (WebsiteAdmin $admin) use ($args): void {
                        $admin->delete((string) $args['id']);
                    }),
                ],
                'setWebsiteStartUrl' => [
                    'type' => Type::nonNull(Type::boolean()),
                    'args' => ['id' => Type::nonNull(Type::id()), 'startUrl' => Type::string()],
                    'resolve' => fn (mixed $root, array $args, RequestContext $ctx): bool => $this->adminAction($ctx, function (WebsiteAdmin $admin) use ($args): void {
                        $admin->setStartUrl((string) $args['id'], isset($args['startUrl']) ? (string) $args['startUrl'] : null);
                    }),
                ],
                'setWebsiteHomeUrl' => [
                    'type' => Type::nonNull(Type::boolean()),
                    'args' => ['id' => Type::nonNull(Type::id()), 'homeUrl' => Type::string()],
                    'resolve' => fn (mixed $root, array $args, RequestContext $ctx): bool => $this->adminAction($ctx, function (WebsiteAdmin $admin) use ($args): void {
                        $admin->setHomeUrl((string) $args['id'], isset($args['homeUrl']) ? (string) $args['homeUrl'] : null);
                    }),
                ],
                'openSite' => [
                    'type' => Type::nonNull(Type::string()),
                    'args' => ['websiteId' => Type::nonNull(Type::id())],
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): string {
                        $userId = $this->requireSession($ctx);

                        return (new SiteHome($this->pdo, $this->clock))->open(
                            $userId,
                            (string) $args['websiteId'],
                            $this->sessions->createdAtFor($ctx->sessionToken),
                        );
                    },
                ],
                'expectTag' => [
                    'type' => Type::nonNull(Type::boolean()),
                    'args' => ['requestId' => Type::nonNull(Type::id())],
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): bool {
                        $requestId = (string) $args['requestId'];
                        if ($this->pendingSiteName($requestId) === null) {
                            throw new AppError('FLOW_EXPIRED', Lang::t('signIn.linkExpired'));
                        }
                        $ctx->issuedExpectation = (new SignInExpectation($this->pdo, $this->clock))->create($requestId);

                        return true;
                    },
                ],
                'completeExpectedSignIn' => [
                    'type' => Type::nonNull($continued),
                    'args' => ['input' => Type::nonNull($tagProof)],
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): array {
                        $expectation = new SignInExpectation($this->pdo, $this->clock);
                        $requestId = $expectation->requestFor($ctx->expectationToken);
                        if ($requestId === null) {
                            throw new AppError('FLOW_EXPIRED', Lang::t('signIn.startAgain'));
                        }
                        $redirectUrl = $this->login->completeExpectedSignIn($requestId, $this->proofFrom($args['input']), $ctx->ip);
                        $expectation->forget($ctx->expectationToken);
                        $ctx->clearExpectation = true;

                        return ['signedIn' => true, 'redirectUrl' => $redirectUrl];
                    },
                ],
                'continueWithSession' => [
                    'type' => Type::nonNull($continued),
                    'args' => ['requestId' => Type::nonNull(Type::id())],
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): array {
                        $userId = $this->requireSession($ctx);
                        $redirectUrl = $this->login->continueWithSession((string) $args['requestId'], $userId, new SiteHome($this->pdo, $this->clock));

                        return ['signedIn' => true, 'redirectUrl' => $redirectUrl];
                    },
                ],
                'setWebsiteCanCreateUsers' => [
                    'type' => Type::nonNull(Type::boolean()),
                    'args' => ['id' => Type::nonNull(Type::id()), 'allowed' => Type::nonNull(Type::boolean())],
                    'resolve' => fn (mixed $root, array $args, RequestContext $ctx): bool => $this->adminAction($ctx, function (WebsiteAdmin $admin) use ($args): void {
                        $admin->setCanCreateUsers((string) $args['id'], (bool) $args['allowed']);
                    }),
                ],
                'setUserAdmin' => [
                    'type' => Type::nonNull(Type::boolean()),
                    'args' => ['userId' => Type::nonNull(Type::id()), 'admin' => Type::nonNull(Type::boolean())],
                    'resolve' => fn (mixed $root, array $args, RequestContext $ctx): bool => $this->adminAction($ctx, function (WebsiteAdmin $admin) use ($args): void {
                        $admin->setAdmin((string) $args['userId'], (bool) $args['admin']);
                    }),
                ],
                'logout' => [
                    'type' => Type::nonNull(Type::boolean()),
                    'resolve' => function (mixed $root, array $args, RequestContext $ctx): bool {
                        $this->sessions->revoke($ctx->sessionToken);
                        $ctx->clearSession = true;

                        return true;
                    },
                ],
            ],
        ]);

        return new GraphQLSchema(['query' => $query, 'mutation' => $mutation]);
    }

    /** @param array<string, mixed> $input */
    private function proofFrom(array $input): array
    {
        try {
            return $this->tagUrl->proofFromParts(
                (int) $input['formatVersion'],
                (string) $input['keyId'],
                (string) $input['secret'],
            );
        } catch (InvalidArgumentException) {
            throw AppError::authFailed(); // malformed tags look the same as wrong ones
        }
    }

    /** Vault operations need a signed-in hub account (any account). */
    /** The website's name for a request that is still pending and not expired, or null. */
    private function pendingSiteName(string $requestId): ?string
    {
        $stmt = $this->pdo->prepare(
            "SELECT w.name FROM login_requests lr JOIN websites w ON w.id = lr.website_id "
            . "WHERE lr.id = ? AND lr.status = 'pending' AND lr.expires_at > ? AND w.deleted_at IS NULL"
        );
        $stmt->execute([$requestId, $this->clock->nowMs()]);
        $name = $stmt->fetchColumn();

        return $name === false ? null : (string) $name;
    }

    private function requireSession(RequestContext $ctx): string
    {
        $userId = $this->sessions->userIdFor($ctx->sessionToken);
        if ($userId === null) {
            throw new AppError('UNAUTHENTICATED', Lang::t('errors.signInFirst'));
        }

        return $userId;
    }

    /** @template T @param callable(VaultStore): T $action @return T */
    private function myDataCall(callable $action): mixed
    {
        try {
            return $action(new MyDataStore($this->pdo, $this->clock));
        } catch (InvalidArgumentException $e) {
            throw new AppError('BAD_USER_INPUT', $e->getMessage());
        }
    }

    private function sshCall(callable $action): mixed
    {
        try {
            return $action(new SshKeyStore($this->pdo, $this->clock));
        } catch (InvalidArgumentException $e) {
            throw new AppError('BAD_USER_INPUT', $e->getMessage());
        }
    }

    private function vaultCall(callable $action): mixed
    {
        try {
            return $action(new VaultStore($this->pdo, $this->clock));
        } catch (InvalidArgumentException $e) {
            throw new AppError('BAD_USER_INPUT', $e->getMessage());
        }
    }

    private function hubSiteId(): string
    {
        return (new WebsiteAdmin($this->pdo, $this->clock))->hubSiteId();
    }

    /** Admin pages need a signed-in hub account with is_admin set. */
    private function requireAdmin(RequestContext $ctx): string
    {
        $userId = $this->sessions->userIdFor($ctx->sessionToken);
        if ($userId === null) {
            throw new AppError('UNAUTHENTICATED', Lang::t('errors.signInFirst'));
        }
        $stmt = $this->pdo->prepare('SELECT is_admin FROM users WHERE id = ? AND deleted_at IS NULL');
        $stmt->execute([$userId]);
        $row = $stmt->fetch();
        if ($row === false || (int) $row['is_admin'] !== 1) {
            throw new AppError('FORBIDDEN', Lang::t('errors.adminsOnly'));
        }

        return $userId;
    }

    /** Runs an admin change; invalid requests (unknown id, last admin) become BAD_USER_INPUT. */
    private function adminAction(RequestContext $ctx, callable $action): bool
    {
        $this->requireAdmin($ctx);
        try {
            $action(new WebsiteAdmin($this->pdo, $this->clock));
        } catch (InvalidArgumentException $e) {
            throw new AppError('BAD_USER_INPUT', $e->getMessage());
        }

        return true;
    }

    /** Website operations need credentials that the HTTP layer verified (SiteAuth). */
    private function requireSite(RequestContext $ctx): string
    {
        if ($ctx->websiteId === null) {
            throw new AppError('UNAUTHENTICATED', Lang::t('errors.credentialsRequired'));
        }

        return $ctx->websiteId;
    }

    /** @return array{id: string, username: string}|null */
    private function userById(string $id): ?array
    {
        $stmt = $this->pdo->prepare('SELECT id, username, is_admin FROM users WHERE id = ? AND deleted_at IS NULL');
        $stmt->execute([$id]);
        $row = $stmt->fetch();

        return $row === false ? null : [
            'id' => (string) $row['id'],
            'username' => (string) $row['username'],
            'isAdmin' => (int) $row['is_admin'] === 1,
        ];
    }

    /** Shows the website name and the effective status of a request. Never returns its return URL. */
    private function loginRequestInfo(string $id): ?array
    {
        $stmt = $this->pdo->prepare(
            'SELECT lr.status, lr.expires_at, lr.check_code, w.name FROM login_requests lr '
            . 'LEFT JOIN websites w ON w.id = lr.website_id WHERE lr.id = ?'
        );
        $stmt->execute([$id]);
        $row = $stmt->fetch();
        if ($row === false) {
            return null;
        }
        $status = (string) $row['status'];
        if ($status === 'pending' && (int) $row['expires_at'] <= $this->clock->nowMs()) {
            $status = 'expired';
        }

        return [
            'siteName' => $row['name'] === null ? null : (string) $row['name'],
            'status' => $status,
            'checkCode' => $row['check_code'] === null ? null : (string) $row['check_code'],
        ];
    }
}
