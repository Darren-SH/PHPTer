<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Admin;

use InvalidArgumentException;
use RuntimeException;

/**
 * The folders the hub gives a new account in its vault. The list lives in a JSON file (DEFAULT_FOLDERS_FILE) that the
 * admin page edits. The server never sees the folders' contents: each one is created in the user's browser, encrypted
 * with the user's own key. A folder's name and what it may hold are the only things stored here.
 */
final class DefaultFolders
{
    /** Same choices as a vault folder's contents in the web app. */
    public const CONTAINS = ['any', 'password', 'apikey', 'otp', 'ssh', 'txt', 'md'];
    public const MAX_FOLDERS = 50;
    private const MAX_NAME = 60;

    public function __construct(private readonly string $path)
    {
    }

    /** Used until an admin saves a list. */
    public static function starter(): array
    {
        return [
            ['name' => 'Passwords', 'contains' => 'password'],
            ['name' => 'Authenticator codes', 'contains' => 'otp'],
            ['name' => 'Markdown notes', 'contains' => 'md'],
            ['name' => 'Documents', 'contains' => 'any'],
        ];
    }

    /** @return list<array{name: string, contains: string}> */
    public function load(): array
    {
        if (!is_file($this->path)) {
            return self::starter();
        }
        $raw = file_get_contents($this->path);
        $data = is_string($raw) ? json_decode($raw, true) : null;
        if (!is_array($data) || !isset($data['folders']) || !is_array($data['folders'])) {
            throw new RuntimeException('The default folders file is not valid JSON with a "folders" list.');
        }

        return $this->check($data['folders']);
    }

    /**
     * Validates the list and writes it. Replaces the file in one step, so a reader never sees half a file.
     *
     * @param list<array{name: string, contains: string}> $rows
     * @return list<array{name: string, contains: string}>
     */
    public function save(array $rows): array
    {
        $clean = $this->check($rows);
        $dir = dirname($this->path);
        if (!is_dir($dir) && !mkdir($dir, 0750, true) && !is_dir($dir)) {
            throw new RuntimeException('The default folders folder could not be created.');
        }
        $tmp = $this->path . '.tmp-' . bin2hex(random_bytes(6));
        $json = json_encode(['folders' => $clean], JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) . "\n";
        if (file_put_contents($tmp, $json, LOCK_EX) === false) {
            throw new RuntimeException('The default folders file could not be written.');
        }
        @chmod($tmp, 0640);
        if (!rename($tmp, $this->path)) {
            @unlink($tmp);
            throw new RuntimeException('The default folders file could not be replaced.');
        }

        return $clean;
    }

    /**
     * The folders an invite was sent with. Each name must be in the current list. The invite keeps this snapshot, so a
     * later change to the list does not change an invite already sent.
     *
     * @param list<string> $names
     * @return list<array{name: string, contains: string}>
     */
    public function pick(array $names): array
    {
        $byName = [];
        foreach ($this->load() as $row) {
            $byName[$row['name']] = $row;
        }
        $out = [];
        foreach (array_values(array_unique($names)) as $name) {
            if (!is_string($name) || !isset($byName[$name])) {
                throw new InvalidArgumentException('That default folder is not in the list.');
            }
            $out[] = $byName[$name];
        }

        return $out;
    }

    /**
     * @param array<mixed> $rows
     * @return list<array{name: string, contains: string}>
     */
    private function check(array $rows): array
    {
        if (count($rows) > self::MAX_FOLDERS) {
            throw new InvalidArgumentException('There can be at most ' . self::MAX_FOLDERS . ' default folders.');
        }
        $out = [];
        $seen = [];
        foreach ($rows as $row) {
            if (!is_array($row) || !is_string($row['name'] ?? null) || !is_string($row['contains'] ?? null)) {
                throw new InvalidArgumentException('Each default folder needs a name and a contents choice.');
            }
            $name = trim($row['name']);
            if ($name === '' || mb_strlen($name) > self::MAX_NAME) {
                throw new InvalidArgumentException('A default folder name must be 1 to ' . self::MAX_NAME . ' characters.');
            }
            $key = mb_strtolower($name);
            if (isset($seen[$key])) {
                throw new InvalidArgumentException('Two default folders have the same name.');
            }
            if (!in_array($row['contains'], self::CONTAINS, true)) {
                throw new InvalidArgumentException('Unknown contents choice.');
            }
            $seen[$key] = true;
            $out[] = ['name' => $name, 'contains' => $row['contains']];
        }

        return $out;
    }
}
