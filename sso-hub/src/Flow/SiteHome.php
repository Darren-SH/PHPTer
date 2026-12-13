<?php

declare(strict_types=1);

namespace PHPTer\SsoHub\Flow;

use PHPTer\SsoHub\Support\Lang;
use PHPTer\SsoHub\Support\AppError;
use PHPTer\SsoHub\Support\Clock;
use PHPTer\SsoHub\Support\Tokens;
use PDO;

/**
 * The hub's home page for a signed-in person: the websites they are linked to, as buttons.
 *
 * A button click opens one website for two minutes, and only if the person tapped their tag within those two
 * minutes. The website's sign-in then needs that open record: one open, one sign-in. Nothing else is shared.
 */
final class SiteHome
{
    public const OPEN_WINDOW_MS = 120_000;

    public function __construct(private readonly PDO $pdo, private readonly Clock $clock)
    {
    }

    /** @return list<array{id: string, name: string, startUrl: string, homeUrl: ?string}> */
    public function sites(string $userId): array
    {
        $stmt = $this->pdo->prepare(
            'SELECT w.id, w.name, w.start_url, w.home_url FROM user_websites uw JOIN websites w ON w.id = uw.website_id '
            . 'WHERE uw.user_id = ? AND w.deleted_at IS NULL AND w.start_url IS NOT NULL ORDER BY w.name, w.id'
        );
        $stmt->execute([$userId]);

        return array_map(static fn (array $r): array => [
            'id' => (string) $r['id'],
            'name' => (string) $r['name'],
            'startUrl' => (string) $r['start_url'],
            'homeUrl' => $r['home_url'] === null || $r['home_url'] === '' ? null : (string) $r['home_url'],
        ], $stmt->fetchAll());
    }

    /**
     * Opens a website for the person. The session must have been created (tap) within the open window.
     *
     * @throws AppError FORBIDDEN when the tap is too old, the person is not linked, or the website is not available
     */
    public function open(string $userId, string $websiteId, ?int $sessionCreatedAt): string
    {
        $now = $this->clock->nowMs();
        if ($sessionCreatedAt === null || $sessionCreatedAt < $now - self::OPEN_WINDOW_MS) {
            throw new AppError('FORBIDDEN', Lang::t('signIn.tapToOpen'));
        }
        $site = array_values(array_filter($this->sites($userId), static fn (array $s): bool => $s['id'] === $websiteId));
        if ($site === []) {
            throw new AppError('FORBIDDEN', Lang::t('signIn.siteUnavailable'));
        }

        $this->pdo->prepare('INSERT INTO site_opens (id, user_id, website_id, expires_at, used_at) VALUES (?, ?, ?, ?, NULL)')
            ->execute([Tokens::random(16), $userId, $websiteId, $now + self::OPEN_WINDOW_MS]);

        return $site[0]['startUrl'];
    }

    /** True if the person opened this website recently and has not yet used that open for a sign-in. */
    public function hasOpen(string $userId, string $websiteId): bool
    {
        $stmt = $this->pdo->prepare(
            'SELECT 1 FROM site_opens WHERE user_id = ? AND website_id = ? AND used_at IS NULL AND expires_at > ?'
        );
        $stmt->execute([$userId, $websiteId, $this->clock->nowMs()]);

        return $stmt->fetchColumn() !== false;
    }

    /** Uses one open for a sign-in. Returns false if none is left (someone else used it first). */
    public function useOpen(string $userId, string $websiteId): bool
    {
        $now = $this->clock->nowMs();
        $stmt = $this->pdo->prepare(
            'SELECT id FROM site_opens WHERE user_id = ? AND website_id = ? AND used_at IS NULL AND expires_at > ? ORDER BY expires_at DESC LIMIT 1'
        );
        $stmt->execute([$userId, $websiteId, $now]);
        $id = $stmt->fetchColumn();
        if ($id === false) {
            return false;
        }
        $update = $this->pdo->prepare('UPDATE site_opens SET used_at = ? WHERE id = ? AND used_at IS NULL');
        $update->execute([$now, (string) $id]);

        return $update->rowCount() === 1;
    }
}
