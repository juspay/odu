/**
 * A FIXTURE REPOSITORY THAT READS FROM A CACHE, AND BUILDS SOMETHING — the one
 * shape every suite about a run's push stands on (`push.e2e.test.ts`, and
 * `cache-serve.e2e.test.ts` for a cache in another process).
 *
 * The `nixConfig` block is the whole declaration — it is what a consumer
 * already pastes out of `odu cache use` in order to substitute from the bucket
 * — and the recipe is an ordinary `nix build … --out-link result` with nothing
 * about odu in it.
 *
 * The derivation's builder is the LANE'S OWN `bash` — already a store path, so
 * `builtins.storePath` brings its closure into the sandbox without a `nixpkgs`
 * anywhere. Its output references nothing, so what gets pushed is one small
 * path: a derivation out of `nixpkgs` would make a suite a test of a download.
 *
 * The caller owns the directory it gets back, and removes it.
 */

import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { scratchDir } from "./harness";

export function readerFixture(substituter: string, publicKey: string): string {
  const dir = scratchDir("odu-e2e-run-push-");
  writeFileSync(
    join(dir, "flake.nix"),
    `{
  nixConfig = {
    extra-substituters = [ "${substituter}" ];
    extra-trusted-public-keys = [ "${publicKey}" ];
  };
  outputs = { ... }: { };
}
`,
  );
  writeFileSync(
    join(dir, "build.nix"),
    `let
  bash = builtins.storePath (builtins.getEnv "ODU_E2E_BASH");
in
derivation {
  name = "odu-run-push-e2e";
  system = builtins.currentSystem;
  builder = "\${bash}/bin/bash";
  args = [ "-c" "echo warmed-by-odu > $out" ];
}
`,
  );
  writeFileSync(
    join(dir, "justfile"),
    `[metadata("ci")]
default: build

build:
    #!/usr/bin/env bash
    set -euo pipefail
    bash=$(readlink -f "$(command -v bash)")
    export ODU_E2E_BASH=\${bash%/bin/bash}
    nix build --impure --file build.nix --out-link result
    readlink -f result
`,
  );
  const git = (...args: string[]): void => {
    execFileSync("git", args, { cwd: dir, encoding: "utf-8" });
  };
  git("init", "-q");
  git("add", "-A");
  git(
    "-c",
    "user.email=e2e@odu.test",
    "-c",
    "user.name=odu e2e",
    "commit",
    "-q",
    "-m",
    "fixture",
  );
  return dir;
}
