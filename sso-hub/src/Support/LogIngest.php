<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Support;

use PDO;
use PDOException;

/**
 * Stores the events an app sends with the ingestLogs mutation. The app name is the log source's name, never a value
 * from the batch. Each event id is stored once per app, so a retry of an event already received is a duplicate.
 */
final class LogIngest
{
    public const MAX_EVENTS = 40;
    public const MAX_BYTES = 40_960;
    private const MAX_AGE_MS = 7 * 86_400_000;
    private const KEEP_MS = 8 * 86_400_000;

    public function __construct(private readonly PDO $pdo, private readonly LogStore $store, private readonly Clock $clock)
    {
    }

    /**
     * @param array{v: int, dropped?: int, events: list<array<string, mixed>>} $batch
     * @return array{accepted: int, duplicate: int, rejected: int, rejectedEids: list<string>}
     */
    public function ingest(string $app, array $batch): array
    {
        $now = $this->clock->nowMs();
        $this->pdo->prepare('DELETE FROM log_ingested WHERE received_t < ?')->execute([$now - self::KEEP_MS]);

        $dropped = (int) ($batch['dropped'] ?? 0);
        if ($dropped > 0) {
            $this->store->add($app, '', 'outbox', '', '', "Outbox dropped {$dropped} events before sending", 'warning');
        }

        $result = ['accepted' => 0, 'duplicate' => 0, 'rejected' => 0, 'rejectedEids' => []];
        foreach ($batch['events'] as $event) {
            $eid = is_array($event) && is_string($event['eid'] ?? null) ? $event['eid'] : '';
            if (!$this->valid($event, $now)) {
                $result['rejected']++;
                $result['rejectedEids'][] = $eid;
                continue;
            }
            if (!$this->firstTime($app, $eid, $now)) {
                $result['duplicate']++;
                continue;
            }
            $this->store->add(
                $app,
                self::text($event['req'] ?? null),
                self::text($event['op'] ?? null),
                self::text($event['exc'] ?? null),
                self::text($event['at'] ?? null),
                (string) $event['msg'],
                (string) $event['level'],
            );
            $result['accepted']++;
        }

        return $result;
    }

    /** @param mixed $event */
    private function valid(mixed $event, int $now): bool
    {
        if (!is_array($event)) {
            return false;
        }
        if (!is_string($event['eid'] ?? null) || !preg_match('/\A[0-9a-f]{32}\z/', $event['eid'])) {
            return false;
        }
        if (!in_array($event['level'] ?? null, ['warning', 'error'], true)) {
            return false;
        }
        if (!is_string($event['msg'] ?? null) || trim($event['msg']) === '') {
            return false;
        }
        if (isset($event['t']) && is_string($event['t'])) {
            $when = strtotime($event['t']);
            if ($when !== false && ($when * 1000) < $now - self::MAX_AGE_MS) {
                return false;
            }
        }

        return true;
    }

    /** True when this app's event id is new. The id is recorded, so a repeat is counted as a duplicate. */
    private function firstTime(string $app, string $eid, int $now): bool
    {
        try {
            $this->pdo->prepare('INSERT INTO log_ingested (source_id, eid, received_t) VALUES (?, ?, ?)')
                ->execute([$app, $eid, $now]);

            return true;
        } catch (PDOException) {
            return false;
        }
    }

    private static function text(mixed $value): string
    {
        return is_string($value) ? $value : '';
    }
}
