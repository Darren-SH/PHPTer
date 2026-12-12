<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Admin;

use InvalidArgumentException;
use PHPTer\SsoHub\Config;
use PHPTer\SsoHub\Support\Clock;
use PHPTer\SsoHub\Support\Tokens;
use PDO;

/**
 * Operator actions on registered websites (design §10, step 6). Used only by bin/website-admin.php.
 * Disabling sets deleted_at: the website's sign-in and createUser calls are refused from then on,
 * and its users are not affected. Re-enabling clears it again.
 */
final class WebsiteAdmin
{
    /**
     * Stored name that marks the built-in hub website. It is an internal key, so the row is found by this constant
     * and not by what admins see. The shown name comes from HUB_DISPLAY_NAME (see shownName()).
     */
    public const BUILTIN_NAME = 'SSO Hub';

    public function __construct(private readonly PDO $pdo, private readonly Clock $clock)
    {
    }

    /** @return list<array{id: string, name: string, returnUrls: list<string>, startUrl: ?string, homeUrl: ?string, canCreateUsers: bool, disabled: bool}> */
    public function list(): array
    {
        $rows = $this->pdo->query('SELECT id, name, return_urls, start_url, home_url, can_create_users, deleted_at FROM websites ORDER BY created_at, id')->fetchAll();

        return array_map(fn (array $r): array => [
            'id' => (string) $r['id'],
            'name' => $this->shownName((string) $r['name']),
            'returnUrls' => array_values((array) json_decode((string) $r['return_urls'], true)),
            'startUrl' => $r['start_url'] === null ? null : (string) $r['start_url'],
            'homeUrl' => $r['home_url'] === null ? null : (string) $r['home_url'],
            'canCreateUsers' => (int) $r['can_create_users'] === 1,
            'disabled' => $r['deleted_at'] !== null,
        ], $rows);
    }

    /**
     * Registers a website. Returns its id and secret; the secret is shown once and only its hash is stored.
     *
     * @param list<string> $returnUrls
     * @return array{id: string, secret: string}
     */
    public function add(string $name, array $returnUrls, bool $canCreateUsers, ?string $startUrl = null): array
    {
        $name = trim($name);
        if ($name === '' || mb_strlen($name) > 100) {
            throw new InvalidArgumentException('Give the website a name of 1 to 100 characters.');
        }
        // Reserved names are compared after trimming and ignoring case, so "sso hub" cannot stand in for the built-in row.
        if (mb_strtolower($name) === mb_strtolower(self::BUILTIN_NAME)) {
            throw new InvalidArgumentException('That name is reserved for the built-in ' . $this->shownName(self::BUILTIN_NAME) . ' website. Choose another name.');
        }
        $urls = $this->validUrls($returnUrls);
        $start = $this->validStartUrl($startUrl);

        $id = Tokens::random(16);
        $secret = Tokens::random(32);
        $this->pdo->prepare(
            'INSERT INTO websites (id, name, secret_hash, return_urls, start_url, can_create_users, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
        )->execute([$id, $name, Tokens::hash($secret), json_encode($urls, JSON_UNESCAPED_SLASHES), $start, $canCreateUsers ? 1 : 0, $this->clock->nowMs()]);

        return ['id' => $id, 'secret' => $secret];
    }

    /**
     * Replaces a website's return URLs. Sign-in only redirects to a URL in this exact list.
     *
     * @param list<string> $returnUrls
     */
    public function setReturnUrls(string $id, array $returnUrls): void
    {
        $this->require($id);
        $urls = $this->validUrls($returnUrls);
        $this->pdo->prepare('UPDATE websites SET return_urls = ? WHERE id = ?')
            ->execute([json_encode($urls, JSON_UNESCAPED_SLASHES), $id]);
    }

    /** The page visitors are sent to when the hub refuses a sign-in button. Null or empty removes it. */
    public function setHomeUrl(string $id, ?string $homeUrl): void
    {
        $this->require($id);
        $this->pdo->prepare('UPDATE websites SET home_url = ? WHERE id = ?')->execute([$this->validStartUrl($homeUrl), $id]);
    }

    /** Where the website's sign-in starts, for the hub's home page button. Null or empty removes the button. */
    public function setStartUrl(string $id, ?string $startUrl): void
    {
        $this->require($id);
        $this->pdo->prepare('UPDATE websites SET start_url = ? WHERE id = ?')->execute([$this->validStartUrl($startUrl), $id]);
    }

    /**
     * Deletes a website that nothing refers to. A website with users, sign-ins, invites or links cannot be
     * deleted without losing those records, so disable it instead. The built-in hub website is never deleted.
     */
    public function delete(string $id): void
    {
        $this->require($id);
        $name = $this->pdo->prepare('SELECT name FROM websites WHERE id = ?');
        $name->execute([$id]);
        if ((string) $name->fetchColumn() === self::BUILTIN_NAME) {
            throw new InvalidArgumentException('The ' . $this->shownName(self::BUILTIN_NAME) . ' website is built in and cannot be deleted.');
        }

        $references = 0;
        foreach (['users', 'login_requests', 'registration_invites', 'user_websites', 'site_opens'] as $table) {
            $count = $this->pdo->prepare("SELECT COUNT(*) FROM {$table} WHERE website_id = ?");
            $count->execute([$id]);
            $references += (int) $count->fetchColumn();
        }
        if ($references > 0) {
            throw new InvalidArgumentException('This website still has users, sign-ins or invites. Disable it instead of deleting it.');
        }

        $this->pdo->prepare('DELETE FROM websites WHERE id = ?')->execute([$id]);
    }

    public function disable(string $id): void
    {
        $this->setDisabled($id, true);
    }

    public function enable(string $id): void
    {
        $this->setDisabled($id, false);
    }

    public function setCanCreateUsers(string $id, bool $allowed): void
    {
        $this->require($id);
        $this->pdo->prepare('UPDATE websites SET can_create_users = ? WHERE id = ?')->execute([$allowed ? 1 : 0, $id]);
    }

    /** @return list<array{id: string, username: string, websiteName: ?string, isAdmin: bool}> */
    public function listUsers(): array
    {
        $rows = $this->pdo->query(
            'SELECT u.id, u.username, u.is_admin, w.name AS website_name FROM users u
             LEFT JOIN websites w ON w.id = u.website_id WHERE u.deleted_at IS NULL ORDER BY u.username_norm'
        )->fetchAll();

        return array_map(fn (array $r): array => [
            'id' => (string) $r['id'],
            'username' => (string) $r['username'],
            'websiteName' => $r['website_name'] === null ? null : $this->shownName((string) $r['website_name']),
            'isAdmin' => (int) $r['is_admin'] === 1,
        ], $rows);
    }

    /** The built-in hub website that owns accounts made by admins (created on first use). */
    public function hubSiteId(): string
    {
        $stmt = $this->pdo->prepare('SELECT id FROM websites WHERE name = ? AND deleted_at IS NULL ORDER BY created_at LIMIT 1');
        $stmt->execute([self::BUILTIN_NAME]);
        $id = $stmt->fetchColumn();
        if ($id !== false) {
            return (string) $id;
        }
        $id = Tokens::random(16);
        $this->pdo->prepare(
            'INSERT INTO websites (id, name, secret_hash, return_urls, can_create_users, created_at) VALUES (?, ?, ?, ?, 1, ?)'
        )->execute([$id, self::BUILTIN_NAME, Tokens::hash(Tokens::random(32)), '[]', $this->clock->nowMs()]);

        return $id;
    }

    /** Grants or removes admin. The last admin cannot be removed, so the hub always has one. */
    public function setAdmin(string $userId, bool $admin): void
    {
        $stmt = $this->pdo->prepare('SELECT is_admin FROM users WHERE id = ? AND deleted_at IS NULL');
        $stmt->execute([$userId]);
        $row = $stmt->fetch();
        if ($row === false) {
            throw new InvalidArgumentException("No user with id {$userId}");
        }
        if (!$admin && (int) $row['is_admin'] === 1) {
            $count = (int) $this->pdo->query('SELECT COUNT(*) FROM users WHERE is_admin = 1 AND deleted_at IS NULL')->fetchColumn();
            if ($count <= 1) {
                throw new InvalidArgumentException('The last administrator cannot be removed.');
            }
        }
        $this->pdo->prepare('UPDATE users SET is_admin = ? WHERE id = ?')->execute([$admin ? 1 : 0, $userId]);
    }

    private function validStartUrl(?string $startUrl): ?string
    {
        $url = trim((string) $startUrl);
        if ($url === '') {
            return null;
        }
        if (!preg_match('#\Ahttps?://[^/?\#]+(/[^?\#]*)?\z#', $url)) {
            throw new InvalidArgumentException("Start URL must be an absolute http(s) URL: {$url}");
        }

        return $url;
    }

    /**
     * @param list<string> $returnUrls
     * @return list<string>
     */
    private function validUrls(array $returnUrls): array
    {
        // Return URLs are optional: a website with none cannot send anyone back to itself until one is added.
        $urls = array_values(array_filter(array_map('trim', $returnUrls), static fn (string $u): bool => $u !== ''));
        foreach ($urls as $url) {
            if (!preg_match('#\Ahttps?://[^/?\#]+(/[^?\#]*)?\z#', $url)) {
                throw new InvalidArgumentException("Return URL must be an absolute http(s) URL: {$url}");
            }
        }

        return $urls;
    }

    /** The name admins see: the built-in website shows HUB_DISPLAY_NAME, every other website shows its own name. */
    private function shownName(string $storedName): string
    {
        return $storedName === self::BUILTIN_NAME
            ? Config::setting('HUB_DISPLAY_NAME', Config::DEFAULT_DISPLAY_NAME)
            : $storedName;
    }

    private function setDisabled(string $id, bool $disabled): void
    {
        $this->require($id);
        $this->pdo->prepare('UPDATE websites SET deleted_at = ? WHERE id = ?')
            ->execute([$disabled ? $this->clock->nowMs() : null, $id]);
    }

    private function require(string $id): void
    {
        $stmt = $this->pdo->prepare('SELECT 1 FROM websites WHERE id = ?');
        $stmt->execute([$id]);
        if ($stmt->fetch() === false) {
            throw new InvalidArgumentException("No website with id {$id}");
        }
    }
}
