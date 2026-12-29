import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import {
  isSharedWorkerSupported,
  layer as sharedWorkerSocketLayer,
  LEADER_HEARTBEAT_INTERVAL_MS,
  LEADER_TAKEOVER_TIMEOUT_MS,
  makeSharedSocketHub,
  makeSharedWorkerWebSocketConstructor,
  SharedWorkerSocketMux,
  type SharedSocketHubMessage,
  type SharedSocketPortLike,
  type UpstreamWebSocketLike,
} from "./sharedWorkerSocket.ts";

class FakeUpstreamSocket implements UpstreamWebSocketLike {
  readonly url: string;
  readyState = 0;
  readonly sent: Array<unknown> = [];
  closedCount = 0;
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: string, listener: (event: unknown) => void) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (event: unknown) => void) {
    this.listeners.get(type)?.delete(listener);
  }

  send(data: string | ArrayBufferLike | Blob | ArrayBufferView) {
    this.sent.push(data);
  }

  close(code = 1000, reason = "", emitClose = true) {
    this.readyState = 3;
    this.closedCount += 1;
    if (emitClose) {
      this.emit("close", { code, reason });
    }
  }

  emitLateClose(code = 1000, reason = "") {
    this.emit("close", { code, reason });
  }

  open() {
    this.readyState = 1;
    this.emit("open", {});
  }

  deliver(data: unknown) {
    this.emit("message", { data });
  }

  private emit(type: string, event: unknown) {
    for (const listener of Array.from(this.listeners.get(type) ?? [])) {
      listener(event);
    }
  }
}

function makePortPair(): readonly [SharedSocketPortLike, SharedSocketPortLike] {
  const leftListeners = new Set<(event: { readonly data: unknown }) => void>();
  const rightListeners = new Set<(event: { readonly data: unknown }) => void>();

  const left: SharedSocketPortLike = {
    postMessage(message) {
      for (const listener of Array.from(rightListeners)) {
        listener({ data: message });
      }
    },
    addEventListener(_type, listener) {
      leftListeners.add(listener);
    },
    removeEventListener(_type, listener) {
      leftListeners.delete(listener);
    },
  };

  const right: SharedSocketPortLike = {
    postMessage(message) {
      for (const listener of Array.from(leftListeners)) {
        listener({ data: message });
      }
    },
    addEventListener(_type, listener) {
      rightListeners.add(listener);
    },
    removeEventListener(_type, listener) {
      rightListeners.delete(listener);
    },
  };

  return [left, right] as const;
}

describe("SharedWorkerSocket", () => {
  it.effect(
    "falls back transparently to direct WebSocket via layer when SharedWorker is unavailable",
    () =>
      Effect.gen(function* () {
        expect(isSharedWorkerSupported({})).toBe(false);
        expect(isSharedWorkerSupported({ SharedWorker: function MockWorker() {} })).toBe(true);

        let directCalls = 0;
        const directConstructor = ((url: string) => {
          directCalls += 1;
          return new FakeUpstreamSocket(url) as unknown as globalThis.WebSocket;
        }) as unknown as Parameters<
          typeof makeSharedWorkerWebSocketConstructor
        >[0]["fallbackConstructor"];

        const mux = yield* SharedWorkerSocketMux.pipe(
          Effect.provide(
            sharedWorkerSocketLayer({
              fallbackConstructor: directConstructor,
              connectPort: () => null,
            }),
          ),
        );
        expect(mux.mode).toBe("direct");
        const ws = mux.webSocketConstructor("wss://hub.example/ws");
        expect(directCalls).toBe(1);
        expect(yield* mux.attachedCount).toBe(1);
        ws.close();
        expect(yield* mux.attachedCount).toBe(0);
      }),
  );

  it.effect(
    "multiplexes multiple tabs over 1 WS, isolates RPC request IDs, and fails over leader in <500ms",
    () =>
      Effect.gen(function* () {
        const upstreams: Array<FakeUpstreamSocket> = [];
        const hub = yield* makeSharedSocketHub({
          createUpstreamSocket: (url) => {
            const socket = new FakeUpstreamSocket(url);
            upstreams.push(socket);
            return socket;
          },
        });

        const [tab1Client, tab1Hub] = makePortPair();
        const [tab2Client, tab2Hub] = makePortPair();
        yield* hub.attachPort("tab-1", tab1Hub);
        yield* hub.attachPort("tab-2", tab2Hub);

        const tab1Events: Array<SharedSocketHubMessage> = [];
        const tab2Events: Array<SharedSocketHubMessage> = [];
        tab1Client.addEventListener("message", (event) => {
          tab1Events.push(event.data as SharedSocketHubMessage);
        });
        tab2Client.addEventListener("message", (event) => {
          tab2Events.push(event.data as SharedSocketHubMessage);
        });

        const channelKey = "env-1:wss://hub.example/ws";
        tab1Client.postMessage({
          type: "attach",
          channelKey,
          url: "wss://hub.example/ws",
          portId: "tab-1",
        });
        tab2Client.postMessage({
          type: "attach",
          channelKey,
          url: "wss://hub.example/ws",
          portId: "tab-2",
        });

        expect(upstreams).toHaveLength(1);
        expect(yield* hub.activeUpstreamCount).toBe(1);
        expect(yield* hub.leaderForChannel(channelKey)).toBe("tab-1");
        upstreams[0]!.open();

        // Both tabs send RPC requests with identical local id "req-1"; hub rewrites & isolates responses.
        tab1Client.postMessage({
          type: "send",
          channelKey,
          portId: "tab-1",
          data: JSON.stringify({ _tag: "Request", id: "req-1", tag: "server.probe" }),
        });
        tab2Client.postMessage({
          type: "send",
          channelKey,
          portId: "tab-2",
          data: JSON.stringify({ _tag: "Request", id: "req-1", tag: "server.probe" }),
        });
        expect(upstreams[0]!.sent).toEqual([
          JSON.stringify({ _tag: "Request", id: "tab-1:req-1", tag: "server.probe" }),
          JSON.stringify({ _tag: "Request", id: "tab-2:req-1", tag: "server.probe" }),
        ]);

        upstreams[0]!.deliver(
          JSON.stringify({ _tag: "Exit", requestId: "tab-2:req-1", exit: { _tag: "Success" } }),
        );
        expect(tab1Events.filter((e) => e.type === "message")).toHaveLength(0);
        expect(tab2Events.filter((e) => e.type === "message")).toEqual([
          {
            type: "message",
            channelKey,
            data: JSON.stringify({ _tag: "Exit", requestId: "req-1", exit: { _tag: "Success" } }),
          },
        ]);

        // Worst-case leader crash takeover: LEADER_TAKEOVER_TIMEOUT_MS + LEADER_HEARTBEAT_INTERVAL_MS <= 400ms (<500ms).
        expect(LEADER_TAKEOVER_TIMEOUT_MS + LEADER_HEARTBEAT_INTERVAL_MS).toBeLessThan(500);
        yield* TestClock.adjust("200 millis");
        tab2Client.postMessage({ type: "heartbeat", channelKey, portId: "tab-2" });
        yield* TestClock.adjust("200 millis");

        expect(yield* hub.leaderForChannel(channelKey)).toBe("tab-2");
        expect(upstreams[0]!.closedCount).toBe(0);
        expect(yield* hub.activeUpstreamCount).toBe(1);
        // Evicted tab-1 received close notification and its in-flight request was interrupted upstream.
        expect(tab1Events.some((e) => e.type === "close")).toBe(true);
        expect(upstreams[0]!.sent.at(-1)).toBe(
          JSON.stringify({ _tag: "Interrupt", requestId: "tab-1:req-1" }),
        );

        tab2Client.postMessage({ type: "detach", channelKey, portId: "tab-2" });
        expect(upstreams[0]!.closedCount).toBe(1);
        expect(yield* hub.activeUpstreamCount).toBe(0);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("ignores late close events from a replaced upstream socket", () =>
    Effect.gen(function* () {
      const upstreams: Array<FakeUpstreamSocket> = [];
      const hub = yield* makeSharedSocketHub({
        createUpstreamSocket: (url) => {
          const socket = new FakeUpstreamSocket(url);
          // Override close to defer emitting the close event like a real async socket.
          socket.close = (code = 1000, reason = "") => {
            socket.readyState = 3;
            socket.closedCount += 1;
            void code;
            void reason;
          };
          upstreams.push(socket);
          return socket;
        },
      });
      const [clientPort, hubPort] = makePortPair();
      yield* hub.attachPort("tab-a", hubPort);
      const channelKey = "env-1:wss://hub.example/ws";
      clientPort.postMessage({
        type: "attach",
        channelKey,
        url: "wss://hub.example/ws",
        portId: "tab-a",
      });
      clientPort.postMessage({ type: "detach", channelKey, portId: "tab-a" });

      // A new tab attaches before the old socket's async close event arrives.
      const [clientPort2, hubPort2] = makePortPair();
      yield* hub.attachPort("tab-b", hubPort2);
      clientPort2.postMessage({
        type: "attach",
        channelKey,
        url: "wss://hub.example/ws",
        portId: "tab-b",
      });
      expect(upstreams).toHaveLength(2);
      expect(yield* hub.activeUpstreamCount).toBe(1);

      // Late close from the old socket must not evict the new channel.
      upstreams[0]!.emitLateClose(1000, "all tabs detached");
      expect(yield* hub.activeUpstreamCount).toBe(1);
      expect(yield* hub.leaderForChannel(channelKey)).toBe("tab-b");
    }).pipe(Effect.provide(TestClock.layer())),
  );
});
