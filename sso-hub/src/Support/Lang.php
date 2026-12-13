<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Support;

use Psr\Http\Message\ServerRequestInterface;

/**
 * Text shown to people by the hub, from lang/<locale>.php. The locale comes from the x-phpter-locale header that
 * the web app sends, else from Accept-Language, else en-GB. Keys are dot.camelCase; {name} in a message is a parameter.
 * Missing keys fall back to en-GB, then to the key itself, so a gap shows up instead of failing.
 */
final class Lang
{
    public const DEFAULT = 'en-GB';
    public const LOCALES = ['en-GB', 'en-US'];
    public const LOCALE_HEADER = 'x-phpter-locale';

    private static string $locale = self::DEFAULT;

    /** @var array<string, array<string, string>> */
    private static array $catalogues = [];

    /** Sets the locale for this request from its headers. */
    public static function fromRequest(ServerRequestInterface $request): void
    {
        $chosen = self::normalise($request->getHeaderLine(self::LOCALE_HEADER));
        if ($chosen === null) {
            $chosen = self::fromAcceptLanguage($request->getHeaderLine('Accept-Language'));
        }
        self::$locale = $chosen ?? self::DEFAULT;
    }

    public static function locale(): string
    {
        return self::$locale;
    }

    /** @param array<string, string|int> $params */
    public static function t(string $key, array $params = []): string
    {
        $text = self::catalogue(self::$locale)[$key]
            ?? self::catalogue(self::DEFAULT)[$key]
            ?? $key;

        return (string) preg_replace_callback(
            '/\{(\w+)\}/',
            static fn (array $m): string => array_key_exists($m[1], $params) ? (string) $params[$m[1]] : $m[0],
            $text,
        );
    }

    private static function normalise(string $value): ?string
    {
        $value = trim($value);

        return in_array($value, self::LOCALES, true) ? $value : null;
    }

    private static function fromAcceptLanguage(string $header): ?string
    {
        foreach (explode(',', $header) as $part) {
            $tag = trim(explode(';', $part)[0]);
            if ($tag === '') {
                continue;
            }
            $tag = strtolower($tag) === 'en-us' ? 'en-US' : (strtolower($tag) === 'en-gb' ? 'en-GB' : null);
            if ($tag !== null) {
                return $tag;
            }
        }

        return null;
    }

    /** @return array<string, string> */
    private static function catalogue(string $locale): array
    {
        if (!isset(self::$catalogues[$locale])) {
            $file = dirname(__DIR__, 2) . '/lang/' . $locale . '.php';
            $loaded = is_file($file) ? require $file : [];
            self::$catalogues[$locale] = is_array($loaded) ? $loaded : [];
        }

        return self::$catalogues[$locale];
    }
}
