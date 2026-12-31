import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  deriveLatestContextWindowSnapshot,
  latestProviderTurnTokenUsage,
  type ContextWindowSnapshot,
} from "@t3tools/client-runtime/state/context-window";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import {
  deriveTurnTelemetry,
  EMPTY_LIVE_TOKEN_SPEED_WINDOW,
  formatTelemetryTokens,
  formatTelemetryUsdCost,
  hasTurnTelemetryData,
  sampleLiveTokenSpeedInput,
  updateLiveTokenSpeedWindow,
  type LiveTokenSpeedWindowState,
  type TurnTelemetrySnapshot,
} from "@t3tools/client-runtime/turn-telemetry";
import type { ScopedThreadRef, UsageModelPriceOverride } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useContext, useEffect, useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useNowMinuteMs } from "../../lib/clock";
import type { ProviderQuotaSummary } from "../usage/providerQuotaSummary";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentThreadDetails } from "../../state/threads";

const EMPTY_THREAD_SNAPSHOT_ATOM = Atom.make<{
  readonly runs: ReadonlyArray<Parameters<typeof deriveTurnTelemetry>[0]["runs"][number]>;
  readonly providerTurns: Parameters<typeof deriveTurnTelemetry>[0]["providerTurns"];
  readonly visibleTurnItems: Parameters<typeof deriveTurnTelemetry>[0]["visibleTurnItems"];
  readonly subagents: ReadonlyArray<Parameters<typeof deriveTurnTelemetry>[0]["subagents"][number]>;
  readonly activeProviderThreadId: string | null;
  readonly contextWindow: ContextWindowSnapshot | null;
} | null>(null);

const threadTelemetrySourceAtom = Atom.family((key: string) => {
  const threadRef = parseThreadKey(key);
  type SourceSnapshot = {
    readonly runs: ReadonlyArray<Parameters<typeof deriveTurnTelemetry>[0]["runs"][number]>;
    readonly providerTurns: Parameters<typeof deriveTurnTelemetry>[0]["providerTurns"];
    readonly visibleTurnItems: Parameters<typeof deriveTurnTelemetry>[0]["visibleTurnItems"];
    readonly subagents: ReadonlyArray<
      Parameters<typeof deriveTurnTelemetry>[0]["subagents"][number]
    >;
    readonly activeProviderThreadId: string | null;
    readonly contextWindow: ContextWindowSnapshot | null;
  };
  let previousRuns: SourceSnapshot["runs"] | null = null;
  let previousThread: unknown = null;
  let previousProviderTurns: SourceSnapshot["providerTurns"] | null = null;
  let previousVisibleTurnItems: SourceSnapshot["visibleTurnItems"] | null = null;
  let previousContextTransfers: unknown = null;
  let previousSubagents: SourceSnapshot["subagents"] | null = null;
  let previousActiveProviderThread: unknown = null;
  let previousSnapshot: SourceSnapshot | null = null;
  return Atom.make((get) => {
    const structure = get(environmentThreadDetails.quietThreadAtom(threadRef))?.projection;
    const visibleTurnItems = get(environmentThreadDetails.quietVisibleTurnItemsAtom(threadRef));
    if (!structure) {
      previousRuns = null;
      previousThread = null;
      previousProviderTurns = null;
      previousVisibleTurnItems = null;
      previousContextTransfers = null;
      previousSubagents = null;
      previousActiveProviderThread = null;
      previousSnapshot = null;
      return null;
    }
    const activeProviderThread =
      structure.providerThreads.find(
        (thread) => thread.id === structure.thread.activeProviderThreadId,
      ) ?? null;
    if (
      previousSnapshot !== null &&
      Object.is(previousRuns, structure.runs) &&
      Object.is(previousThread, structure.thread) &&
      Object.is(previousProviderTurns, structure.providerTurns) &&
      Object.is(previousVisibleTurnItems, visibleTurnItems) &&
      Object.is(previousContextTransfers, structure.contextTransfers) &&
      Object.is(previousSubagents, structure.subagents) &&
      Object.is(previousActiveProviderThread, activeProviderThread)
    ) {
      return previousSnapshot;
    }
    const liveUsage = latestProviderTurnTokenUsage(
      structure.providerTurns,
      structure,
      activeProviderThread,
    );
    const contextWindow = deriveLatestContextWindowSnapshot(
      visibleTurnItems,
      liveUsage,
      activeProviderThread,
    );
    previousRuns = structure.runs;
    previousThread = structure.thread;
    previousProviderTurns = structure.providerTurns;
    previousVisibleTurnItems = visibleTurnItems;
    previousContextTransfers = structure.contextTransfers;
    previousSubagents = structure.subagents;
    previousActiveProviderThread = activeProviderThread;
    previousSnapshot = {
      runs: structure.runs,
      providerTurns: structure.providerTurns,
      visibleTurnItems,
      subagents: structure.subagents,
      activeProviderThreadId: activeProviderThread?.id ?? null,
      contextWindow,
    };
    return previousSnapshot;
  }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`mobile-thread-telemetry:${key}`));
});

function hasActiveTelemetryWork(
  snapshot: {
    readonly runs: ReadonlyArray<{ readonly status: string }>;
    readonly providerTurns: ReadonlyArray<{ readonly status: string }>;
    readonly subagents: ReadonlyArray<{ readonly status: string }>;
  } | null,
): boolean {
  if (snapshot === null) return false;
  return (
    snapshot.runs.some(
      (run) =>
        run.status === "preparing" ||
        run.status === "queued" ||
        run.status === "starting" ||
        run.status === "running" ||
        run.status === "waiting",
    ) ||
    snapshot.providerTurns.some((turn) => turn.status === "running" || turn.status === "pending") ||
    snapshot.subagents.some(
      (subagent) =>
        subagent.status === "preparing" ||
        subagent.status === "queued" ||
        subagent.status === "starting" ||
        subagent.status === "running" ||
        subagent.status === "waiting",
    )
  );
}

function useThreadTelemetryState(input: {
  readonly threadRef: ScopedThreadRef | null;
  readonly activeModel?: string | null | undefined;
  readonly priceOverrides?: Readonly<Record<string, UsageModelPriceOverride>> | undefined;
}): {
  readonly telemetry: TurnTelemetrySnapshot | null;
  readonly contextWindow: ContextWindowSnapshot | null;
} {
  const registry = useContext(RegistryContext);
  const sourceAtom =
    input.threadRef === null
      ? EMPTY_THREAD_SNAPSHOT_ATOM
      : threadTelemetrySourceAtom(threadKey(input.threadRef));
  const snapshot = useAtomValue(sourceAtom);
  const nowMinuteMs = useNowMinuteMs();
  const isActive = input.threadRef !== null && hasActiveTelemetryWork(snapshot);
  const [liveSample, setLiveSample] = useState<{
    readonly nowMs: number;
    readonly speedWindow: LiveTokenSpeedWindowState;
  }>(() => ({
    nowMs: Date.now(),
    speedWindow: EMPTY_LIVE_TOKEN_SPEED_WINDOW,
  }));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to a 500ms wall-clock sampler while streaming so sliding-window live TPS/TTFT/context tick on mobile without subscribing to every streamed token chunk
  useEffect(() => {
    if (!isActive || input.threadRef === null) return;
    const ref = input.threadRef;
    const sampleOnce = () => {
      const nowMs = Date.now();
      const projection =
        typeof environmentThreadDetails.threadAtom === "function"
          ? registry.get(environmentThreadDetails.threadAtom(ref))?.projection
          : undefined;
      setLiveSample((prev) => {
        if (projection === undefined) {
          return { ...prev, nowMs };
        }
        const activeProviderThread =
          projection.providerThreads.find(
            (candidate) => candidate.id === projection.thread.activeProviderThreadId,
          ) ?? null;
        const speedInput = sampleLiveTokenSpeedInput(
          {
            runs: projection.runs,
            providerTurns: projection.providerTurns,
            visibleTurnItems: projection.visibleTurnItems,
            streamedTurnItems: projection.turnItems,
            contextWindow: snapshot?.contextWindow ?? null,
            activeProviderThreadId: activeProviderThread?.id ?? null,
          },
          nowMs,
        );
        return {
          nowMs,
          speedWindow: updateLiveTokenSpeedWindow(prev.speedWindow, speedInput),
        };
      });
    };
    sampleOnce();
    const timer = setInterval(sampleOnce, 500);
    return () => clearInterval(timer);
  }, [input.threadRef, isActive, registry, snapshot?.contextWindow]);

  if (snapshot === null) {
    return { telemetry: null, contextWindow: null };
  }
  const streamedTurnItems =
    input.threadRef !== null && typeof environmentThreadDetails.threadAtom === "function"
      ? registry.get(environmentThreadDetails.threadAtom(input.threadRef))?.projection.turnItems
      : undefined;
  const telemetry = deriveTurnTelemetry({
    runs: snapshot.runs,
    providerTurns: snapshot.providerTurns,
    visibleTurnItems: snapshot.visibleTurnItems,
    streamedTurnItems,
    subagents: snapshot.subagents,
    contextWindow: snapshot.contextWindow,
    activeProviderThreadId: snapshot.activeProviderThreadId,
    activeModel: input.activeModel,
    priceOverrides: input.priceOverrides,
    nowMs: isActive ? liveSample.nowMs : nowMinuteMs,
    liveSpeedWindow: isActive ? liveSample.speedWindow : null,
  });
  return { telemetry, contextWindow: snapshot.contextWindow };
}

function MobileMetricTile({
  label,
  value,
  unit,
  highlight = false,
}: {
  readonly label: string;
  readonly value: string;
  readonly unit?: string;
  readonly highlight?: boolean;
}) {
  return (
    <View className="flex-1 rounded-xl border border-border-subtle bg-subtle/50 px-3 py-2">
      <Text className="text-[11px] text-foreground-muted" numberOfLines={1}>
        {label}
      </Text>
      <View className="mt-1 flex-row items-baseline gap-1">
        <Text
          className={
            highlight
              ? "text-sm font-zxcz-medium text-emerald-500"
              : "text-sm font-zxcz-medium text-foreground"
          }
          numberOfLines={1}
        >
          {value}
        </Text>
        {unit ? <Text className="text-[11px] text-foreground-muted">{unit}</Text> : null}
      </View>
    </View>
  );
}

export function ThreadTelemetryCard({
  telemetry,
  contextWindow,
  onOpenQuotas,
}: {
  readonly telemetry: TurnTelemetrySnapshot | null;
  readonly contextWindow: ContextWindowSnapshot | null;
  readonly onOpenQuotas?: (() => void) | undefined;
}) {
  const gt = useGT();
  const showTelemetry = hasTurnTelemetryData(telemetry);
  if (!showTelemetry && contextWindow === null) return null;

  const runningCount = telemetry?.runningCount ?? 0;
  const tpsValue = telemetry?.tps ?? null;
  const ttftValue = telemetry?.ttftSeconds ?? null;
  const cacheValue = telemetry?.cacheHitPercent ?? null;
  const costText = formatTelemetryUsdCost(
    telemetry?.turnCostUsd ?? null,
    telemetry?.turnCostCurrency ?? null,
  );
  const seg = telemetry?.contextSegments ?? null;
  const usedTokens = telemetry?.contextUsedTokens ?? contextWindow?.usedTokens ?? null;
  const maxTokens =
    telemetry?.contextMaxTokens != null && telemetry.contextMaxTokens > 0
      ? telemetry.contextMaxTokens
      : contextWindow?.maxTokens != null && contextWindow.maxTokens > 0
        ? contextWindow.maxTokens
        : null;
  const usedPct =
    telemetry?.contextUsedPercent != null
      ? Math.max(0, Math.min(100, telemetry.contextUsedPercent))
      : maxTokens !== null && contextWindow?.usedPercentage != null
        ? Math.max(0, Math.min(100, contextWindow.usedPercentage))
        : null;

  const segments: ReadonlyArray<{
    readonly key: string;
    readonly pct: number;
    readonly cls: string;
  }> =
    seg !== null
      ? [
          { key: "cached", pct: seg.cachedPct, cls: "bg-cyan-400" },
          { key: "write", pct: seg.cacheCreationPct, cls: "bg-sky-400" },
          { key: "uncached", pct: seg.uncachedPct, cls: "bg-blue-500" },
          { key: "reasoning", pct: seg.reasoningPct, cls: "bg-purple-500" },
          { key: "output", pct: seg.outputPct, cls: "bg-orange-400" },
          { key: "other", pct: seg.otherPct, cls: "bg-zinc-400" },
        ].filter((entry) => entry.pct > 0.05)
      : usedPct !== null && usedPct > 0
        ? [{ key: "total", pct: usedPct, cls: "bg-blue-500" }]
        : [];

  return (
    <View className="gap-2 rounded-2xl border border-border-subtle bg-card p-3">
      {showTelemetry ? (
        <>
          <View className="flex-row items-center justify-between gap-2">
            <View className="flex-row items-center gap-1.5">
              <View
                className={
                  runningCount > 0
                    ? "size-2 rounded-full bg-emerald-500"
                    : "size-2 rounded-full bg-foreground-muted"
                }
              />
              <Text className="text-xs font-zxcz-medium text-foreground-muted">
                {gt("{count} running", { count: runningCount })}
              </Text>
            </View>
            {telemetry.measuredModel ? (
              <Text className="shrink text-[11px] text-foreground-muted" numberOfLines={1}>
                {telemetry.measuredModel}
              </Text>
            ) : null}
          </View>

          <View className="flex-row gap-2">
            <MobileMetricTile
              label={gt("Live speed")}
              value={tpsValue !== null ? `${Math.round(tpsValue)}` : "-"}
              unit={tpsValue !== null ? gt("tok/s") : undefined}
              highlight={tpsValue !== null}
            />
            <MobileMetricTile
              label={gt("First token")}
              value={ttftValue !== null ? ttftValue.toFixed(1) : "-"}
              unit={ttftValue !== null ? gt("s", { $context: "seconds abbreviation" }) : undefined}
            />
          </View>

          <View className="flex-row gap-2">
            <MobileMetricTile
              label={gt("Cache hit")}
              value={cacheValue !== null ? `${cacheValue.toFixed(1)}%` : "-"}
              highlight={cacheValue !== null && cacheValue >= 50}
            />
            <MobileMetricTile label={gt("Turn cost")} value={costText} />
          </View>
        </>
      ) : null}

      {contextWindow !== null ? (
        <View className="gap-1.5 rounded-xl border border-border-subtle bg-subtle/50 px-3 py-2">
          <View className="flex-row items-baseline justify-between gap-2">
            <Text className="text-xs font-zxcz-medium text-foreground">{gt("Context window")}</Text>
            <Text className="text-xs text-foreground-muted">
              {usedPct !== null && maxTokens !== null
                ? `${usedPct.toFixed(1)}% (${formatTelemetryTokens(usedTokens)} / ${formatTelemetryTokens(maxTokens)})`
                : formatTelemetryTokens(usedTokens)}
            </Text>
          </View>
          <View className="h-1.5 flex-row overflow-hidden rounded-full bg-subtle">
            {segments.map((entry) => (
              <View
                key={entry.key}
                className={entry.cls}
                style={{ width: `${entry.pct}%`, height: "100%" }}
              />
            ))}
          </View>
        </View>
      ) : null}
      {onOpenQuotas ? (
        <Pressable
          accessibilityRole="button"
          onPress={onOpenQuotas}
          className="items-center justify-center rounded-xl border border-border-subtle bg-subtle/50 px-3 py-2 active:opacity-75"
        >
          <Text className="text-xs font-zxcz-medium text-foreground">{gt("View quotas")}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export function MobileThreadTelemetryFromThread(props: {
  readonly threadRef: ScopedThreadRef | null;
  readonly activeModel?: string | null | undefined;
  readonly priceOverrides?: Readonly<Record<string, UsageModelPriceOverride>> | undefined;
}) {
  const { telemetry, contextWindow } = useThreadTelemetryState(props);
  return <ThreadTelemetryCard telemetry={telemetry} contextWindow={contextWindow} />;
}

function MobileThreadTelemetryRowContent(props: {
  readonly threadRef: ScopedThreadRef | null;
  readonly activeModel?: string | null | undefined;
  readonly priceOverrides?: Readonly<Record<string, UsageModelPriceOverride>> | undefined;
  readonly quotaSummary?: ProviderQuotaSummary | null | undefined;
  readonly onOpenQuotas?: (() => void) | undefined;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const { telemetry, contextWindow } = useThreadTelemetryState(props);
  const hasTelemetry = hasTurnTelemetryData(telemetry) || contextWindow !== null;
  const quotaSummary = props.quotaSummary?.hasData ? props.quotaSummary : null;
  if (!hasTelemetry && !quotaSummary) return null;

  const quotaToneClassName =
    quotaSummary?.tone === "critical"
      ? "text-danger-foreground"
      : quotaSummary?.tone === "warning"
        ? "text-warning-foreground"
        : "text-foreground-secondary";

  if (!hasTelemetry && quotaSummary) {
    return (
      <View className="px-4 pb-2">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={
            quotaSummary.headline
              ? gt("Account quota and failover: {status}", { status: quotaSummary.headline })
              : gt("View quotas")
          }
          disabled={!props.onOpenQuotas}
          onPress={props.onOpenQuotas}
          className="flex-row items-center justify-between gap-2 rounded-full border border-border-subtle bg-card px-3 py-1.5 active:opacity-75"
        >
          <View className="min-w-0 flex-1 flex-row items-center gap-1.5">
            <SymbolView
              name={quotaSummary.balanceText ? "bolt.circle" : "chart.bar.xaxis"}
              size={12}
              tintColorClassName="accent-icon-muted"
              type="monochrome"
            />
            {quotaSummary.headline ? (
              <Text className={`text-xs font-zxcz-medium ${quotaToneClassName}`} numberOfLines={1}>
                {quotaSummary.headline}
              </Text>
            ) : null}
            {quotaSummary.failoverText ? (
              <Text className="min-w-0 shrink text-xs text-foreground-muted" numberOfLines={1}>
                · {quotaSummary.failoverText}
              </Text>
            ) : null}
          </View>
          {props.onOpenQuotas ? (
            <SymbolView
              name="chevron.up"
              size={11}
              tintColorClassName="accent-icon-subtle"
              type="monochrome"
            />
          ) : null}
        </Pressable>
      </View>
    );
  }

  const runningCount = telemetry?.runningCount ?? 0;
  const tpsText =
    telemetry?.tps != null ? gt("{tps} t/s", { tps: Math.round(telemetry.tps) }) : null;
  const ttftText =
    telemetry?.ttftSeconds != null
      ? gt("{seconds}s", { seconds: telemetry.ttftSeconds.toFixed(1) })
      : null;
  const cacheText =
    telemetry?.cacheHitPercent != null ? `${telemetry.cacheHitPercent.toFixed(1)}%` : null;
  const ctxPct = telemetry?.contextUsedPercent ?? contextWindow?.usedPercentage ?? null;
  const summaryLabel =
    ctxPct !== null
      ? gt("Telemetry and quotas: {running} running, {tps}, {ttft}, {cache}, context {ctx}%", {
          running: runningCount,
          tps: tpsText ?? gt("- t/s"),
          ttft: ttftText ?? gt("-s"),
          cache: cacheText ?? "-%",
          ctx: Math.round(ctxPct),
        })
      : gt("Telemetry and quotas: {running} running, {tps}, {ttft}, {cache}", {
          running: runningCount,
          tps: tpsText ?? gt("- t/s"),
          ttft: ttftText ?? gt("-s"),
          cache: cacheText ?? "-%",
        });
  const rowParts: ReadonlyArray<{
    readonly key: string;
    readonly text: string;
    readonly highlight?: boolean;
  }> = [
    ...(tpsText !== null ? [{ key: "tps", text: tpsText, highlight: true }] : []),
    ...(ttftText !== null ? [{ key: "ttft", text: ttftText }] : []),
    ...(cacheText !== null ? [{ key: "cache", text: cacheText, highlight: true }] : []),
    ...(ctxPct !== null ? [{ key: "ctx", text: `${Math.round(ctxPct)}%` }] : []),
  ];

  return (
    <View className="px-4 pb-2">
      <View className="flex-row items-center gap-1.5">
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          accessibilityLabel={summaryLabel}
          onPress={() => setExpanded((prev) => !prev)}
          className="min-w-0 flex-1 flex-row items-center justify-between gap-2 rounded-full border border-border-subtle bg-card px-3 py-1.5 active:opacity-75"
        >
          <View className="flex-row items-center gap-1.5">
            <View
              className={
                runningCount > 0
                  ? "size-2 rounded-full bg-emerald-500"
                  : "size-2 rounded-full bg-foreground-muted"
              }
            />
            <Text className="text-xs text-foreground-muted">
              {gt("{count} running", { count: runningCount })}
            </Text>
          </View>
          {rowParts.length > 0 ? (
            <View className="flex-row items-center gap-1.5">
              {rowParts.map((part, index) => (
                <View key={part.key} className="flex-row items-center gap-1.5">
                  {index > 0 ? <Text className="text-xs text-foreground-muted">|</Text> : null}
                  <Text
                    className={
                      part.highlight
                        ? "text-xs font-zxcz-medium text-emerald-500"
                        : "text-xs text-foreground"
                    }
                  >
                    {part.text}
                  </Text>
                </View>
              ))}
            </View>
          ) : null}
        </Pressable>
        {quotaSummary?.headline ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt("Account quota and failover: {status}", {
              status: quotaSummary.headline,
            })}
            disabled={!props.onOpenQuotas}
            onPress={props.onOpenQuotas}
            className="shrink-0 flex-row items-center gap-1 rounded-full border border-border-subtle bg-card px-2.5 py-1.5 active:opacity-75"
          >
            <SymbolView
              name={
                quotaSummary.failoverText
                  ? "arrow.triangle.branch"
                  : quotaSummary.balanceText
                    ? "bolt.circle"
                    : "chart.bar.xaxis"
              }
              size={11}
              tintColorClassName="accent-icon-muted"
              type="monochrome"
            />
            <Text className={`text-xs font-zxcz-medium ${quotaToneClassName}`} numberOfLines={1}>
              {quotaSummary.headline}
            </Text>
          </Pressable>
        ) : null}
      </View>
      {expanded ? (
        <View className="mt-2">
          <ThreadTelemetryCard
            telemetry={telemetry}
            contextWindow={contextWindow}
            onOpenQuotas={props.onOpenQuotas}
          />
        </View>
      ) : null}
    </View>
  );
}

export function MobileThreadTelemetryRow(props: {
  readonly threadRef: ScopedThreadRef | null;
  readonly activeModel?: string | null | undefined;
  readonly priceOverrides?: Readonly<Record<string, UsageModelPriceOverride>> | undefined;
  readonly quotaSummary?: ProviderQuotaSummary | null | undefined;
  readonly onOpenQuotas?: (() => void) | undefined;
}) {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const telemetryEnabled =
    !AsyncResult.isSuccess(preferences) || preferences.value.threadTelemetryEnabled !== false;
  if (!telemetryEnabled) return null;
  return <MobileThreadTelemetryRowContent {...props} />;
}
