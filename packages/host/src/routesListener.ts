/**
 * A LISTENER THAT SERVES ROUTES AND NOTHING ELSE — no shell, no websocket.
 *
 * `serveSurfaceApp` is the board's listener: the bundle at `GET /*`, the
 * surface over `/rpc/ws`, and an app's routes beside them. A cache bound to a
 * LAN address (`odu cache serve`, issue #204) must answer the Nix protocol and
 * the push API and must not answer the rest, and "the rest" is not a list to
 * subtract from that listener — the websocket is unconditional there, and a
 * listener that offered it with nothing mounted would still be a door worth
 * knocking on. So this one is built from the parts the routes need and no
 * others: the same Node handler `serveSurfaceApp` serves its routes through
 * (`NodeHttpServer.makeHandler`, which is what keeps a NAR's body streamed with
 * backpressure under Bun rather than through a web `Response`), and an
 * `upgrade` answered 404 before any socket exists.
 *
 * Everything unclaimed is the router's own 404. Teardown is the enclosing
 * scope's, like `serveSurfaceApp`'s: no caller holds a shutdown function.
 */

import { createServer, ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { NodeHttpServer } from "@effect/platform-node";
import type { SurfaceAppHttpMiddleware } from "@kolu/surface-app/serve";
import type { RowRoutes } from "@odu/cordis/services";
import { Data, Effect, Scope } from "effect";
import { HttpRouter } from "effect/http";

/** The listener could not bind — the port is taken, or the address is not
 *  this machine's. */
export class RoutesListenFailed extends Data.TaggedError("RoutesListenFailed")<{
  readonly host: string;
  readonly port: number;
  readonly cause: unknown;
}> {
  override get message(): string {
    const reason = this.cause instanceof Error ? this.cause.message : String(this.cause);
    return `could not bind ${authority(this.host, this.port)}: ${reason}`;
  }
}

/** `host:port`, with an IPv6 literal bracketed as a URL needs it. */
function authority(host: string, port: number): string {
  return `${host.includes(":") ? `[${host}]` : host}:${port}`;
}

export function serveRoutes(options: {
  readonly host: string;
  readonly port: number;
  readonly routes: RowRoutes;
  readonly middleware?: SurfaceAppHttpMiddleware;
}): Effect.Effect<string, RoutesListenFailed, Scope.Scope> {
  return Effect.gen(function* () {
    // The handler's own scope, forked FIRST so it closes LAST: every request
    // is a fiber in it, and it must outlive them and die with the listener.
    const httpScope = yield* Scope.fork(yield* Effect.scope);
    const handler = yield* Effect.gen(function* () {
      const httpEffect = yield* HttpRouter.toHttpEffect(options.routes);
      return yield* options.middleware === undefined
        ? NodeHttpServer.makeHandler(httpEffect, { scope: httpScope })
        : NodeHttpServer.makeHandler(httpEffect, {
            scope: httpScope,
            middleware: options.middleware,
          });
    }).pipe(Scope.provide(httpScope), Effect.provide(NodeHttpServer.layerHttpServices));
    const server = createServer(handler);
    // AN UPGRADE IS A 404, like the plain `GET /rpc/ws` the router answers.
    // Through a `ServerResponse` on the socket rather than bytes written to
    // it: under Bun a raw write to an upgrade's socket never reaches the
    // client, and a request with no `upgrade` listener at all is left hanging.
    server.on("upgrade", (request, socket) => {
      const response = new ServerResponse(request);
      // The upgrade's duplex IS the connection's socket; the typing is wider.
      response.assignSocket(socket as Socket);
      response.shouldKeepAlive = false;
      response.statusCode = 404;
      response.end();
    });
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        // Open keep-alive sockets first: under Bun, `close` does not call back
        // while one is still open (the reason `serveSurfaceApp` does the same).
        server.closeAllConnections();
        const closed = Promise.withResolvers<void>();
        server.close(() => closed.resolve());
        await closed.promise;
      }),
    );
    return yield* Effect.callback<string, RoutesListenFailed>((resume) => {
      const failed = (cause: unknown): void =>
        resume(Effect.fail(new RoutesListenFailed({ host: options.host, port: options.port, cause })));
      server.once("error", failed);
      server.listen({ host: options.host, port: options.port }, () => {
        server.removeListener("error", failed);
        const bound = server.address() as AddressInfo;
        resume(Effect.succeed(`http://${authority(bound.address, bound.port)}`));
      });
    });
  });
}
