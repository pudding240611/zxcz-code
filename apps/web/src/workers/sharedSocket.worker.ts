import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";
import { SharedWorkerSocket } from "@t3tools/client-runtime/connection";

interface SharedWorkerConnectEvent extends Event {
  readonly ports: ReadonlyArray<MessagePort>;
}

const workerScope = Scope.makeUnsafe();
let nextPortSeq = 0;

const hubPromise = Effect.runPromise(
  SharedWorkerSocket.makeSharedSocketHub({
    createUpstreamSocket: (url) => new WebSocket(url),
  }).pipe(Scope.provide(workerScope)),
);

globalThis.addEventListener("connect", (event) => {
  const port = (event as SharedWorkerConnectEvent).ports[0];
  if (port === undefined) return;
  const portId = `worker-port-${++nextPortSeq}`;
  void hubPromise.then((hub) => Effect.runPromise(hub.attachPort(portId, port)));
});
