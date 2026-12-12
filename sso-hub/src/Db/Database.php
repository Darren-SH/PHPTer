<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Db;

use PDO;

/**
 * Opens PDO connections for the two supported dialects (design §3, plan §11).
 */
final class Database
{
    public static function sqlite(string $path): PDO
    {
        $pdo = self::open('sqlite:' . $path, null, null);
        $pdo->exec('PRAGMA foreign_keys = ON');
        $pdo->exec('PRAGMA journal_mode = WAL');
        $pdo->exec('PRAGMA busy_timeout = 5000');

        return $pdo;
    }

    public static function mysql(string $dsn, string $user, string $password): PDO
    {
        return self::open($dsn, $user, $password);
    }

    /** Dialect name used to pick the migrations folder. */
    public static function dialect(PDO $pdo): string
    {
        return $pdo->getAttribute(PDO::ATTR_DRIVER_NAME) === 'sqlite' ? 'sqlite' : 'mysql';
    }

    private static function open(string $dsn, ?string $user, ?string $password): PDO
    {
        return new PDO($dsn, $user, $password, [
            PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
            PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
            PDO::ATTR_EMULATE_PREPARES => false,
        ]);
    }
}
