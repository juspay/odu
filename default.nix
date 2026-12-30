# Root composer for odu's Nix packages. Used by flake.nix (thin wrapper),
# shell.nix, and nix-build directly.
#
# `selfFlake` is odu's OWN flake source (`self.outPath`), threaded in by
# flake.nix so this file can assemble the AGENT SOURCE a remote host resolves
# the generic lane runner (`odu-runner`) from — never the consumer's — and bake
# its store path onto the `odu` wrapper. It is null under plain `nix-build` /
# `shell.nix` (no `self`): the wrapper bakes nothing, and such a binary refuses
# to run (there is no override or fallback to the repo under test). `selfRev`
# is the commit this build is of, when there is one — it keys the closure index
# the publisher writes, and is absent for a dirty tree.
#
# `b2n` carries the bun2nix helpers; passed in from flake.nix via
# `lib.mkBun2nix { inherit pkgs; }` (juspay/bun2nix rawflake standalone API).
# Every derivation here is backed by `base`, so a b2n-less import can only
# reach the overlay attrs — `base` throws on use if bun2nix isn't wired up.
{ pkgs ? import ./nix/nixpkgs.nix { }, b2n ? null, selfFlake ? null, selfRev ? null }:
let
  version = (pkgs.lib.importJSON ./package.json).version;
  sources = import ./npins;

  # ── the agent source: the tree a remote host resolves `odu-runner` from ──
  #
  # The lane runner is odu's OWN — none of the repo under test's code — so it is
  # resolved from this repository's own flake, never the consumer's
  # (`packages/execution/src/coordinator/runnerFlake.ts`). `mkAgentSourceTree`
  # (from the pinned kolu, the same recipe kolu and drishti bake with) makes
  # that tree flake-shaped: a copy of odu's source, writable, with `flake.nix` at
  # its root, a `commit-hash` file, and the `binary-cache.json` sidecar
  # `@kolu/surface-remote` reads on every dial.
  #
  # The sidecar's caches are DERIVED from this repository's `nixConfig` (that is
  # what `binary-cache.nix` inside the recipe does), which is why the elimin-
  # ated `nix/binary-cache.nix` and its text-match assertion are gone: there is
  # no longer a second spelling of one fact to keep honest. odu's `nixConfig` is
  # the only place the cache is written down.
  #
  # `closureIndex` is where `nix-cache.yml`'s `publish-closure` step writes each
  # published `odu-runner`, keyed by the `commit-hash` beside it — the index
  # `provisionAgent` reads to let a Linux host on Nix 2.17–2.34 pull the build
  # itself with no trust. It is declared only when this build KNOWS its commit:
  # the index is keyed by that hash, and a dirty tree (no `self.rev`) would
  # otherwise name a key nothing was ever published under. No index is an honest
  # absence — provisioning takes its other steps, unchanged.
  mkAgentSourceTree =
    import "${sources.kolu}/packages/surface-daemon/nix/agent-source-tree.nix"
      { inherit (pkgs) lib; };
  agentFlakeRefEnv =
    (pkgs.lib.importJSON "${sources.kolu}/packages/surface-remote/agent-env.json").flakeRef;
  commitHash = if selfRev == null then "" else selfRev;
  agentSource =
    if selfFlake == null
    then null
    else
      mkAgentSourceTree {
        inherit pkgs;
        name = "odu-agent-flake-source";
        src = selfFlake;
        flakeNix = ./flake.nix;
        label = "odu";
        closureIndex =
          if selfRev == null
          then null
          else { repo = "juspay/odu"; branch = "ca-index"; };
        # THE DECLARATION NAMES ITS PUSHER'S KIND, and only that: the bucket is
        # `kolu-r2`, whose substituter is R2 itself
        # (`https://cache.kolu.dev/kolu-r2`, static files nothing can push to),
        # so the push goes to an odu origin that is NOT the read address. The
        # cache states that origin and its bucket in `nix-cache-info`
        # (`Odu-Origin`/`Odu-Bucket`), and the pinned `publish-closure` pushes
        # with `odu cache push --cache <substituter>`, which reads them — so the
        # substituter is the only address anybody spells. (kolu's binder
        # refuses `bucket` and `origin` here since juspay/kolu#2344.)
        pusher = { kind = "odu"; };
        extraFiles = { "commit-hash" = commitHash; };
      };

  src = pkgs.lib.fileset.toSource {
    root = ./.;
    fileset = pkgs.lib.fileset.unions [
      ./package.json
      ./bun.lock
      ./bunfig.toml
      ./bun.nix
      ./tsconfig.json
      # The favicon the browser bundle serves. `scripts/build-web-ui.ts` reads
      # it from the repo root rather than from a copy beside the bundle, so it
      # has to be in the source the derivation sees — without this the build
      # fails inside the sandbox on a file that is right there in the checkout.
      ./logo.svg
      ./src
      # Every workspace member EXCEPT the acceptance suite's scenarios. That
      # suite drives this very package, so leaving its features and steps in the
      # fileset would make `.#odu` — a sandboxed `bun install` and hydrate —
      # rebuild on every edit to a `.feature` file, which is to say on every edit
      # made while writing one. Its `package.json` and `cucumber.js` stay in,
      # because `bun install --frozen-lockfile` has to be able to resolve the
      # member; nothing in the built binary reads the rest.
      (pkgs.lib.fileset.difference ./packages (pkgs.lib.fileset.unions [
        ./packages/web-acceptance/features
        ./packages/web-acceptance/step_definitions
        ./packages/web-acceptance/support
      ]))
      ./scripts
    ];
  };

  # The BROWSER BUNDLE the web service serves.
  #
  # Built from `base` — which already has node_modules and the hydrated
  # `@kolu/*` sources — by the one call `@kolu/surface-app/bun` publishes, so
  # the dist satisfies the freshness contract its own server half is built to
  # serve: content-hashed assets, the commit on the `no-store` shell, module
  # preloads, and precompressed siblings.
  #
  # SOLID'S COMPILER RUNS HERE, and that is the point of building the bundle in
  # Nix rather than committing one: `packages/web-ui` is written in Solid JSX,
  # `scripts/build-web-ui.ts` runs `@solidjs/babel-plugin` over it as a `Bun.build`
  # plugin, and the compiler is pinned exactly in the root manifest and fetched
  # through `bun.nix` like every other dependency. So the page a user gets is
  # compiled by the same toolchain as the page a developer builds, with no step
  # that depends on what happens to be installed — Nix stays the only supported
  # way to run odu, compiler included.
  #
  # A DERIVATION of its own rather than a step inside `base`: the bundle is what
  # a browser downloads and `base` is what a coordinator runs, and a lane host
  # realising the runner closure has no business fetching a stylesheet.
  #
  # TWO BUILDS OF ONE PAGE, differing only in `NODE_ENV`. Bun picks a
  # package's build from that variable as the build process starts, so it is
  # set here, in the build's environment, and the script refuses to run
  # without it. `production` is the page a person is served (`web-ui`);
  # `development` is the same page on Solid's development runtime, with the
  # manifest that turns the browser suite's Solid check on
  # (`web-ui-solid-dev`, served only by `odu-solid-dev` below). The script
  # checks each emitted page against its mode, so neither can pass for the
  # other.
  mkWebUi = { name, mode, description }:
    if b2n == null
    then throw "odu's web bundle needs `b2n` (lib.mkBun2nix output) — invoke via flake.nix"
    else
      pkgs.runCommand name
        {
          nativeBuildInputs = [ pkgs.bun ];
          # The two typefaces the bundle carries, from nixpkgs rather than
          # from a font CDN — the same derivation the dev shell exports
          # (`nix/env.nix`), so a developer's bundle and the packaged one name
          # the same files.
          ODU_GEIST_FONTS = pkgs.odu-geist-fonts;
          NODE_ENV = mode;
          meta.description = description;
        } ''
        cp -r ${base} ./tree
        chmod -R u+w ./tree
        cd ./tree
        # The commit the SHELL reports, and the one the service reports, are one
        # value — which is what makes a staleness comparison a real comparison
        # rather than two independent guesses.
        ${pkgs.lib.optionalString (selfRev != null) ''export ODU_COMMIT_HASH="${selfRev}"''}
        bun scripts/build-web-ui.ts $out
      '';
  web-ui = mkWebUi {
    name = "odu-web-ui";
    mode = "production";
    description = "odu's browser bundle";
  };
  web-ui-solid-dev = mkWebUi {
    name = "odu-web-ui-solid-dev";
    mode = "development";
    description = "odu's browser bundle on Solid's development runtime, for the e2e-web-solid-dev lane";
  };

  # WHAT `bun install` MAKES, and nothing of the source tree. Keyed on the
  # manifests and the lockfile, so it is ONE store path for as long as the
  # dependencies hold still.
  #
  # `odu-base` used to be this install and the sources in one derivation, which
  # made 263 MB of node_modules part of a package whose hash moves with every
  # commit. The cache measured what that costs: 187 copies of a ~226 MB closure
  # in eight days, 42 GB of the bucket's 117 GB, every one of them the same
  # dependencies re-pushed under a new name because a `.ts` file one directory
  # over had changed. Split out, those bytes are stored once per lockfile and
  # `odu-base` is left holding only what genuinely differs between two commits.
  #
  # The fileset is therefore everything `bun install --frozen-lockfile` READS
  # and not one file more: the root manifest, the lockfile, `bunfig.toml` (the
  # linker), `bun.nix` (the fetched tarballs), every workspace member's
  # `package.json` so the member resolves, and the hydrate script the
  # post-install hook runs. Adding a source file here gives the per-commit
  # churn back.
  depsSrc = pkgs.lib.fileset.toSource {
    root = ./.;
    fileset = pkgs.lib.fileset.unions [
      ./package.json
      ./bun.lock
      ./bunfig.toml
      ./bun.nix
      (pkgs.lib.fileset.fileFilter (f: f.name == "package.json") ./packages)
      ./scripts/hydrate-kolu-packages.sh
    ];
  };

  # Dep fetching: `b2n.fetchBunDeps` reads the committed `bun.nix` and
  # builds a fake Bun cache via per-tarball FODs (hashes from the
  # lockfile, no network in the build sandbox). `b2n.hook` installs that
  # cache into $src via `bun install --ignore-scripts`, and the @kolu/*
  # surface libraries are hydrated from the npins kolu pin on top of it.
  odu-deps =
    if b2n == null
    then throw "odu's dependency tree needs `b2n` (lib.mkBun2nix output) — invoke via flake.nix"
    else
      pkgs.stdenv.mkDerivation {
        pname = "odu-deps";
        inherit version;
        src = depsSrc;

        # `b2n.hook` propagates its own bun via propagated-build-inputs.
        # Listing our npins-pinned `bun` FIRST wins on PATH, so the install
        # and the bun the wrappers exec are one and the same version.
        nativeBuildInputs = [ pkgs.bun b2n.hook ];

        bunDeps = b2n.fetchBunDeps {
          bunNix = ./bun.nix;
        };

        # isolated linker, matching `bunfig.toml` — see that file for why
        # hoisting is not an option here (conflicting transitive versions have
        # to nest, and bun cannot create the nested trees in the Nix sandbox on
        # aarch64-darwin). Passed explicitly as well as via bunfig so the flag
        # survives if the hook ever stops reading bunfig.toml. No
        # `--production`: odu has no app/test dependency split, and the
        # hydrated sources and both suites resolve out of the same tree.
        bunInstallFlags = [ "--linker=isolated" ];

        # The fixupPhase walks node_modules and patches shebangs / ELF. For a
        # Bun app this is pure overhead — Bun runs the source directly, no
        # shebangs we care about, no native binaries.
        dontFixup = true;
        dontPatchShebangs = true;

        # Skip the hook's default `bun build --compile` invocation — that flag
        # set targets single-binary executables. odu ships raw TypeScript
        # exec'd by the wrappers below, so there is no build step at all.
        dontUseBunBuild = true;
        dontBuild = true;

        # The @kolu/* packages are NOT in bun.lock — they're Nix-store
        # sources supplied by the overlay (same hydration strategy as the dev
        # shell). Drop the copies in *after* bun install populates
        # node_modules, otherwise bun install would either overwrite our
        # copies or refuse to proceed.
        postBunNodeModulesInstallPhase = ''
          sh scripts/hydrate-kolu-packages.sh \
            ${pkgs.kolu-surface} @kolu/surface \
            ${pkgs.kolu-surface-mcp} @kolu/surface-mcp \
            ${pkgs.kolu-surface-app} @kolu/surface-app \
            ${pkgs.kolu-surface-cli} @kolu/surface-cli \
            ${pkgs.kolu-url-shape} @kolu/url-shape \
            ${pkgs.kolu-surface-remote} @kolu/surface-remote \
            ${pkgs.kolu-shell-quote} @kolu/shell-quote \
            ${pkgs.kolu-byte-units} @kolu/byte-units \
            ${pkgs.kolu-surface-map} @kolu/surface-map \
            ${pkgs.kolu-log} @kolu/log \
            ${pkgs.kolu-surface-daemon-supervisor} @kolu/surface-daemon-supervisor \
            ${pkgs.kolu-surface-daemon} @kolu/surface-daemon \
            ${pkgs.osfacts-client} osfacts-client \
            ${pkgs.olai-effect-cordis} @olai/effect-cordis \
            ${pkgs.cordis.hydrateArgs}
        '';

        # TWO DIRECTORIES, and both are install output. `$out/node_modules` is
        # exactly what bun wrote at the root — no manifest, no source, nothing
        # this derivation was handed — because the inputs are already in the
        # lockfile's hash and a copy of them here would be a second spelling of
        # a tree whose whole point is not to have one.
        #
        # `$out/workspaces/<member>/node_modules` is the SECOND thing bun wrote:
        # the isolated linker gives every workspace member its own farm beside
        # its manifest (`bunfig.toml` says why isolated), decided by the
        # manifests like the rest. It is kept beside node_modules rather than
        # inside it so that the sentence above stays true of the one directory a
        # resolver reads.
        #
        # The workspace links this leaves in `$out/node_modules/@odu/*` point at
        # `../../packages/<member>`, which is NOT in this output and is not
        # meant to be. They stay RELATIVE so they land on real source inside
        # `base`'s tree; dangling here is the trick, not an accident.
        installPhase = ''
          runHook preInstall
          mkdir -p $out
          cp -a node_modules $out/node_modules
          for member in packages/*; do
            [ -d "$member/node_modules" ] || continue
            target=$out/workspaces/$(basename "$member")
            mkdir -p "$target"
            cp -a "$member/node_modules" "$target/node_modules"
          done
          runHook postInstall
        '';
      };

  # The repo tree, bun-runnable with no build step (the kolu/drishti
  # convention) — the source fileset, plus a node_modules that POINTS AT
  # `odu-deps` rather than containing it. A commit's worth of difference is now
  # a few megabytes of source and a tree of symlinks.
  base = pkgs.runCommand "odu-base-${version}"
    {
      meta.description = "odu's source tree with node_modules resolved against odu-deps";
    } ''
    cp -r ${src} $out
    chmod -R u+w $out

    shopt -s dotglob nullglob

    # Mirror deps' node_modules one directory at a time. Three kinds of entry,
    # three answers:
    #
    #   a symlink      — replayed VERBATIM. Every one bun writes is relative,
    #                    and the tree it means is THIS one: `.bun/…` lands on
    #                    the reference this same loop makes, and
    #                    `../../packages/<member>` on real source.
    #   a scope (`@…`) — recursed into, because `@odu` holds workspace links and
    #                    `@babel` holds dependency links and only the entries
    #                    themselves know which.
    #   any other dir  — linked BY REFERENCE into the store. That is `.bun` (254
    #                    of the 263 MB this change is about), `.bin`, and the
    #                    hydrated `@kolu/*`, `@olai/*`, `cordis` and
    #                    `osfacts-client` sources. A hydrated package resolves
    #                    its own imports from its REALPATH, which is inside
    #                    `odu-deps`, whose root node_modules is the one holding
    #                    `effect` and `@orpc/*` — the walk-up invariant
    #                    `bunfig.toml` states, now satisfied one derivation over.
    mirror() {
      local from=$1 to=$2 path name
      mkdir -p "$to"
      for path in "$from"/*; do
        name=''${path##*/}
        if [ -L "$path" ]; then
          cp -P "$path" "$to/$name"
        elif [ -d "$path" ] && [ "''${name#@}" != "$name" ]; then
          mirror "$path" "$to/$name"
        else
          ln -s "$path" "$to/$name"
        fi
      done
    }
    mirror ${odu-deps}/node_modules $out/node_modules

    # And each member's own farm back beside its manifest, where the `../../../`
    # hops in it are true again.
    for member in ${odu-deps}/workspaces/*; do
      target=$out/packages/$(basename "$member")/node_modules
      cp -a "$member/node_modules" "$target"
      chmod -R u+w "$target"
    done
  '';

  # Lane agent: the coordinator `nix copy`s this derivation's closure to
  # each lane host, realises it there, and runs it over
  # `ssh <host> odu-runner --stdio`. `nix` is deliberately NOT pinned on
  # either PATH: the lane host's own nix realised the closure, and a
  # pinned client older than the host daemon corrupts CA-derivation
  # handling — the host that provides the daemon provides the client.
  odu-runner = pkgs.runCommand "odu-runner"
    {
      nativeBuildInputs = [ pkgs.makeWrapper ];
      meta.mainProgram = "odu-runner";
    } ''
    mkdir -p $out/bin
    makeWrapper ${pkgs.bun}/bin/bun $out/bin/odu-runner \
      --add-flags "${base}/src/runner-main.ts" \
      --prefix PATH : ${pkgs.lib.makeBinPath [
        pkgs.bun
        pkgs.git
        pkgs.just
        pkgs.util-linux
        pkgs.bash
        pkgs.coreutils
      ]}
  '';

  # THE PACKAGE, AS A FUNCTION OF THE PAGE IT SERVES. `odu` serves the shipped
  # page; `odu-solid-dev` is the same wrapper over the development page, the
  # server `e2e-web-solid-dev` drives and nothing ships. Its build id is its
  # own `$out`, like every package's (below), so the two never share an
  # identity and neither can adopt a daemon the other started.
  mkOdu = { name, webUi }: pkgs.runCommand name
    {
      nativeBuildInputs = [ pkgs.makeWrapper ];
      meta.mainProgram = "odu";
    } ''
    mkdir -p $out/bin
    # ODU_GH_BIN is --set-default, not --set: the pinned `gh` is the floor (odu
    # must not depend on one being on PATH), but a caller naming its own must
    # win. As an unconditional --set it read as an override while silently
    # being a hard pin, so a test pointing $ODU_GH_BIN at a stand-in got the
    # real `gh` — and the real GitHub — without a word.
    #
    # ODU_WEB_DIST IS NOT. It is --set, and the difference between it and
    # ODU_GH_BIN is the difference between a tool odu CALLS and a part of what
    # odu IS.
    #
    # `gh` is somebody else's program, invoked at an edge, spending the caller's
    # own credential; naming a different one changes which external service the
    # call reaches, not what this package is. The browser bundle is the
    # application's own front end. Served under this wrapper's ODU_BUILD_ID, an
    # ambient dist means two people can dial the same daemon, read the same
    # build id off `service.build`, and be looking at different applications —
    # and the id is what `ensureService` compares to decide a running daemon is
    # the same build and may be adopted. An identity that can be true of two
    # different programs is not an identity.
    #
    # It was --set-default for a developer iterating on the browser. That
    # workflow is `just run`, which rebuilds and runs the package — the same
    # honest cost the justfile already documents for deleting `bun run start`.
    # Iterating against a build whose page is not the build's page is exercising
    # an application no user has, which is the whole thing this wrapper exists
    # to stop.
    #
    # ODU_BUILD_ID IS THIS DERIVATION, AND IT IS UNCONDITIONAL.
    #
    # Two things were wrong with baking `base.outPath` under `selfRev != null`.
    #
    # It named the wrong thing. `base` is the hydrated SOURCE tree; the binary a
    # user actually runs is composed outside it — this wrapper, the web-ui
    # bundle, the pinned bun/git/gh/just/openssh, the agent source the lane
    # runner is resolved from. Bumping `pkgs.gh` or changing that source
    # produced a materially different application with an IDENTICAL build id,
    # and `ensureService` uses that id to decide whether an explicit upgrade is
    # needed. `$out` is the out-path of the complete package, so it covers every
    # input of the thing that runs — which is what an identity has to do.
    #
    # And it was gated on a navigable commit, which is a DIFFERENT fact. A dirty
    # local tree still produces a complete, hash-identified Nix package; calling
    # it "off-nix" and refusing it an identity made the singleton's compatible
    # -reuse branch permanently dead on every developer machine. So identity is
    # unconditional and provenance stays optional beside it.
    #
    # This deviates from `@kolu/surface-daemon`'s `readBakedIdentity`, which
    # requires the pair or neither on the premise that "a Nix build id means the
    # source commit was knowable". That premise does not hold for a dirty build,
    # so odu reads the two env vars itself (see `bakedBuild`) rather than
    # adopting a rule that would erase the identity of a real package.
    #
    # The full store path, not its basename: `ServiceBuild.self` already carries
    # `$out/bin/odu`, so the basename is derivable from what is already on the
    # wire, and the full path is the thing an operator can hand to
    # `nix path-info` when a mismatch has to be explained.
    makeWrapper ${pkgs.bun}/bin/bun $out/bin/odu \
      --add-flags "${base}/src/main.ts" \
      --set-default ODU_GH_BIN "${pkgs.gh}/bin/gh" \
      --set ODU_SELF "$out/bin/odu" \
      --set ODU_WEB_DIST "${webUi}" \
      --set ODU_BUILD_ID "$out" \
      --set ODU_OSFACTS_BIN "${pkgs.osfacts}/bin/osfacts" \
      ${pkgs.lib.optionalString (selfRev != null) ''--set ODU_COMMIT_HASH "${selfRev}"''} \
      ${pkgs.lib.optionalString (agentSource != null) ''--set ${agentFlakeRefEnv} "${agentSource}"''} \
      --prefix PATH : ${pkgs.lib.makeBinPath [
        pkgs.bun
        pkgs.git
        pkgs.gh
        pkgs.just
        pkgs.openssh
        pkgs.bash
        pkgs.coreutils
        # The cache compresses a NAR on the way out, decompresses what a client
        # uploaded, and the push client compresses on the way in. `nix` itself
        # is deliberately NOT here (the host that provides the daemon provides
        # the client); the compressors are odu's own work, so odu brings them —
        # `xz` and `bzip2` because that is what `nix copy --to` still sends.
        pkgs.zstd
        pkgs.xz
        pkgs.bzip2
      ]}
  '';
  odu = mkOdu { name = "odu"; webUi = web-ui; };
  odu-solid-dev = mkOdu { name = "odu-solid-dev"; webUi = web-ui-solid-dev; };
in
{
  inherit odu odu-runner base odu-deps web-ui web-ui-solid-dev odu-solid-dev;
  # The tree a remote host resolves the lane runner from, with the
  # `binary-cache.json` sidecar and `commit-hash` beside it. The `odu` wrapper
  # bakes this same derivation; `nix-cache.yml`'s `publish-closure` step
  # publishes its builds from it.
  agent-flake-source = agentSource;
}
