# Database backup

Runs on the WhatsApp worker server at 03:00 Colombo and uploads to the private
Oracle bucket `db-backups`. Files are AES-256 encrypted before they leave the server.

| Files | Contents | Kept |
|---|---|---|
| `nightly/day-01…31` | Everything except the tables below | about a month |
| `weekly/week-0…7` | `wa_messages`, `wa_chats`, `wa_media`, notification queue, AI logs (Sundays) | 8 weeks |

`wa_auth` (the WhatsApp login) is never included. Scan the QR code again after a restore.

The password is in `/home/ubuntu/backup.env` on the server and in the owner's Mac
Keychain as "Daily Cart database backup". **Without it the backups cannot be opened.**

After each upload the script records the time and size in `public.backup_runs`, which is
what "Backup & restore" on the Quest page shows. The page can also download a readable copy
and add missing records back from it. That copy is not encrypted and leaves out chats.

## Check or run it

```bash
systemctl list-timers db-backup.timer
journalctl -u db-backup.service -n 20
sudo systemctl start db-backup.service
```

## Alerts

Oracle emails the owner through the `db-backup-alerts` topic when either alarm fires:

- **Backup failed:** the service makes a request Oracle refuses (`ClientErrors` on the bucket).
- **No backup for 27 hours:** no upload arrived, for example because the server is down.

## Restore

Needs PostgreSQL 17 tools and an **empty** database. Never restore over the live one.

```bash
oci os object get -bn db-backups --name nightly/day-25.dump.enc --file n.enc
openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -in n.enc -out n.dump
psql "$NEW_DB" -c 'create schema if not exists extensions; create extension if not exists pgcrypto schema extensions; create extension if not exists "uuid-ossp" schema extensions; drop schema public'
pg_restore -d "$NEW_DB" --no-owner n.dump
pg_restore -d "$NEW_DB" --no-owner --data-only --disable-triggers w.dump   # weekly file, unlocked the same way
```

## Install

Needs `postgresql-client-17` (apt.postgresql.org). `backup.env` (mode 600) holds
`BACKUP_PAR_URL`, a write-only pre-authenticated request for the bucket that
expires 2036-01-01, and `BACKUP_PASSWORD`. Copy `db-backup.sh` to `/home/ubuntu/`,
the `.service` and `.timer` files to `/etc/systemd/system/`, then:

```bash
sudo systemctl daemon-reload && sudo systemctl enable --now db-backup.timer
```
