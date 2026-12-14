#!/usr/bin/env bash
# Pulls user-sent chat logs (POST /log -> FG_LOGS KV on the CF Worker) for review and keeps a
# list of the ones already reviewed so they are skipped next time.
#
#   bench/scripts/fetch-logs.sh            download logs not yet fetched or reviewed, print their paths
#   bench/scripts/fetch-logs.sh pending    list downloaded logs that are not marked reviewed
#   bench/scripts/fetch-logs.sh mark ID..  mark logs reviewed (ID = key without "log:"); "mark --all"
#                                    marks every downloaded log
#   bench/scripts/fetch-logs.sh status     counts
#
# Logs hold users' chats, so they live outside the repo:
#   downloads  ~/.local/share/freegent/logs/<id>.json   (override: FG_LOGS_DIR)
#   reviewed   ~/.config/freegent/reviewed-logs.txt     (override: FG_REVIEWED_FILE)
# Logs expire from KV after 14 days; review before then (downloaded copies are kept).
# Needs CLOUDFLARE_API_TOKEN in ~/.config/freegent/credentials (KV read permission).
set -euo pipefail

DIR="${FG_LOGS_DIR:-$HOME/.local/share/freegent/logs}"
REVIEWED="${FG_REVIEWED_FILE:-$HOME/.config/freegent/reviewed-logs.txt}"
CREDS="$HOME/.config/freegent/credentials"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
umask 077   # users' chats: new files 0600, new directories 0700
mkdir -p "$DIR" "$(dirname "$REVIEWED")"; touch "$REVIEWED"
chmod -R go-rwx "$DIR" 2>/dev/null || true   # files that arrived before the umask line, or by other means, are private too

is_reviewed() { grep -qxF -- "$1" "$REVIEWED"; }
downloaded()  { for f in "$DIR"/*.json; do [ -e "$f" ] && basename "$f" .json; done; true; }   # true: with no file the glob stays literal and the loop ends with status 1, which set -e turned into a silent exit

cmd="${1:-fetch}"
case "$cmd" in
  fetch)
    if [ -z "${CLOUDFLARE_API_TOKEN:-}" ] && [ -f "$CREDS" ]; then
      CLOUDFLARE_API_TOKEN="$(grep -E '^CLOUDFLARE_API_TOKEN=' "$CREDS" | cut -d= -f2- | tr -d '\r')"
    fi
    export CLOUDFLARE_API_TOKEN
    cd "$ROOT/cf-worker"
    ids="$(npx wrangler kv key list --binding FG_LOGS --remote \
      | python3 -c 'import json,sys; [print(k["name"][4:]) for k in json.load(sys.stdin) if k["name"].startswith("log:")]')"
    new=0
    for id in $ids; do
      [[ "$id" =~ ^[A-Za-z0-9_.-]+$ ]] || { echo "skipped key with an unexpected name" >&2; continue; }   # an id becomes part of a path
      is_reviewed "$id" && continue
      [ -e "$DIR/$id.json" ] && continue
      # Download to a temporary name, check it parses, then rename: an interrupted download used to leave
      # a partial <id>.json that every later run skipped as "already fetched".
      tmp="$DIR/.$id.json.part"
      if npx wrangler kv key get "log:$id" --binding FG_LOGS --remote > "$tmp" \
         && python3 -c 'import json,sys; json.load(open(sys.argv[1]))' "$tmp"; then
        mv "$tmp" "$DIR/$id.json"
        echo "$DIR/$id.json"; new=$((new + 1))
      else
        rm -f "$tmp"; echo "skipped $id: download failed or is not valid JSON" >&2
      fi
    done
    echo "fetched $new new log(s); mark reviewed with: bench/scripts/fetch-logs.sh mark <id>..." >&2 ;;
  pending)
    for id in $(downloaded); do is_reviewed "$id" || echo "$DIR/$id.json"; done ;;
  mark)
    shift
    [ "${1:-}" = "--all" ] && set -- $(downloaded)
    for id in "$@"; do
      id="$(basename "${id%.json}")"
      is_reviewed "$id" || echo "$id" >> "$REVIEWED"
    done
    echo "reviewed total: $(wc -l < "$REVIEWED")" ;;
  status)
    d=$(downloaded | wc -l); p=$(for id in $(downloaded); do is_reviewed "$id" || echo "$id"; done | wc -l)
    echo "downloaded: $d, pending review: $p, reviewed: $(wc -l < "$REVIEWED")" ;;
  *) sed -n '2,12p' "$0"; exit 1 ;;
esac
