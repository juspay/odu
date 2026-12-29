/**
 * A RUN'S GRANT, ASKED OF A CACHE IN ANOTHER PROCESS (issue #204).
 *
 * When the cache row is mounted beside the runs, a run's write token comes
 * from an in-process broker (`@odu/cordis`'s `CacheGrants`, PLAN 4.1). When the
 * cache is a separate `odu cache serve`, the same three questions go to its
 * push API instead, and this is the grantor that asks them: which bucket a
 * substituter URL names, a run's own token for it, and that token taken back.
 *
 * It is a CLIENT of the cache's HTTP API, like `./push`, and for the same
 * reason it lives here: the paths are the cache's, spelled once in `./paths`,
 * and this module imports no router, no store and no database. The credential
 * is a `grant`-scope token the cache issued; its glob is the set of buckets
 * the other odu's runs may push to, which is the operator's bound on a
 * repository → bucket link until orgs say it (PLAN 3.1).
 *
 * Every request is BOUNDED, so a cache that stopped answering costs a run
 * start ten seconds and a sentence rather than a hang. Nothing is retried: a
 * failure is the run's to report, and its setup log does.
 */

import { readFileSync } from "node:fs";
import type { CacheGrantor, GrantedBucket } from "@odu/cordis/services";
import { bucketGrantsPath, GRANT_RESOLVE_PATH, grantPath } from "./paths";

/** The cache an `odu web`'s runs push to, when it is another process. */
export const CACHE_SERVER_ENV = "ODU_CACHE_SERVER";
/** The file holding the `grant`-scope token that cache issued for this one. */
export const CACHE_SERVER_TOKEN_FILE_ENV = "ODU_CACHE_SERVER_TOKEN_FILE";

/** What the two variables came to. */
export type CacheServerReading =
  /** Neither is set: the cache, if any, is this daemon's own row. */
  | { kind: "embedded" }
  | { kind: "separate"; origin: string; token: string }
  | { kind: "refused"; message: string };

/**
 * WHERE THIS DAEMON'S CACHE IS — its own row, or a separate `odu cache serve`.
 *
 * Both variables or neither: an origin with no token is a daemon whose runs
 * would ask a cache that refuses every question, and a token with no origin is
 * a credential for nothing. Either half alone is refused at boot with the
 * sentence, rather than as a run that quietly pushes nowhere. The ORIGIN is
 * read by the host's own origin rule (`readOrigin`, handed in, because that
 * rule is the host's and this package names no host).
 */
export function readCacheServer(
  env: Record<string, string | undefined>,
  readOrigin: (
    env: Record<string, string | undefined>,
    variable: string,
  ) => { ok: true; origin: string | null } | { ok: false; message: string },
  readFile: (path: string) => string = (path) => readFileSync(path, "utf-8"),
): CacheServerReading {
  const origin = readOrigin(env, CACHE_SERVER_ENV);
  if (!origin.ok) return { kind: "refused", message: `odu: ${origin.message}` };
  const file = env[CACHE_SERVER_TOKEN_FILE_ENV]?.trim() ?? "";
  if (origin.origin === null && file === "") return { kind: "embedded" };
  if (origin.origin === null || file === "") {
    return {
      kind: "refused",
      message:
        `odu: $${CACHE_SERVER_ENV} and $${CACHE_SERVER_TOKEN_FILE_ENV} go together — the ` +
        "separate cache's address, and the file holding the grant token it issued for this odu",
    };
  }
  let token: string;
  try {
    token = readFile(file).trim();
  } catch (err) {
    return {
      kind: "refused",
      message: `odu: $${CACHE_SERVER_TOKEN_FILE_ENV}=${file} is unreadable: ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }
  if (token === "") {
    return { kind: "refused", message: `odu: $${CACHE_SERVER_TOKEN_FILE_ENV}=${file} is empty` };
  }
  return { kind: "separate", origin: origin.origin, token };
}

/** How long one question may take. */
const GRANT_REQUEST_MS = 10_000;

export interface RemoteGrantorOptions {
  /** The separate cache's origin — where its push API answers. */
  readonly origin: string;
  /** A `grant`-scope token (or that cache's root token). */
  readonly token: string;
  /** One operational line, for the revoke that has nobody waiting on it. */
  readonly log: (event: string, fields: Record<string, unknown>) => void;
  readonly send?: typeof fetch;
}

export function remoteGrantor(options: RemoteGrantorOptions): CacheGrantor {
  const send = options.send ?? fetch;
  const ask = (method: string, path: string, body?: unknown): Promise<Response> =>
    send(new URL(path, options.origin), {
      method,
      headers: {
        authorization: `Bearer ${options.token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(GRANT_REQUEST_MS),
    });
  /** A refusal, in the cache's own words. */
  const refusal = async (response: Response): Promise<Error> =>
    new Error(
      `the cache at ${options.origin} answered ${response.status}` +
        `${await response.text().then((text) => (text.trim() === "" ? "" : `: ${text.trim()}`), () => "")}`,
    );
  return {
    async bucketAt(substituter) {
      const response = await ask("POST", GRANT_RESOLVE_PATH, { substituter });
      if (response.status === 404) return null;
      if (!response.ok) throw await refusal(response);
      const bucket = grantedBucketOf(await response.json());
      if (bucket === null) {
        throw new Error(`the cache at ${options.origin} answered a bucket this odu cannot read`);
      }
      return bucket;
    },
    async mint({ bucket, runId }) {
      const response = await ask("POST", bucketGrantsPath(bucket), { runId });
      if (response.status === 404) return null;
      if (!response.ok) throw await refusal(response);
      const body = (await response.json()) as { id?: unknown; token?: unknown };
      if (typeof body.id !== "string" || typeof body.token !== "string") {
        throw new Error(`the cache at ${options.origin} answered a token this odu cannot read`);
      }
      return { id: body.id, token: body.token };
    },
    revoke(id) {
      // 404 IS DONE: the token is gone already, or was never this grantor's
      // to take back — either way there is nothing left to do.
      void ask("DELETE", grantPath(id)).then(
        async (response) => {
          if (response.ok || response.status === 404) return;
          options.log("cache.grant.revoke.failed", {
            id,
            reason: (await refusal(response)).message,
          });
        },
        (err: unknown) =>
          options.log("cache.grant.revoke.failed", {
            id,
            reason: err instanceof Error ? err.message : String(err),
          }),
      );
    },
  };
}

/** The resolve answer, narrowed field by field: it is another process's bytes. */
function grantedBucketOf(body: unknown): GrantedBucket | null {
  if (body === null || typeof body !== "object") return null;
  const { name, publicKey, origin, substituter } = body as Record<string, unknown>;
  return typeof name === "string" &&
    typeof publicKey === "string" &&
    typeof origin === "string" &&
    typeof substituter === "string"
    ? { name, publicKey, origin, substituter }
    : null;
}
