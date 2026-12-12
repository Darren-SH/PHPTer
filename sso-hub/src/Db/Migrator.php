<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Db;

use PDO;
use PDOException;
use RuntimeException;
use Throwable;

/**
 * Applies forward-only SQL migrations from migrations/<dialect>/*.sql, in name order.
 *
 * Each applied file is recorded in schema_migrations(name, applied_at, checksum), where checksum is the sha256 of
 * the file when it was applied. Applied files are never edited: a run refuses when a recorded file has changed.
 * Rows written before the checksum column existed get their checksum from the file as it is at upgrade time.
 *
 * Concurrency: two runs (web and cron, say) must not apply the same file. The record is checked again inside the lock.
 *  - SQLite: each file runs in BEGIN IMMEDIATE ... COMMIT, which takes the write lock. Any error rolls it back.
 *  - MySQL: GET_LOCK is held for the whole run and released in finally. MySQL DDL commits implicitly, so there is no
 *    transaction to roll back: a file that fails part-way can leave its earlier statements applied, and no record is
 *    written for it. Each file is run with one exec() call, as before.
 */
final class Migrator
{
    private const TABLE = 'schema_migrations';
    private const MYSQL_LOCK = 'phpter_schema_migrations';
    private const LOCK_TIMEOUT_SECONDS = 30;

    public function __construct(
        private readonly PDO $pdo,
        private readonly string $migrationsRoot,
    ) {
    }

    /** @return list<string> names of migrations applied by this call */
    public function migrate(): array
    {
        $dir = $this->dialectDir();

        return $this->serialized(function () use ($dir): array {
            $this->transaction(fn () => $this->ensureSchema());
            $this->transaction(fn () => $this->backfillChecksums($dir));

            $states = $this->status();
            $changed = array_values(array_map(
                fn (array $m) => $m['name'],
                array_filter($states, fn (array $m) => $m['state'] === 'changed'),
            ));
            if ($changed !== []) {
                throw new RuntimeException(
                    'Refusing to run: applied migration(s) changed since they were applied: '
                    . implode(', ', $changed)
                    . '. Restore the original file. Never edit an applied migration; add a new one instead.'
                );
            }

            $ran = [];
            foreach ($states as $migration) {
                if ($migration['state'] !== 'pending') {
                    continue;
                }
                $path = $dir . '/' . $migration['name'];
                if ($this->transaction(fn () => $this->applyOne($path, $migration['name'], $migration['checksum']))) {
                    $ran[] = $migration['name'];
                }
            }

            return $ran;
        });
    }

    /**
     * Read-only. Each migration file with its state: applied, pending (not yet recorded) or changed (the file no longer
     * matches its recorded checksum). Never creates or alters the table, so it is safe for --dry-run and status.
     *
     * @return list<array{name: string, state: string, checksum: string}>
     */
    public function status(): array
    {
        $dir = $this->dialectDir();
        $recorded = $this->recordedChecksums();

        $out = [];
        foreach ($this->files($dir) as $name => $path) {
            $checksum = $this->checksumOf($path, $name);
            if (!array_key_exists($name, $recorded)) {
                $state = 'pending';
            } elseif ($recorded[$name] === null || $recorded[$name] === $checksum) {
                $state = 'applied';
            } else {
                $state = 'changed';
            }
            $out[] = ['name' => $name, 'state' => $state, 'checksum' => $checksum];
        }

        return $out;
    }

    /** Creates schema_migrations, or adds the checksum column to a table created before checksums existed. */
    private function ensureSchema(): void
    {
        $this->pdo->exec(
            'CREATE TABLE IF NOT EXISTS ' . self::TABLE . ' ('
            . 'name VARCHAR(255) NOT NULL PRIMARY KEY, applied_at BIGINT NOT NULL, checksum VARCHAR(64) NULL)'
        );
        if (!in_array('checksum', $this->columns(), true)) {
            $this->pdo->exec('ALTER TABLE ' . self::TABLE . ' ADD COLUMN checksum VARCHAR(64) NULL');
        }
    }

    /** Fills in the checksum for rows recorded before the column existed. Rows that already have one are not touched. */
    private function backfillChecksums(string $dir): void
    {
        $stmt = $this->pdo->prepare('UPDATE ' . self::TABLE . ' SET checksum = ? WHERE name = ? AND checksum IS NULL');
        foreach ($this->files($dir) as $name => $path) {
            $stmt->execute([$this->checksumOf($path, $name), $name]);
        }
    }

    /** Applies one file, unless another run has recorded it since status() was read. Returns true when it ran. */
    private function applyOne(string $path, string $name, string $checksum): bool
    {
        $exists = $this->pdo->prepare('SELECT 1 FROM ' . self::TABLE . ' WHERE name = ?');
        $exists->execute([$name]);
        if ($exists->fetchColumn() !== false) {
            return false;
        }

        $sql = file_get_contents($path);
        if ($sql === false) {
            throw new RuntimeException("Cannot read migration {$name}");
        }
        $this->pdo->exec($sql);

        $insert = $this->pdo->prepare('INSERT INTO ' . self::TABLE . ' (name, applied_at, checksum) VALUES (?, ?, ?)');
        $insert->execute([$name, (int) round(microtime(true) * 1000), $checksum]);

        return true;
    }

    /** Runs $work in a write transaction on SQLite. On MySQL DDL auto-commits, so $work runs as it is. */
    private function transaction(callable $work): mixed
    {
        if (Database::dialect($this->pdo) !== 'sqlite') {
            return $work();
        }

        $this->pdo->exec('BEGIN IMMEDIATE');
        try {
            $result = $work();
            $this->pdo->exec('COMMIT');

            return $result;
        } catch (Throwable $e) {
            try {
                $this->pdo->exec('ROLLBACK');
            } catch (PDOException) {
                // Keep the original error; the connection is discarded with the failed run.
            }
            throw $e;
        }
    }

    /**
     * Holds an exclusive lock for the whole run on MySQL. On SQLite each transaction takes the write lock itself.
     *
     * @template T
     * @param callable(): T $work
     * @return T
     */
    private function serialized(callable $work): mixed
    {
        if (Database::dialect($this->pdo) === 'sqlite') {
            return $work();
        }

        $get = $this->pdo->prepare('SELECT GET_LOCK(?, ?)');
        $get->execute([self::MYSQL_LOCK, self::LOCK_TIMEOUT_SECONDS]);
        if ((int) $get->fetchColumn() !== 1) {
            throw new RuntimeException('Another migration run holds the lock; try again shortly.');
        }

        try {
            return $work();
        } finally {
            $release = $this->pdo->prepare('SELECT RELEASE_LOCK(?)');
            $release->execute([self::MYSQL_LOCK]);
        }
    }

    /** Column names of schema_migrations; empty when the table does not exist. */
    private function columns(): array
    {
        if (Database::dialect($this->pdo) === 'sqlite') {
            return array_column($this->pdo->query('PRAGMA table_info(' . self::TABLE . ')')->fetchAll(), 'name');
        }

        $stmt = $this->pdo->prepare(
            'SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?'
        );
        $stmt->execute([self::TABLE]);

        return $stmt->fetchAll(PDO::FETCH_COLUMN);
    }

    /** @return array<string, ?string> recorded name => checksum (null for rows from before checksums); read-only */
    private function recordedChecksums(): array
    {
        $columns = $this->columns();
        if ($columns === []) {
            return [];
        }
        $checksum = in_array('checksum', $columns, true) ? 'checksum' : 'NULL';

        return $this->pdo->query("SELECT name, {$checksum} AS checksum FROM " . self::TABLE)
            ->fetchAll(PDO::FETCH_KEY_PAIR);
    }

    private function dialectDir(): string
    {
        $dialect = Database::dialect($this->pdo);
        $dir = rtrim($this->migrationsRoot, '/') . '/' . $dialect;
        if (!is_dir($dir)) {
            throw new RuntimeException("No migrations for dialect '{$dialect}' in {$dir}");
        }

        return $dir;
    }

    /** @return array<string, string> file name => path, in name order */
    private function files(string $dir): array
    {
        $paths = glob($dir . '/*.sql') ?: [];
        sort($paths, SORT_STRING);

        $files = [];
        foreach ($paths as $path) {
            $files[basename($path)] = $path;
        }

        return $files;
    }

    private function checksumOf(string $path, string $name): string
    {
        $sum = hash_file('sha256', $path);
        if ($sum === false) {
            throw new RuntimeException("Cannot read migration {$name}");
        }

        return $sum;
    }
}
