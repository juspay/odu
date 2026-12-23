#!/usr/bin/env bash
# Console evidence for "a re-run reports its lanes" and "the later attempt
# decides". A status post has no visual motion, so this prints a transcript
# rather than recording a gif (dev/skills/pr-evidence/SKILL.md).
#
# Drives the real odu binary in throwaway worlds — their own catalog, hosts
# file, service origin and venue lock — against the FAKE GitHub in
# tests/e2e/fakeGithub.ts. Nothing reaches github.com: the fixture's origin only
# looks like GitHub, under an owner GitHub does not allow. Run inside the dev
# shell (it needs bun, jq, just, mkfifo):
#
#   odu=$(nix build .#odu --no-link --print-out-paths)/bin/odu
#   nix develop -c bash tests/evidence/rerun-status-demo.sh "$odu" "$PWD" 18977
set -u
ODU="$1"   # path to the odu binary
WT="$2"    # the odu checkout (for the fake GitHub)
PORT="$3"  # first of two free loopback ports for the throwaway services

ROOT=$(mktemp -d /tmp/odu-demo-XXXX)
SYSTEM=$(nix eval --impure --raw --expr builtins.currentSystem)
GH=$(cd "$WT" && bun -e "import { fakeGithub } from './tests/e2e/fakeGithub.ts'; console.log(fakeGithub('$ROOT/github').bin)")
ORIGIN_URL=https://github.com/odu--fixture/none.git

world() { # world NAME PORT → exports that world's variables into this shell
  mkdir -p "$ROOT/$1/state"
  printf '{"%s":"localhost"}' "$SYSTEM" > "$ROOT/$1/hosts.json"
  export ODU_STATE_DIR="$ROOT/$1/state" ODU_HOSTS="$ROOT/$1/hosts.json" \
    ODU_WEB_ORIGIN="http://127.0.0.1:$2" ODU_LEASE_LOCK="$ROOT/$1/venue.lease" \
    ODU_GH_BIN="$GH"
}
fixture() { # fixture DIR JUSTFILE
  mkdir -p "$1" && printf '%s' "$2" > "$1/justfile" && printf '.ci/\n' > "$1/.gitignore"
  ( cd "$1" && git init -q && git add -A &&
    git -c user.email=a@b.c -c user.name=x commit -qm fixture &&
    git remote add origin "$ORIGIN_URL" )
}
listening() { curl -s -o /dev/null --max-time 2 "http://127.0.0.1:$1/"; }
stop() { # stop the service of the world in this shell, and remove its home
  local cell pid home
  # Asked only when something listens: `surface` starts a service otherwise.
  listening "${ODU_WEB_ORIGIN##*:}" || return 0
  cell=$("$ODU" surface get service 2>/dev/null) || return 0
  pid=$(jq -r .identity.pid <<<"$cell"); home=$(jq -r .identity.home <<<"$cell")
  kill "$pid" 2>/dev/null
  while kill -0 "$pid" 2>/dev/null; do sleep 0.2; done
  rm -rf "$home"
}
cmd() { printf '$ %s\n' "$*"; }
statuses() { # what the fake GitHub recorded, oldest first
  jq -r '"\(.sha[0:7])  \(.context)  \(.state)  \(.description)"' "$ROOT/github/statuses.jsonl"
}

for p in "$PORT" "$((PORT + 1))"; do
  if listening "$p"; then echo "port $p is taken; pick another" >&2; rm -rf "$ROOT"; exit 1; fi
done

echo '## 1. A posting run goes red; its lane is re-run alone and goes green'
world one "$PORT"
fixture "$ROOT/repo" "[metadata(\"ci\")]
default: flaky

flaky:
    test -e '$ROOT/marker'
"
cd "$ROOT/repo"
cmd 'odu ci run -o json | jq "{runId, sha, outcome, posts}"'
RED=$("$ODU" ci run -o json)
jq '{runId, sha, outcome, posts}' <<<"$RED"
RUN=$(jq -r .runId <<<"$RED")
cmd 'cat fake-github/statuses.jsonl'
statuses
cmd "touch marker   # outside the checkout: same commit"
touch "$ROOT/marker"
cmd "odu ci rerun --run $RUN flaky -o json | jq '{mode, effectiveRun}'"
RECEIPT=$("$ODU" ci rerun --run "$RUN" flaky -o json)
jq '{mode, effectiveRun}' <<<"$RECEIPT"
EFFECTIVE=$(jq -r .effectiveRun <<<"$RECEIPT")
cmd "odu ci wait --run $EFFECTIVE --settle -o json | jq '{outcome, posts}'"
"$ODU" ci wait --run "$EFFECTIVE" --settle -o json | jq '{outcome, posts}'
cmd 'cat fake-github/statuses.jsonl'
statuses
stop

echo
echo '## 2. Two machines run one commit: A starts, B runs start to finish, A finishes'
: > "$ROOT/github/statuses.jsonl"
GATE="$ROOT/gate"
fixture "$ROOT/two" "[metadata(\"ci\")]
default: lane

lane:
    if [ -p '$GATE' ]; then cat '$GATE' > /dev/null; fi
"
git clone -q "$ROOT/two" "$ROOT/a" && git -C "$ROOT/a" remote set-url origin "$ORIGIN_URL"
git clone -q "$ROOT/two" "$ROOT/b" && git -C "$ROOT/b" remote set-url origin "$ORIGIN_URL"
SHA=$(git -C "$ROOT/two" rev-parse HEAD)
mkfifo "$GATE"
world wa "$PORT"; cd "$ROOT/a"
cmd 'machine A: odu ci run --no-wait   # its lane is held on a FIFO'
STARTED=$("$ODU" ci run --no-wait -o json)
A=$(jq -r .runId <<<"$STARTED"); echo "$A"
case "$A" in *-*) ;; *) echo "machine A did not start: $STARTED" >&2; stop; rm -rf "$ROOT"; exit 1 ;; esac
exec 3>"$GATE"   # returns once A's lane holds the other end
until grep -q "lane@$SYSTEM.*pending.*\[${A#*-}\." "$ROOT/github/statuses.jsonl" 2>/dev/null; do sleep 0.2; done
rm "$GATE"
world wb "$((PORT + 1))"; cd "$ROOT/b"
cmd 'machine B: odu ci run -o json | jq "{runId, outcome}"'
"$ODU" ci run -o json | jq '{runId, outcome}'
world wa "$PORT"; cd "$ROOT/a"
exec 3>&-
cmd "machine A: (lane released) odu ci wait --run $A --settle -o json | jq '{runId, outcome, reportingDebt}'"
"$ODU" ci wait --run "$A" --settle -o json | jq '{runId, outcome, reportingDebt}'
cmd "gh api repos/odu--fixture/none/statuses/${SHA:0:7}…   # the fake's list, newest first"
"$GH" api "repos/odu--fixture/none/statuses/$SHA?per_page=100&page=1" |
  jq -r '.[] | "\(.id)  \(.context)  \(.state)  \(.description)"'
stop
world wb "$((PORT + 1))"; stop

rm -rf "$ROOT"
