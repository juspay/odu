/**
 * THE CACHE ON ITS OWN — the two facts its boundary rests on, held without a
 * daemon: which addresses it will listen on, and what its LAN-facing listener
 * answers besides its routes (nothing). The whole process is the e2e's
 * (`tests/e2e/cache-serve.e2e.test.ts`).
 */

import { request } from "node:http";
import { describe, expect, it } from "bun:test";
import { Effect, Exit, Scope } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { readCacheAddresses } from "./cacheServe";
import { serveRoutes } from "./routesListener";

describe("where the cache listens", () => {
  it("defaults to loopback for both addresses", () => {
    expect(readCacheAddresses({})).toEqual({
      ok: true,
      served: "http://127.0.0.1:18441",
      admin: "http://127.0.0.1:18442",
      published: null,
    });
  });

  it("refuses administration anywhere but loopback", () => {
    for (const admin of ["http://0.0.0.0:18442", "http://192.168.1.5:18442", "http://[::]:18442"]) {
      const read = readCacheAddresses({ ODU_CACHE_ADMIN_ORIGIN: admin });
      expect({ admin, ok: read.ok }).toEqual({ admin, ok: false });
      if (!read.ok) expect(read.message).toContain("not a loopback address");
    }
    expect(readCacheAddresses({ ODU_CACHE_ADMIN_ORIGIN: "http://[::1]:9" }).ok).toBe(true);
  });

  it("refuses every interface with no name clients can reach", () => {
    const bare = readCacheAddresses({ ODU_CACHE_ORIGIN: "http://0.0.0.0:18441" });
    expect(bare.ok).toBe(false);
    if (!bare.ok) expect(bare.message).toContain("ODU_PUBLIC_ORIGIN");
    expect(
      readCacheAddresses({
        ODU_CACHE_ORIGIN: "http://0.0.0.0:18441",
        ODU_PUBLIC_ORIGIN: "http://laptop.lan:18441",
      }),
    ).toMatchObject({ ok: true, served: "http://0.0.0.0:18441", published: "http://laptop.lan:18441" });
    // A LAN address is a name; it needs no public origin to be dialled.
    expect(readCacheAddresses({ ODU_CACHE_ORIGIN: "http://192.168.1.5:18441" }).ok).toBe(true);
  });
});

/** The status an HTTP upgrade to `path` is answered with. */
function upgradeStatus(origin: string, path: string): Promise<number> {
  const { promise, resolve, reject } = Promise.withResolvers<number>();
  const asked = request(`${origin}${path}`, {
    headers: {
      connection: "Upgrade",
      upgrade: "websocket",
      "sec-websocket-version": "13",
      "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
    },
  });
  asked.on("response", (response) => {
    resolve(response.statusCode ?? 0);
    response.resume();
  });
  asked.on("upgrade", () => resolve(101));
  asked.on("error", reject);
  asked.end();
  return promise;
}

describe("the listener that serves routes and nothing else", () => {
  it("answers its routes, 404s the rest, and refuses every upgrade", async () => {
    const scope = Scope.makeUnsafe();
    const origin = await Effect.runPromise(
      serveRoutes({
        host: "127.0.0.1",
        port: 0,
        routes: HttpRouter.add("GET", "/cache/:bucket/nix-cache-info", () =>
          Effect.succeed(HttpServerResponse.text("StoreDir: /nix/store\n")),
        ),
      }).pipe(Scope.provide(scope)),
    );
    try {
      const info = await fetch(`${origin}/cache/main/nix-cache-info`);
      expect(info.status).toBe(200);
      expect(await info.text()).toBe("StoreDir: /nix/store\n");
      for (const path of ["/", "/rpc/ws", "/mcp", "/_odu/rows", "/sw.js"]) {
        expect({ path, status: (await fetch(`${origin}${path}`)).status }).toEqual({
          path,
          status: 404,
        });
      }
      expect(await upgradeStatus(origin, "/rpc/ws")).toBe(404);
      expect(await upgradeStatus(origin, "/cache/main/nix-cache-info")).toBe(404);
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });
});
