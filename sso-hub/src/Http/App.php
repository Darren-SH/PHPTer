<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Http;

use GraphQL\Error\Error;
use Zxing\QrReader;
use GraphQL\GraphQL;
use PHPTer\SsoHub\Auth\RateLimiter;
use PHPTer\SsoHub\Backup\BackupService;
use PHPTer\SsoHub\Support\AppError;
use PHPTer\SsoHub\Auth\SiteAuth;
use PHPTer\SsoHub\Auth\SessionService;
use PHPTer\SsoHub\Auth\SignOutReturn;
use PHPTer\SsoHub\Auth\TagUrl;
use PHPTer\SsoHub\Auth\TagVerifier;
use GraphQL\Validator\DocumentValidator;
use GraphQL\Validator\Rules\DisableIntrospection;
use GraphQL\Validator\Rules\QueryDepth;
use PHPTer\SsoHub\Config;
use PHPTer\SsoHub\Flow\LoginService;
use PHPTer\SsoHub\Flow\PreloadFlow;
use PHPTer\SsoHub\Flow\ProxyTapFlow;
use PHPTer\SsoHub\Flow\QrFlow;
use PHPTer\SsoHub\Flow\RegistrationFlow;
use PHPTer\SsoHub\Flow\SiteFlow;
use PHPTer\SsoHub\Graphql\RequestContext;
use PHPTer\SsoHub\Admin\DefaultFolders;
use PHPTer\SsoHub\Graphql\Schema;
use PHPTer\SsoHub\Support\Clock;
use PHPTer\SsoHub\Support\Lang;
use PHPTer\SsoHub\Support\LogStore;
use PHPTer\SsoHub\Support\Logger;
use PHPTer\SsoHub\Support\Uuid7;
use PDO;
use Psr\Http\Message\ResponseInterface as Response;
use Psr\Http\Message\ServerRequestInterface as Request;
use Psr\Http\Server\RequestHandlerInterface;
use Slim\App as SlimApp;
use Slim\Factory\AppFactory;
use Slim\Psr7\Response as Psr7Response;
use Slim\Psr7\Stream;

/**
 * HTTP routes for the hub: the GraphQL endpoint, the Angular app (/login, /t/:fmt) and its static files.
 */
final class App
{
    public const CSRF_HEADER = 'x-phpter-csrf';
    private const MAX_QR_IMAGE_BYTES = 16_777_216;
    private const MAX_BODY_BYTES = 65536;

    /**
     * Logs every unhandled resolver error with the request id before the client sees "Internal server error", and puts
     * the request id in each error's extensions. The log line carries the exception class and where it happened. For a
     * database error (PDOException) it also carries the driver's message, which holds the SQLSTATE and the database's
     * error text but not the values bound to the query. Other exception messages are never logged, as they may hold user data.
     */
    public static function errorsHandler(Logger $logger, LogStore $store, string $requestId, string $operation, string $projectRoot): callable
    {
        return static function (array $errors, callable $formatter) use ($logger, $store, $requestId, $operation, $projectRoot): array {
            return array_map(static function (Error $error) use ($formatter, $logger, $store, $requestId, $operation, $projectRoot): array {
                $formatted = $formatter($error);
                if (!$error->isClientSafe()) {
                    $original = $error->getPrevious() ?? $error;
                    $at = str_replace($projectRoot, '', $original->getFile()) . ':' . $original->getLine();
                    $exc = get_class($original);
                    $msg = $original instanceof \PDOException
                        ? 'database error: ' . Logger::clean(strtok($original->getMessage(), "\n") ?: '', 200)
                        : 'unhandled error';
                    $logger->error($operation, $msg, $requestId, $exc, $at);
                    $store->add($logger->app(), $requestId, $operation, $exc, $at, $msg);
                }
                $formatted['extensions'] = ($formatted['extensions'] ?? []) + ['requestId' => $requestId];

                return $formatted;
            }, $errors);
        };
    }

    private const CSP = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; "
        . "img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";

    private const MIME = [
        'html' => 'text/html; charset=utf-8',
        'js' => 'text/javascript; charset=utf-8',
        'mjs' => 'text/javascript; charset=utf-8',
        'css' => 'text/css; charset=utf-8',
        'json' => 'application/json',
        'svg' => 'image/svg+xml',
        'png' => 'image/png',
        'ico' => 'image/x-icon',
        'woff2' => 'font/woff2',
        'txt' => 'text/plain; charset=utf-8',
        'map' => 'application/json',
    ];

    public static function build(Config $config, PDO $pdo, Clock $clock): SlimApp
    {
        $tagUrl = new TagUrl($config->hubOrigin);
        $verifier = new TagVerifier($pdo, $config->peppers);
        $limiter = new RateLimiter($pdo, $clock);
        $sessions = new SessionService($pdo, $clock, $config->sessionHours);
        $login = new LoginService($pdo, $verifier, $sessions, $limiter, $clock);
        $sites = new SiteFlow($pdo, $clock, $config->hubOrigin, $config->loginRequestMinutes);
        $siteAuth = new SiteAuth($pdo);
        $qr = new QrFlow($pdo, $clock, $config->hubOrigin, $config->qrRequestMinutes);
        $registration = new RegistrationFlow($pdo, $clock, $config->hubOrigin, $verifier, $config->peppers, $limiter);
        // Limits on every query (design §7): depth 8, and no introspection unless GRAPHQL_INTROSPECTION=1.
        $disableIntrospection = new DisableIntrospection(DisableIntrospection::ENABLED);
        DocumentValidator::addRule(new QueryDepth(8));
        DocumentValidator::addRule($disableIntrospection);
        $disableIntrospection->setEnabled($config->introspection ? 0 : DisableIntrospection::ENABLED);
        $proxy = new ProxyTapFlow($pdo, $clock, $login, $limiter);
        $preload = new PreloadFlow($pdo, $clock, $config->peppers);
        $defaultFolders = new DefaultFolders($config->defaultFoldersFile);
        $webDefaultFolders = new DefaultFolders($config->webDefaultFoldersFile);
        $schema = (new Schema($pdo, $sessions, $login, $tagUrl, $clock, $sites, $qr, $limiter, $registration, $proxy, $preload, $defaultFolders, $webDefaultFolders))->build();

        $cookieName = $config->secureCookies ? '__Host-' . $config->cookieName : $config->cookieName;
        // The "waiting for a tag" cookie (SignInExpectation): short-lived, same host, same rules as the session cookie.
        $expectCookie = ($config->secureCookies ? '__Host-' : '') . 'phpter_expect';
        $expectMaxAge = (int) (\PHPTer\SsoHub\Flow\SignInExpectation::LIFETIME_MS / 1000);
        $maxAge = $config->sessionHours * 3600;

        $app = AppFactory::create();
        // The language for this request: every message the hub returns is looked up in that locale.
        $app->add(static function (Request $request, RequestHandlerInterface $handler): Response {
            Lang::fromRequest($request);

            return $handler->handle($request);
        });
        if ($config->basePath() !== '') {
            $app->setBasePath($config->basePath());
        }
        $app->addRoutingMiddleware();
        $app->addErrorMiddleware(false, false, false);

        $logger = new Logger($config->logLevel, $config->logSink, $config->logIdent, $config->logPath, $clock);
        $store = new LogStore($pdo, $clock);
        $projectRoot = dirname(__DIR__, 2) . '/';

        $app->post('/graphql', function (Request $request) use ($config, $schema, $siteAuth, $cookieName, $maxAge, $expectCookie, $expectMaxAge, $logger, $store, $projectRoot) {
            $origin = $request->getHeaderLine('Origin');
            if ($origin !== '' && $origin !== $config->origin()) {
                return self::json(new Psr7Response(), ['error' => 'forbidden origin'], 403);
            }
            if ($request->getHeaderLine(self::CSRF_HEADER) !== '1') {
                return self::json(new Psr7Response(), ['error' => 'missing CSRF header'], 403);
            }

            $raw = (string) $request->getBody();
            if (strlen($raw) > self::MAX_BODY_BYTES) {
                return self::json(new Psr7Response(), ['error' => 'body too large'], 413);
            }
            $body = json_decode($raw, true);
            if (!is_array($body) || !is_string($body['query'] ?? null)) {
                return self::json(new Psr7Response(), ['error' => 'expected a GraphQL request'], 400);
            }

            $serverParams = $request->getServerParams();
            $ctx = new RequestContext(
                (string) ($serverParams['REMOTE_ADDR'] ?? 'unknown'),
                $request->getCookieParams()[$cookieName] ?? null,
            );

            $ctx->websiteId = $siteAuth->authenticate($request->getHeaderLine('Authorization'));
            // ingestLogs uses the app's site credential; the app's name is the website's name.
            $ctx->logSource = $ctx->websiteId === null ? null : $siteAuth->nameOf($ctx->websiteId);
            $ctx->expectationToken = $request->getCookieParams()[$expectCookie] ?? null;

            $variables = is_array($body['variables'] ?? null) ? $body['variables'] : null;
            $operationName = is_string($body['operationName'] ?? null) ? $body['operationName'] : null;
            $ctx->requestId = Uuid7::generate();
            $result = GraphQL::executeQuery($schema, $body['query'], null, $ctx, $variables, $operationName)
                ->setErrorsHandler(self::errorsHandler($logger, $store, $ctx->requestId, $operationName ?? 'anonymous', $projectRoot))
                ->toArray();

            $response = self::json(new Psr7Response(), $result, 200)->withHeader('Cache-Control', 'no-store');
            if ($ctx->issuedSessionToken !== null) {
                $response = $response->withAddedHeader(
                    'Set-Cookie',
                    self::cookie($cookieName, $ctx->issuedSessionToken, $maxAge, $config->secureCookies)
                );
            }
            if ($ctx->issuedExpectation !== null) {
                $response = $response->withAddedHeader('Set-Cookie', self::cookie($expectCookie, $ctx->issuedExpectation, $expectMaxAge, $config->secureCookies));
            }
            if ($ctx->clearExpectation) {
                $response = $response->withAddedHeader('Set-Cookie', self::cookie($expectCookie, '', 0, $config->secureCookies));
            }
            if ($ctx->clearSession) {
                $response = $response->withAddedHeader(
                    'Set-Cookie',
                    self::cookie($cookieName, '', 0, $config->secureCookies)
                );
            }

            return $response;
        });

        $app->get('/graphql', fn () => self::json(new Psr7Response(), ['error' => 'use POST'], 405));

        // Angular routes: the fragment of /t/:fmt never reaches the server, but the page itself is public.
        $app->get('/login', fn () => self::spa($config));
        $app->get('/t/{fmt}', fn () => self::spa($config));
        $app->get('/a/{id}', fn () => self::spa($config));
        $app->get('/register/{token}', fn () => self::spa($config));
        $app->get('/admin', fn () => self::spa($config));

        // A website sends the browser here to end the hub session as well as its own. Then it returns the browser
        // to its own return origin. Anything else goes to the sign-in page.
        $app->get('/signout', function (Request $request) use ($config, $sessions, $cookieName, $pdo) {
            $sessions->revoke($request->getCookieParams()[$cookieName] ?? null);
            $return = (string) ($request->getQueryParams()['return'] ?? '');
            $target = (new SignOutReturn($pdo))->allowed($return) ? $return : $config->basePath() . '/login';

            return (new Psr7Response())
                ->withStatus(302)
                ->withHeader('Location', $target)
                ->withHeader('Cache-Control', 'no-store')
                ->withHeader('Set-Cookie', self::cookie($cookieName, '', 0, $config->secureCookies));
        });
        // Admin backups (see BackupService). Same origin and CSRF rules as GraphQL, and an admin session.
        $sqlitePath = Config::sqlitePath();
        $backups = new BackupService(
            $pdo,
            $clock,
            $sessions,
            Config::setting('BACKUP_DIR', dirname($sqlitePath) . '/backups'),
            Config::setting('RESTORE_DIR', dirname($sqlitePath) . '/restores'),
            $sqlitePath,
            Config::setting('HUB_ENV_FILE', dirname(__DIR__, 2) . '/var/hub.env'),
            Config::setting('BACKUP_PART_BYTES', ''),
        );
        $backupRoute = function (Request $request, callable $action) use ($config, $cookieName, $backups): Response {
            $origin = $request->getHeaderLine('Origin');
            if ($origin !== '' && $origin !== $config->origin()) {
                return self::json(new Psr7Response(), ['error' => 'forbidden origin'], 403);
            }
            if ($request->getHeaderLine(self::CSRF_HEADER) !== '1') {
                return self::json(new Psr7Response(), ['error' => 'missing CSRF header'], 403);
            }
            try {
                $backups->requireAdmin($request->getCookieParams()[$cookieName] ?? null);

                return $action($request);
            } catch (AppError $e) {
                $code = $e->getExtensions()['code'] ?? 'ERROR';
                $status = match ($code) {
                    'UNAUTHENTICATED' => 401,
                    'FORBIDDEN' => 403,
                    default => 400,
                };

                return self::json(new Psr7Response(), ['error' => $e->getMessage(), 'code' => $code], $status);
            } catch (\RuntimeException $e) {
                return self::json(new Psr7Response(), ['error' => $e->getMessage(), 'code' => 'SERVER_ERROR'], 500);
            }
        };
        // Reads a QR code from a picture for the vault's authenticator import. Only a signed-in user can use it.
        $app->post('/qr-decode', function (Request $request) use ($sessions, $cookieName) {
            if ($request->getHeaderLine(self::CSRF_HEADER) !== '1') {
                return self::json(new Psr7Response(), ['error' => 'missing CSRF header', 'code' => 'FORBIDDEN'], 403);
            }
            if ($sessions->userIdFor($request->getCookieParams()[$cookieName] ?? null) === null) {
                return self::json(new Psr7Response(), ['error' => 'sign in first', 'code' => 'UNAUTHENTICATED'], 401);
            }
            $raw = (string) $request->getBody();
            if ($raw === '' || strlen($raw) > self::MAX_QR_IMAGE_BYTES) {
                return self::json(new Psr7Response(), ['error' => 'picture is empty or too large', 'code' => 'BAD_REQUEST'], 413);
            }
            $type = (new \finfo(FILEINFO_MIME_TYPE))->buffer($raw);
            if (!in_array($type, ['image/png', 'image/jpeg', 'image/gif', 'image/webp'], true)) {
                return self::json(new Psr7Response(), ['error' => 'use a PNG, JPEG, GIF or WebP picture', 'code' => 'BAD_REQUEST'], 415);
            }
            try {
                $text = (new QrReader($raw, QrReader::SOURCE_TYPE_BLOB))->text();
            } catch (\Throwable) {
                $text = false;
            }
            if (!is_string($text) || $text === '') {
                return self::json(new Psr7Response(), ['error' => 'no QR code found in the picture', 'code' => 'NOT_FOUND'], 422);
            }

            return self::json(new Psr7Response(), ['text' => $text], 200);
        });
        $app->post('/backups', fn (Request $request) => $backupRoute($request, function () use ($backups) {
            return self::json(new Psr7Response(), ['id' => $backups->create(), 'partBytes' => $backups->partBytes()], 200);
        }));
        $app->get('/backups/{id}', fn (Request $request, Response $response, array $args) => $backupRoute($request, function () use ($backups, $args) {
            $handle = $backups->openDownload((string) $args['id']);

            return (new Psr7Response())
                ->withBody(new Stream($handle))
                ->withHeader('Content-Type', 'application/zip')
                ->withHeader('Content-Disposition', 'attachment; filename="' . $args['id'] . '.zip"')
                ->withHeader('Cache-Control', 'no-store');
        }));
        $app->post('/backups/restore', fn (Request $request) => $backupRoute($request, function (Request $request) use ($backups) {
            return self::json(new Psr7Response(), $backups->restoreUpload($request->getBody()), 200);
        }));
        // Checks a decrypted backup: manifest hashes, unpack, open. The uploaded file is removed afterwards.
        $app->post('/backups/validate', fn (Request $request) => $backupRoute($request, function (Request $request) use ($backups) {
            return self::json(new Psr7Response(), $backups->validateUpload($request->getBody()), 200);
        }));

        $app->get('/{path:.*}', function (Request $request) use ($config) {
            $path = $request->getUri()->getPath();
            if ($config->basePath() !== '' && str_starts_with($path, $config->basePath() . '/')) {
                $path = substr($path, strlen($config->basePath()));
            }
            $relative = rawurldecode(ltrim($path, '/'));
            $file = self::staticFile($config->webDist, $relative);

            return $file === null ? self::spa($config) : self::file($file);
        });

        return $app;
    }

    /** @param array<mixed> $data */
    private static function json(Response $response, array $data, int $status): Response
    {
        $response->getBody()->write((string) json_encode($data, JSON_UNESCAPED_SLASHES));

        return $response->withStatus($status)->withHeader('Content-Type', 'application/json');
    }

    private static function spa(Config $config): Response
    {
        $index = rtrim($config->webDist, '/') . '/index.html';
        if (!is_file($index)) {
            $response = new Psr7Response(503);
            $response->getBody()->write("The sign-in page is not built. Run 'npm run build' in sso-hub/web.\n");

            return $response->withHeader('Content-Type', 'text/plain; charset=utf-8');
        }

        return self::file($index)
            ->withHeader('Content-Security-Policy', self::CSP)
            ->withHeader('Referrer-Policy', 'no-referrer')
            ->withHeader('X-Content-Type-Options', 'nosniff')
            ->withHeader('X-Frame-Options', 'DENY')
            ->withHeader('Cache-Control', 'no-store');
    }

    private static function file(string $path): Response
    {
        $response = new Psr7Response();
        $response->getBody()->write((string) file_get_contents($path));
        $ext = strtolower(pathinfo($path, PATHINFO_EXTENSION));

        return $response
            ->withHeader('Content-Type', self::MIME[$ext] ?? 'application/octet-stream')
            ->withHeader('X-Content-Type-Options', 'nosniff');
    }

    /** A file inside the built app folder, or null. Blocks path traversal. */
    private static function staticFile(string $root, string $relative): ?string
    {
        if ($relative === '' || str_contains($relative, "\0")) {
            return null;
        }
        $realRoot = realpath($root);
        $real = realpath($root . '/' . $relative);
        if ($realRoot === false || $real === false || !str_starts_with($real, $realRoot . '/') || !is_file($real)) {
            return null;
        }

        return $real;
    }

    private static function cookie(string $name, string $value, int $maxAge, bool $secure): string
    {
        $parts = [$name . '=' . $value, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=' . $maxAge];
        if ($secure) {
            $parts[] = 'Secure';
        }

        return implode('; ', $parts);
    }
}
