<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Tests\Backup;

use PHPTer\SsoHub\Auth\SessionService;
use PHPTer\SsoHub\Backup\BackupService;
use PHPTer\SsoHub\Db\Database;
use PHPTer\SsoHub\Db\Migrator;
use PHPTer\SsoHub\Support\AppError;
use PHPTer\SsoHub\Support\Uuid7;
use Slim\Psr7\Stream;
use PHPTer\SsoHub\Tests\Support\DbTestCase;
use PDO;
use ZipArchive;

final class BackupServiceTest extends DbTestCase
{
    private string $dir;
    private string $dbPath;
    private string $envFile;
    private BackupService $backups;

    protected function setUp(): void
    {
        parent::setUp();
        // A real file database, so VACUUM INTO and the restore check work on actual files.
        $this->dir = dirname(__DIR__, 2) . '/var/test-backups/' . bin2hex(random_bytes(4));
        mkdir($this->dir, 0700, true);
        $this->dbPath = $this->dir . '/hub.sqlite';
        $this->pdo = Database::sqlite($this->dbPath);
        (new Migrator($this->pdo, dirname(__DIR__, 2) . '/migrations'))->migrate();
        $this->envFile = $this->dir . '/hub.env';
        file_put_contents($this->envFile, "TAG_PEPPERS={\"a7\":\"pepper-one\"}\n");

        $this->addWebsite('site1', 'Site One');
        $this->insertUser('boss', 'boss', 1);
        $this->insertUser('alice', 'alice', 0);

        $this->backups = new BackupService(
            $this->pdo,
            $this->clock,
            new SessionService($this->pdo, $this->clock, 24),
            $this->dir . '/backups',
            $this->dir . '/restores',
            $this->dbPath,
            $this->envFile,
            '',
        );
    }

    /** A user with its own tag hash (the shared helper gives everyone the same one). */
    private function insertUser(string $id, string $username, int $admin): void
    {
        $this->pdo->prepare(
            'INSERT INTO users (id, username, username_norm, website_id, tag_format_version, tag_model,
                tag_pepper_kid, tag_secret_hash, created_at, is_admin)
             VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?)'
        )->execute([$id, $username, $username, 'site1', 'NTAG213', 'a7', hash('sha256', $id), self::NOW, $admin]);
    }

    protected function tearDown(): void
    {
        foreach (['backups', 'restores'] as $sub) {
            foreach (glob($this->dir . '/' . $sub . '/*/*') ?: [] as $f) {
                unlink($f);
            }
            foreach (glob($this->dir . '/' . $sub . '/*', GLOB_ONLYDIR) ?: [] as $d) {
                rmdir($d);
            }
            @rmdir($this->dir . '/' . $sub);
        }
        foreach (glob($this->dir . '/*') ?: [] as $f) {
            if (is_file($f)) {
                unlink($f);
            }
        }
        @rmdir($this->dir);
    }

    public function testUuid7IsVersion7AndSortsByTime(): void
    {
        $earlier = Uuid7::generate(1_700_000_000_000);
        $later = Uuid7::generate(1_700_000_001_000);
        self::assertTrue(Uuid7::isValid($earlier));
        self::assertSame('7', $earlier[14]);
        self::assertLessThan(0, strcmp(substr($earlier, 0, 13), substr($later, 0, 13)) >= 0 ? 1 : -1);
        self::assertNotSame(Uuid7::generate(), Uuid7::generate());
        self::assertFalse(Uuid7::isValid('../../etc/passwd'));
    }

    public function testOnlyAdminsCanBackUp(): void
    {
        $sessions = new SessionService($this->pdo, $this->clock, 24);
        self::assertSame('boss', $this->backups->requireAdmin($sessions->create('boss')));

        try {
            $this->backups->requireAdmin($sessions->create('alice'));
            self::fail('a non-admin was let in');
        } catch (AppError $e) {
            self::assertSame('FORBIDDEN', $e->getExtensions()['code']);
        }
        try {
            $this->backups->requireAdmin(null);
            self::fail('a signed-out caller was let in');
        } catch (AppError $e) {
            self::assertSame('UNAUTHENTICATED', $e->getExtensions()['code']);
        }
    }

    public function testBackupIsAZipNamedByUuid7AndDeletedOnDownload(): void
    {
        $id = $this->backups->create();
        self::assertTrue(Uuid7::isValid($id));
        $zipPath = $this->dir . '/backups/' . $id . '.zip';
        self::assertFileExists($zipPath);

        $zip = new ZipArchive();
        self::assertTrue($zip->open($zipPath) === true);
        self::assertSame(['database.sqlite', 'hub.env', 'manifest.json'], [$zip->getNameIndex(0), $zip->getNameIndex(1), $zip->getNameIndex(2)]);
        self::assertStringStartsWith('SQLite format 3', (string) $zip->getFromName('database.sqlite'));
        self::assertStringContainsString($id, (string) $zip->getFromName('manifest.json'));
        $zip->close();

        $bytes = $this->download($id);
        self::assertStringStartsWith('PK', $bytes);
        self::assertFileDoesNotExist($zipPath);
        $this->expectException(AppError::class);
        $this->backups->openDownload($id);
    }

    public function testThePartSizeComesFromTheSettingAndHasLimits(): void
    {
        self::assertSame(BackupService::DEFAULT_PART_BYTES, $this->backups->partBytes());
        $small = new BackupService($this->pdo, $this->clock, new SessionService($this->pdo, $this->clock, 24), $this->dir . "/backups", $this->dir . "/restores", $this->dbPath, $this->envFile, ' 4200 ');
        self::assertSame(4200, $small->partBytes());
        foreach (['100', '5x', '999999999999'] as $bad) {
            $svc = new BackupService($this->pdo, $this->clock, new SessionService($this->pdo, $this->clock, 24), $this->dir . "/backups", $this->dir . "/restores", $this->dbPath, $this->envFile, $bad);
            try {
                $svc->partBytes();
                self::fail('accepted ' . $bad);
            } catch (AppError) {
                self::assertTrue(true);
            }
        }
    }

    public function testRestoreUnpacksTheBackupAndLeavesTheLiveFilesAlone(): void
    {
        $id = $this->backups->create();
        $bytes = $this->download($id);

        $this->insertUser('bob', 'bob', 0);
        file_put_contents($this->envFile, "TAG_PEPPERS={\"a7\":\"changed\"}\n");

        $result = $this->restore($bytes);
        self::assertSame($id, $result['restoredFrom']);
        self::assertSame($this->dir . '/restores/' . $id, $result['folder']);
        self::assertFileExists($result['folder'] . '/database.sqlite');
        self::assertStringContainsString('pepper-one', (string) file_get_contents($result['folder'] . '/hub.env'));
        self::assertFileExists($result['folder'] . '/manifest.json');

        // Live files untouched.
        self::assertStringContainsString('changed', (string) file_get_contents($this->envFile));
        self::assertSame(1, (int) $this->pdo->query("SELECT COUNT(*) FROM users WHERE username = 'bob'")->fetchColumn());

        // The unpacked database holds the backup's state.
        $unpacked = Database::sqlite($result['folder'] . '/database.sqlite');
        self::assertSame(0, (int) $unpacked->query("SELECT COUNT(*) FROM users WHERE username = 'bob'")->fetchColumn());
        self::assertSame(1, (int) $unpacked->query("SELECT COUNT(*) FROM users WHERE username = 'alice'")->fetchColumn());
    }

    public function testTheSameBackupCannotBeUnpackedTwice(): void
    {
        $bytes = $this->download($this->backups->create());
        $this->restore($bytes);
        $this->expectException(AppError::class);
        $this->restore($bytes);
    }

    /** Downloads through the streaming handle, as the HTTP route does. */
    private function download(string $id): string
    {
        $handle = $this->backups->openDownload($id);
        $bytes = (string) stream_get_contents($handle);
        fclose($handle);

        return $bytes;
    }

    /** Sends bytes as an upload, as the restore route does. */
    private function restore(string $bytes): array
    {
        $path = $this->dir . '/' . bin2hex(random_bytes(4)) . '.upload';
        file_put_contents($path, $bytes);

        return $this->backups->restoreUpload(new Stream(fopen($path, 'rb')));
    }

    /** @param array<string, string> $files */
    private function zipWith(array $files): string
    {
        $path = $this->dir . '/' . bin2hex(random_bytes(4)) . '.zip';
        $zip = new ZipArchive();
        $zip->open($path, ZipArchive::CREATE);
        foreach ($files as $name => $data) {
            $zip->addFromString($name, $data);
        }
        $zip->close();
        $bytes = (string) file_get_contents($path);
        unlink($path);

        return $bytes;
    }
}
