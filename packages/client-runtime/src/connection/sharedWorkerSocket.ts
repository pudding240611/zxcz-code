import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import type * as Socket from "effect/socket/Socket";

// Explicit close/pagehide detach hands off leadership immediately (<50ms);
// passive heartbeat sweep uses a background-tab-safe timeout to avoid false evictions.
const LEADER_HEARTBEAT_INTERVAL_MS = 5_000;
export const LEADER_TAKEOVER_TIMEOUT_MS = 20_000;
const ATTACH_ACK_TIMEOUT_MS = 1_500;
const PART_PREFIX = "\u001e";
const PART_RECEIVED_FRAME = '{"_tag":"Pong"}';

const NON_SHAREABLE_QUERY_PARAMS = new Set([
  "wsticket",
  "ticket",
  "pairingtoken",
  "token",
  "auth",
  "code",
  "grant",
  "dpop",
  "session",
  "signature",
]);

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
  readonly send: (data: string | Blob | BufferSource) => void;
  readonly close: (code?: number, reason?: string) => void;
  readonly addEventListener: (type: string, listener: (event: unknown) => void) => void;
  readonly removeEventListener: (type: string, listener: (event: unknown) => void) => void;
}

export type SharedSocketClientMessage =
  | {
      readonly type: "attach";
      readonly clientToken: string;
      readonly channelKey: string;
      readonly url: string;
    }
  | {
      readonly type: "detach";
      readonly connectionId: string;
      readonly closingPort?: boolean;
    }
  | {
      readonly type: "send";
      readonly connectionId: string;
      readonly data: string | Blob | BufferSource;
    }
  | {
      readonly type: "pong";
      readonly connectionId: string;
    };

export type SharedSocketHubMessage =
  | {
      readonly type: "attached";
      readonly clientToken: string;
      readonly connectionId: string;
      readonly channelKey: string;
      readonly leaderConnectionId: string;
      readonly opened: boolean;
    }
  | {
      readonly type: "open";
      readonly connectionId: string;
      readonly channelKey: string;
      readonly leaderConnectionId: string;
    }
  | {
      readonly type: "message";
      readonly connectionId: string;
      readonly channelKey: string;
      readonly data: unknown;
    }
  | {
      readonly type: "close";
      readonly connectionId: string;
      readonly channelKey: string;
      readonly code: number;
      readonly reason: string;
    }
  | {
      readonly type: "error";
      readonly connectionId: string;
      readonly channelKey: string;
      readonly code: string;
    }
  | {
      readonly type: "leader-changed";
      readonly connectionId: string;
      readonly channelKey: string;
      readonly leaderConnectionId: string;
    }
  | {
      readonly type: "ping";
      readonly connectionId: string;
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

/**
 * Only share upstream WebSockets when the connection has no custom subprotocol
 * handshakes or one-time auth ticket query parameters.
 */
export function isShareableSocketUrl(
  url: string,
  options?: Parameters<Socket.WebSocketConstructor["Service"]>[1],
): boolean {
  if (options !== undefined) {
    if (typeof options === "string") {
      if (options.length > 0) return false;
    } else if (Array.isArray(options)) {
      if (options.length > 0) return false;
    } else if (typeof options === "object" && options !== null) {
      const opts = options as { readonly protocols?: unknown; readonly headers?: unknown };
      if (opts.protocols !== undefined || opts.headers !== undefined) return false;
    }
  }
  try {
    const parsed = new URL(url);
    for (const key of parsed.searchParams.keys()) {
      if (NON_SHAREABLE_QUERY_PARAMS.has(key.toLowerCase())) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function canonicalChannelKey(url: string): string {
  try {
    const parsed = new URL(url);
    const grouped = new Map<string, Array<string>>();
    for (const [k, v] of parsed.searchParams.entries()) {
      let values = grouped.get(k);
      if (values === undefined) {
        values = [];
        grouped.set(k, values);
      }
      // Preserve value order per repeated key because servers read searchParams.get(key) (first value).
      values.push(v);
    }
    const sortedKeys = [...grouped.keys()].sort((a, b) => a.localeCompare(b));
    const parts: Array<string> = [];
    for (const key of sortedKeys) {
      const encodedKey = encodeURIComponent(key);
      for (const value of grouped.get(key)!) {
        parts.push(`${encodedKey}=${encodeURIComponent(value)}`);
      }
    }
    const query = parts.join("&");
    return `${parsed.origin}${parsed.pathname}${query ? `?${query}` : ""}`;
  } catch {
    return url;
  }
}

interface AttachedConnection {
  readonly connectionId: string;
  readonly channelKey: string;
  readonly port: SharedSocketPortLike;
  lastPongMs: number;
}

interface RequestRoute {
  readonly connectionId: string;
  readonly localId: string | number;
}

interface UpstreamChannel {
  readonly channelKey: string;
  readonly url: string;
  readonly socket: UpstreamWebSocketLike;
  readonly connections: Map<string, AttachedConnection>;
  readonly requestRoutes: Map<number, RequestRoute>;
  readonly localToUpstream: Map<string, number>;
  nextUpstreamRequestId: number;
  pendingFramePart: string;
  leaderConnectionId: string | null;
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

function isRpcId(value: unknown): value is string | number {
  return typeof value === "string" || typeof value === "number";
}

function localRequestKey(connectionId: string, localId: string | number): string {
  return `${connectionId}\u0000${typeof localId}\u0000${String(localId)}`;
}

/**
 * SharedWorker-side WebSocket multiplexer: binds worker-owned connectionIds to real ports,
 * reassembles socketFrameParts, rewrites numeric/string RPC IDs, hands off leadership
 * immediately on explicit detach, and uses a 20s passive sweep timeout for background tabs.
 */
export const makeSharedSocketHub = Effect.fn("SharedWorkerSocket.makeSharedSocketHub")(
  function* (options: {
    readonly createUpstreamSocket: (url: string) => UpstreamWebSocketLike;
    readonly heartbeatIntervalMs?: number;
    readonly takeoverTimeoutMs?: number;
  }): Effect.fn.Return<SharedSocketHub, never, Scope.Scope> {
    const heartbeatIntervalMs = options.heartbeatIntervalMs ?? LEADER_HEARTBEAT_INTERVAL_MS;
    const takeoverTimeoutMs = options.takeoverTimeoutMs ?? LEADER_TAKEOVER_TIMEOUT_MS;
    const channels = new Map<string, UpstreamChannel>();
    const connectionIndex = new Map<string, AttachedConnection>();
    const portListeners = new Map<
      string,
      {
        readonly port: SharedSocketPortLike;
        readonly onMessage: (event: { readonly data: unknown }) => void;
      }
    >();
    const portToId = new Map<SharedSocketPortLike, string>();
    let nextConnectionSeq = 0;

    const releasePhysicalPort = (port: SharedSocketPortLike): void => {
      const portId = portToId.get(port);
      if (portId === undefined) return;
      const registered = portListeners.get(portId);
      if (registered !== undefined) {
        registered.port.removeEventListener("message", registered.onMessage);
        portListeners.delete(portId);
      }
      portToId.delete(port);
      try {
        port.close?.();
      } catch {
        // Ignore already-closed ports.
      }
    };

    const hasConnectionsForPort = (port: SharedSocketPortLike): boolean => {
      for (const conn of connectionIndex.values()) {
        if (conn.port === port) return true;
      }
      return false;
    };

    const postSafe = (port: SharedSocketPortLike, message: SharedSocketHubMessage): boolean => {
      try {
        port.postMessage(message);
        return true;
      } catch {
        return false;
      }
    };

    const electLeader = (channel: UpstreamChannel): void => {
      if (
        channel.leaderConnectionId !== null &&
        channel.connections.has(channel.leaderConnectionId)
      ) {
        return;
      }
      const next = channel.connections.keys().next().value ?? null;
      channel.leaderConnectionId = next;
      if (next !== null) {
        for (const conn of channel.connections.values()) {
          postSafe(conn.port, {
            type: "leader-changed",
            connectionId: conn.connectionId,
            channelKey: channel.channelKey,
            leaderConnectionId: next,
          });
        }
      }
    };

    const interruptConnectionRequests = (channel: UpstreamChannel, connectionId: string): void => {
      for (const [upstreamId, route] of Array.from(channel.requestRoutes.entries())) {
        if (route.connectionId !== connectionId) continue;
        channel.requestRoutes.delete(upstreamId);
        channel.localToUpstream.delete(localRequestKey(connectionId, route.localId));
        if (!channel.closed && channel.opened) {
          try {
            channel.socket.send(JSON.stringify({ _tag: "Interrupt", requestId: upstreamId }));
          } catch {
            // Ignore send failures while tearing down a detached tab's in-flight requests.
          }
        }
      }
    };

    const removeConnection = (
      channel: UpstreamChannel,
      connectionId: string,
      notifyReason?: string,
    ): void => {
      const removed = channel.connections.get(connectionId);
      if (removed === undefined) return;
      channel.connections.delete(connectionId);
      connectionIndex.delete(connectionId);
      interruptConnectionRequests(channel, connectionId);
      if (notifyReason !== undefined) {
        postSafe(removed.port, {
          type: "close",
          connectionId,
          channelKey: channel.channelKey,
          code: 4000,
          reason: notifyReason,
        });
      }
      if (channel.connections.size === 0) {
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

    const broadcastToChannel = (
      channel: UpstreamChannel,
      makeMessage: (conn: AttachedConnection) => SharedSocketHubMessage,
    ): void => {
      for (const conn of Array.from(channel.connections.values())) {
        if (!postSafe(conn.port, makeMessage(conn))) {
          removeConnection(channel, conn.connectionId);
        }
      }
    };

    const routeInboundFrame = (channel: UpstreamChannel, rawData: unknown): void => {
      let data = rawData;
      if (typeof data === "string") {
        if (data.startsWith(PART_PREFIX)) {
          channel.pendingFramePart += data.slice(PART_PREFIX.length);
          // Preserve liveness heartbeat while a large frame is arriving across parts.
          broadcastToChannel(channel, (conn) => ({
            type: "message",
            connectionId: conn.connectionId,
            channelKey: channel.channelKey,
            data: PART_RECEIVED_FRAME,
          }));
          return;
        }
        if (channel.pendingFramePart !== "") {
          data = channel.pendingFramePart + data;
          channel.pendingFramePart = "";
        }
      }

      const parsed = tryParseJsonObject(data);
      if (parsed !== null && Object.hasOwn(parsed, "requestId") && isRpcId(parsed.requestId)) {
        const upstreamId =
          typeof parsed.requestId === "number" ? parsed.requestId : Number(parsed.requestId);
        const route = Number.isInteger(upstreamId)
          ? channel.requestRoutes.get(upstreamId)
          : undefined;
        if (route === undefined) {
          // Strictly drop unmapped directed frames (e.g. late Chunk/Exit after Interrupt).
          return;
        }
        if (parsed._tag === "Exit") {
          channel.requestRoutes.delete(upstreamId);
          channel.localToUpstream.delete(localRequestKey(route.connectionId, route.localId));
        }
        const target = channel.connections.get(route.connectionId);
        if (target !== undefined) {
          const rewritten = JSON.stringify({ ...parsed, requestId: route.localId });
          if (
            !postSafe(target.port, {
              type: "message",
              connectionId: target.connectionId,
              channelKey: channel.channelKey,
              data: rewritten,
            })
          ) {
            removeConnection(channel, target.connectionId);
          }
        }
        return;
      }

      // Connection-level Defect clears routing table before broadcasting.
      if (parsed !== null && parsed._tag === "Defect") {
        channel.requestRoutes.clear();
        channel.localToUpstream.clear();
      }

      // Only connection-level frames without a requestId (e.g. Pong, server.draining) broadcast.
      broadcastToChannel(channel, (conn) => ({
        type: "message",
        connectionId: conn.connectionId,
        channelKey: channel.channelKey,
        data,
      }));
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
        connections: new Map(),
        requestRoutes: new Map(),
        localToUpstream: new Map(),
        nextUpstreamRequestId: 0,
        pendingFramePart: "",
        leaderConnectionId: null,
        opened: socket.readyState === 1,
        closed: false,
      };
      channels.set(channelKey, channel);

      socket.addEventListener("open", () => {
        if (channel.closed) return;
        channel.opened = true;
        electLeader(channel);
        const leaderConnectionId = channel.leaderConnectionId ?? "";
        broadcastToChannel(channel, (conn) => ({
          type: "open",
          connectionId: conn.connectionId,
          channelKey,
          leaderConnectionId,
        }));
      });
      socket.addEventListener("message", (event) => {
        if (channel.closed) return;
        routeInboundFrame(channel, (event as { readonly data?: unknown }).data);
      });
      socket.addEventListener("error", () => {
        if (channel.closed) return;
        broadcastToChannel(channel, (conn) => ({
          type: "error",
          connectionId: conn.connectionId,
          channelKey,
          code: "upstream_error",
        }));
      });
      socket.addEventListener("close", (event) => {
        channel.closed = true;
        if (channels.get(channelKey) === channel) {
          channels.delete(channelKey);
        }
        const closeEvent = event as { readonly code?: number; readonly reason?: string };
        const code = typeof closeEvent.code === "number" ? closeEvent.code : 1006;
        const reason = typeof closeEvent.reason === "string" ? closeEvent.reason : "";
        for (const conn of Array.from(channel.connections.values())) {
          connectionIndex.delete(conn.connectionId);
          postSafe(conn.port, {
            type: "close",
            connectionId: conn.connectionId,
            channelKey,
            code,
            reason,
          });
        }
        channel.connections.clear();
        channel.requestRoutes.clear();
        channel.localToUpstream.clear();
      });

      return channel;
    };

    const rewriteOutboundFrame = (
      channel: UpstreamChannel,
      connectionId: string,
      data: string | Blob | BufferSource,
    ): string | Blob | BufferSource | null => {
      const parsed = tryParseJsonObject(data);
      if (parsed === null) return data;
      if (parsed._tag === "Request" && isRpcId(parsed.id)) {
        const upstreamId = ++channel.nextUpstreamRequestId;
        channel.requestRoutes.set(upstreamId, { connectionId, localId: parsed.id });
        channel.localToUpstream.set(localRequestKey(connectionId, parsed.id), upstreamId);
        return JSON.stringify({ ...parsed, id: upstreamId });
      }
      if (Object.hasOwn(parsed, "requestId") && isRpcId(parsed.requestId)) {
        const key = localRequestKey(connectionId, parsed.requestId);
        const upstreamId = channel.localToUpstream.get(key);
        // Strictly drop late outbound request-scoped control frames (Ack/Interrupt) once
        // the route has been removed so raw local requestIds never collide with other tabs.
        if (upstreamId === undefined) return null;
        if (parsed._tag === "Interrupt") {
          channel.localToUpstream.delete(key);
          channel.requestRoutes.delete(upstreamId);
        }
        return JSON.stringify({ ...parsed, requestId: upstreamId });
      }
      return data;
    };

    const handleClientMessage = (port: SharedSocketPortLike, raw: unknown, nowMs: number): void => {
      if (raw === null || typeof raw !== "object") return;
      const msg = raw as Partial<SharedSocketClientMessage>;

      switch (msg.type) {
        case "attach": {
          if (typeof msg.clientToken !== "string" || typeof msg.url !== "string") {
            return;
          }
          const connectionId = `conn-${++nextConnectionSeq}`;
          // Enforce shareable URL rules and derive pool isolation key in the worker.
          if (!isShareableSocketUrl(msg.url)) {
            postSafe(port, {
              type: "error",
              connectionId,
              channelKey: msg.url,
              code: "non_shareable_url",
            });
            postSafe(port, {
              type: "close",
              connectionId,
              channelKey: msg.url,
              code: 4003,
              reason: "non_shareable_url",
            });
            return;
          }
          const resolvedChannelKey = canonicalChannelKey(msg.url);
          const channel = ensureChannel(resolvedChannelKey, msg.url);
          const conn: AttachedConnection = {
            connectionId,
            channelKey: resolvedChannelKey,
            port,
            lastPongMs: nowMs,
          };
          channel.connections.set(connectionId, conn);
          connectionIndex.set(connectionId, conn);
          electLeader(channel);
          postSafe(port, {
            type: "attached",
            clientToken: msg.clientToken,
            connectionId,
            channelKey: resolvedChannelKey,
            leaderConnectionId: channel.leaderConnectionId ?? connectionId,
            opened: channel.opened,
          });
          break;
        }
        case "detach": {
          if (typeof msg.connectionId !== "string") return;
          const conn = connectionIndex.get(msg.connectionId);
          // Verify ownership against the real MessagePort that delivered this message.
          if (conn === undefined || conn.port !== port) return;
          const channel = channels.get(conn.channelKey);
          if (channel !== undefined) {
            removeConnection(channel, conn.connectionId);
          }
          if (msg.closingPort === true && !hasConnectionsForPort(port)) {
            releasePhysicalPort(port);
          }
          break;
        }
        case "pong": {
          if (typeof msg.connectionId !== "string") return;
          const conn = connectionIndex.get(msg.connectionId);
          if (conn !== undefined && conn.port === port) {
            conn.lastPongMs = nowMs;
          }
          break;
        }
        case "send": {
          if (typeof msg.connectionId !== "string" || msg.data === undefined) return;
          const conn = connectionIndex.get(msg.connectionId);
          if (conn === undefined || conn.port !== port) return;
          const channel = channels.get(conn.channelKey);
          if (channel === undefined || channel.closed) return;
          conn.lastPongMs = nowMs;
          const outbound = rewriteOutboundFrame(channel, conn.connectionId, msg.data);
          if (outbound === null) return;
          try {
            channel.socket.send(outbound);
          } catch {
            // Upstream close/error listeners handle transport failure.
          }
          break;
        }
      }
    };

    // Worker-driven ping + sweep detects dead tabs and reclaims stale physical ports.
    const sweepStalePorts = Effect.gen(function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      let evicted = 0;
      for (const channel of Array.from(channels.values())) {
        for (const conn of Array.from(channel.connections.values())) {
          if (nowMs - conn.lastPongMs > takeoverTimeoutMs) {
            removeConnection(channel, conn.connectionId, "heartbeat_timeout");
            if (!hasConnectionsForPort(conn.port)) {
              releasePhysicalPort(conn.port);
            }
            evicted += 1;
          } else {
            if (!postSafe(conn.port, { type: "ping", connectionId: conn.connectionId })) {
              removeConnection(channel, conn.connectionId);
              if (!hasConnectionsForPort(conn.port)) {
                releasePhysicalPort(conn.port);
              }
              evicted += 1;
            }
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
        portToId.set(port, portId);
        port.addEventListener("message", onMessage);
        port.start?.();
      });

    const detachPort = (portId: string) =>
      Effect.sync(() => {
        const registered = portListeners.get(portId);
        if (registered === undefined) return;
        for (const channel of Array.from(channels.values())) {
          for (const conn of Array.from(channel.connections.values())) {
            if (conn.port === registered.port) {
              removeConnection(channel, conn.connectionId);
            }
          }
        }
        releasePhysicalPort(registered.port);
      });

    yield* sweepStalePorts.pipe(
      Effect.delay(Duration.millis(heartbeatIntervalMs)),
      Effect.forever,
      Effect.forkScoped,
    );

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        for (const [, registered] of Array.from(portListeners.entries())) {
          releasePhysicalPort(registered.port);
        }
        for (const channel of Array.from(channels.values())) {
          channel.closed = true;
          channel.connections.clear();
          channel.requestRoutes.clear();
          channel.localToUpstream.clear();
          try {
            channel.socket.close(1000, "hub shutdown");
          } catch {
            // Ignore already-closed sockets during teardown.
          }
        }
        channels.clear();
        connectionIndex.clear();
      }),
    );

    return {
      attachPort,
      detachPort,
      sweepStalePorts,
      activeUpstreamCount: Effect.sync(() => channels.size),
      leaderForChannel: (channelKey: string) =>
        Effect.sync(() => channels.get(channelKey)?.leaderConnectionId ?? null),
    };
  },
);

export interface SharedWorkerSocketClientOptions {
  readonly fallbackConstructor: Socket.WebSocketConstructor["Service"];
  readonly connectPort?: () => SharedSocketPortLike | null;
  readonly channelKeyForUrl?: (url: string) => string;
  readonly attachAckTimeoutMs?: number;
  readonly lifecycleTarget?: {
    readonly addEventListener: (type: string, listener: () => void) => void;
    readonly removeEventListener: (type: string, listener: () => void) => void;
  };
}

/**
 * Tab-side WebSocketConstructor adapter that multiplexes shareable connections
 * through a SharedWorker MessagePort, transparently falling back to direct
 * WebSockets when SharedWorker is unavailable, when a connection carries
 * one-time auth tickets/protocols, or when the worker fails to acknowledge attach.
 */
export function makeSharedWorkerWebSocketConstructor(options: SharedWorkerSocketClientOptions): {
  readonly mode: SharedSocketTransportMode;
  readonly webSocketConstructor: Socket.WebSocketConstructor["Service"];
} {
  const connectNewPort = (): SharedSocketPortLike | null => {
    if (!options.connectPort) return null;
    try {
      return options.connectPort();
    } catch {
      return null;
    }
  };

  let activePort = connectNewPort();

  if (activePort === null) {
    return {
      mode: "direct",
      webSocketConstructor: options.fallbackConstructor,
    };
  }

  const liveSocketsByPort = new Map<SharedSocketPortLike, Set<string>>();

  const registerLogicalSocket = (target: SharedSocketPortLike, token: string) => {
    let set = liveSocketsByPort.get(target);
    if (set === undefined) {
      set = new Set();
      liveSocketsByPort.set(target, set);
    }
    set.add(token);
  };

  const unregisterLogicalSocket = (target: SharedSocketPortLike, token: string) => {
    const set = liveSocketsByPort.get(target);
    if (set === undefined) return;
    set.delete(token);
    if (set.size === 0) {
      liveSocketsByPort.delete(target);
    }
  };

  const invalidatePort = (target: SharedSocketPortLike, force = false) => {
    if (!force && (liveSocketsByPort.get(target)?.size ?? 0) > 0) {
      return;
    }
    if (activePort === target) {
      activePort = null;
    }
    liveSocketsByPort.delete(target);
    try {
      target.close?.();
    } catch {
      // Ignore already-closed ports.
    }
  };

  const acquirePort = (): SharedSocketPortLike | null => {
    if (activePort !== null) return activePort;
    activePort = connectNewPort();
    return activePort;
  };

  let nextClientTokenSeq = 0;
  const attachAckTimeoutMs = options.attachAckTimeoutMs ?? ATTACH_ACK_TIMEOUT_MS;
  const lifecycleTarget =
    options.lifecycleTarget ??
    (typeof globalThis.addEventListener === "function" &&
    typeof globalThis.removeEventListener === "function"
      ? (globalThis as unknown as {
          readonly addEventListener: (type: string, listener: () => void) => void;
          readonly removeEventListener: (type: string, listener: () => void) => void;
        })
      : null);

  const webSocketConstructor: Socket.WebSocketConstructor["Service"] = (url, protocols) => {
    if (!isShareableSocketUrl(url, protocols)) {
      return options.fallbackConstructor(url, protocols);
    }

    const port = acquirePort();
    if (port === null) {
      return options.fallbackConstructor(url, protocols);
    }

    const channelKey = options.channelKeyForUrl
      ? options.channelKeyForUrl(url)
      : canonicalChannelKey(url);
    const clientToken = `tok-${++nextClientTokenSeq}`;
    registerLogicalSocket(port, clientToken);
    const listeners = new Map<string, Set<(event: unknown) => void>>();
    let connectionId: string | null = null;
    let readyState = 0; // CONNECTING
    let closed = false;
    let fallbackSocket: ReturnType<Socket.WebSocketConstructor["Service"]> | null = null;

    const emit = (type: string, event: unknown) => {
      const set = listeners.get(type);
      if (!set) return;
      for (const listener of Array.from(set)) {
        listener(event);
      }
    };

    const onPageHide = () => {
      if (closed) return;
      closed = true;
      readyState = 3;
      cleanup();
      if (connectionId !== null) {
        try {
          port.postMessage({
            type: "detach",
            connectionId,
            closingPort: true,
          } satisfies SharedSocketClientMessage);
        } catch {
          // Ignore teardown errors on page unload.
        }
      }
      invalidatePort(port, true);
      emit("close", {
        type: "close",
        code: 1001,
        reason: "pagehide",
        wasClean: true,
      });
    };

    const cleanup = () => {
      ackTimeoutFiber.interruptUnsafe();
      unregisterLogicalSocket(port, clientToken);
      port.removeEventListener("message", onPortMessage);
      if (lifecycleTarget !== null) {
        lifecycleTarget.removeEventListener("pagehide", onPageHide);
        lifecycleTarget.removeEventListener("beforeunload", onPageHide);
      }
    };

    const switchToDirectFallback = () => {
      if (closed || connectionId !== null || fallbackSocket !== null) return;
      cleanup();
      invalidatePort(port, true);
      const direct = options.fallbackConstructor(url, protocols);
      fallbackSocket = direct;
      direct.addEventListener("open", (event) => {
        readyState = 1;
        emit("open", event);
      });
      direct.addEventListener("message", (event) => emit("message", event));
      direct.addEventListener("error", (event) => emit("error", event));
      direct.addEventListener("close", (event) => {
        closed = true;
        readyState = 3;
        emit("close", event);
      });
    };

    const ackTimeoutFiber = Effect.sync(switchToDirectFallback).pipe(
      Effect.delay(Duration.millis(attachAckTimeoutMs)),
      Effect.runFork,
    );

    const onPortMessage = (event: { readonly data: unknown }) => {
      const msg = event.data as Partial<SharedSocketHubMessage> | null;
      if (!msg) return;
      if (
        msg.type === "attached" &&
        msg.clientToken === clientToken &&
        typeof msg.connectionId === "string"
      ) {
        connectionId = msg.connectionId;
        ackTimeoutFiber.interruptUnsafe();
        if (msg.opened === true && readyState === 0) {
          readyState = 1;
          emit("open", { type: "open" });
        }
        return;
      }
      if (connectionId === null || msg.connectionId !== connectionId) return;
      switch (msg.type) {
        case "ping": {
          if (!closed) {
            try {
              port.postMessage({
                type: "pong",
                connectionId,
              } satisfies SharedSocketClientMessage);
            } catch {
              // Ignore pong failure on closing port.
            }
          }
          break;
        }
        case "open": {
          if (readyState === 0) {
            readyState = 1;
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
            readyState = 3;
            cleanup();
            if (msg.reason === "heartbeat_timeout") {
              invalidatePort(port);
            }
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
    if (lifecycleTarget !== null) {
      lifecycleTarget.addEventListener("pagehide", onPageHide);
      lifecycleTarget.addEventListener("beforeunload", onPageHide);
    }
    try {
      port.postMessage({
        type: "attach",
        clientToken,
        channelKey,
        url,
      } satisfies SharedSocketClientMessage);
    } catch {
      closed = true;
      cleanup();
      invalidatePort(port, true);
      return options.fallbackConstructor(url, protocols);
    }

    const proxy = {
      get readyState() {
        return fallbackSocket ? fallbackSocket.readyState : readyState;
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
      send(data: string | Blob | BufferSource) {
        if (fallbackSocket) {
          fallbackSocket.send(data as Parameters<typeof fallbackSocket.send>[0]);
          return;
        }
        if (readyState !== 1 || connectionId === null) return;
        port.postMessage({
          type: "send",
          connectionId,
          data,
        } satisfies SharedSocketClientMessage);
      },
      close(code = 1000, reason = "") {
        if (fallbackSocket) {
          fallbackSocket.close(code, reason);
          return;
        }
        if (closed) return;
        closed = true;
        readyState = 3;
        cleanup();
        if (connectionId !== null) {
          try {
            port.postMessage({
              type: "detach",
              connectionId,
            } satisfies SharedSocketClientMessage);
          } catch {
            // Ignore port teardown errors.
          }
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
