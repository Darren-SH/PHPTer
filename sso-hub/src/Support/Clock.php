<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Support;

interface Clock
{
    public function nowMs(): int;
}
