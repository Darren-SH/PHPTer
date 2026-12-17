<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Tests\Vault;

use InvalidArgumentException;
use PHPTer\SsoHub\Support\FixedClock;
use PHPTer\SsoHub\Tests\Support\DbTestCase;
use PHPTer\SsoHub\Vault\VaultStore;

/** An API key is a vault entry with a plain flag and expiry date. The expiry must be readable by the hub. */
final class ApiKeyExpiryTest extends DbTestCase
{
    private const IV = 'AAAAAAAAAAAAAAAA';
    private const CT = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

    private VaultStore $vault;

    protected function setUp(): void
    {
        parent::setUp();
        $this->vault = new VaultStore($this->pdo, new FixedClock(self::NOW));
        $this->addWebsite('site1', 'Site One');
        $this->addUser('u1');
        $this->pdo->exec("INSERT INTO vault_meta (user_id, check_iv, check_ct, created_at) VALUES ('u1', 'AAAAAAAAAAAAAAAA', 'AAAAAAAAAAAAAAAAAAAAAAAA', 1)");
    }

    public function testAnApiKeyStoresItsFlagAndDateAndTheDateComesBackInTheList(): void
    {
        $saved = $this->vault->save('u1', null, self::IV, self::CT, null, true, '2027-03-01');

        self::assertTrue($saved['apiKey']);
        self::assertSame('2027-03-01', $saved['expiresOn']);
        $item = $this->vault->page('u1', 0, 10)['items'][0];
        self::assertTrue($item['apiKey']);
        self::assertSame('2027-03-01', $item['expiresOn']);
    }

    public function testAKeyWithNoExpiryStoresNull(): void
    {
        $this->vault->save('u1', null, self::IV, self::CT, null, true, null);
        $item = $this->vault->page('u1', 0, 10)['items'][0];

        self::assertTrue($item['apiKey']);
        self::assertNull($item['expiresOn']);
    }

    public function testAPlainPasswordIsNotAnApiKey(): void
    {
        $this->vault->save('u1', null, self::IV, self::CT);
        $item = $this->vault->page('u1', 0, 10)['items'][0];

        self::assertFalse($item['apiKey']);
        self::assertNull($item['expiresOn']);
    }

    public function testEditingAKeyChangesItsExpiry(): void
    {
        $id = $this->vault->save('u1', null, self::IV, self::CT, null, true, '2027-03-01')['id'];
        $this->vault->save('u1', $id, self::IV, self::CT, null, true, '2028-01-01');

        self::assertSame('2028-01-01', $this->vault->page('u1', 0, 10)['items'][0]['expiresOn']);
    }

    public function testAnExpiryOnAPlainPasswordIsRefused(): void
    {
        $this->expectException(InvalidArgumentException::class);
        $this->vault->save('u1', null, self::IV, self::CT, null, false, '2027-03-01');
    }

    public function testAnImpossibleDateIsRefused(): void
    {
        $this->expectException(InvalidArgumentException::class);
        $this->vault->save('u1', null, self::IV, self::CT, null, true, '2027-02-30');
    }

    public function testAMalformedDateIsRefused(): void
    {
        $this->expectException(InvalidArgumentException::class);
        $this->vault->save('u1', null, self::IV, self::CT, null, true, '01/03/2027');
    }
}
