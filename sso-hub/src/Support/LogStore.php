<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Support;

use PDO;

/**
 * A copy of unhandled hub errors in the database, so the admin log browser needs no access to the system journal or
 * log files. Only fixed text, the exception class and the location are stored; never bodies, passwords, tokens or cookies.
 */
final class LogStore
{
    public const MAX_LIMIT = 200;
    private const DAY_MS = 86400000;

    public function __construct(private readonly PDO $pdo, private readonly Clock $clock)
    {
    }

    public function add(string $app, string $req, string $op, string $exc, string $at, string $msg): void
    {
        $now = $this->clock->nowMs();
        $stmt = $this->pdo->prepare(
            'INSERT INTO log_events (id, t, level, app, req, op, exc, msg, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
        );
        $stmt->execute([Uuid7::generate($now), $now, 'error', self::clip($app, 64), self::clip($req, 64), self::clip($op, 120), self::clip($exc, 200), self::clip($msg, 500), self::clip($at, 200)]);
    }

    /**
     * Removes stored errors for one app, or for every app when $app is null. With $until, only errors at or before that
     * time are removed, so an admin never deletes errors they have not seen. Nothing is removed on its own.
     */
    public function clear(?string $app, ?float $until = null): int
    {
        $sql = 'DELETE FROM log_events WHERE 1 = 1';
        $params = [];
        if ($app !== null) {
            $sql .= ' AND app = ?';
            $params[] = $app;
        }
        if ($until !== null) {
            $sql .= ' AND t <= ?';
            $params[] = (int) $until;
        }
        $stmt = $this->pdo->prepare($sql);
        $stmt->execute($params);

        return $stmt->rowCount();
    }

    /**
     * The apps that have errors, most recent first, with the count in the last 24 hours.
     *
     * @return list<array{name: string, errorsLast24h: int, errorsTotal: int, latestAt: float}>
     */
    public function apps(): array
    {
        $since = $this->clock->nowMs() - self::DAY_MS;
        $stmt = $this->pdo->prepare(
            'SELECT app, SUM(CASE WHEN t >= ? THEN 1 ELSE 0 END) AS day_count, COUNT(*) AS total, MAX(t) AS latest
             FROM log_events GROUP BY app ORDER BY latest DESC'
        );
        $stmt->execute([$since]);

        return array_map(static fn (array $row): array => [
            'name' => (string) $row['app'],
            'errorsLast24h' => (int) $row['day_count'],
            'errorsTotal' => (int) $row['total'],
            'latestAt' => (float) $row['latest'],
        ], $stmt->fetchAll());
    }

    /** @return list<array<string, mixed>> */
    public function entries(?string $app, int $limit, ?float $before, ?string $beforeId = null): array
    {
        $limit = max(1, min(self::MAX_LIMIT, $limit));
        $sql = 'SELECT id, t, level, app, req, op, exc, msg, at FROM log_events WHERE 1 = 1';
        $params = [];
        if ($app !== null) {
            $sql .= ' AND app = ?';
            $params[] = $app;
        }
        if ($before !== null) {
            // Rows that share the cursor's millisecond are kept by the id tie-break, so none are skipped.
            $time = (int) $before;
            if ($beforeId !== null) {
                $sql .= ' AND (t < ? OR (t = ? AND id < ?))';
                array_push($params, $time, $time, $beforeId);
            } else {
                $sql .= ' AND t < ?';
                $params[] = $time;
            }
        }
        $sql .= ' ORDER BY t DESC, id DESC LIMIT ' . $limit;
        $stmt = $this->pdo->prepare($sql);
        $stmt->execute($params);

        return array_map(static fn (array $row): array => [
            'id' => (string) $row['id'],
            'time' => (float) $row['t'],
            'level' => (string) $row['level'],
            'app' => (string) $row['app'],
            'requestId' => $row['req'] === null ? null : (string) $row['req'],
            'op' => $row['op'] === null ? null : (string) $row['op'],
            'exc' => $row['exc'] === null ? null : (string) $row['exc'],
            'msg' => (string) $row['msg'],
            'location' => $row['at'] === null ? null : (string) $row['at'],
        ], $stmt->fetchAll());
    }

    private static function clip(string $text, int $max): string
    {
        return mb_strlen($text) > $max ? mb_substr($text, 0, $max) : $text;
    }
}
