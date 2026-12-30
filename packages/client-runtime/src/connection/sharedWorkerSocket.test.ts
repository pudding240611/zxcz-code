import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import {
  isShareableSocketUrl,
  isSharedWorkerSupported,
  layer as sharedWorkerSocketLayer,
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

  send(data: string | Blob | BufferSource) {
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
    "falls back transparently to direct WebSocket when SharedWorker is unavailable or URL has auth tickets",
    () =>
      Effect.gen(function* () {
        expect(isSharedWorkerSupported({})).toBe(false);
        expect(isSharedWorkerSupported({ SharedWorker: function MockWorker() {} })).toBe(true);
        expect(isShareableSocketUrl("wss://hub.example/ws?frameParts=1")).toBe(true);
        expect(isShareableSocketUrl("wss://hub.example/ws?ticket=one-time-secret")).toBe(false);
        expect(isShareableSocketUrl("wss://hub.example/ws", ["auth-proto"])).toBe(false);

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
    "multiplexes tabs over 1 WS, rewrites numeric RPC IDs, reassembles frameParts, drops late responses, and fails over in <500ms",
    () =>
      Effect.gen(function* () {
        const upstreams: Array<FakeUpstreamSocket> = [];
        const hub = yield* makeSharedSocketHub({
          createUpstreamSocket: (url) => {
            const socket = new FakeUpstreamSocket(url);
            upstreams.push(socket);
            return socket;
          },
          heartbeatIntervalMs: 150,
          takeoverTimeoutMs: 350,
        });

        const [tab1Client, tab1Hub] = makePortPair();
        const [tab2Client, tab2Hub] = makePortPair();
        yield* hub.attachPort("port-1", tab1Hub);
        yield* hub.attachPort("port-2", tab2Hub);

        const tab1Events: Array<SharedSocketHubMessage> = [];
        const tab2Events: Array<SharedSocketHubMessage> = [];
        tab1Client.addEventListener("message", (event) => {
          tab1Events.push(event.data as SharedSocketHubMessage);
        });
        tab2Client.addEventListener("message", (event) => {
          tab2Events.push(event.data as SharedSocketHubMessage);
        });

        const channelKey = "wss://hub.example/ws?frameParts=1";
        tab1Client.postMessage({
          type: "attach",
          clientToken: "t1",
          channelKey,
          url: "wss://hub.example/ws?frameParts=1",
        });
        tab2Client.postMessage({
          type: "attach",
          clientToken: "t2",
          channelKey,
          url: "wss://hub.example/ws?frameParts=1",
        });

        const conn1 = tab1Events.find((e) => e.type === "attached")?.connectionId;
        const conn2 = tab2Events.find((e) => e.type === "attached")?.connectionId;
        expect(conn1).toBeTruthy();
        expect(conn2).toBeTruthy();
        expect(conn1).not.toBe(conn2);
        expect(upstreams).toHaveLength(1);
        expect(yield* hub.leaderForChannel(channelKey)).toBe(conn1);
        upstreams[0]!.open();

        // Both tabs send Effect 4.1.5 numeric request ID `1`.
        tab1Client.postMessage({
          type: "send",
          connectionId: conn1,
          data: JSON.stringify({ _tag: "Request", id: 1, tag: "server.probe" }),
        });
        tab2Client.postMessage({
          type: "send",
          connectionId: conn2,
          data: JSON.stringify({ _tag: "Request", id: 1, tag: "server.probe" }),
        });
        expect(upstreams[0]!.sent).toEqual([
          JSON.stringify({ _tag: "Request", id: 1, tag: "server.probe" }),
          JSON.stringify({ _tag: "Request", id: 2, tag: "server.probe" }),
        ]);

        // Split response for tab-2 (upstreamId 2) across socketFrameParts; hub reassembles & restores numeric id 1.
        const fullExit = JSON.stringify({ _tag: "Exit", requestId: 2, exit: { _tag: "Success" } });
        const splitAt = Math.floor(fullExit.length / 2);
        upstreams[0]!.deliver(`\u001e${fullExit.slice(0, splitAt)}`);
        upstreams[0]!.deliver(fullExit.slice(splitAt));

        // Tab-1 only saw the Pong liveness frame from the part, never tab-2's Exit.
        expect(tab1Events.filter((e) => e.type === "message").map((e) => e.data)).toEqual([
          '{"_tag":"Pong"}',
        ]);
        expect(tab2Events.filter((e) => e.type === "message").map((e) => e.data)).toEqual([
          '{"_tag":"Pong"}',
          JSON.stringify({ _tag: "Exit", requestId: 1, exit: { _tag: "Success" } }),
        ]);

        // Late Chunk for an unmapped/cancelled requestId must be dropped, never broadcast.
        upstreams[0]!.deliver(JSON.stringify({ _tag: "Chunk", requestId: 999, values: [] }));
        expect(tab1Events.filter((e) => e.type === "message")).toHaveLength(1);
        expect(tab2Events.filter((e) => e.type === "message")).toHaveLength(2);

        // Late outbound Ack/Interrupt after tab-2's request 1 already exited must be dropped,
        // never forwarded raw where localId `1` would collide with tab-1's active upstreamId `1`.
        const sentBeforeLateControl = upstreams[0]!.sent.length;
        tab2Client.postMessage({
          type: "send",
          connectionId: conn2,
          data: JSON.stringify({ _tag: "Ack", requestId: 1 }),
        });
        tab2Client.postMessage({
          type: "send",
          connectionId: conn2,
          data: JSON.stringify({ _tag: "Interrupt", requestId: 1 }),
        });
        expect(upstreams[0]!.sent).toHaveLength(sentBeforeLateControl);

        // Default passive takeover timeout tolerates background-tab throttling (>= 15s).
        expect(LEADER_TAKEOVER_TIMEOUT_MS).toBeGreaterThanOrEqual(15_000);
        // Configured short sweep timeout detects dead tab-1 and hands leadership to tab-2.
        yield* TestClock.adjust("200 millis");
        tab2Client.postMessage({ type: "pong", connectionId: conn2 });
        yield* TestClock.adjust("250 millis");

        expect(yield* hub.leaderForChannel(channelKey)).toBe(conn2);
        expect(upstreams[0]!.closedCount).toBe(0);
        expect(upstreams[0]!.sent.at(-1)).toBe(JSON.stringify({ _tag: "Interrupt", requestId: 1 }));

        // Detaching last logical connection closes upstream WS, but physical port remains usable for reconnect.
        tab2Client.postMessage({ type: "detach", connectionId: conn2 });
        expect(upstreams[0]!.closedCount).toBe(1);
        expect(yield* hub.activeUpstreamCount).toBe(0);

        tab2Client.postMessage({
          type: "attach",
          clientToken: "t2-reconnect",
          channelKey,
          url: "wss://hub.example/ws?frameParts=1",
        });
        expect(upstreams).toHaveLength(2);
        expect(yield* hub.activeUpstreamCount).toBe(1);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("ignores late close events from a replaced upstream socket", () =>
    Effect.gen(function* () {
      const upstreams: Array<FakeUpstreamSocket> = [];
      const hub = yield* makeSharedSocketHub({
        createUpstreamSocket: (url) => {
          const socket = new FakeUpstreamSocket(url);
          socket.close = () => {
            socket.readyState = 3;
            socket.closedCount += 1;
          };
          upstreams.push(socket);
          return socket;
        },
      });
      const [clientPort, hubPort] = makePortPair();
      yield* hub.attachPort("port-a", hubPort);
      const events: Array<SharedSocketHubMessage> = [];
      clientPort.addEventListener("message", (event) => {
        events.push(event.data as SharedSocketHubMessage);
      });
      const channelKey = "wss://hub.example/ws";
      clientPort.postMessage({
        type: "attach",
        clientToken: "a1",
        channelKey,
        url: "wss://hub.example/ws",
      });
      const connA = events.find((e) => e.type === "attached")!.connectionId;
      clientPort.postMessage({ type: "detach", connectionId: connA });

      clientPort.postMessage({
        type: "attach",
        clientToken: "a2",
        channelKey,
        url: "wss://hub.example/ws",
      });
      expect(upstreams).toHaveLength(2);
      expect(yield* hub.activeUpstreamCount).toBe(1);

      upstreams[0]!.emitLateClose(1000, "all tabs detached");
      expect(yield* hub.activeUpstreamCount).toBe(1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "bypasses wsTicket URLs, isolates worker channels by canonical URL, and closes proxy on pagehide",
    () =>
      Effect.gen(function* () {
        expect(isShareableSocketUrl("wss://hub.example/ws?wsTicket=one-time-secret")).toBe(false);
        expect(isShareableSocketUrl("wss://hub.example/ws?pairingToken=abc")).toBe(false);

        const upstreams: Array<FakeUpstreamSocket> = [];
        const hub = yield* makeSharedSocketHub({
          createUpstreamSocket: (url) => {
            const socket = new FakeUpstreamSocket(url);
            upstreams.push(socket);
            return socket;
          },
        });
        const [p1Client, p1Hub] = makePortPair();
        const [p2Client, p2Hub] = makePortPair();
        yield* hub.attachPort("iso-1", p1Hub);
        yield* hub.attachPort("iso-2", p2Hub);

        // Even if two tabs send the same spoofed channelKey for different URLs,
        // the worker isolates them into separate upstream channels by canonical URL.
        p1Client.postMessage({
          type: "attach",
          clientToken: "c1",
          channelKey: "spoofed-key",
          url: "wss://env-a.example/ws",
        });
        p2Client.postMessage({
          type: "attach",
          clientToken: "c2",
          channelKey: "spoofed-key",
          url: "wss://env-b.example/ws",
        });
        expect(upstreams).toHaveLength(2);
        expect(yield* hub.activeUpstreamCount).toBe(2);

        // Encoded query delimiters (%26 / %3D) must never collide with separate query parameters.
        const [enc1Client, enc1Hub] = makePortPair();
        const [enc2Client, enc2Hub] = makePortPair();
        yield* hub.attachPort("enc-1", enc1Hub);
        yield* hub.attachPort("enc-2", enc2Hub);
        enc1Client.postMessage({
          type: "attach",
          clientToken: "e1",
          channelKey: "ignored",
          url: "wss://env-c.example/ws?a=1%26b=2",
        });
        enc2Client.postMessage({
          type: "attach",
          clientToken: "e2",
          channelKey: "ignored",
          url: "wss://env-c.example/ws?a=1&b=2",
        });
        expect(upstreams).toHaveLength(4);
        expect(yield* hub.activeUpstreamCount).toBe(4);

        // Repeated query keys must preserve value order because servers read searchParams.get(key).
        const [dup1Client, dup1Hub] = makePortPair();
        const [dup2Client, dup2Hub] = makePortPair();
        yield* hub.attachPort("dup-1", dup1Hub);
        yield* hub.attachPort("dup-2", dup2Hub);
        dup1Client.postMessage({
          type: "attach",
          clientToken: "d1",
          channelKey: "ignored",
          url: "wss://env-d.example/ws?orchestrationProtocol=bad&orchestrationProtocol=good",
        });
        dup2Client.postMessage({
          type: "attach",
          clientToken: "d2",
          channelKey: "ignored",
          url: "wss://env-d.example/ws?orchestrationProtocol=good&orchestrationProtocol=bad",
        });
        expect(upstreams).toHaveLength(6);
        expect(yield* hub.activeUpstreamCount).toBe(6);

        // Two logical sockets sharing one physical MessagePort: heartbeat_timeout on one must NOT
        // close the shared MessagePort while the sibling socket is still active.
        const [sharedClient1, sharedHub1] = makePortPair();
        const [sharedClient2, sharedHub2] = makePortPair();
        let closedPort1Count = 0;
        const trackedSharedClient1: SharedSocketPortLike = {
          ...sharedClient1,
          close: () => {
            closedPort1Count += 1;
          },
        };
        yield* hub.attachPort("multi-port-1", sharedHub1);
        yield* hub.attachPort("multi-port-2", sharedHub2);
        const multiPorts: Array<SharedSocketPortLike> = [trackedSharedClient1, sharedClient2];
        let multiConnectCalls = 0;
        const { webSocketConstructor: multiCtor } = makeSharedWorkerWebSocketConstructor({
          fallbackConstructor: () => {
            throw new Error("fallback should not be called");
          },
          connectPort: () => {
            multiConnectCalls += 1;
            return multiPorts.shift() ?? null;
          },
        });
        const logicalA = multiCtor("wss://env-multi-a.example/ws");
        const logicalB = multiCtor("wss://env-multi-b.example/ws");
        upstreams[6]!.open();
        upstreams[7]!.open();
        expect(logicalA.readyState).toBe(1);
        expect(logicalB.readyState).toBe(1);
        expect(multiConnectCalls).toBe(1);

        // Evict only logicalA via heartbeat_timeout on its connectionId.
        const connAId = yield* hub.leaderForChannel("wss://env-multi-a.example/ws");
        expect(connAId).toBeTruthy();
        sharedHub1.postMessage({
          type: "close",
          connectionId: connAId!,
          channelKey: "wss://env-multi-a.example/ws",
          code: 4000,
          reason: "heartbeat_timeout",
        });
        expect(logicalA.readyState).toBe(3);
        expect(logicalB.readyState).toBe(1);
        expect(closedPort1Count).toBe(0);

        // Sibling logicalB still receives messages over the intact shared MessagePort.
        const receivedByB: Array<unknown> = [];
        logicalB.addEventListener("message", (event) => {
          receivedByB.push((event as { readonly data: unknown }).data);
        });
        upstreams[7]!.deliver('{"_tag":"Pong"}');
        expect(receivedByB).toEqual(['{"_tag":"Pong"}']);

        // Once logicalB also times out (no remaining logical sockets on port1), port1 is closed
        // and the next socket transparently acquires port2.
        const connBId = yield* hub.leaderForChannel("wss://env-multi-b.example/ws");
        sharedHub1.postMessage({
          type: "close",
          connectionId: connBId!,
          channelKey: "wss://env-multi-b.example/ws",
          code: 4000,
          reason: "heartbeat_timeout",
        });
        expect(logicalB.readyState).toBe(3);
        expect(closedPort1Count).toBe(1);

        const logicalC = multiCtor("wss://env-multi-a.example/ws");
        expect(multiConnectCalls).toBe(2);
        expect(logicalC.readyState).toBe(1);

        // pagehide transitions local proxy to CLOSED, invalidates the closed MessagePort,
        // and subsequent reconnects acquire a fresh MessagePort from connectPort().
        const [tabClient1, tabHub1] = makePortPair();
        const [tabClient2, tabHub2] = makePortPair();
        yield* hub.attachPort("pagehide-port-1", tabHub1);
        yield* hub.attachPort("pagehide-port-2", tabHub2);
        const ports = [tabClient1, tabClient2];
        let connectCalls = 0;
        const lifecycleTarget = new EventTarget();
        const { webSocketConstructor } = makeSharedWorkerWebSocketConstructor({
          fallbackConstructor: () => {
            throw new Error("fallback should not be called");
          },
          connectPort: () => {
            connectCalls += 1;
            return ports.shift() ?? null;
          },
          lifecycleTarget,
        });
        const socket = webSocketConstructor("wss://env-a.example/ws");
        upstreams[0]!.open();
        expect(socket.readyState).toBe(1);
        expect(connectCalls).toBe(1);

        let closeCount = 0;
        socket.addEventListener("close", () => {
          closeCount += 1;
        });
        lifecycleTarget.dispatchEvent(new Event("pagehide"));
        expect(socket.readyState).toBe(3);
        expect(closeCount).toBe(1);

        // After bfcache pageshow, creating a new socket acquires a fresh MessagePort seamlessly.
        const reconnected = webSocketConstructor("wss://env-a.example/ws");
        expect(connectCalls).toBe(2);
        expect(reconnected.readyState).toBe(1);
      }).pipe(Effect.provide(TestClock.layer())),
  );
});
