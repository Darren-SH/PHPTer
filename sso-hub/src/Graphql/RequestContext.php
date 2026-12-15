<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Graphql;

/**
 * Per-request state shared by resolvers and the HTTP layer.
 * Resolvers record cookie changes here; the HTTP layer writes them to the response.
 */
final class RequestContext
{
    /** A random id for this request (UUID v7). Written to the log and to every error's extensions. */
    public ?string $requestId = null;
    public ?string $issuedSessionToken = null;
    public bool $clearSession = false;
    /** Set by the HTTP layer when the request carries valid website credentials (design §7). */
    public ?string $websiteId = null;

    /** The app name when the request authenticated with a log-source credential, otherwise null. */
    public ?string $logSource = null;
    /** The "waiting for a tag" cookie, read by the HTTP layer (SignInExpectation). */
    public ?string $expectationToken = null;
    public ?string $issuedExpectation = null;
    public bool $clearExpectation = false;

    public function __construct(
        public readonly string $ip,
        public readonly ?string $sessionToken,
    ) {
    }
}
