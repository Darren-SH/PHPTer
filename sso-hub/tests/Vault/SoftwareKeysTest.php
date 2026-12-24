<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Tests\Vault;

use InvalidArgumentException;
use PHPTer\SsoHub\Support\FixedClock;
use PHPTer\SsoHub\Support\Lang;
use PHPTer\SsoHub\Tests\Support\DbTestCase;
use PHPTer\SsoHub\Vault\ItemTypes;
use PHPTer\SsoHub\Vault\MyDataStore;
use PHPTer\SsoHub\Vault\VaultStore;

/**
 * Software keys: a vault entry with item_type 'software' (the sealed product name, licence key and note live in iv/ct),
 * placed in My Data folders whose contains is 'software'. The hub refuses a software key in a password folder and a
 * password in a software folder, on create and on move. Existing folder and item types must not change.
 *
 * The hub cannot read sealed values, so a blank product name or a missing note is a browser check (software-keys.mjs),
 * not a hub check. The hub checks the ciphertext only: it must be present and at most 16000 characters.
 */
final class SoftwareKeysTest extends DbTestCase
{
    private const IV = 'AAAAAAAAAAAAAAAA';
    private const CT = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
    private const CT_MAX = 16000;

    private VaultStore $vault;
    private MyDataStore $data;

    protected function setUp(): void
    {
        parent::setUp();
        $clock = new FixedClock(self::NOW);
        $this->vault = new VaultStore($this->pdo, $clock);
        $this->data = new MyDataStore($this->pdo, $clock);
        $this->addWebsite('site1', 'Site One');
        $this->addUser('u1');
        // A second user with its own tag secret hash (the helper gives every user the same one).
        $this->pdo->exec("INSERT INTO users (id, username, username_norm, website_id, tag_format_version, tag_model, tag_pepper_kid, tag_secret_hash, created_at)
            VALUES ('u2', 'ana', 'ana', 'site1', 1, 'NTAG213', 'a7', '" . str_repeat('b', 64) . "', 1)");
        $this->pdo->exec("INSERT INTO vault_meta (user_id, check_iv, check_ct, created_at) VALUES ('u1', 'AAAAAAAAAAAAAAAA', 'AAAAAAAAAAAAAAAAAAAAAAAA', 1)");
        $this->pdo->exec("INSERT INTO vault_meta (user_id, check_iv, check_ct, created_at) VALUES ('u2', 'AAAAAAAAAAAAAAAA', 'AAAAAAAAAAAAAAAAAAAAAAAA', 1)");
    }

    private function folder(string $contains, string $userId = 'u1'): string
    {
        return $this->data->save($userId, null, null, 'folder', self::IV, self::CT, null, null, $contains)['id'];
    }

    private function softwareKey(?string $parentId = null, string $userId = 'u1'): string
    {
        return $this->vault->save($userId, null, self::IV, self::CT, $parentId, false, null, 'software')['id'];
    }

    private function password(?string $parentId = null): string
    {
        return $this->vault->save('u1', null, self::IV, self::CT, $parentId, false, null, 'password')['id'];
    }

    private function parentOf(string $id, string $userId = 'u1'): ?string
    {
        foreach ($this->vault->page($userId, 0, 50)['items'] as $item) {
            if ($item['id'] === $id) {
                return $item['parentId'];
            }
        }
        self::fail('the entry is not listed for ' . $userId);
    }

    /** Asserts that $action is refused with the hub message for $langKey. */
    private function assertRefusedWith(string $langKey, callable $action): void
    {
        try {
            $action();
        } catch (InvalidArgumentException $e) {
            self::assertSame(Lang::t($langKey), $e->getMessage());

            return;
        }
        self::fail("expected a refusal with $langKey");
    }

    public function testASoftwareFolderTakesOnlySoftwareKeys(): void
    {
        self::assertTrue(ItemTypes::fits('software', 'vault', 'software'));
        self::assertFalse(ItemTypes::fits('software', 'vault', 'password'));
        self::assertFalse(ItemTypes::fits('software', 'vault', 'apikey'));
        self::assertFalse(ItemTypes::fits('software', 'vault', 'otp'));
        self::assertFalse(ItemTypes::fits('software', 'file', 'txt'));
        self::assertFalse(ItemTypes::fits('software', 'folder', ''));
        self::assertFalse(ItemTypes::fits('software', 'ssh', 'ssh'));
    }

    public function testAnyFolderTakesASoftwareKey(): void
    {
        self::assertTrue(ItemTypes::fits('any', 'vault', 'software'));
    }

    public function testASoftwareKeySavesIntoASoftwareFolderWithItsType(): void
    {
        $sw = $this->folder('software');
        $saved = $this->vault->save('u1', null, self::IV, self::CT, $sw, false, null, 'software');

        self::assertSame('software', $saved['itemType']);
        self::assertFalse($saved['apiKey']);
        self::assertNull($saved['expiresOn']);

        $item = $this->vault->page('u1', 0, 10)['items'][0];
        self::assertSame('software', $item['itemType']);
        self::assertSame($sw, $item['parentId']);
    }

    public function testASoftwareKeyIsRefusedInAPasswordFolderOnCreate(): void
    {
        $pw = $this->folder('password');

        $this->assertRefusedWith('mydata.wrongFolder', fn () => $this->vault->save('u1', null, self::IV, self::CT, $pw, false, null, 'software'));
    }

    public function testAPasswordIsRefusedInASoftwareFolder(): void
    {
        $sw = $this->folder('software');

        $this->assertRefusedWith('mydata.wrongFolder', fn () => $this->vault->save('u1', null, self::IV, self::CT, $sw, false, null, 'password'));
    }

    public function testASoftwareKeyCannotBeAnApiKey(): void
    {
        $this->assertRefusedWith('mydata.typeRules', fn () => $this->vault->save('u1', null, self::IV, self::CT, null, true, null, 'software'));
    }

    public function testAnUnknownItemTypeIsStillRefused(): void
    {
        $this->assertRefusedWith('mydata.typeRules', fn () => $this->vault->save('u1', null, self::IV, self::CT, null, false, null, 'software2'));
    }

    public function testAMissingSealedValueIsRefused(): void
    {
        $this->assertRefusedWith('vault.badData', fn () => $this->vault->save('u1', null, self::IV, '', null, false, null, 'software'));
    }

    public function testASealedValueAtTheLimitIsAccepted(): void
    {
        $this->vault->save('u1', null, self::IV, str_repeat('A', self::CT_MAX), null, false, null, 'software');

        self::assertSame(1, $this->vault->page('u1', 0, 10)['total']);
    }

    public function testASealedValueOverTheLimitIsRefused(): void
    {
        $this->assertRefusedWith('vault.badData', fn () => $this->vault->save('u1', null, self::IV, str_repeat('A', self::CT_MAX + 1), null, false, null, 'software'));
    }

    public function testMovingASoftwareKeyIntoASoftwareFolderIsAllowedAndIntoAPasswordFolderIsRefused(): void
    {
        $sw = $this->folder('software');
        $pw = $this->folder('password');
        $key = $this->softwareKey();

        $this->vault->move('u1', $key, $sw);
        self::assertSame($sw, $this->parentOf($key));

        $this->assertRefusedWith('mydata.wrongFolder', fn () => $this->vault->move('u1', $key, $pw));
        self::assertSame($sw, $this->parentOf($key), 'a refused move leaves the key where it was');
    }

    public function testAPasswordCannotBeMovedIntoASoftwareFolder(): void
    {
        $sw = $this->folder('software');
        $pw = $this->password();

        $this->assertRefusedWith('mydata.wrongFolder', fn () => $this->vault->move('u1', $pw, $sw));
        self::assertNull($this->parentOf($pw));
    }

    public function testASoftwareKeyMovesBackToTheRoot(): void
    {
        $sw = $this->folder('software');
        $key = $this->softwareKey($sw);

        $this->vault->move('u1', $key, null);

        self::assertNull($this->parentOf($key));
    }

    public function testDeclaringAnUnknownVaultTypeIsRefused(): void
    {
        $id = $this->password();

        $this->assertRefusedWith('mydata.typeRules', fn () => ItemTypes::declare($this->pdo, 'u1', 'vault', $id, 'bogus'));
    }

    public function testAFolderCanBeASoftwareFolderAndItsContentsTypeComesBack(): void
    {
        $id = $this->folder('software');
        $folder = array_values(array_filter($this->data->list('u1', null), static fn (array $r): bool => $r['id'] === $id))[0];

        self::assertSame('software', $folder['contains']);
        self::assertNull($folder['fileType']);
    }

    public function testAnUnknownFolderContentsIsRefused(): void
    {
        $this->assertRefusedWith('mydata.typeRules', fn () => $this->folder('software2'));
    }

    public function testNothingButAPasswordOrKeyEntryTakesASoftwareFolder(): void
    {
        $sw = $this->folder('software');
        $txt = $this->data->save('u1', null, null, 'file', self::IV, self::CT, self::IV, self::CT, null, 'txt')['id'];

        $this->assertRefusedWith('mydata.wrongFolder', fn () => $this->data->save('u1', null, $sw, 'folder', self::IV, self::CT, null, null, 'any'));
        $this->assertRefusedWith('mydata.wrongFolder', fn () => $this->data->save('u1', null, $sw, 'file', self::IV, self::CT, self::IV, self::CT, null, 'txt'));
        $this->assertRefusedWith('mydata.wrongFolder', fn () => $this->data->move('u1', $txt, $sw));
    }

    public function testDeletingASoftwareFolderRemovesItsSoftwareKeys(): void
    {
        $sw = $this->folder('software');
        $this->softwareKey($sw);

        $this->data->delete('u1', $sw);

        self::assertSame(0, $this->vault->page('u1', 0, 10)['total']);
    }

    public function testAnotherUserCannotMoveASoftwareKey(): void
    {
        $key = $this->softwareKey();
        $theirs = $this->folder('software', 'u2');

        $this->expectException(InvalidArgumentException::class);
        $this->vault->move('u2', $key, $theirs);
    }

    public function testAnotherUserCannotDeleteASoftwareKey(): void
    {
        $key = $this->softwareKey();

        $this->expectException(InvalidArgumentException::class);
        $this->vault->delete('u2', $key);
    }

    public function testAnApiKeyStillCannotGoInAPasswordFolder(): void
    {
        $pw = $this->folder('password');

        $this->assertRefusedWith('mydata.wrongFolder', fn () => $this->vault->save('u1', null, self::IV, self::CT, $pw, true, null, 'apikey'));
    }

    public function testTheVaultTypeListKeepsItsOrderWithSoftwareLast(): void
    {
        self::assertSame(['password', 'apikey', 'otp', 'software'], ItemTypes::VAULT_TYPES);
    }
}
