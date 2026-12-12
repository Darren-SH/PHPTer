<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Auth;

use InvalidArgumentException;

/**
 * Builds and strictly parses the tag URL, format v1 (plan §5.1):
 *   https://{host}{basePath}/t/{v}{kid}#{secret}
 *   v = "1", kid = 2 chars [0-9a-z], secret = base64url without padding.
 * Anything that does not match exactly is rejected.
 */
final class TagUrl
{
    public const FORMAT_VERSION = 1;

    private const KID_PATTERN = '/\A[0-9a-z]{2}\z/';
    private const SECRET_PATTERN = '/\A[A-Za-z0-9_-]+\z/';

    /**
     * @param list<int> $allowedSecretBytes byte lengths the sizing rules can produce (plan §5.3)
     */
    public function __construct(
        private readonly string $urlPrefix,
        private readonly array $allowedSecretBytes = [45, 309, 591],
    ) {
        // https everywhere; plain http only for localhost, which browsers treat as a secure context (plan §5.2).
        $https = '#\Ahttps://[^/?\#]+(/[^?\#]*)?\z#';
        $localhost = '#\Ahttp://(localhost|127\.0\.0\.1)(:\d+)?(/[^?\#]*)?\z#';
        if (!preg_match($https, $urlPrefix) && !preg_match($localhost, $urlPrefix)) {
            throw new InvalidArgumentException('urlPrefix must be https://host[/basePath] (http only for localhost)');
        }
        if (str_ends_with($urlPrefix, '/')) {
            throw new InvalidArgumentException('urlPrefix must not end with a slash');
        }
    }

    public static function encodeSecret(string $rawSecret): string
    {
        return rtrim(strtr(base64_encode($rawSecret), '+/', '-_'), '=');
    }

    public static function decodeSecret(string $secret): ?string
    {
        if (!preg_match(self::SECRET_PATTERN, $secret)) {
            return null;
        }
        $raw = base64_decode(strtr($secret, '-_', '+/'), true);
        if ($raw === false || self::encodeSecret($raw) !== $secret) {
            return null; // not canonical base64url
        }

        return $raw;
    }

    public function build(string $kid, string $rawSecret): string
    {
        $this->assertKid($kid);

        return sprintf('%s/t/%d%s#%s', $this->urlPrefix, self::FORMAT_VERSION, $kid, self::encodeSecret($rawSecret));
    }

    /**
     * @return array{formatVersion: int, keyId: string, secret: string} raw secret bytes
     * @throws InvalidArgumentException on any deviation from format v1
     */
    public function parse(string $url): array
    {
        $prefix = $this->urlPrefix . '/t/';
        if (!str_starts_with($url, $prefix)) {
            throw new InvalidArgumentException('wrong origin or path');
        }
        $rest = substr($url, strlen($prefix));

        // Path part must be exactly "{v}{kid}" and the fragment the secret, with no query or extra parts.
        if (!preg_match('/\A([^#?\/]+)#([^#?]+)\z/', $rest, $m)) {
            throw new InvalidArgumentException('malformed tag URL');
        }
        [, $pathPart, $secret] = $m;

        if (!preg_match('/\A(\d)([0-9a-z]{2})\z/', $pathPart, $p)) {
            throw new InvalidArgumentException('malformed version or key id');
        }

        return $this->proofFromParts((int) $p[1], $p[2], $secret);
    }

    /**
     * Validates the parts of a tag as sent by a client (the GraphQL input).
     *
     * @return array{formatVersion: int, keyId: string, secret: string}
     * @throws InvalidArgumentException
     */
    public function proofFromParts(int $formatVersion, string $keyId, string $secretB64): array
    {
        if ($formatVersion !== self::FORMAT_VERSION) {
            throw new InvalidArgumentException('unsupported format version');
        }
        if (!preg_match(self::KID_PATTERN, $keyId)) {
            throw new InvalidArgumentException('malformed key id');
        }
        $raw = self::decodeSecret($secretB64);
        if ($raw === null || !in_array(strlen($raw), $this->allowedSecretBytes, true)) {
            throw new InvalidArgumentException('secret has an invalid length or encoding');
        }

        return ['formatVersion' => $formatVersion, 'keyId' => $keyId, 'secret' => $raw];
    }

    private function assertKid(string $kid): void
    {
        if (!preg_match(self::KID_PATTERN, $kid)) {
            throw new InvalidArgumentException('key id must be 2 characters [0-9a-z]');
        }
    }
}
