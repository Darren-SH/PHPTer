# Installing the hub: secrets

The hub does not ship with secrets. Each install generates its own, on the machine that runs it, and the secrets are never committed to git or put in the example files.

## 1. Generate the env file

Run this from the `sso-hub` folder, with a path outside the project tree that only the hub's user can read:

```sh
php bin/install.php /path/to/hub.env
```

The command writes the file with mode `0600` and prints only the path and the variable names. It never prints a secret value.

It generates:

| Variable | Format |
|---|---|
| `TAG_PEPPERS` | A JSON object with one key id and one pepper, for example `{"k7":"<43 base64url characters>"}`. The key id is 2 characters from `[0-9a-z]`. The pepper is 32 random bytes, base64url without padding. |

The file also has a `HUB_ORIGIN` line holding a placeholder such as `<set-hub-origin-https-host-or-base-path>`. Replace it with the hub's URL, for example `https://host/sso-test`, with no trailing slash. Other settings are optional and are listed in the root `README.md`, under Configuration (`SQLITE_PATH`, `COOKIE_NAME`, `SECURE_COOKIES`, `WEB_DIST`, `SESSION_HOURS`, and so on).

The generator uses `random_bytes` through `Support/Tokens`, so the values are cryptographically strong.

## 2. Point the hub at the file

Set `HUB_ENV_FILE=/path/to/hub.env` in the web server or PHP-FPM parameters, and in the shell for the `bin/` tools. Real environment variables win over the file.

The hub refuses to start when `TAG_PEPPERS` or `HUB_ORIGIN` is missing or still a placeholder. The error names the variable and never its value.

## 3. Rotating secrets

Run the same command with `--force`:

```sh
php bin/install.php /path/to/hub.env --force
```

Before writing, the old file is copied to `/path/to/hub.env.bak-YYYYMMDD-HHMMSS`, with mode `0600`. Keep the backup until the rotation is checked, then delete it.

Rotating `TAG_PEPPERS` has a consequence. A tag's stored hash is an HMAC keyed with its pepper, so a new pepper cannot verify existing tags. After a rotation, every user's tag must be registered again with the new pepper. The hub has no bulk re-register command, so plan this per user before rotating. Also restart the web server or PHP-FPM so the new values are read.

To keep existing tags working during a planned change, keep the old pepper in `TAG_PEPPERS` under its old key id alongside the new one. Config picks the pepper from each user's key id, and new tags use the first key in the object. This is not automated, so make the change by hand and check it before removing the old key.

## 4. Keep the file safe

- Keep the env file out of git, in a folder the web server user can read and others cannot.
- Backups made by `BackupService` include the env file, so treat backup archives as secret.
- Do not paste the file into tickets, chat or logs.
