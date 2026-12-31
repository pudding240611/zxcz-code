import { MarkedText, markedTextEnglish, translatableMessage } from "../errors/translatable.ts";
import { msg } from "gt-i18n";
import {
  EnvironmentHttpApi,
  EnvironmentHttpCommonError,
  type EnvironmentAuthInvalidError,
  type EnvironmentConnectApprovalPendingError,
  type EnvironmentInternalError,
  type EnvironmentOperationForbiddenError,
  type EnvironmentRequestInvalidError,
  type EnvironmentResourceNotFoundError,
  type EnvironmentScopeRequiredError,
} from "@t3tools/contracts";
import * as HttpObservability from "@t3tools/shared/httpObservability";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientError, HttpClientRequest } from "effect/http";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import {
  isCloudflareAccessBlockedResponse,
  sameOriginGatewayHeaders,
} from "../connection/cloudflareAccess.ts";

const isEnvironmentHttpCommonError = Schema.is(EnvironmentHttpCommonError);

export class RemoteEnvironmentAuthFetchError extends Schema.TaggedError<RemoteEnvironmentAuthFetchError>()(
  "RemoteEnvironmentAuthFetchError",
  {
    message: Schema.String,
    i18nMessage: Schema.optionalKey(MarkedText),
    cause: Schema.Defect(),
  },
) {}

class RemoteEnvironmentAuthInvalidJsonError extends Schema.TaggedError<RemoteEnvironmentAuthInvalidJsonError>()(
  "RemoteEnvironmentAuthInvalidJsonError",
  {
    message: Schema.String,
    i18nMessage: Schema.optionalKey(MarkedText),
    cause: Schema.Defect(),
    status: Schema.optionalKey(Schema.Number),
    contentType: Schema.optionalKey(Schema.NullOr(Schema.String)),
    isHtmlResponse: Schema.optionalKey(Schema.Boolean),
  },
) {}

export class RemoteEnvironmentAuthUndeclaredStatusError extends Schema.TaggedError<RemoteEnvironmentAuthUndeclaredStatusError>()(
  "RemoteEnvironmentAuthUndeclaredStatusError",
  {
    status: Schema.Number,
    requestUrl: Schema.String,
    isLegacyWebUiNotBuiltFallback: Schema.optionalKey(Schema.Boolean),
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [
      msg("Remote environment endpoint {url} returned undeclared status {status}.", {
        url: this.requestUrl,
        status: String(this.status),
      }),
    ];
  }
}

export class RemoteEnvironmentCloudflareAccessBlockedError extends Schema.TaggedError<RemoteEnvironmentCloudflareAccessBlockedError>()(
  "RemoteEnvironmentCloudflareAccessBlockedError",
  {
    requestUrl: Schema.String,
    status: Schema.Number,
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [
      msg(
        "This address is protected by Cloudflare Access. Enter a CF-Access Service Token in Advanced options.",
      ),
    ];
  }
}

export class RemoteEnvironmentAuthTimeoutError extends Schema.TaggedError<RemoteEnvironmentAuthTimeoutError>()(
  "RemoteEnvironmentAuthTimeoutError",
  {
    requestUrl: Schema.String,
    timeoutMs: Schema.Number,
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [
      msg("Remote environment endpoint {url} timed out after {timeoutMs}ms.", {
        url: this.requestUrl,
        timeoutMs: String(this.timeoutMs),
      }),
    ];
  }
}

const isRemoteEnvironmentAuthTimeoutError = Schema.is(RemoteEnvironmentAuthTimeoutError);

export type RemoteEnvironmentRequestError =
  | EnvironmentRequestInvalidError
  | EnvironmentAuthInvalidError
  | EnvironmentScopeRequiredError
  | EnvironmentOperationForbiddenError
  | EnvironmentResourceNotFoundError
  | EnvironmentInternalError
  | EnvironmentConnectApprovalPendingError
  | RemoteEnvironmentAuthFetchError
  | RemoteEnvironmentAuthInvalidJsonError
  | RemoteEnvironmentAuthUndeclaredStatusError
  | RemoteEnvironmentCloudflareAccessBlockedError
  | RemoteEnvironmentAuthTimeoutError;

export const layerRemoteHttpClient = (
  fetchFn: typeof globalThis.fetch,
): Layer.Layer<HttpClient.HttpClient> =>
  Layer.merge(
    FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetchFn))),
    HttpObservability.layer,
  );

const remoteApiBaseUrl = (httpBaseUrl: string): string => {
  const url = new URL(httpBaseUrl);
  url.pathname = "/";
  url.search = "";
  url.hash = "";
  return url.toString();
};

export const makeEnvironmentHttpApiClient = (httpBaseUrl: string) =>
  HttpApiClient.make(EnvironmentHttpApi, {
    baseUrl: remoteApiBaseUrl(httpBaseUrl),
  });

const withSameOriginGatewayHeaders = (
  httpClient: HttpClient.HttpClient,
  httpBaseUrl: string,
  gatewayHeaders?: Readonly<Record<string, string>>,
): HttpClient.HttpClient => {
  if (gatewayHeaders === undefined || Object.keys(gatewayHeaders).length === 0) {
    return httpClient;
  }
  return HttpClient.makeWith(
    (requestEffect: Effect.Effect<HttpClientRequest.HttpClientRequest>) =>
      Effect.flatMap(requestEffect, (request) => {
        const resolvedUrl =
          request.url.startsWith("http://") || request.url.startsWith("https://")
            ? request.url
            : new URL(request.url, remoteApiBaseUrl(httpBaseUrl)).toString();
        const scoped = sameOriginGatewayHeaders(resolvedUrl, httpBaseUrl, gatewayHeaders);
        if (scoped === undefined) {
          return httpClient.execute(request);
        }
        // Refuse redirects whenever gateway credentials are attached so Fetch can never forward
        // CF-Access-Client-Secret across a 302 to another origin or an HTTP downgrade.
        return Effect.flatMap(Effect.serviceOption(FetchHttpClient.RequestInit), (existingInit) =>
          httpClient.execute(HttpClientRequest.setHeaders(request, scoped)).pipe(
            Effect.provideService(FetchHttpClient.RequestInit, {
              ...Option.getOrUndefined(existingInit),
              redirect: "manual",
            }),
          ),
        );
      }),
    (request) => Effect.succeed(request),
  );
};

const withEnvironmentJsonResponseGuard = (
  httpClient: HttpClient.HttpClient,
): HttpClient.HttpClient =>
  HttpClient.makeWith(
    (requestEffect: Effect.Effect<HttpClientRequest.HttpClientRequest>) =>
      Effect.flatMap(requestEffect, (request) =>
        Effect.flatMap(httpClient.execute(request), (response) => {
          const contentType = response.headers["content-type"]?.toLowerCase() ?? "";
          // Intercept HTML/redirect responses (e.g. Cloudflare Access 200/302/401/403 login pages)
          // BEFORE HttpApiClient buffers and decodes the full response body.
          if (
            (response.status >= 300 && response.status < 400) ||
            contentType.includes("text/html")
          ) {
            return Effect.fail(
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.StatusCodeError({
                  request: response.request,
                  response,
                }),
              }),
            );
          }
          return Effect.succeed(response);
        }),
      ),
    (request) => Effect.succeed(request),
  );

export const makeEnvironmentHttpApiGroupClient = <
  Group extends keyof typeof EnvironmentHttpApi.groups,
>(
  httpBaseUrl: string,
  group: Group,
  gatewayHeaders?: Readonly<Record<string, string>>,
) =>
  Effect.flatMap(HttpClient.HttpClient, (httpClient) =>
    HttpApiClient.group(EnvironmentHttpApi, {
      httpClient: withEnvironmentJsonResponseGuard(
        withSameOriginGatewayHeaders(httpClient, httpBaseUrl, gatewayHeaders),
      ),
      group,
      baseUrl: remoteApiBaseUrl(httpBaseUrl),
    }),
  );

export const makeEnvironmentHttpApiUrlBuilder = (httpBaseUrl: string) =>
  HttpApiClient.urlBuilder(EnvironmentHttpApi, {
    baseUrl: remoteApiBaseUrl(httpBaseUrl),
  });

const failRemoteRequest = (
  requestUrl: string,
  cause: unknown,
): Effect.Effect<never, RemoteEnvironmentRequestError> => {
  if (isRemoteEnvironmentAuthTimeoutError(cause)) {
    return Effect.fail(cause);
  }
  if (isEnvironmentHttpCommonError(cause)) {
    return Effect.fail(cause);
  }
  if (Schema.isSchemaError(cause)) {
    return Effect.fail(
      new RemoteEnvironmentAuthInvalidJsonError({
        ...translatableMessage(
          msg("Remote environment endpoint returned an invalid response from {url}.", {
            url: requestUrl,
          }),
        ),
        cause,
      }),
    );
  }
  if (HttpClientError.isHttpClientError(cause) && cause.response !== undefined) {
    const response = cause.response;
    const headers = response.headers;
    const contentType = headers["content-type"] ?? null;
    const location = headers["location"] ?? null;
    const sourceUrl =
      "source" in response &&
      typeof (response as { readonly source?: { readonly url?: unknown } }).source?.url === "string"
        ? (response as { readonly source: { readonly url: string } }).source.url
        : null;
    const responseUrl =
      sourceUrl ??
      ("remoteAddress" in response && typeof response.remoteAddress === "string"
        ? response.remoteAddress
        : response.request.url);
    // Check headers/URL before reading the body so 302 redirects and stalled non-CF error bodies
    // never hang past the probe deadline.
    if (
      isCloudflareAccessBlockedResponse({
        status: response.status,
        url: responseUrl,
        contentType,
        location,
      })
    ) {
      return Effect.fail(
        new RemoteEnvironmentCloudflareAccessBlockedError({
          requestUrl,
          status: response.status,
        }),
      );
    }
    const shouldInspectBody =
      response.status === 200 ||
      response.status === 302 ||
      response.status === 401 ||
      response.status === 403 ||
      response.status === 503 ||
      (contentType?.toLowerCase().includes("text/html") ?? false);
    const bodyEffect = shouldInspectBody
      ? Effect.suspend(() => {
          let bytesRead = 0;
          const chunks: Uint8Array[] = [];
          return Stream.runForEachWhile(response.stream, (chunk) =>
            Effect.sync(() => {
              const remaining = 2048 - bytesRead;
              if (remaining <= 0) return false;
              const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
              chunks.push(slice);
              bytesRead += slice.byteLength;
              return bytesRead < 2048;
            }),
          ).pipe(
            Effect.map(() => {
              const combined = new Uint8Array(bytesRead);
              let offset = 0;
              for (const chunk of chunks) {
                combined.set(chunk, offset);
                offset += chunk.byteLength;
              }
              return new TextDecoder().decode(combined);
            }),
            Effect.timeoutOption(Duration.millis(1_500)),
            Effect.map((value) => Option.getOrElse(value, () => "")),
            Effect.orElseSucceed(() => ""),
          );
        })
      : Effect.succeed("");
    return bodyEffect.pipe(
      Effect.flatMap((bodyText): Effect.Effect<never, RemoteEnvironmentRequestError> => {
        if (
          bodyText.length > 0 &&
          isCloudflareAccessBlockedResponse({
            status: response.status,
            url: responseUrl,
            contentType,
            location,
            bodySnippet: bodyText.slice(0, 2048),
          })
        ) {
          return Effect.fail(
            new RemoteEnvironmentCloudflareAccessBlockedError({
              requestUrl,
              status: response.status,
            }),
          );
        }
        const mediaType = contentType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
        const trimmedBody = bodyText.trim();
        if (response.status < 200 || response.status >= 300) {
          const isLegacyWebUiNotBuiltFallback =
            response.status === 503 &&
            mediaType === "text/plain" &&
            (trimmedBody === "No static directory configured and no dev URL set." ||
              trimmedBody === "Web UI is not built");
          return Effect.fail(
            new RemoteEnvironmentAuthUndeclaredStatusError({
              requestUrl,
              status: response.status,
              ...(isLegacyWebUiNotBuiltFallback ? { isLegacyWebUiNotBuiltFallback: true } : {}),
            }),
          );
        }
        return Effect.fail(
          new RemoteEnvironmentAuthInvalidJsonError({
            ...translatableMessage(
              msg("Remote environment endpoint returned an invalid response from {url}.", {
                url: requestUrl,
              }),
            ),
            cause,
            status: response.status,
            ...(contentType !== null ? { contentType } : {}),
            ...(response.status === 200 && mediaType === "text/html" && trimmedBody.startsWith("<")
              ? { isHtmlResponse: true }
              : {}),
          }),
        );
      }),
    );
  }
  return Effect.fail(
    new RemoteEnvironmentAuthFetchError({
      ...translatableMessage(
        msg("Failed to fetch remote environment endpoint {url} ({cause}).", {
          url: requestUrl,
          cause: String(cause),
        }),
      ),
      cause,
    }),
  );
};

export const executeEnvironmentHttpRequest = <A, E, R>(
  requestUrl: string,
  timeoutMs: number,
  request: Effect.Effect<A, E, R>,
): Effect.Effect<A, RemoteEnvironmentRequestError, R> =>
  request.pipe(
    Effect.catch((cause) => failRemoteRequest(requestUrl, cause)),
    Effect.timeoutOption(Duration.millis(timeoutMs)),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.fail(new RemoteEnvironmentAuthTimeoutError({ requestUrl, timeoutMs })),
        onSome: Effect.succeed,
      }),
    ),
  );
