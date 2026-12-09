import type * as Socket from "effect/socket/Socket";

type ReactNativeWebSocketCtor = new (
  url: string,
  protocols?: string | ReadonlyArray<string> | null,
  options?: { readonly headers?: Readonly<Record<string, string>> },
) => Socket.WebSocketLike;

export function normalizeWebSocketOptions(
  options: Socket.WebSocketConstructorOptions | undefined,
): {
  readonly protocols: ReadonlyArray<string>;
  readonly headers: Readonly<Record<string, string>> | undefined;
} {
  if (options === undefined) return { protocols: [], headers: undefined };
  if (typeof options === "string") return { protocols: [options], headers: undefined };
  if (Array.isArray(options)) return { protocols: options, headers: undefined };
  const protocols =
    options.protocols === undefined
      ? []
      : typeof options.protocols === "string"
        ? [options.protocols]
        : options.protocols;
  const headers =
    options.headers !== undefined && Object.keys(options.headers).length > 0
      ? options.headers
      : undefined;
  return { protocols, headers };
}

export function createReactNativeWebSocket(
  url: string,
  options?: Socket.WebSocketConstructorOptions,
): Socket.WebSocketLike {
  const { protocols, headers } = normalizeWebSocketOptions(options);
  const Ctor = globalThis.WebSocket as unknown as ReactNativeWebSocketCtor;
  if (headers !== undefined) {
    return new Ctor(url, protocols.length > 0 ? [...protocols] : null, { headers });
  }
  return protocols.length > 0 ? new Ctor(url, [...protocols]) : new Ctor(url);
}
