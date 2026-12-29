#!/usr/bin/env bash
# Encrypted database backup to a private Oracle Object Storage bucket.
#
#   nightly/day-01 … day-31    business data. Each slot is reused a month later.
#   weekly/week-0 … week-7     chats, notification queue and AI logs (Sundays).
#
# Reusing fixed slots means nothing ever has to be deleted, and with the size
# caps below the bucket cannot pass 31*60 + 8*200 MB = 3.5 GB (20 GB is free).
# wa_auth (the WhatsApp login) is never backed up: it is a credential, and a QR
# scan replaces it.
#
# Usage: db-backup.sh [nightly|weekly|auto|alert]
#   auto = nightly, plus weekly on Sunday. alert = tell Oracle that a run failed.
# Needs DATABASE_URL (worker.env) and BACKUP_PAR_URL + BACKUP_PASSWORD (backup.env).
# Restore: see db-backup.md
set -euo pipefail
umask 077
# The upload key cannot read, so Oracle refuses this request and counts it as a
# ClientError on the bucket. An Oracle alarm on that metric emails the owner.
if [ "${1:-}" = alert ]; then
  printf 'url = "%sbackup-failed"\n' "${BACKUP_PAR_URL:?}" |
    curl -sS --retry 4 --retry-connrefused --max-time 60 -K - -o /dev/null
  exit 0
fi

: "${DATABASE_URL:?}" "${BACKUP_PAR_URL:?}" "${BACKUP_PASSWORD:?}"
export BACKUP_PASSWORD PGCONNECT_TIMEOUT=30 TZ=Asia/Colombo
export PATH="/usr/lib/postgresql/17/bin:$PATH"

work=$(mktemp -d "${TMPDIR:-/tmp}/db-backup.XXXXXX")
trap 'rm -rf -- "$work"' EXIT
mb=$((1024 * 1024))
bulky="'wa_messages','wa_chats','wa_media','tracking_notification_jobs','ai_agent_runs'"

die() { echo "BACKUP FAILED: $*" >&2; exit 1; }

backup() { # kind slot raw_cap_mb upload_cap_mb pg_dump-args...
  local kind=$1 slot=$2 raw_cap=$3 upload_cap=$4 filter raw size md5 remote
  shift 4
  [ "$kind" = nightly ] && filter="not in ($bulky,'wa_auth')" || filter="in ($bulky)"
  # Checked before downloading anything: Supabase allows 5 GB of egress a month.
  raw=$(psql "$DATABASE_URL" -XAtc "select coalesce(sum(pg_table_size(relid)),0)::bigint from pg_stat_user_tables
        where (schemaname = 'public' or schemaname like 'tenant\_%') and relname $filter")
  [ "$raw" -le $((raw_cap * mb)) ] || die "$kind data is $((raw / mb)) MB, over the $raw_cap MB safety cap"

  pg_dump "$DATABASE_URL" -Fc -Z6 --no-owner --no-privileges "$@" -f "$work/dump"
  pg_restore -l "$work/dump" > "$work/toc"
  if [ "$kind" = nightly ]; then
    grep -q "TABLE DATA public orders " "$work/toc" || die "the dump has no orders in it"
  else
    grep -q "TABLE DATA public wa_messages " "$work/toc" || die "the dump has no chats in it"
  fi
  ! grep -q "TABLE DATA .* wa_auth " "$work/toc" || die "the dump contains the WhatsApp login"

  openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -salt -pass env:BACKUP_PASSWORD -in "$work/dump" -out "$work/enc"
  size=$(stat -c %s "$work/enc")
  [ "$size" -le $((upload_cap * mb)) ] || die "$kind backup is $((size / mb)) MB, over the $upload_cap MB safety cap"

  md5=$(openssl md5 -binary "$work/enc" | base64)
  # The URL is a secret, so it goes in through a config file, not the arguments.
  # Oracle rejects the upload if the bytes do not match Content-MD5.
  printf 'url = "%s%s"\n' "$BACKUP_PAR_URL" "$kind/$slot.dump.enc" > "$work/curl"
  remote=$(curl -sS --fail --retry 4 --retry-all-errors --max-time 900 -K "$work/curl" -T "$work/enc" \
    -H "Content-MD5: $md5" -H "opc-meta-created: $(date +%Y-%m-%dT%H:%M:%S%z)" -D - -o /dev/null) || die "$kind upload"
  grep -qiF "opc-content-md5: $md5" <<< "$remote" || die "$kind upload was not confirmed by Oracle"
  # Shown on the Quest page. The backup is already safe, so a failure here is only noted.
  psql "$DATABASE_URL" -Xq -v ON_ERROR_STOP=1 -v kind="$kind" -v size="$size" >/dev/null 2>&1 <<'SQL' || echo "note: could not record the run for the app"
create table if not exists public.backup_runs (
  kind varchar(16) primary key, finished_at timestamptz not null, size_bytes bigint not null);
alter table public.backup_runs enable row level security;
insert into public.backup_runs values (:'kind', now(), :size)
  on conflict (kind) do update set finished_at = excluded.finished_at, size_bytes = excluded.size_bytes;
SQL
  echo "$kind/$slot saved: $((raw / 1024)) KB in the database, $((size / 1024)) KB encrypted"
  rm -f "$work"/*
}

nightly() {
  backup nightly "day-$(date +%d)" 100 60 -n public -n 'tenant_*' \
    --exclude-table-data='*.wa_*' \
    --exclude-table-data='*.tracking_notification_jobs' --exclude-table-data='*.ai_agent_runs'
}
weekly() {
  backup weekly "week-$(( $(date +%s) / 604800 % 8 ))" 300 200 --data-only \
    -t '*.wa_messages' -t '*.wa_chats' -t '*.wa_media' \
    -t '*.tracking_notification_jobs' -t '*.ai_agent_runs'
}

case "${1:-auto}" in
  nightly) nightly ;;
  weekly) weekly ;;
  auto) nightly; if [ "$(date +%u)" = 7 ]; then weekly; fi ;;
  *) die "unknown mode: $1" ;;
esac
