<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Backup;

use RuntimeException;
use PHPTer\SsoHub\Auth\SessionService;
use PHPTer\SsoHub\Support\AppError;
use PHPTer\SsoHub\Support\Clock;
use PHPTer\SsoHub\Support\Uuid7;
use PDO;
use Psr\Http\Message\StreamInterface;
use Throwable;
use ZipArchive;

/**
 * Admin backups: the database and the hub's env file (which holds the tag peppers), in one zip.
 * The browser encrypts the zip with a key from the admin's tag, so the server never sees that key.
 * Files are named with UUID v7 so two backups never clash.
 */
final class BackupService
{
    public const FORMAT = 1;
    /** Largest backup accepted on upload. Read and written in pieces, so this is a disk limit, not a memory one. */
    public const MAX_UPLOAD_BYTES = 1024 * 1024 * 1024;
    private const SQLITE_HEADER = "SQLite format 3\0";

    public function __construct(
        private readonly PDO $pdo,
        private readonly Clock $clock,
        private readonly SessionService $sessions,
        private readonly string $dir,
        private readonly string $restoresDir,
        private readonly string $dbPath,
        private readonly string $envFile,
        private readonly string $partSetting,
    ) {
    }

    public const DEFAULT_PART_BYTES = 52428800;
    private const MIN_PART_BYTES = 1024;
    private const MAX_PART_BYTES = 268435456;

    /**
     * Size of each part file's plain data, from BACKUP_PART_BYTES in the env file (default 50 MB).
     * The browser splits the backup with this size, and each part records it, so a restore needs no setting.
     */
    public function partBytes(): int
    {
        $raw = trim($this->partSetting);
        if ($raw === '') {
            return self::DEFAULT_PART_BYTES;
        }
        if (!ctype_digit($raw) || (int) $raw < self::MIN_PART_BYTES || (int) $raw > self::MAX_PART_BYTES) {
            throw new AppError('BAD_USER_INPUT', 'BACKUP_PART_BYTES must be a whole number of bytes between 1024 and 268435456.');
        }

        return (int) $raw;
    }

    /** Only signed-in admins may back up or restore. Returns the admin's user id. */
    public function requireAdmin(?string $token): string
    {
        $userId = $this->sessions->userIdFor($token);
        if ($userId === null) {
            throw new AppError('UNAUTHENTICATED', 'Sign in first.');
        }
        $stmt = $this->pdo->prepare('SELECT is_admin FROM users WHERE id = ? AND deleted_at IS NULL');
        $stmt->execute([$userId]);
        $row = $stmt->fetch();
        if ($row === false || (int) $row['is_admin'] !== 1) {
            throw new AppError('FORBIDDEN', 'Admins only.');
        }

        return $userId;
    }

    /** Writes a backup of the current database and env file. Returns its UUID v7 id. */
    public function create(): string
    {
        return $this->writeArchive(Uuid7::generate());
    }

    /**
     * Opens a backup for download and deletes it from disk: a backup is held only until it is downloaded.
     * The handle stays readable after the file is unlinked, so the response can stream it.
     *
     * @return resource
     */
    public function openDownload(string $id)
    {
        $path = $this->pathFor($id);
        $handle = is_file($path) ? @fopen($path, 'rb') : false;
        if ($handle === false) {
            throw new AppError('BAD_USER_INPUT', 'That backup does not exist or was already downloaded.');
        }
        unlink($path);

        return $handle;
    }

    /**
     * Receives a decrypted backup zip from the request body, streams it to disk, unpacks it, then removes the upload.
     *
     * @return array{restoredFrom: string, folder: string}
     */
    public function restoreUpload(StreamInterface $body): array
    {
        $this->ensureDir($this->dir);
        $path = $this->dir . '/' . Uuid7::generate() . '.upload.zip';
        $out = fopen($path, 'wb');
        if ($out === false) {
            throw new RuntimeException('Could not receive the backup.');
        }
        chmod($path, 0600);
        try {
            $size = 0;
            while (!$body->eof()) {
                $piece = $body->read(65536);
                $size += strlen($piece);
                if ($size > self::MAX_UPLOAD_BYTES) {
                    throw new AppError('BAD_USER_INPUT', 'That backup is too large.');
                }
                fwrite($out, $piece);
            }
            fclose($out);
            $out = null;

            return $this->restoreFile($path);
        } finally {
            if (is_resource($out)) {
                fclose($out);
            }
            unlink($path);
        }
    }

    /**
     * Unpacks a decrypted backup zip to restores/<backup id>/ after checking it. Nothing is copied into the living
     * database or settings: putting the files in place is a manual step, done by an operator.
     *
     * @return array{restoredFrom: string, folder: string}
     */
    private function restoreFile(string $path): array
    {
        $zip = new ZipArchive();
        if ($zip->open($path) !== true) {
            throw new AppError('BAD_USER_INPUT', 'That is not a backup file.');
        }
        try {
            $manifest = $zip->getFromName('manifest.json');
            $meta = is_string($manifest) ? json_decode($manifest, true) : null;
            if (!is_array($meta) || ($meta['format'] ?? null) !== self::FORMAT || !Uuid7::isValid((string) ($meta['id'] ?? ''))) {
                throw new AppError('BAD_USER_INPUT', 'The backup has an unknown format.');
            }
            $id = (string) $meta['id'];
            $this->ensureDir($this->restoresDir);
            $folder = $this->restoresDir . '/' . $id;
            if (file_exists($folder)) {
                throw new AppError('BAD_USER_INPUT', 'This backup was already unpacked.');
            }
            mkdir($folder, 0700);
            try {
                $this->extract($zip, 'database.sqlite', $folder);
                $this->extract($zip, 'hub.env', $folder);
                $this->writeFile($folder . '/manifest.json', $manifest);
                $this->checkDatabase($folder . '/database.sqlite');
            } catch (Throwable $e) {
                $this->removeFolder($folder);
                throw $e;
            }
        } finally {
            $zip->close();
        }

        return ['restoredFrom' => $id, 'folder' => $folder];
    }

    /** Copies one entry to disk in pieces, so a large database is never held in memory. */
    private function extract(ZipArchive $zip, string $name, string $folder): void
    {
        $in = $zip->getStream($name);
        if ($in === false) {
            throw new AppError('BAD_USER_INPUT', 'The backup is missing its database or settings.');
        }
        $target = $folder . '/' . $name;
        $out = fopen($target, 'wb');
        chmod($target, 0600);
        try {
            if (stream_copy_to_stream($in, $out) === false) {
                throw new AppError('BAD_USER_INPUT', 'The backup could not be unpacked.');
            }
        } finally {
            fclose($in);
            fclose($out);
        }
    }

    private function writeFile(string $target, string $bytes): void
    {
        file_put_contents($target, $bytes);
        chmod($target, 0600);
    }

    private function checkDatabase(string $path): void
    {
        $head = file_get_contents($path, false, null, 0, strlen(self::SQLITE_HEADER));
        if ($head !== self::SQLITE_HEADER) {
            throw new AppError('BAD_USER_INPUT', 'The backup is missing its database or settings.');
        }
        $pdo = new PDO('sqlite:' . $path, options: [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]);
        $ok = $pdo->query('PRAGMA integrity_check')->fetchColumn();
        $hasUsers = $pdo->query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'users'")->fetchColumn();
        $pdo = null;
        if ($ok !== 'ok' || $hasUsers === false) {
            throw new AppError('BAD_USER_INPUT', 'The backup database failed its check.');
        }
    }

    private function removeFolder(string $folder): void
    {
        foreach (glob($folder . '/*') ?: [] as $file) {
            unlink($file);
        }
        rmdir($folder);
    }

    private function writeArchive(string $id): string
    {
        if ($this->pdo->getAttribute(PDO::ATTR_DRIVER_NAME) !== 'sqlite') {
            throw new RuntimeException('MySQL backups are not supported in this release. Back up the MySQL database with its own tools, such as mysqldump.');
        }
        if (!class_exists(ZipArchive::class)) {
            throw new RuntimeException('The PHP zip extension is required for backups.');
        }
        if (!is_file($this->envFile)) {
            throw new RuntimeException('The settings file (HUB_ENV_FILE) was not found, so the backup cannot include it.');
        }
        $this->ensureDir($this->dir);

        $snapshot = $this->dir . '/' . $id . '.snapshot.db';
        $this->pdo->exec('VACUUM INTO ' . $this->pdo->quote($snapshot));
        $zipPath = $this->pathFor($id);
        $zip = new ZipArchive();
        if ($zip->open($zipPath, ZipArchive::CREATE | ZipArchive::OVERWRITE) !== true) {
            unlink($snapshot);
            throw new RuntimeException('Could not create the backup file.');
        }
        $zip->addFile($snapshot, 'database.sqlite');
        $zip->addFromString('hub.env', (string) file_get_contents($this->envFile));
        $zip->addFromString('manifest.json', (string) json_encode([
            'format' => self::FORMAT,
            'id' => $id,
            'createdAt' => gmdate('c', intdiv($this->clock->nowMs(), 1000)),
            'files' => ['database.sqlite', 'hub.env'],
        ], JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES));
        $zip->close();
        unlink($snapshot);
        chmod($zipPath, 0600);

        return $id;
    }

    private function pathFor(string $id): string
    {
        if (!Uuid7::isValid($id)) {
            throw new AppError('BAD_USER_INPUT', 'Not a backup id.');
        }

        return $this->dir . '/' . $id . '.zip';
    }

    private function ensureDir(string $dir): void
    {
        if (!is_dir($dir) && !mkdir($dir, 0700, true) && !is_dir($dir)) {
            throw new RuntimeException('Could not create the folder: ' . $dir);
        }
    }
}
