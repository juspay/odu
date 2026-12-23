#!/usr/bin/env bash
# Console evidence for "a re-run reports its lanes" and "the later attempt
# decides". A status post has no visual motion, so this prints a transcript
# rather than recording a gif (dev/skills/pr-evidence/SKILL.md).
#
# Drives the real odu binary in throwaway worlds — their own catalog, hosts
# file, service origin and venue lock, all under one temp directory — against
# the FAKE GitHub in tests/e2e/fakeGithub.ts. Nothing reaches github.com: the
# fixture's origin only looks like GitHub, under an owner GitHub does not
# allow. Run inside the dev shell (it needs bun, jq, just, mkfifo, curl):
#
#   odu=$(nix build .#odu --no-link --print-out-paths)/bin/odu
#   nix develop -c bash tests/evidence/rerun-status-demo.sh "$odu" "$PWD" 18977
set -euo pipefail
ODU="$1"   # path to the odu binary
WT="$2"    # the odu checkout (for the fake GitHub)
PORT="$3"  # first of two free loopback ports for the throwaway services

die() { echo "rerun-status-demo: $*" >&2; exit 1; }
[ -x "$ODU" ] || die "not an executable odu: $ODU"
[ -f "$WT/tests/e2e/fakeGithub.ts" ] || die "not an odu checkout: $WT"

ROOT=$(mktemp -d /tmp/odu-demo-XXXX)
[ -n "$ROOT" ] && [ -d "$ROOT" ] || die "no temp directory"
WORLDS=()   # "name:port" of every world whose service may be running
HOLDER=""   # the process holding machine A's lane, while it does

listening() { curl -s -o /dev/null --max-time 2 "http://127.0.0.1:$1/"; }

# Run odu in WORLD (name, port) from DIR, which must be inside $ROOT: a world
# never reaches a service, a catalog or a checkout outside this directory.
odu_at() {
  local name=$1 port=$2 dir=$3
  shift 3
  case "$dir" in "$ROOT"/*) ;; *) die "refusing to run outside $ROOT: $dir" ;; esac
  ( cd -- "$dir" &&
    env ODU_STATE_DIR="$ROOT/$name/state" ODU_HOSTS="$ROOT/$name/hosts.json" \
      ODU_WEB_ORIGIN="http://127.0.0.1:$port" ODU_LEASE_LOCK="$ROOT/$name/venue.lease" \
      ODU_GH_BIN="$GH" "$ODU" "$@" )
}

# Stop WORLD's service when one listens, and wait (bounded) for it to go. Its
# home is under $ROOT/<name>/state and goes with $ROOT.
stop() {
  local name=$1 port=$2 cell pid home i
  listening "$port" || return 0   # `surface` would start a service otherwise
  cell=$(odu_at "$name" "$port" "$ROOT/$name" surface get service) || return 0
  pid=$(jq -r '.identity.pid // empty' <<<"$cell")
  home=$(jq -r '.identity.home // empty' <<<"$cell")
  case "$pid" in ''|*[!0-9]*) echo "no pid for $name's service; left as is" >&2; return 0 ;; esac
  case "$home" in "$ROOT"/*) ;; *) echo "$name's service home is outside $ROOT: ${home:-none}" >&2 ;; esac
  kill "$pid" 2>/dev/null || return 0
  for i in $(seq 150); do kill -0 "$pid" 2>/dev/null || return 0; sleep 0.2; done
  echo "$name's service ($pid) did not stop within 30s" >&2
  return 1
}

cleanup() {
  local world
  [ -z "$HOLDER" ] || kill "$HOLDER" 2>/dev/null || true
  for world in "${WORLDS[@]}"; do stop "${world%%:*}" "${world##*:}" || true; done
  case "$ROOT" in /tmp/odu-demo-*) rm -rf -- "$ROOT" ;; esac
}
trap cleanup EXIT
trap 'exit 130' INT TERM   # so an interrupt runs the cleanup too

world() { # world NAME PORT: a throwaway catalog, hosts file and venue lock
  mkdir -p "$ROOT/$1/state"
  printf '{"%s":"localhost"}' "$SYSTEM" > "$ROOT/$1/hosts.json"
  WORLDS+=("$1:$2")
}
fixture() { # fixture DIR JUSTFILE: a committed checkout with the made-up origin
  mkdir -p "$1"
  printf '%s' "$2" > "$1/justfile"
  printf '.ci/\n' > "$1/.gitignore"
  git -C "$1" init -q
  git -C "$1" add -A
  git -C "$1" -c user.email=a@b.c -c user.name=x commit -qm fixture
  git -C "$1" remote add origin "$ORIGIN_URL"
}
cmd() { printf '$ %s\n' "$*"; }
statuses() { # what the fake GitHub recorded, oldest first
  jq -r '"\(.sha[0:7])  \(.context)  \(.state)  \(.description)"' "$ROOT/github/statuses.jsonl"
}
field() { # field JSON NAME: a non-empty field, or the script stops
  local value
  value=$(jq -r ".$2 // empty" <<<"$1")
  [ -n "$value" ] || die "no $2 in: $1"
  printf '%s' "$value"
}

for p in "$PORT" "$((PORT + 1))"; do
  if listening "$p"; then die "port $p is taken; pick another"; fi
done
SYSTEM=$(nix eval --impure --raw --expr builtins.currentSystem)
GH=$(cd -- "$WT" && bun -e "import { fakeGithub } from './tests/e2e/fakeGithub.ts'; console.log(fakeGithub('$ROOT/github').bin)")
[ -x "$GH" ] || die "the fake gh was not made"
ORIGIN_URL=https://github.com/odu--fixture/none.git

echo '## 1. A posting run goes red; its lane is re-run alone and goes green'
world one "$PORT"
fixture "$ROOT/repo" "[metadata(\"ci\")]
default: flaky

flaky:
    test -e '$ROOT/marker'
"
cmd 'odu ci run -o json | jq "{runId, sha, outcome, posts}"'
rc=0; RED=$(odu_at one "$PORT" "$ROOT/repo" ci run -o json) || rc=$?
[ "$rc" -eq 1 ] || die "the first run should go red (exit 1), got exit $rc: $RED"
jq '{runId, sha, outcome, posts}' <<<"$RED"
RUN=$(field "$RED" runId)
cmd 'cat fake-github/statuses.jsonl'
statuses
cmd "touch marker   # outside the checkout: same commit"
touch "$ROOT/marker"
cmd "odu ci rerun --run $RUN flaky -o json | jq '{mode, effectiveRun}'"
RECEIPT=$(odu_at one "$PORT" "$ROOT/repo" ci rerun --run "$RUN" flaky -o json)
jq '{mode, effectiveRun}' <<<"$RECEIPT"
EFFECTIVE=$(field "$RECEIPT" effectiveRun)
cmd "odu ci wait --run $EFFECTIVE --settle -o json | jq '{outcome, posts}'"
odu_at one "$PORT" "$ROOT/repo" ci wait --run "$EFFECTIVE" --settle -o json | jq '{outcome, posts}'
cmd 'cat fake-github/statuses.jsonl'
statuses
stop one "$PORT"

echo
echo '## 2. Two machines run one commit: A starts, B runs start to finish, A finishes'
: > "$ROOT/github/statuses.jsonl"
GATE="$ROOT/gate"
fixture "$ROOT/two" "[metadata(\"ci\")]
default: lane

lane:
    if [ -p '$GATE' ]; then cat '$GATE' > /dev/null; fi
"
for clone in a b; do
  git clone -q "$ROOT/two" "$ROOT/$clone"
  git -C "$ROOT/$clone" remote set-url origin "$ORIGIN_URL"
done
SHA=$(git -C "$ROOT/two" rev-parse HEAD)
world wa "$PORT"
world wb "$((PORT + 1))"
mkfifo "$GATE"
# The writer end, held until B is done: it opens when A's lane opens the FIFO.
sleep 600 > "$GATE" &
HOLDER=$!
cmd 'machine A: odu ci run --no-wait   # its lane is held on a FIFO'
STARTED=$(odu_at wa "$PORT" "$ROOT/a" ci run --no-wait -o json)
A=$(field "$STARTED" runId); echo "$A"
for i in $(seq 300); do
  grep -q "lane@$SYSTEM.*pending.*\[${A#*-}\." "$ROOT/github/statuses.jsonl" && break
  [ "$i" -lt 300 ] || die "machine A's lane did not report running within 60s"
  sleep 0.2
done
rm -- "$GATE"   # B's lane finds no FIFO; A keeps the one it opened
cmd 'machine B: odu ci run -o json | jq "{runId, outcome}"'
odu_at wb "$((PORT + 1))" "$ROOT/b" ci run -o json | jq '{runId, outcome}'
kill "$HOLDER"; HOLDER=""
cmd "machine A: (lane released) odu ci wait --run $A --settle -o json | jq '{runId, outcome, reportingDebt}'"
odu_at wa "$PORT" "$ROOT/a" ci wait --run "$A" --settle -o json | jq '{runId, outcome, reportingDebt}'
cmd "gh api repos/odu--fixture/none/statuses/${SHA:0:7}…   # the fake's list, newest first"
"$GH" api "repos/odu--fixture/none/statuses/$SHA?per_page=100&page=1" |
  jq -r '.[] | "\(.id)  \(.context)  \(.state)  \(.description)"'
