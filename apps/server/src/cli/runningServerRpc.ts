import {
  type AuthEnvironmentScope,
  ORCHESTRATION_PROTOCOL_VERSION,
  WsRpcGroup,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as References from "effect/References";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as RunningServer from "./runningServer.ts";

const makeClient = RpcClient.make(WsRpcGroup);
export type Call<A, E> = (client: Effect.Success<typeof makeClient>) => Effect.Effect<A, E>;

interface Options {
  readonly config: ServerConfig.ServerConfig["Service"];
  readonly minimumLogLevel: ServerConfig.ServerConfig["Service"]["logLevel"];
  readonly origin: string;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly subject: string;
}

// The command owns the trace; the session and socket share this inner scope.
export const run = Effect.fnUntraced(
  function* <A, E>({ origin, scopes, subject }: Options, call: Call<A, E>) {
    const server = yield* RunningServer.serverClient(origin, scopes, subject);
    const ticket = yield* server.auth.webSocketTicket({ headers: {} });
    const url = new URL("/ws", origin);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("orchestrationProtocol", String(ORCHESTRATION_PROTOCOL_VERSION));
    url.searchParams.set("wsTicket", Redacted.value(ticket.ticket));
    const protocol = RpcClient.layerProtocolSocket({ retryTransientErrors: false }).pipe(
      Layer.provide(
        Socket.layerWebSocket(url.href).pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal)),
      ),
      Layer.provide(RpcSerialization.layerJson),
    );
    return yield* Effect.flatMap(makeClient, call).pipe(Effect.provide(protocol));
  },
  (effect, { config, minimumLogLevel }) =>
    effect.pipe(
      Effect.timeout("50 seconds"),
      Effect.scoped,
      Effect.provideService(References.MinimumLogLevel, minimumLogLevel),
      Effect.provide(
        EnvironmentAuth.layerRuntime.pipe(
          Layer.provide(ServerConfig.layer(config)),
          Layer.provide(Layer.succeed(References.MinimumLogLevel, minimumLogLevel)),
        ),
      ),
    ),
);
