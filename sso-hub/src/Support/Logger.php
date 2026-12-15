<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Support;

use InvalidArgumentException;
use RuntimeException;

/**
 * One JSON line per event, sent to the configured sink. Logging never fails a request: if the sink fails, the line goes
 * to PHP's error_log() instead.
 *
 * Fields: t (UTC time), level, app, req (request id), op (GraphQL operation or route), status, ms, exc (exception class),
 * msg (short fixed text), at (file:line). Absent fields are left out.
 *
 * Never pass request bodies, variables, passwords, vault contents, tokens, cookies or secrets to this class.
 */
final class Logger
{
    public const LEVELS = ['debug' => 0, 'info' => 1, 'warning' => 2, 'error' => 3];
    /** LOG_SINK values. error_log is not a sink: it is only the fallback when a sink fails. */
    public const SINKS = ['syslog', 'file'];
    private const MAX_MSG = 500;
    private const SYSLOG_PRIORITY = [
        'debug' => LOG_DEBUG,
        'info' => LOG_INFO,
        'warning' => LOG_WARNING,
        'error' => LOG_ERR,
    ];

    private bool $opened = false;

    public function __construct(
        private readonly string $minLevel,
        private readonly string $sink,
        private readonly string $ident,
        private readonly ?string $path,
        private readonly Clock $clock,
    ) {
        if (!isset(self::LEVELS[$minLevel])) {
            throw new InvalidArgumentException('LOG_LEVEL must be debug, info, warning or error');
        }
        if (!in_array($sink, self::SINKS, true)) {
            throw new InvalidArgumentException('LOG_SINK must be syslog or file');
        }
        if (!preg_match('/\A[A-Za-z0-9._-]{1,48}\z/', $ident)) {
            throw new InvalidArgumentException('LOG_IDENT may only contain letters, digits, ., _ and -');
        }
        if ($sink === 'file' && ($path === null || $path === '')) {
            throw new InvalidArgumentException('LOG_PATH is required when LOG_SINK=file');
        }
    }

    public function debug(string $op, string $msg, ?string $req = null, ?string $exc = null, ?string $at = null, ?int $status = null, ?int $ms = null): void
    {
        $this->write('debug', $op, $msg, $req, $exc, $at, $status, $ms);
    }

    public function info(string $op, string $msg, ?string $req = null, ?string $exc = null, ?string $at = null, ?int $status = null, ?int $ms = null): void
    {
        $this->write('info', $op, $msg, $req, $exc, $at, $status, $ms);
    }

    public function warning(string $op, string $msg, ?string $req = null, ?string $exc = null, ?string $at = null, ?int $status = null, ?int $ms = null): void
    {
        $this->write('warning', $op, $msg, $req, $exc, $at, $status, $ms);
    }

    public function error(string $op, string $msg, ?string $req = null, ?string $exc = null, ?string $at = null, ?int $status = null, ?int $ms = null): void
    {
        $this->write('error', $op, $msg, $req, $exc, $at, $status, $ms);
    }

    public function app(): string
    {
        return $this->ident;
    }

    /** The JSON line for an event, or null when the level is below LOG_LEVEL. Public so tests can check the format. */
    public function line(string $level, string $op, string $msg, ?string $req = null, ?string $exc = null, ?string $at = null, ?int $status = null, ?int $ms = null): ?string
    {
        if (!isset(self::LEVELS[$level]) || self::LEVELS[$level] < self::LEVELS[$this->minLevel]) {
            return null;
        }
        $fields = [
            't' => gmdate('Y-m-d\TH:i:s\Z', intdiv($this->clock->nowMs(), 1000)),
            'level' => $level,
            'app' => $this->ident,
            'req' => $req === null ? null : self::clean($req, 64),
            'op' => self::clean($op, 80),
            'status' => $status,
            'ms' => $ms,
            'exc' => $exc === null ? null : self::clean($exc, 200),
            'msg' => self::clean($msg, self::MAX_MSG),
            'at' => $at === null ? null : self::clean($at, 200),
        ];

        return (string) json_encode(array_filter($fields, static fn (mixed $v): bool => $v !== null && $v !== ''), JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    }

    private function write(string $level, string $op, string $msg, ?string $req, ?string $exc, ?string $at, ?int $status, ?int $ms): void
    {
        $line = $this->line($level, $op, $msg, $req, $exc, $at, $status, $ms);
        if ($line === null) {
            return;
        }
        try {
            match ($this->sink) {
                'syslog' => $this->toSyslog($level, $line),
                default => $this->toFile($line),
            };
        } catch (RuntimeException) {
            $this->toErrorLog($line);
        }
    }

    private function toSyslog(string $level, string $line): void
    {
        if (!$this->opened) {
            openlog($this->ident, LOG_PID, LOG_LOCAL0);
            $this->opened = true;
        }
        if (!syslog(self::SYSLOG_PRIORITY[$level], $line)) {
            $this->toErrorLog($line);
        }
    }

    /** Creates the folder 2750 and the file 0640, so a read-only group can read them. Never 0600. */
    private function toFile(string $line): void
    {
        $dir = dirname((string) $this->path);
        if (!is_dir($dir)) {
            if (!mkdir($dir, 02750, true) && !is_dir($dir)) {
                throw new RuntimeException('log folder cannot be created');
            }
            // umask can drop the setgid bit and group bits, so set the mode explicitly.
            @chmod($dir, 02750);
        }
        $isNew = !file_exists((string) $this->path);
        $handle = @fopen((string) $this->path, 'ab');
        if ($handle === false) {
            throw new RuntimeException('log file cannot be opened');
        }
        if (!fwrite($handle, $line . "\n")) {
            fclose($handle);
            throw new RuntimeException('log line cannot be written');
        }
        fclose($handle);
        if ($isNew) {
            @chmod((string) $this->path, 0640);
        }
    }

    private function toErrorLog(string $line): void
    {
        error_log($line);
    }

    /** Removes control characters and newlines, and cuts to the length. A line is always one line. */
    /** The one cleaning rule for every field: control characters become spaces and the length is capped. Also used for stored errors. */
    public static function clean(string $text, int $max): string
    {
        $text = (string) preg_replace('/[\x00-\x1F\x7F]+/u', ' ', $text);
        $text = trim($text);

        return mb_strlen($text) > $max ? mb_substr($text, 0, $max - 1) . '…' : $text;
    }
}
