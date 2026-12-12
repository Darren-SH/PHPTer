# Connecting a website to the SSO hub

This guide covers two things: adding a new website to the hub, and connecting its users, who sign in with their NFC tag. It is for operators (who run the hub) and for the people who build each website.

Design details: `../../docs/SSO_HUB_DESIGN.md`.

---

## 1. How it fits together

- The **hub** holds the accounts, the tags (as keyed hashes, never the tag secret) and the list of websites.
- Each **website** has an ID and a secret. It talks to the hub from its server, and it keeps its own sessions for its own users.
- A **user** has one tag. The same tag signs them in to every website that uses the hub.
- A website never sees a tag or a password. It gets a short-lived code from the hub, exchanges it, and learns who the user is.

```
Browser ── GET /account ──────────▶ Website          (no session yet)
Website ── createLoginRequest ────▶ Hub              (site credentials)
Browser ◀── redirect to hub login ─ Website
Browser ── taps tag ─────────────▶ Hub               (sign in to the hub)
Browser ── redirect to returnUrl ─▶ Website?code=…&state=…
Website ── exchangeCode(code) ────▶ Hub              (site credentials)
Website ◀── { userId, username, isAdmin } ── Hub
Website: check state, create its own session
```

---

## 2. Before you start

You need:

- The hub's address, for example `https://sso.example.com`. It must be HTTPS in production.
- An **admin** account on the hub. The first admin is set on the server (see §3.1).
- For each website: its public address (HTTPS), and a PHP 8.3+ server with `curl` or `file_get_contents` allowed to reach the hub.
- Blank NFC tags for the users, and an Android phone with Chrome for writing them (see §5.2).

---

## 3. Add the website to the hub

### 3.1 Make an admin (first time only)

On the hub server, with `HUB_ENV_FILE` pointing at the deployment's env file:

```
php bin/user-admin.php --username=NAME            # grant admin
php bin/user-admin.php --username=NAME --revoke    # remove admin (the last admin cannot be removed)
```

The account must already exist. Create it with `bin/add-user.php --username=NAME` (it prints a registration link, valid 24 hours) or from the admin page's **Create invite**.

### 3.2 Register the website

The easiest route is the admin page. Sign in with an admin account and open `/admin`:

1. Under **Add a website**, enter a name, one or more **return URLs** (for example `https://shop.example.com/sso/callback`), and tick **May create users** if this website should create accounts.
2. Submit. The page shows **SITE_ID** and **SITE_SECRET** **once**. Copy them now. Only a hash of the secret is stored.

The same can be done on the server:

```
php bin/add-website.php --name="Shop" --return-url=https://shop.example.com/sso/callback [--return-url=...] [--can-create-users]
```

Rules for return URLs:

- They must be absolute `http` or `https` URLs.
- The hub only redirects to an **exact** match of one of them. Any other URL is refused, which stops open redirects.
- Use a dedicated callback path, not the site's home page.

### 3.3 Manage websites

On the admin page, or on the server:

```
php bin/website-admin.php list
php bin/website-admin.php disable     --id=SITE_ID    # cannot sign in users or create accounts
php bin/website-admin.php enable      --id=SITE_ID
php bin/website-admin.php allow-users --id=SITE_ID    # may create users
php bin/website-admin.php deny-users  --id=SITE_ID
```

Disabling a website keeps its users and their tags. They just can't use that website until it is enabled again.

---

## 4. Connect the website

The website only needs the client in `client-php/` of this project. Copy these two files into the website, unchanged:

- `client-php/src/HubClient.php`
- `client-php/src/HubException.php`

They use the namespace `PHPTer\SsoClient`. Load them with `require` (or your autoloader).

### 4.1 Configuration

Keep the site ID and secret out of the web root and out of version control. Environment variables, or a config file outside the web root, are fine.

| Setting | Value |
|---|---|
| `HUB_URL` | Hub origin, for example `https://sso.example.com`. No trailing slash. |
| `SITE_ID` | From registration. |
| `SITE_SECRET` | From registration. Treat it like a password. |
| `SITE_URL` | This website's own origin, for example `https://shop.example.com`. Used to build the callback URL. The sample site defaults to `http://127.0.0.1:8081`. |

### 4.2 Start a sign-in

The sign-in starts on the website's server. Store a random `state` in the website's session, and send the browser to the hub:

```php
<?php
// login.php
session_start();
require __DIR__ . '/config.php';          // defines hub() and $siteUrl (see the sample site)

$state = rtrim(strtr(base64_encode(random_bytes(24)), '+/', '-_'), '=');
$_SESSION['sso_state'] = $state;

$created = hub()->createLoginRequest($siteUrl . '/sso/callback.php', $state);
header('Location: ' . $created['loginUrl']);
exit;
```

- The login request expires after 3 minutes by default.
- Make a new `state` for every sign-in.

### 4.3 Receive the user

The hub sends the browser back to your return URL with `?code=…&state=…`:

```php
<?php
// sso/callback.php
session_start();
require __DIR__ . '/config.php';

use PHPTer\SsoClient\HubClient;
use PHPTer\SsoClient\HubException;

try {
    $code = HubClient::handleReturn($_GET, (string) ($_SESSION['sso_state'] ?? ''));
    unset($_SESSION['sso_state']);

    $user = hub()->exchangeCode($code);      // ['userId' => ..., 'username' => ..., 'isAdmin' => ...]

    session_regenerate_id(true);
    $_SESSION['user'] = $user;               // your own session for this site
    header('Location: /account');
} catch (HubException $e) {
    http_response_code(400);
    echo 'Sign-in failed. Start again from the site.';
}
```

What each step does:

- `handleReturn` checks that the state matches the one you stored. This stops someone else's login being pushed into your session (login CSRF).
- `exchangeCode` trades the code for the user's ID, username and `isAdmin`. A code lasts 60 seconds, works once, and only for the website that asked. Any other attempt fails with `FLOW_EXPIRED`.
- `isAdmin` is true only for hub admins. The hub sets it from its own record at the moment of the exchange. It is sent only in this server-to-server call, never in the browser redirect, so a person signing in cannot change it.
- Create your own session after this. A website sign-in leaves no hub session behind, so it does not sign the user in anywhere else.

### 4.4 Look up a user later

```php
$user = hub()->getUser($userId);   // ['id' => ..., 'username' => ..., 'isAdmin' => ...], or null if the account is gone
```

Store the `userId` as your account key. Usernames can change, so don't use them as the key.

### 4.5 Sign out

Signing out of your site also signs the user out of the hub. Do it in two steps:

1. End your own session (clear your site's login).
2. Send the browser to the hub's sign-out address, which ends the hub session too. The hub then returns the browser to your site.

```php
// After clearing your own session:
header('Location: ' . $hub->signOutUrl('https://your-site.example/index.php'));
exit;
```

`signOutUrl()` builds `HUB_URL/signout?return=…`. The hub only returns the browser to an address whose origin (scheme, host and port) is a return URL of a registered website. Any other address goes to the sign-in page. The user is then signed out of the hub, so their next sign-in asks for the tag again.

Each website must send its users through `signOutUrl()`, so that one site's sign-out ends the hub session. Sessions on other websites are their own and are not ended.

---

### 4.6 Home page buttons

If you give the website a **sign-in start URL** when you register it (or in the admin page's Edit row), people who are linked to it see a button for it on the hub's home page. The start URL is where your own sign-in begins: the page that calls `createLoginRequest()` and redirects to the hub.

- Someone who taps their tag and has one website (and is not an admin) goes straight to it.
- A click on the button opens the website for two minutes, and only if they tapped their tag in the last two minutes. The sign-in then completes without a second tap. One open is used for one sign-in.
- Without a start URL, the website has no button, so people sign in to it from its own page.

---

## 5. Users

### 5.1 Existing hub accounts

Accounts are created on the hub, by an admin (`/admin/invite`, or `bin/add-user.php`), or by a website with **May create users** (see §5.2). Each account has one tag, and that tag works on every website that uses the hub.

### 5.2 Accounts created by a website

A website with **May create users** can make accounts for its own visitors:

```php
$link = hub()->createUser($username);   // ['registrationUrl' => ..., 'expiresAt' => ...]
```

- Show the `registrationUrl` to the person, or send it to them. It is valid for **24 hours** and works **once**.
- The person opens it on **Android Chrome** and taps a blank NFC tag to write their tag. Writing tags needs Web NFC, which is Chrome on Android only. An iPhone can sign in with a tag that is already written, but it cannot write one.
- If the tag already signs in someone else, the page asks before overwriting it.
- Accounts made this way belong to the website that created them.
- Limit: 100 invitations per website per hour.

### 5.3 Signing in on a computer with no NFC

The sign-in page on the hub shows a QR code. The person scans it with their phone, taps their tag, and the computer continues. Your website does not need to do anything extra for this.

---

## 6. Troubleshooting

| Symptom | Likely cause | What to do |
|---|---|---|
| `createLoginRequest` refuses the return URL | The URL is not an exact match of a registered return URL | Compare the scheme, host, port, and path. Add the URL with `--return-url` or on the admin page. |
| `AUTH_FAILED` on the site calls | Wrong `SITE_ID` or `SITE_SECRET`, or the website is disabled | Check the values. Run `website-admin.php list`. |
| `FLOW_EXPIRED` on `exchangeCode` | The code is older than 60 seconds, already used, or from another website | Start the sign-in again. Check that `HUB_URL` and the return URL belong to the same hub. |
| "Sign-in failed" with a state error | The state in the session does not match | Check that sessions persist between the two requests (cookie domain and `SameSite`). Restart the sign-in. |
| `FORBIDDEN` on `createUser` | The website may not create users | Run `website-admin.php allow-users --id=SITE_ID`, or tick the box on the admin page. |
| `RATE_LIMITED` | Too many attempts from one address | Wait for the `retryAfter` time given in the error. |
| The hub redirects to `http` | The hub is not on HTTPS | Put the hub behind HTTPS. Production should always use it. |

---

## 7. Checklist for a new website

- [ ] Website registered on the admin page (or `add-website.php`). `SITE_ID` and `SITE_SECRET` copied once and stored securely.
- [ ] Return URL is exactly the callback path used by the site.
- [ ] Website is on HTTPS. The hub URL is HTTPS.
- [ ] `HubClient.php` and `HubException.php` copied from `client-php/`.
- [ ] `login.php` and `callback.php` written. The state is checked on return.
- [ ] Tested: sign in with a test tag, see the username on the site, sign out.
- [ ] If the site creates users: `allow-users` set, and a test registration link written to a blank tag on Android Chrome.

---

## 8. Not yet available

- **Secret rotation.** To replace a website's secret, register a new website, move the site to it, and disable the old one.
- **Single sign-out.** Signing out of one website does not end the sessions on the other websites. Only the hub session ends.
