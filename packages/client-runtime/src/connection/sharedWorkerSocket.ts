import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import type * as Socket from "effect/socket/Socket";

// 300ms timeout + 100ms sweep interval guarantees worst-case leader takeover <= 400ms (<500ms).
export const LEADER_HEARTBEAT_INTERVAL_MS = 100;
export const LEADER_TAKEOVER_TIMEOUT_MS = 300;

export type SharedSocketTransportMode = "shared-worker" | "direct";

export interface SharedSocketPortLike {
  readonly postMessage: (message: unknown) => void;
  readonly addEventListener: (
    type: "message",
    listener: (event: { readonly data: unknown }) => void,
  ) => void;
  readonly removeEventListener: (
    type: "message",
    listener: (event: { readonly data: unknown }) => void,
  ) => void;
  readonly start?: () => void;
  readonly close?: () => void;
}

export interface UpstreamWebSocketLike {
  readonly readyState: number;
  readonly send: (data: string | ArrayBufferLike | Blob | ArrayBufferView) => void;
  readonly close: (code?: number, reason?: string) => void;
  readonly addEventListener: (type: string, listener: (event: unknown) => void) => void;
  readonly removeEventListener: (type: string, listener: (event: unknown) => void) => void;
}

export type SharedSocketClientMessage =
  | {
      readonly type: "attach";
      readonly channelKey: string;
      readonly url: string;
      readonly portId: string;
    }
  | {
      readonly type: "detach";
      readonly channelKey: string;
      readonly portId: string;
    }
  | {
      readonly type: "send";
      readonly channelKey: string;
      readonly portId: string;
      readonly data: string | ArrayBufferLike | Blob | ArrayBufferView;
    }
  | {
      readonly type: "heartbeat";
      readonly channelKey: string;
      readonly portId: string;
    };

export type SharedSocketHubMessage =
  | {
      readonly type: "open";
      readonly channelKey: string;
      readonly leaderPortId: string;
    }
  | {
      readonly type: "message";
      readonly channelKey: string;
      readonly data: unknown;
    }
  | {
      readonly type: "close";
      readonly channelKey: string;
      readonly code: number;
      readonly reason: string;
    }
  | {
      readonly type: "error";
      readonly channelKey: string;
      readonly code: string;
    }
  | {
      readonly type: "leader-changed";
      readonly channelKey: string;
      readonly leaderPortId: string;
    };

export function isSharedWorkerSupported(
  env: { readonly SharedWorker?: unknown } = globalThis as { readonly SharedWorker?: unknown },
): boolean {
  try {
    return typeof env.SharedWorker === "function";
  } catch {
    return false;
  }
}

interface AttachedPort {
  readonly portId: string;
  readonly port: SharedSocketPortLike;
  lastHeartbeatMs: number;
}

interface RequestRoute {
  readonly portId: string;
  readonly localId: string;
}

interface UpstreamChannel {
  readonly channelKey: string;
  readonly url: string;
  readonly socket: UpstreamWebSocketLike;
  readonly ports: Map<string, AttachedPort>;
  readonly requestRoutes: Map<string, RequestRoute>;
  leaderPortId: string | null;
  opened: boolean;
  closed: boolean;
}

export interface SharedSocketHub {
  readonly attachPort: (portId: string, port: SharedSocketPortLike) => Effect.Effect<void>;
  readonly detachPort: (portId: string) => Effect.Effect<void>;
  readonly sweepStalePorts: Effect.Effect<number>;
  readonly activeUpstreamCount: Effect.Effect<number>;
  readonly leaderForChannel: (channelKey: string) => Effect.Effect<string | null>;
}

function tryParseJsonObject(data: unknown): Record<string, unknown> | null {
  if (typeof data !== "string" || data.length === 0 || data[0] !== "{") return null;
  try {
    const parsed = JSON.parse(data);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * SharedWorker-side WebSocket multiplexer hub.
 * Maintains at most 1 upstream WebSocket per channelKey across all connected tabs,
 * isolates per-tab RPC request IDs so concurrent tabs never cross-wire responses,
 * and promotes a standby tab within <500ms if the leader tab disconnects or crashes.
 */
export const makeSharedSocketHub = Effect.fn("SharedWorkerSocket.makeSharedSocketHub")(
  function* (options: {
    readonly createUpstreamSocket: (url: string) => UpstreamWebSocketLike;
    readonly takeoverTimeoutMs?: number;
  }): Effect.fn.Return<SharedSocketHub, never, Scope.Scope> {
    const takeoverTimeoutMs = options.takeoverTimeoutMs ?? LEADER_TAKEOVER_TIMEOUT_MS;
    const channels = new Map<string, UpstreamChannel>();
    const portListeners = new Map<
      string,
      {
        readonly port: SharedSocketPortLike;
        readonly onMessage: (event: { readonly data: unknown }) => void;
      }
    >();

    const postSafe = (port: SharedSocketPortLike, message: SharedSocketHubMessage): boolean => {
      try {
        port.postMessage(message);
        return true;
      } catch {
        return false;
      }
    };

    const electLeader = (channel: UpstreamChannel): void => {
      if (channel.leaderPortId !== null && channel.ports.has(channel.leaderPortId)) {
        return;
      }
      const next = channel.ports.keys().next().value ?? null;
      channel.leaderPortId = next;
      if (next !== null) {
        for (const attached of channel.ports.values()) {
          postSafe(attached.port, {
            type: "leader-changed",
            channelKey: channel.channelKey,
            leaderPortId: next,
          });
        }
      }
    };

    const interruptPortRequests = (channel: UpstreamChannel, portId: string): void => {
      for (const [upstreamId, route] of Array.from(channel.requestRoutes.entries())) {
        if (route.portId !== portId) continue;
        channel.requestRoutes.delete(upstreamId);
        if (!channel.closed && channel.opened) {
          try {
            channel.socket.send(JSON.stringify({ _tag: "Interrupt", requestId: upstreamId }));
          } catch {
            // Ignore send failures while tearing down a detached tab's in-flight requests.
          }
        }
      }
    };

    const removePortFromChannel = (
      channel: UpstreamChannel,
      portId: string,
      notifyReason?: string,
    ): void => {
      const removed = channel.ports.get(portId);
      if (removed === undefined) return;
      channel.ports.delete(portId);
      interruptPortRequests(channel, portId);
      if (notifyReason !== undefined) {
        postSafe(removed.port, {
          type: "close",
          channelKey: channel.channelKey,
          code: 4000,
          reason: notifyReason,
        });
      }
      if (channel.ports.size === 0) {
        if (channels.get(channel.channelKey) === channel) {
          channels.delete(channel.channelKey);
        }
        if (!channel.closed) {
          channel.closed = true;
          try {
            channel.socket.close(1000, "all tabs detached");
          } catch {
            // Upstream socket may already be closed.
          }
        }
        return;
      }
      electLeader(channel);
    };

    const unregisterPortIfUnused = (portId: string): void => {
      for (const channel of channels.values()) {
        if (channel.ports.has(portId)) return;
      }
      const registered = portListeners.get(portId);
      if (registered !== undefined) {
        registered.port.removeEventListener("message", registered.onMessage);
        portListeners.delete(portId);
      }
    };

    const ensureChannel = (channelKey: string, url: string): UpstreamChannel => {
      const existing = channels.get(channelKey);
      if (existing !== undefined && !existing.closed) {
        return existing;
      }
      const socket = options.createUpstreamSocket(url);
      const channel: UpstreamChannel = {
        channelKey,
        url,
        socket,
        ports: new Map(),
        requestRoutes: new Map(),
        leaderPortId: null,
        opened: socket.readyState === 1,
        closed: false,
      };
      channels.set(channelKey, channel);

      socket.addEventListener("open", () => {
        if (channel.closed) return;
        channel.opened = true;
        electLeader(channel);
        const leaderPortId = channel.leaderPortId ?? "";
        for (const attached of Array.from(channel.ports.values())) {
          if (!postSafe(attached.port, { type: "open", channelKey, leaderPortId })) {
            removePortFromChannel(channel, attached.portId);
          }
        }
      });
      socket.addEventListener("message", (event) => {
        if (channel.closed) return;
        const data = (event as { readonly data?: unknown }).data;
        const parsed = tryParseJsonObject(data);
        const upstreamRequestId =
          parsed !== null && typeof parsed.requestId === "string" ? parsed.requestId : null;
        if (upstreamRequestId !== null) {
          const route = channel.requestRoutes.get(upstreamRequestId);
          if (route !== undefined) {
            if (parsed!._tag === "Exit") {
              channel.requestRoutes.delete(upstreamRequestId);
            }
            const target = channel.ports.get(route.portId);
            if (target !== undefined) {
              const rewritten = JSON.stringify({ ...parsed, requestId: route.localId });
              if (!postSafe(target.port, { type: "message", channelKey, data: rewritten })) {
                removePortFromChannel(channel, target.portId);
              }
            }
            return;
          }
        }
        for (const attached of Array.from(channel.ports.values())) {
          if (!postSafe(attached.port, { type: "message", channelKey, data })) {
            removePortFromChannel(channel, attached.portId);
          }
        }
      });
      socket.addEventListener("error", () => {
        if (channel.closed) return;
        for (const attached of Array.from(channel.ports.values())) {
          if (
            !postSafe(attached.port, {
              type: "error",
              channelKey,
              code: "upstream_error",
            })
          ) {
            removePortFromChannel(channel, attached.portId);
          }
        }
      });
      socket.addEventListener("close", (event) => {
        channel.closed = true;
        // Guard identity so a late close from a replaced socket never deletes the newer channel.
        if (channels.get(channelKey) === channel) {
          channels.delete(channelKey);
        }
        const closeEvent = event as { readonly code?: number; readonly reason?: string };
        const code = typeof closeEvent.code === "number" ? closeEvent.code : 1006;
        const reason = typeof closeEvent.reason === "string" ? closeEvent.reason : "";
        for (const attached of Array.from(channel.ports.values())) {
          postSafe(attached.port, { type: "close", channelKey, code, reason });
        }
        channel.ports.clear();
        channel.requestRoutes.clear();
      });

      return channel;
    };

    const rewriteOutboundFrame = (
      channel: UpstreamChannel,
      portId: string,
      data: string | ArrayBufferLike | Blob | ArrayBufferView,
    ): string | ArrayBufferLike | Blob | ArrayBufferView => {
      const parsed = tryParseJsonObject(data);
      if (parsed === null) return data;
      if (parsed._tag === "Request" && typeof parsed.id === "string") {
        const upstreamId = `${portId}:${parsed.id}`;
        channel.requestRoutes.set(upstreamId, { portId, localId: parsed.id });
        return JSON.stringify({ ...parsed, id: upstreamId });
      }
      if (
        (parsed._tag === "Interrupt" || parsed._tag === "Ack") &&
        typeof parsed.requestId === "string"
      ) {
        const upstreamId = `${portId}:${parsed.requestId}`;
        if (parsed._tag === "Interrupt") {
          channel.requestRoutes.delete(upstreamId);
        }
        return JSON.stringify({ ...parsed, requestId: upstreamId });
      }
      return data;
    };

    const handleClientMessage = (port: SharedSocketPortLike, raw: unknown, nowMs: number): void => {
      if (raw === null || typeof raw !== "object") return;
      const msg = raw as Partial<SharedSocketClientMessage>;
      if (typeof msg.channelKey !== "string" || typeof msg.portId !== "string") return;

      switch (msg.type) {
        case "attach": {
          if (typeof msg.url !== "string") return;
          const channel = ensureChannel(msg.channelKey, msg.url);
          channel.ports.set(msg.portId, {
            portId: msg.portId,
            port,
            lastHeartbeatMs: nowMs,
          });
          electLeader(channel);
          if (channel.opened) {
            postSafe(port, {
              type: "open",
              channelKey: msg.channelKey,
              leaderPortId: channel.leaderPortId ?? msg.portId,
            });
          }
          break;
        }
        case "detach": {
          const channel = channels.get(msg.channelKey);
          if (channel !== undefined) {
            removePortFromChannel(channel, msg.portId);
            unregisterPortIfUnused(msg.portId);
          }
          break;
        }
        case "heartbeat": {
          const channel = channels.get(msg.channelKey);
          const attached = channel?.ports.get(msg.portId);
          if (attached !== undefined) {
            attached.lastHeartbeatMs = nowMs;
          }
          break;
        }
        case "send": {
          const channel = channels.get(msg.channelKey);
          if (channel === undefined || channel.closed || msg.data === undefined) return;
          const attached = channel.ports.get(msg.portId);
          if (attached === undefined) return;
          attached.lastHeartbeatMs = nowMs;
          try {
            channel.socket.send(rewriteOutboundFrame(channel, msg.portId, msg.data));
          } catch {
            // Upstream close/error listeners handle transport failure.
          }
          break;
        }
      }
    };

    const sweepStalePorts = Effect.gen(function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      let evicted = 0;
      for (const channel of Array.from(channels.values())) {
        for (const attached of Array.from(channel.ports.values())) {
          if (nowMs - attached.lastHeartbeatMs > takeoverTimeoutMs) {
            removePortFromChannel(channel, attached.portId, "heartbeat_timeout");
            unregisterPortIfUnused(attached.portId);
            evicted += 1;
          }
        }
      }
      return evicted;
    });

    const clock = yield* Clock.Clock;

    const attachPort = (portId: string, port: SharedSocketPortLike) =>
      Effect.sync(() => {
        const onMessage = (event: { readonly data: unknown }) => {
          handleClientMessage(port, event.data, clock.currentTimeMillisUnsafe());
        };
        portListeners.set(portId, { port, onMessage });
        port.addEventListener("message", onMessage);
        port.start?.();
      });

    const detachPort = (portId: string) =>
      Effect.sync(() => {
        const registered = portListeners.get(portId);
        if (registered !== undefined) {
          registered.port.removeEventListener("message", registered.onMessage);
          portListeners.delete(portId);
        }
        for (const channel of Array.from(channels.values())) {
          removePortFromChannel(channel, portId);
        }
      });

    // Periodic sweep guarantees <=400ms (<500ms) leader failover if a tab crashes without detach.
    yield* sweepStalePorts.pipe(
      Effect.delay(Duration.millis(LEADER_HEARTBEAT_INTERVAL_MS)),
      Effect.forever,
      Effect.forkScoped,
    );

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        for (const [portId, registered] of portListeners) {
          registered.port.removeEventListener("message", registered.onMessage);
          portListeners.delete(portId);
        }
        for (const channel of Array.from(channels.values())) {
          channel.closed = true;
          channel.ports.clear();
          channel.requestRoutes.clear();
          try {
            channel.socket.close(1000, "hub shutdown");
          } catch {
            // Ignore already-closed sockets during teardown.
          }
        }
        channels.clear();
      }),
    );

    return {
      attachPort,
      detachPort,
      sweepStalePorts,
      activeUpstreamCount: Effect.sync(() => channels.size),
      leaderForChannel: (channelKey: string) =>
        Effect.sync(() => channels.get(channelKey)?.leaderPortId ?? null),
    };
  },
);

export interface SharedWorkerSocketClientOptions {
  readonly fallbackConstructor: Socket.WebSocketConstructor["Service"];
  readonly connectPort?: () => SharedSocketPortLike | null;
  readonly channelKeyForUrl?: (url: string) => string;
  readonly heartbeatIntervalMs?: number;
}

/**
 * Tab-side WebSocketConstructor adapter that multiplexes through a SharedWorker
 * MessagePort when available, and transparently falls back to direct WebSockets
 * on iOS Safari, React Native, or test environments without SharedWorker.
 */
export function makeSharedWorkerWebSocketConstructor(options: SharedWorkerSocketClientOptions): {
  readonly mode: SharedSocketTransportMode;
  readonly webSocketConstructor: Socket.WebSocketConstructor["Service"];
} {
  const port = options.connectPort
    ? (() => {
        try {
          return options.connectPort();
        } catch {
          return null;
        }
      })()
    : null;

  if (port === null) {
    return {
      mode: "direct",
      webSocketConstructor: options.fallbackConstructor,
    };
  }

  let nextPortSeq = 0;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? LEADER_HEARTBEAT_INTERVAL_MS;

  const webSocketConstructor: Socket.WebSocketConstructor["Service"] = (url, protocols) => {
    const channelKey = options.channelKeyForUrl ? options.channelKeyForUrl(url) : url;
    const portId = `tab-${++nextPortSeq}`;
    const listeners = new Map<string, Set<(event: unknown) => void>>();
    let readyState = 0; // CONNECTING
    let closed = false;

    const emit = (type: string, event: unknown) => {
      const set = listeners.get(type);
      if (!set) return;
      for (const listener of Array.from(set)) {
        listener(event);
      }
    };

    const sendHeartbeat = () => {
      if (closed) return;
      try {
        port.postMessage({
          type: "heartbeat",
          channelKey,
          portId,
        } satisfies SharedSocketClientMessage);
      } catch {
        // Port closed; cleanup happens on close.
      }
    };

    const heartbeatFiber = Effect.sync(sendHeartbeat).pipe(
      Effect.delay(Duration.millis(heartbeatIntervalMs)),
      Effect.forever,
      Effect.runFork,
    );

    const cleanup = () => {
      heartbeatFiber.interruptUnsafe();
      port.removeEventListener("message", onPortMessage);
    };

    const onPortMessage = (event: { readonly data: unknown }) => {
      const msg = event.data as Partial<SharedSocketHubMessage> | null;
      if (!msg || msg.channelKey !== channelKey) return;
      switch (msg.type) {
        case "open": {
          if (readyState === 0) {
            readyState = 1; // OPEN
            emit("open", { type: "open" });
          }
          break;
        }
        case "message": {
          if (readyState === 1) {
            emit("message", { type: "message", data: msg.data });
          }
          break;
        }
        case "error": {
          emit("error", { type: "error", code: msg.code ?? "shared_worker_error" });
          break;
        }
        case "close": {
          if (!closed) {
            closed = true;
            readyState = 3; // CLOSED
            cleanup();
            emit("close", {
              type: "close",
              code: msg.code ?? 1006,
              reason: msg.reason ?? "",
              wasClean: msg.code === 1000,
            });
          }
          break;
        }
        case "leader-changed":
          break;
      }
    };

    port.addEventListener("message", onPortMessage);
    port.start?.();
    try {
      port.postMessage({
        type: "attach",
        channelKey,
        url,
        portId,
      } satisfies SharedSocketClientMessage);
    } catch {
      closed = true;
      cleanup();
      return options.fallbackConstructor(url, protocols);
    }

    const proxy = {
      get readyState() {
        return readyState;
      },
      binaryType: "arraybuffer",
      bufferedAmount: 0,
      extensions: "",
      protocol: "",
      url,
      CONNECTING: 0,
      OPEN: 1,
      CLOSING: 2,
      CLOSED: 3,
      addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
        const fn =
          typeof listener === "function"
            ? (listener as (event: unknown) => void)
            : (event: unknown) => listener.handleEvent(event as Event);
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener(type: string, listener: EventListenerOrEventListenerObject) {
        const set = listeners.get(type);
        if (!set || typeof listener !== "function") return;
        set.delete(listener as (event: unknown) => void);
      },
      send(data: string | ArrayBufferLike | Blob | ArrayBufferView) {
        if (readyState !== 1) return;
        port.postMessage({
          type: "send",
          channelKey,
          portId,
          data,
        } satisfies SharedSocketClientMessage);
      },
      close(code = 1000, reason = "") {
        if (closed) return;
        closed = true;
        readyState = 3;
        cleanup();
        try {
          port.postMessage({
            type: "detach",
            channelKey,
            portId,
          } satisfies SharedSocketClientMessage);
        } catch {
          // Ignore port teardown errors.
        }
        emit("close", { type: "close", code, reason, wasClean: code === 1000 });
      },
      dispatchEvent() {
        return true;
      },
    };

    return proxy as unknown as globalThis.WebSocket;
  };

  return {
    mode: "shared-worker",
    webSocketConstructor,
  };
}

export class SharedWorkerSocketMux extends Context.Service<
  SharedWorkerSocketMux,
  {
    readonly mode: SharedSocketTransportMode;
    readonly webSocketConstructor: Socket.WebSocketConstructor["Service"];
    readonly attachedCount: Effect.Effect<number>;
  }
>()("@t3tools/client-runtime/connection/sharedWorkerSocket/SharedWorkerSocketMux") {}

export const layer = (options: SharedWorkerSocketClientOptions) =>
  Layer.sync(SharedWorkerSocketMux, () => {
    let attached = 0;
    const { mode, webSocketConstructor } = makeSharedWorkerWebSocketConstructor(options);
    const trackedConstructor: Socket.WebSocketConstructor["Service"] = (url, protocols) => {
      const socket = webSocketConstructor(url, protocols);
      attached += 1;
      let decremented = false;
      socket.addEventListener("close", () => {
        if (decremented) return;
        decremented = true;
        attached = Math.max(0, attached - 1);
      });
      return socket;
    };
    return SharedWorkerSocketMux.of({
      mode,
      webSocketConstructor: trackedConstructor,
      attachedCount: Effect.sync(() => attached),
    });
  });
