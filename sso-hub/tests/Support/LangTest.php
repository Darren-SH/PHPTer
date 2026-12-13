<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Tests\Support;

use PHPTer\SsoHub\Support\Lang;
use PHPUnit\Framework\TestCase;
use Slim\Psr7\Factory\ServerRequestFactory;

final class LangTest extends TestCase
{
    protected function tearDown(): void
    {
        Lang::fromRequest((new ServerRequestFactory())->createServerRequest('GET', '/'));
    }

    public function testBothLocalesHaveTheSameKeys(): void
    {
        $gb = require dirname(__DIR__, 2) . '/lang/en-GB.php';
        $us = require dirname(__DIR__, 2) . '/lang/en-US.php';

        self::assertSame(array_keys($gb), array_keys($us));
    }

    public function testHeaderChoosesTheLocale(): void
    {
        $request = (new ServerRequestFactory())->createServerRequest('GET', '/')
            ->withHeader(Lang::LOCALE_HEADER, 'en-US');
        Lang::fromRequest($request);

        self::assertSame('en-US', Lang::locale());
    }

    public function testAcceptLanguageIsUsedWhenNoHeaderIsSent(): void
    {
        $request = (new ServerRequestFactory())->createServerRequest('GET', '/')
            ->withHeader('Accept-Language', 'de-DE,en-US;q=0.8');
        Lang::fromRequest($request);

        self::assertSame('en-US', Lang::locale());
    }

    public function testUnknownLocaleFallsBackToEnGb(): void
    {
        $request = (new ServerRequestFactory())->createServerRequest('GET', '/')
            ->withHeader(Lang::LOCALE_HEADER, 'fr-FR');
        Lang::fromRequest($request);

        self::assertSame('en-GB', Lang::locale());
    }

    public function testParametersAreFilledIn(): void
    {
        self::assertSame(
            'No user with id 42',
            Lang::t('site.noUser', ['id' => 42]),
        );
    }

    public function testMissingKeyShowsTheKey(): void
    {
        self::assertSame('no.such.key', Lang::t('no.such.key'));
    }
}
