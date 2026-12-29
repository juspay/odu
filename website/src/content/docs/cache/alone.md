---
title: Serve the cache on its own
description: Run odu's binary cache as a process of its own on a LAN or tailnet address, administer it on loopback, and let another odu push its runs to it.
section: Binary cache
order: 6
---

`odu cache serve` serves a cache and nothing else: no runs, and no board for them. Bind it to a LAN or tailnet address, and your coworkers substitute from it and push to it, while administration answers on this machine only.

Commands are written with the [`odu` shorthand](/docs/#quick-start).

## Start it

```sh
export ODU_ROOT_TOKEN=...
export ODU_CACHE_ORIGIN=http://0.0.0.0:18441
export ODU_PUBLIC_ORIGIN=http://odu.example.com:18441
odu cache serve
```

It serves in this terminal. <kbd>Ctrl</kbd> + <kbd>C</kbd> stops it, and it ends when the program that started it ends. The address it bound is printed on stdout, and the lines beside it name where substituters and pushes go, the administration address and its `/mcp` URL. `-o json` prints `{ok, action, origin, admin, pid}` instead.

| Variable | What it sets |
| --- | --- |
| `ODU_CACHE_ORIGIN` | the cache itself, `http://127.0.0.1:18441` by default. This is the one you bind to the address your coworkers reach. |
| `ODU_PUBLIC_ORIGIN` | the address bucket URLs and pushes are published under. Binding every interface (`0.0.0.0` or `::`) without it is refused. |
| `ODU_CACHE_ADMIN_ORIGIN` | administration, `http://127.0.0.1:18442` by default. An address that is not loopback is refused. |
| `ODU_ROOT_TOKEN` | the root token, the secret that administers this cache |
| `ODU_OBJECT_STORES` | a JSON file of declared S3 stores. See [Keep a bucket on S3](/docs/cache/s3/#declare-the-store). |
| `ODU_STATE_DIR` | where its buckets are kept, under `<state>/odu-cache`. See [Where its files are](#where-its-files-are). |

## The two addresses

| Address | What answers there |
| --- | --- |
| the cache, `$ODU_CACHE_ORIGIN` | the Nix protocol at `/cache/<bucket>/…` and at the root of a bucket's own domain, the push API at `/_odu/v1/…`, each bucket's page at `/cache/<bucket>`, and `/metrics` |
| administration, `$ODU_CACHE_ADMIN_ORIGIN` | the board's **Cache** view, the API over the websocket, `/mcp`, and `/metrics` |

Everything else on the cache address is a 404, including `/`, `/mcp` and `/rpc/ws`, so that address carries no control over the machine and may face a network. Administration stays on loopback, where the root token is typed into a page this machine served.

> A public bucket is read without a cache token by anyone who reaches the cache address. Where that is not what you want, create the bucket private and hand each reader a read cache token.

## Create a bucket and mint cache tokens

Administer this cache the way you administer the one in `odu web`, with its administration address named:

```sh
odu surface cache bucket_create --origin http://127.0.0.1:18442 \
  --input '{"rootToken":"'"$ODU_ROOT_TOKEN"'","name":"main","public":true,"retentionDays":30}' --json
odu surface cache token_mint --origin http://127.0.0.1:18442 \
  --input '{"rootToken":"'"$ODU_ROOT_TOKEN"'","bucket":"main","scope":"write"}' --json
```

The board at `http://127.0.0.1:18442` shows the **Cache** view and its bucket pages, with the same controls for tokens, pins and garbage collection. It asks for the root token in its **root token** field. [Tokens](/docs/cache/tokens/) and [Keep and reclaim](/docs/cache/retention/) apply unchanged.

An agent reaches the same verbs over `/mcp` on that address. A run verb there is refused, because this process mounts no runs.

## Point your coworkers at a bucket

On this machine, `odu cache use main --origin http://127.0.0.1:18442` prints the `nix.conf` settings and the `nixConfig` block, under the address you published. Your coworkers read the same block on the bucket's page, `http://odu.example.com:18441/cache/main`, and push to it with a write cache token:

```sh
export ODU_CACHE_TOKEN=<your-write-token>
odu cache push --cache http://odu.example.com:18441/cache/main <paths>
```

[Use it](/docs/cache/#use-it) has the other forms of the client settings, and [Push](/docs/cache/push/) the rest of a push.

## Let another odu's runs push here

An `odu web` elsewhere pushes its runs' builds to this cache when it holds a **grant** cache token: a token that may ask for a run's own write token, and administers nothing. Its bucket glob is the set of buckets those runs may push to.

```sh
odu surface cache token_mint --origin http://127.0.0.1:18442 \
  --input '{"rootToken":"'"$ODU_ROOT_TOKEN"'","bucket":"main","scope":"grant"}' --json
```

Put the token in a file on that machine, and name this cache when its service starts:

```sh
ODU_CACHE_SERVER=http://odu.example.com:18441 \
ODU_CACHE_SERVER_TOKEN_FILE=/run/secrets/odu-cache-grant \
  odu web
```

- A run whose `flake.nix` names a bucket on this cache pushes as it would to an embedded one. odu asks this cache for a write cache token scoped to that bucket, labelled `run <id>`. The lanes push with it, and it is revoked once nothing serves the run.
- That service mounts no cache of its own. Its board has no **Cache** entry, and `odu surface cache …` against it is refused.
- When this cache cannot be asked, the run still runs and pushes nothing. Its setup log names the substituter and quotes the answer.
- A run's page links **pushes to main** to the bucket's page here.

## Where its files are

Its buckets, keys and database are under `<state>/odu-cache`, beside the cache an `odu web` keeps under `<state>/cache` and never the same. Both run on one machine, each with its own buckets. [Operate the cache](/docs/cache/operations/#where-the-files-are) says what `<state>` is, how big it grows and what to back up.

One process serves the cache under a state directory. Moving it from loopback to a LAN address keeps the buckets it already has.

## What can go wrong

| It says | What to do |
| --- | --- |
| `… is not a loopback address — administration answers on this machine only` | Leave `$ODU_CACHE_ADMIN_ORIGIN` on loopback, and bind `$ODU_CACHE_ORIGIN` to the address clients use. |
| `… binds every interface, which is no name a client can reach` | Set `$ODU_PUBLIC_ORIGIN` to the address substituters and pushes use. |
| `this cache is already being served (pid N)` | One process serves the cache under a state directory. Use the one that is serving, or stop it. |
| `… does not mount the ci row …` | A run verb went to this cache. Send it to an `odu web` instead. |
| `$ODU_CACHE_SERVER and $ODU_CACHE_SERVER_TOKEN_FILE go together` | Set both on the service whose runs push here, or neither. |
| `… declare them on that cache instead` | Declared S3 stores and the Cloudflare tunnel belong to the cache that holds the buckets, not to the service that pushes to it. |
| `that token cannot ask for a run's grant here` | The service holds a cache token below grant scope. Mint one with `"scope":"grant"`. |

A cache started without `$ODU_ROOT_TOKEN` refuses every verb that takes a `rootToken` with `no_root_token`, and keeps serving reads and pushes.
