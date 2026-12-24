<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Tests\Vault;

use InvalidArgumentException;
use PHPTer\SsoHub\Support\FixedClock;
use PHPTer\SsoHub\Tests\Support\DbTestCase;
use PHPTer\SsoHub\Vault\ItemTypes;
use PHPTer\SsoHub\Vault\MyDataStore;
use PHPTer\SsoHub\Vault\SshKeyStore;
use PHPTer\SsoHub\Vault\VaultStore;

/** Folder and item types are plain values. The hub refuses an item in a folder that does not take it. */
final class ItemTypesTest extends DbTestCase
{
    private const IV = 'AAAAAAAAAAAAAAAA';
    private const CT = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
    private const PUBLIC_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJr0xOiJb3c5mC9Qn0Yw5rAz1x1c3m6kq0d5w8vQ2r7Z darren@example';

    private VaultStore $vault;
    private MyDataStore $data;
    private SshKeyStore $ssh;

    protected function setUp(): void
    {
        parent::setUp();
        $clock = new FixedClock(self::NOW);
        $this->vault = new VaultStore($this->pdo, $clock);
        $this->data = new MyDataStore($this->pdo, $clock);
        $this->ssh = new SshKeyStore($this->pdo, $clock);
        $this->addWebsite('site1', 'Site One');
        $this->addUser('u1');
        $this->pdo->exec("INSERT INTO vault_meta (user_id, check_iv, check_ct, created_at) VALUES ('u1', 'AAAAAAAAAAAAAAAA', 'AAAAAAAAAAAAAAAAAAAAAAAA', 1)");
    }

    private function folder(string $contains): string
    {
        return $this->data->save('u1', null, null, 'folder', self::IV, self::CT, null, null, $contains)['id'];
    }

    public function testAFolderTakesOnlyItsOwnType(): void
    {
        self::assertTrue(ItemTypes::fits('password', 'vault', 'password'));
        self::assertFalse(ItemTypes::fits('password', 'vault', 'apikey'));
        self::assertFalse(ItemTypes::fits('password', 'vault', 'otp'));
        self::assertTrue(ItemTypes::fits('apikey', 'vault', 'apikey'));
        self::assertTrue(ItemTypes::fits('otp', 'vault', 'otp'));
        self::assertTrue(ItemTypes::fits('md', 'file', 'md'));
        self::assertFalse(ItemTypes::fits('md', 'file', 'txt'));
        self::assertTrue(ItemTypes::fits('ssh', 'ssh', 'ssh'));
        self::assertFalse(ItemTypes::fits('password', 'ssh', 'ssh'));
    }

    public function testAnyFolderTakesEverythingExceptFoldersInATypedFolder(): void
    {
        foreach ([['vault', 'otp'], ['vault', 'apikey'], ['file', 'other'], ['ssh', 'ssh']] as [$kind, $type]) {
            self::assertTrue(ItemTypes::fits('any', $kind, $type), "$kind/$type");
        }
        self::assertTrue(ItemTypes::fits('any', 'folder', ''));
        self::assertFalse(ItemTypes::fits('password', 'folder', ''));
    }

    public function testAnOtherFileDoesNotGoInATypedFolder(): void
    {
        self::assertFalse(ItemTypes::fits('md', 'file', 'other'));
        self::assertTrue(ItemTypes::fits('any', 'file', 'other'));
    }

    public function testAPasswordIsRefusedInAnOtpFolder(): void
    {
        $otp = $this->folder('otp');
        $this->expectException(InvalidArgumentException::class);
        $this->vault->save('u1', null, self::IV, self::CT, $otp, false, null, 'password');
    }

    public function testAPasswordIsAcceptedInAPasswordFolder(): void
    {
        $pw = $this->folder('password');
        $id = $this->vault->save('u1', null, self::IV, self::CT, $pw, false, null, 'password')['id'];

        self::assertSame($pw, $this->vault->page('u1', 0, 10)['items'][0]['parentId']);
        self::assertNotSame('', $id);
    }

    public function testAnEntryCannotBeMovedIntoAFolderThatDoesNotTakeIt(): void
    {
        $pw = $this->folder('password');
        $otp = $this->folder('otp');
        $id = $this->vault->save('u1', null, self::IV, self::CT, $pw, false, null, 'password')['id'];

        $this->expectException(InvalidArgumentException::class);
        $this->vault->move('u1', $id, $otp);
    }

    public function testAnEntryCannotBeChangedToATypeTheFolderRefuses(): void
    {
        $pw = $this->folder('password');
        $id = $this->vault->save('u1', null, self::IV, self::CT, $pw, false, null, 'password')['id'];

        $this->expectException(InvalidArgumentException::class);
        $this->vault->save('u1', $id, self::IV, self::CT, null, true, null, 'apikey');
    }

    public function testAnApiKeyFlagMustAgreeWithItsDeclaredType(): void
    {
        $this->expectException(InvalidArgumentException::class);
        $this->vault->save('u1', null, self::IV, self::CT, null, true, null, 'otp');
    }

    public function testAFileOfTheWrongTypeIsRefusedInAMarkdownFolder(): void
    {
        $md = $this->folder('md');
        $this->data->save('u1', null, $md, 'file', self::IV, self::CT, self::IV, self::CT, null, 'md');

        $this->expectException(InvalidArgumentException::class);
        $this->data->save('u1', null, $md, 'file', self::IV, self::CT, self::IV, self::CT, null, 'txt');
    }

    public function testAFolderCannotBeCreatedInsideATypedFolder(): void
    {
        $pw = $this->folder('password');

        $this->expectException(InvalidArgumentException::class);
        $this->data->save('u1', null, $pw, 'folder', self::IV, self::CT, null, null, 'any');
    }

    public function testAFolderKeepsTheTypeItWasCreatedWith(): void
    {
        $id = $this->folder('apikey');
        $folder = array_values(array_filter($this->data->list('u1', null), static fn (array $r): bool => $r['id'] === $id))[0];

        self::assertSame('apikey', $folder['contains']);
        self::assertNull($folder['fileType']);
    }

    public function testAnSshKeyIsRefusedInAPasswordFolder(): void
    {
        $pw = $this->folder('password');

        $this->expectException(InvalidArgumentException::class);
        $this->ssh->save('u1', null, 'laptop', self::PUBLIC_KEY, self::IV, self::CT, $pw);
    }

    public function testAnSshKeyIsAcceptedInAnSshFolder(): void
    {
        $ssh = $this->folder('ssh');
        $this->ssh->save('u1', null, 'laptop', self::PUBLIC_KEY, self::IV, self::CT, $ssh);

        self::assertSame(1, $this->ssh->page('u1', 0, 10)['total']);
    }

    public function testTheBrowserCanDeclareTheTypeOfAnExistingEntry(): void
    {
        $id = $this->vault->save('u1', null, self::IV, self::CT)['id'];
        ItemTypes::declare($this->pdo, 'u1', 'vault', $id, 'otp');

        self::assertSame('otp', $this->vault->page('u1', 0, 10)['items'][0]['itemType']);
    }

    public function testDeclaringAnApiKeyKeepsTheFlagAndTheTypeInStep(): void
    {
        $id = $this->vault->save('u1', null, self::IV, self::CT)['id'];
        ItemTypes::declare($this->pdo, 'u1', 'vault', $id, 'apikey');

        $item = $this->vault->page('u1', 0, 10)['items'][0];
        self::assertSame('apikey', $item['itemType']);
        self::assertTrue($item['apiKey']);
    }

    public function testADeclaredFolderAndFileTypeAreStored(): void
    {
        $folder = $this->folder('any');
        $file = $this->data->save('u1', null, null, 'file', self::IV, self::CT, self::IV, self::CT)['id'];
        ItemTypes::declare($this->pdo, 'u1', 'mydata', $folder, 'md');
        ItemTypes::declare($this->pdo, 'u1', 'mydata', $file, 'txt');

        $rows = $this->data->list('u1', null);
        $byId = [];
        foreach ($rows as $r) {
            $byId[$r['id']] = $r;
        }
        self::assertSame('md', $byId[$folder]['contains']);
        self::assertSame('txt', $byId[$file]['fileType']);
    }

    public function testAnUnknownTypeIsRefusedWhenDeclared(): void
    {
        $id = $this->vault->save('u1', null, self::IV, self::CT)['id'];

        $this->expectException(InvalidArgumentException::class);
        ItemTypes::declare($this->pdo, 'u1', 'vault', $id, 'banana');
    }

    public function testSoftwareIsInTheAllowedLists(): void
    {
        self::assertContains('software', ItemTypes::CONTAINS);
        self::assertContains('software', ItemTypes::VAULT_TYPES);
        self::assertNotContains('software', ItemTypes::FILE_TYPES);
    }

    public function testADeclaredSoftwareKeyIsStoredAsSoftwareWithoutTheApiKeyFlag(): void
    {
        $id = $this->vault->save('u1', null, self::IV, self::CT)['id'];
        ItemTypes::declare($this->pdo, 'u1', 'vault', $id, 'software');

        $item = $this->vault->page('u1', 0, 10)['items'][0];
        self::assertSame('software', $item['itemType']);
        self::assertFalse($item['apiKey']);
    }

    public function testAFolderCannotBeDeclaredWithAFileType(): void
    {
        $folder = $this->folder('any');

        $this->expectException(InvalidArgumentException::class);
        ItemTypes::declare($this->pdo, 'u1', 'mydata', $folder, 'other');
    }
}
