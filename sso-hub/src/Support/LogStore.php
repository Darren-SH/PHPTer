<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Support;

use PDO;
use PDOException;

/**
 * A copy of unhandled hub errors in the database, for the admin log browser. Repeats of the same error (same app,
 * exception, location and message) are one row with a count and the last time seen, so a loop cannot grow the table.
 * Every field goes through the same cleaning as the log lines. Never bodies, passwords, tokens or cookies.
 */
final class LogStore
{
    public const MAX_LIMIT = 200;

    public function __construct(private readonly PDO $pdo, private readonly Clock $clock)
    {
    }

    public function add(string $app, string $req, string $op, string $exc, string $at, string $msg, string $level = 'error'): void
    {
        $now = $this->clock->nowMs();
        $app = Logger::clean($app, 64);
        $req = Logger::clean($req, 64);
        $op = Logger::clean($op, 80);
        $exc = Logger::clean($exc, 200);
        $at = Logger::clean($at, 200);
        $msg = Logger::clean($msg, 500);
        $level = $level === 'warning' ? 'warning' : 'error';
        $key = hash('sha256', implode("\x1f", [$app, $level, $exc, $at, $msg]));

        $bump = $this->pdo->prepare('UPDATE log_events SET count = count + 1, last_t = ?, req = ? WHERE dedupe_key = ?');
        $bump->execute([$now, $req, $key]);
        if ($bump->rowCount() > 0) {
            return;
        }
        try {
            $insert = $this->pdo->prepare(
                'INSERT INTO log_events (id, t, last_t, level, app, req, op, exc, msg, at, count, dedupe_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)'
            );
            $insert->execute([Uuid7::generate($now), $now, $now, $level, $app, $req, $op, $exc, $msg, $at, $key]);
        } catch (PDOException) {
            // Another request stored the same error first: count it there instead.
            $bump->execute([$now, $req, $key]);
        }
    }

    /** Removes stored errors for one app, or for every app when $app is null. With $until, only errors last seen at or before that time are removed. */
    public function clear(?string $app, ?float $until = null): int
    {
        $sql = 'DELETE FROM log_events WHERE 1 = 1';
        $params = [];
        if ($app !== null) {
            $sql .= ' AND app = ?';
            $params[] = $app;
        }
        if ($until !== null) {
            $sql .= ' AND last_t <= ?';
            $params[] = (int) $until;
        }
        $stmt = $this->pdo->prepare($sql);
        $stmt->execute($params);

        return $stmt->rowCount();
    }

    /**
     * The apps that have errors, most recent first. errorsLast24h and errorsTotal count occurrences: errorsLast24h
     * sums the groups last seen in the last 24 hours.
     *
     * @return list<array{name: string, errorsLast24h: int, errorsTotal: int, latestAt: float}>
     */
    public function apps(): array
    {
        $since = $this->clock->nowMs() - 86400000;
        $stmt = $this->pdo->prepare(
            'SELECT app,
                    SUM(CASE WHEN last_t >= ? THEN count ELSE 0 END) AS day_count,
                    SUM(count) AS total,
                    MAX(last_t) AS latest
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
        $sql = 'SELECT id, t, last_t, count, level, app, req, op, exc, msg, at FROM log_events WHERE 1 = 1';
        $params = [];
        if ($app !== null) {
            $sql .= ' AND app = ?';
            $params[] = $app;
        }
        if ($before !== null) {
            // Rows that share the cursor's millisecond are kept by the id tie-break, so none are skipped.
            $time = (int) $before;
            if ($beforeId !== null) {
                $sql .= ' AND (last_t < ? OR (last_t = ? AND id < ?))';
                array_push($params, $time, $time, $beforeId);
            } else {
                $sql .= ' AND last_t < ?';
                $params[] = $time;
            }
        }
        $sql .= ' ORDER BY last_t DESC, id DESC LIMIT ' . $limit;
        $stmt = $this->pdo->prepare($sql);
        $stmt->execute($params);

        return array_map(static fn (array $row): array => [
            'id' => (string) $row['id'],
            'time' => (float) $row['last_t'],
            'firstTime' => (float) $row['t'],
            'count' => (int) $row['count'],
            'level' => (string) $row['level'],
            'app' => (string) $row['app'],
            'requestId' => $row['req'] === null ? null : (string) $row['req'],
            'op' => $row['op'] === null ? null : (string) $row['op'],
            'exc' => $row['exc'] === null ? null : (string) $row['exc'],
            'msg' => (string) $row['msg'],
            'location' => $row['at'] === null ? null : (string) $row['at'],
        ], $stmt->fetchAll());
    }
}
