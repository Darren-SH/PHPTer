<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Vault;

use InvalidArgumentException;
use PDO;
use PHPTer\SsoHub\Support\Clock;
use PHPTer\SsoHub\Support\Lang;
use PHPTer\SsoHub\Support\Tokens;

/**
 * My Data: folders and files under the user's home. The server stores ids, the parent folder, the kind and the times.
 * Names, notes, sizes and contents are ciphertext sealed in the browser with the vault key (AES-256-GCM). A file's
 * contents are a separate body ciphertext, read only when its dialogue opens.
 */
final class MyDataStore
{
    /** Largest body ciphertext, in characters. A 5 MB file is about 6.7 MB once base64 encoded. */
    public const BODY_MAX = 7_500_000;
    private const CHILDREN_MAX = 2000;

    public function __construct(private readonly PDO $pdo, private readonly Clock $clock)
    {
    }

    /** @return list<array{id: string, parentId: ?string, kind: string, metaIv: string, metaCt: string, createdAt: int, updatedAt: int}> */
    public function list(string $userId, ?string $parentId): array
    {
        if ($parentId === null) {
            $stmt = $this->pdo->prepare(
                'SELECT id, parent_id, kind, meta_iv, meta_ct, created_at, updated_at, contains, file_type FROM my_data_items
                 WHERE user_id = ? AND parent_id IS NULL ORDER BY kind DESC, id LIMIT ' . self::CHILDREN_MAX
            );
            $stmt->execute([$userId]);
        } else {
            $this->requireFolder($userId, $parentId);
            $stmt = $this->pdo->prepare(
                'SELECT id, parent_id, kind, meta_iv, meta_ct, created_at, updated_at, contains, file_type FROM my_data_items
                 WHERE user_id = ? AND parent_id = ? ORDER BY kind DESC, id LIMIT ' . self::CHILDREN_MAX
            );
            $stmt->execute([$userId, $parentId]);
        }

        return array_map(fn (array $r): array => $this->meta($r), $stmt->fetchAll());
    }

    /** @return array{iv: string, ct: string} the body of a file. Only called when its dialogue opens. */
    public function body(string $userId, string $id): array
    {
        $stmt = $this->pdo->prepare('SELECT kind, body_iv, body_ct FROM my_data_items WHERE id = ? AND user_id = ?');
        $stmt->execute([$id, $userId]);
        $row = $stmt->fetch();
        if ($row === false || (string) $row['kind'] !== 'file' || $row['body_ct'] === null) {
            throw new InvalidArgumentException(Lang::t('mydata.missing'));
        }

        return ['iv' => (string) $row['body_iv'], 'ct' => (string) $row['body_ct']];
    }

    /**
     * Creates a folder or file, or changes an existing item's sealed name and note (and a file's contents when a body is
     * given). Folders have no body. Moving is a separate call.
     *
     * @return array{id: string, parentId: ?string, kind: string, metaIv: string, metaCt: string, createdAt: int, updatedAt: int, contains: ?string, fileType: ?string}
     */
    public function save(
        string $userId,
        ?string $id,
        ?string $parentId,
        string $kind,
        string $metaIv,
        string $metaCt,
        ?string $bodyIv,
        ?string $bodyCt,
        ?string $contains = null,
        ?string $fileType = null,
    ): array {
        if ($kind !== 'folder' && $kind !== 'file') {
            throw new InvalidArgumentException(Lang::t('mydata.kindRules'));
        }
        // A folder's type is fixed at creation; a file's type is set when it is created. Both are plain values.
        $contains = $kind === 'folder' ? ($contains ?? 'any') : 'any';
        $fileType = $kind === 'file' ? ($fileType ?? 'other') : 'other';
        if (!in_array($contains, ItemTypes::CONTAINS, true) || !in_array($fileType, ItemTypes::FILE_TYPES, true)) {
            throw new InvalidArgumentException(Lang::t('mydata.typeRules'));
        }
        $this->assertCipher($metaIv, $metaCt, 8, 1_000_000);
        if ($kind === 'folder' && ($bodyIv !== null || $bodyCt !== null)) {
            throw new InvalidArgumentException(Lang::t('mydata.folderHasNoBody'));
        }
        if ($bodyCt !== null) {
            $this->assertCipher((string) $bodyIv, $bodyCt, 8, self::BODY_MAX);
        }
        $this->requireVaultSetUp($userId);

        $now = $this->clock->nowMs();
        if ($id === null) {
            if ($kind === 'file' && $bodyCt === null) {
                throw new InvalidArgumentException(Lang::t('mydata.bodyRequired'));
            }
            if ($parentId !== null) {
                $this->requireFolder($userId, $parentId);
                ItemTypes::assertFits($this->pdo, $userId, $parentId, $kind, $fileType);
            }
            $id = Tokens::random(16);
            $this->pdo->prepare(
                'INSERT INTO my_data_items (id, user_id, parent_id, kind, meta_iv, meta_ct, body_iv, body_ct, created_at, updated_at, contains, file_type)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
            )->execute([$id, $userId, $parentId, $kind, $metaIv, $metaCt, $bodyIv, $bodyCt, $now, $now, $contains, $fileType]);
        } else {
            $current = $this->owned($userId, $id);
            if ((string) $current['kind'] !== $kind) {
                throw new InvalidArgumentException(Lang::t('mydata.kindRules'));
            }
            if ($kind === 'file' && $bodyCt === null) {
                // Rename or note change only: the existing body is kept.
                $this->pdo->prepare('UPDATE my_data_items SET meta_iv = ?, meta_ct = ?, updated_at = ? WHERE id = ? AND user_id = ?')
                    ->execute([$metaIv, $metaCt, $now, $id, $userId]);
            } else {
                $this->pdo->prepare(
                    'UPDATE my_data_items SET meta_iv = ?, meta_ct = ?, body_iv = ?, body_ct = ?, updated_at = ? WHERE id = ? AND user_id = ?'
                )->execute([$metaIv, $metaCt, $bodyIv, $bodyCt, $now, $id, $userId]);
            }
        }

        return $this->meta($this->owned($userId, $id));
    }

    /** Moves a file into another folder (or to the home folder when parentId is null). Folders cannot be moved in v1. */
    public function move(string $userId, string $id, ?string $parentId): void
    {
        $this->owned($userId, $id);
        if ($parentId !== null) {
            $this->requireFolder($userId, $parentId);
            $this->refuseMoveIntoSelf($userId, $id, $parentId);
            $item = $this->owned($userId, $id);
            ItemTypes::assertFits($this->pdo, $userId, $parentId, (string) $item['kind'], (string) $item['file_type']);
        }
        $this->pdo->prepare('UPDATE my_data_items SET parent_id = ?, updated_at = ? WHERE id = ? AND user_id = ?')
            ->execute([$parentId, $this->clock->nowMs(), $id, $userId]);
    }

    /** Deletes an item. A folder takes its whole contents with it. Returns how many items were removed. */
    public function delete(string $userId, string $id): int
    {
        $this->owned($userId, $id);
        $ids = [$id];
        $frontier = [$id];
        while ($frontier !== []) {
            $marks = implode(',', array_fill(0, count($frontier), '?'));
            $stmt = $this->pdo->prepare("SELECT id FROM my_data_items WHERE user_id = ? AND parent_id IN ($marks)");
            $stmt->execute([$userId, ...$frontier]);
            $frontier = array_map(static fn (array $r): string => (string) $r['id'], $stmt->fetchAll());
            array_push($ids, ...$frontier);
        }
        // Passwords and SSH keys can sit in a folder too, so they go with it.
        $folders = array_values(array_unique($ids));
        $marks = implode(',', array_fill(0, count($folders), '?'));
        $this->pdo->prepare("DELETE FROM vault_entries WHERE user_id = ? AND parent_id IN ($marks)")->execute([$userId, ...$folders]);
        $this->pdo->prepare("DELETE FROM ssh_keys WHERE user_id = ? AND parent_id IN ($marks)")->execute([$userId, ...$folders]);

        // Children first, so no row is left pointing at a deleted parent.
        foreach (array_reverse($ids) as $one) {
            $this->pdo->prepare('DELETE FROM my_data_items WHERE id = ? AND user_id = ?')->execute([$one, $userId]);
        }

        return count($ids);
    }

    /** A folder cannot go into itself or into one of its own folders. Walks up from the destination to the root. */
    private function refuseMoveIntoSelf(string $userId, string $id, string $parentId): void
    {
        $cursor = $parentId;
        for ($guard = 0; $cursor !== null && $guard < 1000; $guard++) {
            if ($cursor === $id) {
                throw new InvalidArgumentException(Lang::t('mydata.moveIntoSelf'));
            }
            $stmt = $this->pdo->prepare('SELECT parent_id FROM my_data_items WHERE id = ? AND user_id = ?');
            $stmt->execute([$cursor, $userId]);
            $row = $stmt->fetch();
            $cursor = $row === false || $row['parent_id'] === null ? null : (string) $row['parent_id'];
        }
    }

    /** @return array<string, mixed> */
    private function owned(string $userId, string $id): array
    {
        $stmt = $this->pdo->prepare('SELECT * FROM my_data_items WHERE id = ? AND user_id = ?');
        $stmt->execute([$id, $userId]);
        $row = $stmt->fetch();
        if ($row === false) {
            throw new InvalidArgumentException(Lang::t('mydata.missing'));
        }

        return $row;
    }

    private function requireFolder(string $userId, string $parentId): void
    {
        $item = $this->owned($userId, $parentId);
        if ((string) $item['kind'] !== 'folder') {
            throw new InvalidArgumentException(Lang::t('mydata.notAFolder'));
        }
    }

    private function requireVaultSetUp(string $userId): void
    {
        $stmt = $this->pdo->prepare('SELECT 1 FROM vault_meta WHERE user_id = ?');
        $stmt->execute([$userId]);
        if ($stmt->fetchColumn() === false) {
            throw new InvalidArgumentException(Lang::t('vault.setUpFirst'));
        }
    }

    private function assertCipher(string $iv, string $ct, int $minCt, int $maxCt): void
    {
        // Length is checked apart from the pattern: PCRE cannot repeat a class more than 65535 times.
        $len = strlen($ct);
        if (!preg_match('/\A[A-Za-z0-9_-]{16}\z/', $iv) || !preg_match('/\A[A-Za-z0-9_-]+\z/', $ct) || $len < $minCt || $len > $maxCt) {
            throw new InvalidArgumentException(Lang::t('vault.badData'));
        }
    }

    /** @param array<string, mixed> $r @return array{id: string, parentId: ?string, kind: string, metaIv: string, metaCt: string, createdAt: int, updatedAt: int, contains: ?string, fileType: ?string} */
    private function meta(array $r): array
    {
        return [
            'id' => (string) $r['id'],
            'parentId' => $r['parent_id'] === null ? null : (string) $r['parent_id'],
            'kind' => (string) $r['kind'],
            'metaIv' => (string) $r['meta_iv'],
            'metaCt' => (string) $r['meta_ct'],
            'createdAt' => (int) $r['created_at'],
            'updatedAt' => (int) $r['updated_at'],
            'contains' => (string) $r['kind'] === 'folder' ? (string) $r['contains'] : null,
            'fileType' => (string) $r['kind'] === 'file' ? (string) $r['file_type'] : null,
        ];
    }
}
