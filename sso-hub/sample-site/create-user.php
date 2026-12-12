<?php

declare(strict_types=1);

// Create-account page for the sample site. Needs a website registered with can_create_users.
// Shows a registration link. Save the link to a blank NFC tag, then tap that tag on an Android phone to finish.

require __DIR__ . '/config.php';

session_start();

$message = '';
$link = null;
$username = trim((string) ($_POST['username'] ?? ''));

if ($_SERVER['REQUEST_METHOD'] === 'POST') {
    if (!hash_equals((string) ($_SESSION['csrf'] ??= bin2hex(random_bytes(16))), (string) ($_POST['csrf'] ?? ''))) {
        $message = 'Your form expired. Try again.';
    } else {
        try {
            $link = hub()->createUser($username);
        } catch (Throwable $e) {
            $message = $e->getMessage();
        }
    }
}
$csrf = $_SESSION['csrf'] ??= bin2hex(random_bytes(16));
$h = static fn (string $s): string => htmlspecialchars($s, ENT_QUOTES);
?>
<!doctype html>
<meta charset="utf-8">
<title>Create account</title>
<h1>Create account</h1>
<?php if ($message !== ''): ?>
  <p role="alert"><?= $h($message) ?></p>
<?php endif; ?>
<?php if ($link !== null): ?>
  <p>Registration link (valid until <?= $h($link['expiresAt']) ?>):</p>
  <p><code><?= $h($link['registrationUrl']) ?></code></p>
  <p>Save this link to a blank NFC tag with an NFC writer app, then tap that tag on an Android phone to finish.</p>
<?php else: ?>
  <form method="post">
    <input type="hidden" name="csrf" value="<?= $h($csrf) ?>">
    <label>Username <input name="username" required minlength="3" maxlength="32" pattern="[A-Za-z0-9][A-Za-z0-9._-]{1,30}[A-Za-z0-9]"></label>
    <button type="submit">Create account</button>
  </form>
<?php endif; ?>
