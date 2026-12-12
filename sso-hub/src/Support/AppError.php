<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Support;

use GraphQL\Error\UserError;
use GraphQL\Error\ProvidesExtensions;

/**
 * A client-safe GraphQL error with a stable code in extensions.code (design §7).
 * Tag failures always use AUTH_FAILED so that the reason is never revealed.
 */
final class AppError extends UserError implements ProvidesExtensions
{
    /** @param array<string, mixed> $extra */
    public function __construct(
        private readonly string $errorCode,
        string $message,
        private readonly array $extra = [],
    ) {
        parent::__construct($message);
    }

    public static function authFailed(): self
    {
        return new self('AUTH_FAILED', 'Sign-in failed.');
    }

    public function getExtensions(): ?array
    {
        return ['code' => $this->errorCode] + $this->extra;
    }
}
