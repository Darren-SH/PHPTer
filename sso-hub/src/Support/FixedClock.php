<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Support;

/** Test clock that only moves when told to. */
final class FixedClock implements Clock
{
    public function __construct(private int $ms)
    {
    }

    public function nowMs(): int
    {
        return $this->ms;
    }

    public function advance(int $ms): void
    {
        $this->ms += $ms;
    }
}
