<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Vault;

use InvalidArgumentException;
use PDO;
use PHPTer\SsoHub\Support\Lang;

/**
 * The plain-text types of folders and items. The browser seals names and contents; it declares these types so the hub
 * can refuse an item in a folder that does not take it. The hub checks what the browser declares. It cannot read a
 * sealed item, so it cannot confirm that the declared type is true.
 */
final class ItemTypes
{
    /**
     * What a folder takes. "any" is an ordinary folder. "software" is a folder of software keys (a product name and a
     * licence key), stored as vault entries with item_type "software".
     */
    public const CONTAINS = ['any', 'password', 'apikey', 'otp', 'ssh', 'txt', 'md', 'software'];
    /** The types of a vault entry: a password, an API key, an OTP secret or a software key. */
    public const VAULT_TYPES = ['password', 'apikey', 'otp', 'software'];
    public const FILE_TYPES = ['txt', 'md', 'other'];

    /**
     * Whether an item may sit in a folder that takes $contains. $kind is folder, file, vault or ssh; $type is the file or
     * vault type (ignored for folders and SSH keys). Folders only go in "any" folders. Mirrors the rule in the browser.
     */
    public static function fits(string $contains, string $kind, string $type): bool
    {
        return match ($kind) {
            'folder' => $contains === 'any',
            'ssh' => $contains === 'any' || $contains === 'ssh',
            'vault' => $contains === 'any' || $contains === $type,
            'file' => $type === 'other' ? $contains === 'any' : ($contains === 'any' || $contains === $type),
            default => false,
        };
    }

    /** Refuses an item that does not fit the folder. A null parent (Home) takes anything. */
    public static function assertFits(PDO $pdo, string $userId, ?string $parentId, string $kind, string $type): void
    {
        if ($parentId === null) {
            return;
        }
        $stmt = $pdo->prepare('SELECT kind, contains FROM my_data_items WHERE id = ? AND user_id = ?');
        $stmt->execute([$parentId, $userId]);
        $row = $stmt->fetch();
        if ($row === false) {
            throw new InvalidArgumentException(Lang::t('mydata.missing'));
        }
        if ((string) $row['kind'] !== 'folder') {
            throw new InvalidArgumentException(Lang::t('mydata.notAFolder'));
        }
        if (!self::fits((string) $row['contains'], $kind, $type)) {
            throw new InvalidArgumentException(Lang::t('mydata.wrongFolder'));
        }
    }

    /**
     * Records the type the browser has worked out for one of the user's items. $scope is "vault" (a password, key or OTP
     * entry) or "mydata" (a folder or file). It is not checked against the folder the item sits in: that is for saves and
     * moves, so a legacy item can be declared before it is moved.
     */
    public static function declare(PDO $pdo, string $userId, string $scope, string $id, string $type): void
    {
        if ($scope === 'vault') {
            if (!in_array($type, self::VAULT_TYPES, true)) {
                throw new InvalidArgumentException(Lang::t('mydata.typeRules'));
            }
            $stmt = $pdo->prepare('UPDATE vault_entries SET item_type = ?, api_key = ? WHERE id = ? AND user_id = ?');
            $stmt->execute([$type, $type === 'apikey' ? 1 : 0, $id, $userId]);
        } elseif ($scope === 'mydata') {
            $stmt = $pdo->prepare('SELECT kind FROM my_data_items WHERE id = ? AND user_id = ?');
            $stmt->execute([$id, $userId]);
            $kind = $stmt->fetchColumn();
            if ($kind === false) {
                throw new InvalidArgumentException(Lang::t('mydata.missing'));
            }
            if ((string) $kind === 'folder' && in_array($type, self::CONTAINS, true)) {
                $pdo->prepare('UPDATE my_data_items SET contains = ? WHERE id = ? AND user_id = ?')->execute([$type, $id, $userId]);
            } elseif ((string) $kind === 'file' && in_array($type, self::FILE_TYPES, true)) {
                $pdo->prepare('UPDATE my_data_items SET file_type = ? WHERE id = ? AND user_id = ?')->execute([$type, $id, $userId]);
            } else {
                throw new InvalidArgumentException(Lang::t('mydata.typeRules'));
            }
        } else {
            throw new InvalidArgumentException(Lang::t('mydata.typeRules'));
        }
    }
}
