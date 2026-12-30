import * as Effect from "effect/Effect";
import { HttpClient, HttpClientRequest } from "effect/http";

import { environmentEndpointUrl } from "./endpoint.ts";
import {
  executeEnvironmentHttpRequest,
  makeEnvironmentHttpApiGroupClient,
  type RemoteEnvironmentRequestError,
} from "../rpc/http.ts";

const DEFAULT_REMOTE_REQUEST_TIMEOUT_MS = 10_000;
export const ZXCZ_ENVIRONMENT_DESCRIPTOR_PATH = "/.well-known/zxcz/environment";
export const LEGACY_T3_ENVIRONMENT_DESCRIPTOR_PATH = "/.well-known/t3/environment";

function shouldFallbackToLegacyDescriptor(error: RemoteEnvironmentRequestError): boolean {
  return (
    error._tag === "EnvironmentResourceNotFoundError" ||
    (error._tag === "RemoteEnvironmentAuthUndeclaredStatusError" &&
      (error.status === 404 ||
        (error.status === 503 && error.isLegacyWebUiNotBuiltFallback === true))) ||
    (error._tag === "RemoteEnvironmentAuthInvalidJsonError" && error.isHtmlResponse === true)
  );
}

const rewriteToZxczDescriptorPath = (httpClient: HttpClient.HttpClient): HttpClient.HttpClient =>
  HttpClient.mapRequest(httpClient, (request) =>
    HttpClientRequest.setUrl(
      request,
      request.url.replace(LEGACY_T3_ENVIRONMENT_DESCRIPTOR_PATH, ZXCZ_ENVIRONMENT_DESCRIPTOR_PATH),
    ),
  );

export const fetchRemoteEnvironmentDescriptor = Effect.fn(
  "clientRuntime.environment.fetchRemoteEnvironmentDescriptor",
)(function* (input: {
  readonly httpBaseUrl: string;
  readonly timeoutMs?: number;
  readonly gatewayHeaders?: Readonly<Record<string, string>>;
}) {
  const timeoutMs = input.timeoutMs ?? DEFAULT_REMOTE_REQUEST_TIMEOUT_MS;
  const httpClient = yield* HttpClient.HttpClient;
  const zxczClient = yield* makeEnvironmentHttpApiGroupClient(
    input.httpBaseUrl,
    "metadata",
    input.gatewayHeaders,
  ).pipe(Effect.provideService(HttpClient.HttpClient, rewriteToZxczDescriptorPath(httpClient)));

  return yield* executeEnvironmentHttpRequest(
    environmentEndpointUrl(input.httpBaseUrl, ZXCZ_ENVIRONMENT_DESCRIPTOR_PATH),
    timeoutMs,
    zxczClient.descriptor(),
  ).pipe(
    Effect.catchIf(shouldFallbackToLegacyDescriptor, () =>
      makeEnvironmentHttpApiGroupClient(input.httpBaseUrl, "metadata", input.gatewayHeaders).pipe(
        Effect.flatMap((legacyClient) =>
          executeEnvironmentHttpRequest(
            environmentEndpointUrl(input.httpBaseUrl, LEGACY_T3_ENVIRONMENT_DESCRIPTOR_PATH),
            timeoutMs,
            legacyClient.descriptor(),
          ),
        ),
      ),
    ),
  );
});
