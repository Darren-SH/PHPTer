<?php

declare(strict_types=1);

namespace PHPTer\SsoHub;

use InvalidArgumentException;

/**
 * Hub configuration from the environment. See the root README.md (Configuration) for the variables.
 */
final class Config
{
    /** Shown for the built-in hub website when HUB_DISPLAY_NAME is not set. */
    public const DEFAULT_DISPLAY_NAME = 'PHPTer hub';

    /**
     * @param array<string, string> $peppers key id => raw 32-byte pepper
     */
    public function __construct(
        public readonly string $hubOrigin,
        public readonly array $peppers,
        public readonly int $sessionHours,
        public readonly int $loginRequestMinutes,
        public readonly int $qrRequestMinutes,
        public readonly bool $secureCookies,
        public readonly string $webDist,
        public readonly string $cookieName = 'phpter_sid',
        public readonly bool $introspection = false,
        public readonly string $logLevel = 'info',
        public readonly string $logSink = 'file',
        public readonly string $logPath = __DIR__ . '/../var/log/hub.log',
        public readonly string $logIdent = 'phpter-hub',
        public readonly string $defaultFoldersFile = __DIR__ . '/../var/default-folders.json',
        public readonly string $webDefaultFoldersFile = __DIR__ . '/../var/default-folders-web.json',
    ) {
        if (!preg_match('#\Ahttps?://[^/?\#]+(/[^?\#]*[^/?\#])?\z#', $hubOrigin)) {
            throw new InvalidArgumentException('HUB_ORIGIN must be https://host or https://host/base-path, with no trailing slash');
        }
        if (!preg_match('/\A[A-Za-z0-9_-]{1,32}\z/', $cookieName)) {
            throw new InvalidArgumentException('COOKIE_NAME may only contain letters, digits, - and _');
        }
        foreach ($peppers as $kid => $pepper) {
            if (!preg_match('/\A[0-9a-z]{2}\z/', (string) $kid) || strlen($pepper) !== 32) {
                throw new InvalidArgumentException("pepper '{$kid}' must have a 2-character id and 32 bytes");
            }
        }
    }

    /** scheme://host[:port], as browsers send it in the Origin header. */
    public function origin(): string
    {
        $scheme = (string) parse_url($this->hubOrigin, PHP_URL_SCHEME);
        $host = (string) parse_url($this->hubOrigin, PHP_URL_HOST);
        $port = parse_url($this->hubOrigin, PHP_URL_PORT);

        return $scheme . '://' . $host . ($port === null ? '' : ':' . $port);
    }

    /** The path the hub is served under, such as /sso-test, or '' at the site root. */
    public function basePath(): string
    {
        return rtrim((string) parse_url($this->hubOrigin, PHP_URL_PATH), '/');
    }

    /** @var array<string, string> values loaded from HUB_ENV_FILE, if any */
    private static array $fileVars = [];

    /** Loads HUB_ENV_FILE, if set. Command-line tools call this so they read the same database settings as the web server. */
    public static function loadSettings(): void
    {
        self::loadEnvFile((string) (self::raw('HUB_ENV_FILE') ?? ''));
    }

    public static function fromEnv(): self
    {
        self::loadSettings();

        $origin = self::required('HUB_ORIGIN');
        $pepperJson = self::required('TAG_PEPPERS');
        $map = json_decode($pepperJson, true);
        if (!is_array($map)) {
            throw new InvalidArgumentException('TAG_PEPPERS must be a JSON object of key id to base64url pepper');
        }
        $peppers = [];
        foreach ($map as $kid => $encoded) {
            if (self::isPlaceholder((string) $encoded)) {
                throw new InvalidArgumentException("TAG_PEPPERS key '{$kid}' still holds a placeholder; run bin/install.php to generate it");
            }
            $raw = base64_decode(strtr((string) $encoded, '-_', '+/'), true);
            if ($raw === false) {
                throw new InvalidArgumentException("pepper '{$kid}' is not valid base64");
            }
            $peppers[(string) $kid] = $raw;
        }

        return new self(
            hubOrigin: rtrim($origin, '/'),
            peppers: $peppers,
            sessionHours: (int) self::env('SESSION_HOURS', '24'),
            loginRequestMinutes: (int) self::env('LOGIN_REQUEST_MINUTES', '3'),
            qrRequestMinutes: (int) self::env('QR_REQUEST_MINUTES', '2'),
            secureCookies: self::env('SECURE_COOKIES', '1') !== '0',
            webDist: self::env('WEB_DIST', dirname(__DIR__) . '/web/dist/browser'),
            cookieName: self::env('COOKIE_NAME', 'phpter_sid'),
            introspection: self::env('GRAPHQL_INTROSPECTION', '0') === '1',
            logLevel: self::env('LOG_LEVEL', 'info'),
            logSink: self::env('LOG_SINK', 'file'),
            logPath: self::raw('LOG_PATH') ?: dirname(__DIR__) . '/var/log/hub.log',
            logIdent: self::env('LOG_IDENT', 'phpter-hub'),
            defaultFoldersFile: self::raw('DEFAULT_FOLDERS_FILE') ?: dirname(__DIR__) . '/var/default-folders.json',
            webDefaultFoldersFile: self::raw('WEB_DEFAULT_FOLDERS_FILE') ?: dirname(__DIR__) . '/var/default-folders-web.json',
        );
    }

    /**
     * Reads KEY=VALUE lines. Real environment variables and web server parameters win over the file.
     * Keeps secrets such as TAG_PEPPERS out of the nginx configuration.
     */
    private static function loadEnvFile(string $path): void
    {
        if ($path === '') {
            return;
        }
        $lines = is_file($path) && is_readable($path) ? file($path, FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES) : false;
        if ($lines === false) {
            throw new InvalidArgumentException("HUB_ENV_FILE cannot be read: {$path}");
        }
        foreach ($lines as $line) {
            $line = trim($line);
            if ($line === '' || str_starts_with($line, '#') || !str_contains($line, '=')) {
                continue;
            }
            [$key, $value] = explode('=', $line, 2);
            self::$fileVars[trim($key)] = trim($value);
        }
    }

    /** Server parameters come from the environment or from fastcgi_param (for PHP-FPM). */
    private static function raw(string $name): ?string
    {
        $value = getenv($name);
        if ($value === false) {
            $value = $_SERVER[$name] ?? null;
        }

        return is_string($value) ? $value : null;
    }

    /** Any setting, from the environment or HUB_ENV_FILE (call after fromEnv() has loaded the file). */
    public static function setting(string $name, string $default = ''): string
    {
        return self::env($name, $default);
    }

    /**
     * Single place that refuses a required value that is missing or still a template placeholder.
     * The message names the variable, never its value.
     */
    private static function required(string $name): string
    {
        $value = self::env($name, '');
        if ($value === '') {
            throw new InvalidArgumentException("{$name} is not set; run bin/install.php to generate the secrets, and set {$name} in HUB_ENV_FILE");
        }
        if (self::isPlaceholder($value)) {
            throw new InvalidArgumentException("{$name} still holds a placeholder; replace it with a real value");
        }

        return $value;
    }

    /** Template placeholders start with "<" (such as "<paste-here>") or with "generate". */
    private static function isPlaceholder(string $value): bool
    {
        $value = ltrim($value);

        return str_starts_with($value, '<') || stripos($value, 'generate') === 0;
    }

    /** Absolute default SQLite file, so the web server and the CLI tools open the same file whatever the working directory. */
    public static function defaultSqlitePath(): string
    {
        return dirname(__DIR__) . '/var/dev.sqlite';
    }

    /** The SQLite file to open: SQLITE_PATH from the environment or HUB_ENV_FILE, else defaultSqlitePath(). */
    public static function sqlitePath(): string
    {
        return self::setting('SQLITE_PATH', self::defaultSqlitePath());
    }

    /** Falls back only when unset or empty. A value of "0" is a real value (PHP's ?: would treat it as unset). */
    private static function env(string $name, string $default): string
    {
        $value = self::raw($name) ?? (self::$fileVars[$name] ?? null);

        return $value === null || $value === '' ? $default : $value;
    }
}
