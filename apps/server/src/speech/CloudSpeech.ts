import * as NodeDns from "node:dns";
import * as NodeNet from "node:net";
import {
  CloudSpeechApiKey,
  CloudSpeechError,
  CloudSpeechModel,
  CloudSpeechModelId,
  type CustomCloudSpeechConfig,
  SettingsSecretValue,
  isSecretReference,
  type SecretReference,
  type ServerSettingsError,
  type CloudSpeechKeys,
  type CloudSpeechProvider,
  EnvironmentSpeechTranscriptionResult,
  type SpeechTranscriptionOptions,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { cloudSpeechLanguages, effectiveSpeechLanguage } from "@t3tools/shared/speech";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import {
  hasConfiguredEnvProxy,
  isBlockedTransitionalOrHostIp,
  isEgressProxyRequired,
  makeControlledFetch,
} from "../outboundHttp.ts";
import * as ServerSettings from "../serverSettings.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import { applySpeechAliases, speechRecognitionWords } from "./customWords.ts";
import { removeSpeechFillerWords } from "./fillerWords.ts";
import { decodeSpeechPcm, SpeechInvalidAudioError } from "./SpeechService.ts";

export const NEUTRAL_SPEECH_USER_AGENT = "zxcz-client";
export const NEUTRAL_SPEECH_ACCEPT_LANGUAGE = "en-US";

const BLOCKED_SPEECH_HOSTS = new Set(["localhost", "metadata.google.internal", "metadata.goog"]);

const notGlobalSpeechV4 = new NodeNet.BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  notGlobalSpeechV4.addSubnet(network, prefix, "ipv4");
}
const globalUnicastSpeechV6 = new NodeNet.BlockList();
globalUnicastSpeechV6.addSubnet("2000::", 3, "ipv6");
const notGlobalSpeechV6 = new NodeNet.BlockList();
for (const [network, prefix] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
] as const) {
  notGlobalSpeechV6.addSubnet(network, prefix, "ipv6");
}

export function isGloballyRoutableCustomSpeechAddress(rawAddress: string): boolean {
  const unbracketed = rawAddress.trim().replace(/^\[(.*)\]$/, "$1");
  if (isBlockedTransitionalOrHostIp(unbracketed)) return false;
  const family = NodeNet.isIP(unbracketed);
  if (family === 4) return !notGlobalSpeechV4.check(unbracketed, "ipv4");
  return (
    family === 6 &&
    globalUnicastSpeechV6.check(unbracketed, "ipv6") &&
    !notGlobalSpeechV6.check(unbracketed, "ipv6")
  );
}

export function isAllowedCustomSpeechEndpointUrl(rawUrl: string): boolean {
  const parsed = URL.parse(rawUrl);
  if (parsed === null || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) {
    return false;
  }
  const host = parsed.hostname
    .toLowerCase()
    .replace(/^\[(.*)\]$/, "$1")
    .replace(/\.+$/, "");
  if (
    host.length === 0 ||
    BLOCKED_SPEECH_HOSTS.has(host) ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return false;
  }
  if (NodeNet.isIP(host) !== 0) {
    return isGloballyRoutableCustomSpeechAddress(host);
  }
  return true;
}

export function makeSafeCustomSpeechLookup(
  resolveAddresses: (
    hostname: string,
    options: NodeDns.LookupAllOptions,
    callback: (err: NodeJS.ErrnoException | null, addresses: Array<NodeDns.LookupAddress>) => void,
  ) => void = (hostname, options, callback) => NodeDns.lookup(hostname, options, callback),
): NodeNet.LookupFunction {
  return (hostname, lookupOptions, callback) => {
    const host = hostname
      .toLowerCase()
      .replace(/^\[(.*)\]$/, "$1")
      .replace(/\.+$/, "");
    if (
      host.length === 0 ||
      BLOCKED_SPEECH_HOSTS.has(host) ||
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      host.endsWith(".internal")
    ) {
      return callback(
        Object.assign(new Error(`${hostname} is a blocked speech endpoint host`), {
          code: "ECONNREFUSED",
        }),
        "",
      );
    }
    const family = NodeNet.isIP(host);
    if (family !== 0) {
      if (!isGloballyRoutableCustomSpeechAddress(host)) {
        return callback(
          Object.assign(new Error(`${hostname} is not a public address`), {
            code: "ECONNREFUSED",
          }),
          "",
        );
      }
      if (lookupOptions.all === true) {
        return callback(null, [{ address: host, family }]);
      }
      return callback(null, host, family);
    }
    resolveAddresses(hostname, { ...lookupOptions, all: true }, (error, addresses) => {
      if (error !== null) return callback(error, "");
      if (
        addresses.length === 0 ||
        addresses.some((entry) => !isGloballyRoutableCustomSpeechAddress(entry.address))
      ) {
        return callback(
          Object.assign(new Error(`${hostname} resolved to a non-public address`), {
            code: "ECONNREFUSED",
          }),
          "",
        );
      }
      if (lookupOptions.all === true) return callback(null, addresses);
      const [first] = addresses;
      return callback(null, first!.address, first!.family);
    });
  };
}

function shouldSendSpeechHintsToCloud(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.ZXCZ_CLOUD_SPEECH_SEND_HINTS?.trim().toLowerCase();
  return raw === "1" || raw === "true";
}

function withNeutralSpeechHeaders(
  request: HttpClientRequest.HttpClientRequest,
): HttpClientRequest.HttpClientRequest {
  return request.pipe(
    HttpClientRequest.setHeader("user-agent", NEUTRAL_SPEECH_USER_AGENT),
    HttpClientRequest.setHeader("accept-language", NEUTRAL_SPEECH_ACCEPT_LANGUAGE),
  );
}

const endpoints = {
  openai: { url: "https://api.openai.com/v1/audio/transcriptions", model: "gpt-transcribe" },
  xai: { url: "https://api.x.ai/v1/stt", model: "grok-voice-transcribe-2.0" },
  openrouter: { url: "https://openrouter.ai/api/v1/audio/transcriptions" },
};
const OPENROUTER_CATALOG_URL =
  "https://openrouter.ai/api/v1/models?output_modalities=transcription&zdr=true";
const isApiKey = Schema.is(CloudSpeechApiKey);
const isModelId = Schema.is(CloudSpeechModelId);
const sameCredential = Schema.toEquivalence(SettingsSecretValue);
const OpenRouterCatalog = Schema.Struct({
  data: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.optionalKey(Schema.String) })),
});

function wave(samples: Float32Array) {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const tag = (at: number, value: string) =>
    new Uint8Array(buffer, at, 4).set(new TextEncoder().encode(value));
  tag(0, "RIFF");
  view.setUint32(4, buffer.byteLength - 8, true);
  tag(8, "WAVE");
  tag(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16_000, true);
  view.setUint32(28, 32_000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  tag(36, "data");
  view.setUint32(40, buffer.byteLength - 44, true);
  for (let index = 0; index < samples.length; index++) {
    const sample = samples[index]!;
    view.setInt16(44 + index * 2, Math.round(sample * (sample < 0 ? 32768 : 32767)), true);
  }
  return buffer;
}

function audioBody(
  provider: "openai" | "xai",
  audio: ArrayBuffer,
  language: string,
  options: SpeechTranscriptionOptions,
  sendHints: boolean,
) {
  const form = new FormData();
  form.set("model", endpoints[provider].model);
  if (language !== "auto") form.set(provider === "openai" ? "languages[]" : "language", language);
  if (sendHints) {
    for (const term of speechRecognitionWords(
      options.speechHints,
      options.speechCustomWords.map(({ term }) => term),
    )) {
      if (provider === "openai" && /[<>\r\n]/.test(term)) continue;
      form.append(provider === "openai" ? "keywords[]" : "keyterm", term);
    }
  }
  if (provider === "xai") {
    if (language !== "auto") form.set("format", "true");
    form.set(
      "filler_words",
      String(!options.speechRemoveFillerWords || Boolean(options.speechCorrectionWord)),
    );
    if (!options.speechSilenceFiltering) form.set("vad_threshold", "0");
  }
  // xAI ignores options that follow the file part.
  form.set("file", new Blob([audio], { type: "audio/wav" }), "dictation.wav");
  return HttpClientRequest.bodyFormData(form);
}

function openRouterBody(model: string, audio: ArrayBuffer, language: string) {
  return HttpClientRequest.bodyJsonUnsafe({
    model,
    input_audio: { data: Buffer.from(audio).toString("base64"), format: "wav" },
    ...(language !== "auto" ? { language } : {}),
    provider: { zdr: true },
  });
}

export function resolveCustomSpeechEndpointUrl(rawUrl: string): string {
  const url = new URL(rawUrl.trim());
  const normalizedPath = url.pathname.replace(/\/+$/, "");
  if (normalizedPath === "" || normalizedPath === "/v1" || normalizedPath.endsWith("/v1")) {
    url.pathname = `${normalizedPath || "/v1"}/audio/transcriptions`;
  }
  return url.toString();
}

function customAudioBody(
  model: string,
  audio: ArrayBuffer,
  language: string,
  options: SpeechTranscriptionOptions,
  sendHints: boolean,
) {
  const form = new FormData();
  form.set("model", model);
  form.set("response_format", "json");
  if (language !== "auto") {
    const iso6391 = language.split("-")[0]?.trim().toLowerCase();
    if (iso6391) form.set("language", iso6391);
  }
  if (sendHints) {
    const hints = speechRecognitionWords(
      options.speechHints,
      options.speechCustomWords.map(({ term }) => term),
    );
    if (hints.length > 0) {
      form.set("prompt", hints.join(", ").slice(0, 800));
    }
  }
  form.set("file", new Blob([audio], { type: "audio/wav" }), "dictation.wav");
  return HttpClientRequest.bodyFormData(form);
}

export class CloudSpeech extends Context.Service<
  CloudSpeech,
  {
    readonly configured: Effect.Effect<CloudSpeechKeys, ServerSettingsError>;
    /** OpenRouter's public transcription catalog, cached briefly on this server. */
    readonly models: Effect.Effect<ReadonlyArray<CloudSpeechModel>, CloudSpeechError>;
    readonly setKey: (
      provider: CloudSpeechProvider,
      key: Redacted.Redacted<string> | SecretReference | null | undefined,
      customConfig?: CustomCloudSpeechConfig,
    ) => Effect.Effect<void, ServerSettingsError>;
    readonly transcribe: (
      provider: CloudSpeechProvider,
      pcm: Uint8Array,
      options: SpeechTranscriptionOptions,
      model?: string | undefined,
      expectedEndpointUrl?: string | undefined,
    ) => Effect.Effect<string, CloudSpeechError | SpeechInvalidAudioError | ServerSettingsError>;
  }
>()("t3/speech/CloudSpeech") {}

export const layer = Layer.effect(
  CloudSpeech,
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const resolver = yield* SecretResolver.SecretResolver;
    const http = yield* HttpClient.HttpClient;
    const credentials = settings.getSettings.pipe(
      Effect.map((value) => value.cloudSpeechCredentials),
    );
    const customConfigSetting = settings.getSettings.pipe(
      Effect.map((value) => value.customCloudSpeech),
    );
    const configured = settings.getSettings.pipe(
      Effect.map(
        ({ cloudSpeechCredentials: { openai, xai, openrouter, custom }, customCloudSpeech }) => ({
          openai: Boolean(openai),
          xai: Boolean(xai),
          openrouter: Boolean(openrouter),
          custom: Boolean(custom),
          customConfig: customCloudSpeech,
        }),
      ),
    );
    const defaultControlledFetch = makeControlledFetch({ redirect: "error" });
    const customControlledFetch = makeControlledFetch({
      lookup: makeSafeCustomSpeechLookup(),
      redirect: "error",
    });
    const execute = Effect.fn("CloudSpeech.execute")(function* (
      provider: CloudSpeechProvider,
      request: HttpClientRequest.HttpClientRequest,
    ) {
      if (isEgressProxyRequired() && !hasConfiguredEnvProxy()) {
        return yield* new CloudSpeechError({ provider, reason: "unavailable" });
      }
      const providedFetch = yield* Effect.serviceOption(FetchHttpClient.Fetch);
      const prepared = withNeutralSpeechHeaders(request);
      const baseEffect = http
        .execute(prepared)
        .pipe(
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
          Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        );
      return yield* Option.isSome(providedFetch)
        ? baseEffect
        : baseEffect.pipe(
            Effect.provideService(
              FetchHttpClient.Fetch,
              provider === "custom" ? customControlledFetch : defaultControlledFetch,
            ),
          );
    });
    const fetchCatalog = Effect.fn("CloudSpeech.catalog")(function* () {
      const unavailable = () =>
        new CloudSpeechError({ provider: "openrouter", reason: "unavailable" });
      const response = yield* execute(
        "openrouter",
        HttpClientRequest.get(OPENROUTER_CATALOG_URL),
      ).pipe(Effect.mapError(unavailable));
      if (response.status < 200 || response.status >= 300) return yield* unavailable();
      const { data } = yield* HttpClientResponse.schemaBodyJson(OpenRouterCatalog)(response).pipe(
        Effect.mapError(unavailable),
      );
      return data.flatMap(({ id, name }) =>
        isModelId(id) ? [{ id, name: name?.trim() || id }] : [],
      );
    });
    // The catalog is public, so the cache holds no credential or consent state.
    const models = yield* Effect.cachedWithTTL(
      fetchCatalog().pipe(
        Effect.timeoutOrElse({
          duration: "10 seconds",
          orElse: () =>
            Effect.fail(new CloudSpeechError({ provider: "openrouter", reason: "unavailable" })),
        }),
      ),
      (exit) => (Exit.isSuccess(exit) ? "10 minutes" : 0),
    );
    const setKey = Effect.fn("CloudSpeech.setKey")(function* (
      provider: CloudSpeechProvider,
      key: Redacted.Redacted<string> | SecretReference | null | undefined,
      customConfig?: CustomCloudSpeechConfig,
    ) {
      const patch: {
        cloudSpeechCredentials?: Partial<Record<CloudSpeechProvider, SettingsSecretValue>>;
        customCloudSpeech?: CustomCloudSpeechConfig | null;
      } = {};
      if (key !== undefined) {
        patch.cloudSpeechCredentials = {
          [provider]: Redacted.isRedacted(key) ? Redacted.value(key) : (key ?? ""),
        };
      }
      if (provider === "custom" && customConfig !== undefined) {
        patch.customCloudSpeech = customConfig;
      }
      if (patch.cloudSpeechCredentials !== undefined || patch.customCloudSpeech !== undefined) {
        yield* settings.updateSettings(patch);
      }
    });
    const transcribe = Effect.fn("CloudSpeech.transcribe")(
      function* (
        provider: CloudSpeechProvider,
        pcm: Uint8Array,
        options: SpeechTranscriptionOptions,
        model?: string,
        expectedEndpointUrl?: string,
      ) {
        const source = (yield* credentials)[provider];
        if (!source) return yield* new CloudSpeechError({ provider, reason: "missing-key" });
        const customConfig = provider === "custom" ? yield* customConfigSetting : null;
        if (provider === "custom" && customConfig === null) {
          return yield* new CloudSpeechError({ provider, reason: "model-unavailable" });
        }
        if (
          provider === "custom" &&
          expectedEndpointUrl !== undefined &&
          resolveCustomSpeechEndpointUrl(expectedEndpointUrl) !==
            resolveCustomSpeechEndpointUrl(customConfig!.endpointUrl)
        ) {
          return yield* new CloudSpeechError({ provider, reason: "key-changed" });
        }
        if (provider === "openrouter" && (!model || !isModelId(model)))
          return yield* new CloudSpeechError({ provider, reason: "model-unavailable" });
        const samples = yield* Effect.try({
          try: () => decodeSpeechPcm(pcm),
          catch: () =>
            new SpeechInvalidAudioError({
              byteLength: pcm.byteLength,
              message: "Invalid PCM audio.",
            }),
        });
        const rawLanguage = options.speechLanguage.trim();
        const language =
          provider === "custom" && rawLanguage !== "auto" && rawLanguage.length > 0
            ? (rawLanguage.split(/[-_]/)[0]?.toLowerCase() ?? "auto")
            : effectiveSpeechLanguage(cloudSpeechLanguages, options.speechLanguage);
        if (provider === "openrouter" && !(yield* models).some((entry) => entry.id === model))
          return yield* new CloudSpeechError({ provider, reason: "model-unavailable" });
        // A vault that locked since the last recording must not authorize a new upload.
        if (isSecretReference(source)) yield* resolver.invalidate([source]);
        const unreadable = () => new CloudSpeechError({ provider, reason: "unreadable-key" });
        const key = yield* requireSettingsSecret(resolver, source).pipe(
          Effect.mapError(unreadable),
        );
        if (!isApiKey(key)) return yield* unreadable();
        const audio = wave(samples);
        const targetUrl =
          provider === "custom"
            ? resolveCustomSpeechEndpointUrl(customConfig!.endpointUrl)
            : endpoints[provider].url;
        if (provider === "custom" && !isAllowedCustomSpeechEndpointUrl(targetUrl)) {
          return yield* new CloudSpeechError({ provider: "custom", reason: "unavailable" });
        }
        const sendHints = shouldSendSpeechHintsToCloud();
        const request = HttpClientRequest.post(targetUrl).pipe(
          HttpClientRequest.bearerToken(Redacted.make(key)),
          provider === "openrouter"
            ? openRouterBody(model!, audio, language)
            : provider === "custom"
              ? customAudioBody(customConfig!.model, audio, language, options, sendHints)
              : audioBody(provider, audio, language, options, sendHints),
        );
        const unavailable = () => new CloudSpeechError({ provider, reason: "unavailable" });
        // A catalog fetch or vault lookup may have outlived the credential or endpoint it started with.
        const current = (yield* credentials)[provider];
        if (!current || !sameCredential(source, current))
          return yield* new CloudSpeechError({
            provider,
            reason: current ? "key-changed" : "missing-key",
          });
        if (provider === "custom") {
          const currentCustomConfig = yield* customConfigSetting;
          if (
            currentCustomConfig === null ||
            resolveCustomSpeechEndpointUrl(currentCustomConfig.endpointUrl) !== targetUrl
          ) {
            return yield* new CloudSpeechError({ provider, reason: "key-changed" });
          }
        }
        const response = yield* execute(provider, request).pipe(Effect.mapError(unavailable));
        if (response.status < 200 || response.status >= 300)
          return yield* new CloudSpeechError({
            provider,
            reason:
              response.status === 429
                ? "rate-limit"
                : [401, 402, 403].includes(response.status)
                  ? "rejected-key"
                  : response.status === 404 && (provider === "openrouter" || provider === "custom")
                    ? "model-unavailable"
                    : "unavailable",
          });
        const contentType = response.headers["content-type"] ?? "";
        const text =
          provider === "custom" && contentType.toLowerCase().startsWith("text/plain")
            ? yield* response.text.pipe(Effect.mapError(unavailable))
            : (yield* HttpClientResponse.schemaBodyJson(EnvironmentSpeechTranscriptionResult)(
                response,
              ).pipe(Effect.mapError(unavailable))).text;
        const corrected = applySpeechAliases(text, options.speechCustomWords);
        return (
          options.speechRemoveFillerWords
            ? removeSpeechFillerWords(corrected, language, options.speechCorrectionWord)
            : corrected
        ).trim();
      },
      (effect, provider) =>
        effect.pipe(
          Effect.timeoutOrElse({
            duration: "2 minutes",
            orElse: () => Effect.fail(new CloudSpeechError({ provider, reason: "unavailable" })),
          }),
        ),
    );
    return CloudSpeech.of({ configured, models, setKey, transcribe });
  }),
);
