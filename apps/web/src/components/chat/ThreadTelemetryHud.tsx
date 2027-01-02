import { RegistryContext } from "@effect/atom-react";
import type {
  ScopedThreadRef,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";
import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import {
  deriveTurnTelemetry,
  EMPTY_LIVE_TOKEN_SPEED_WINDOW,
  formatTelemetryUsdCost,
  hasTurnTelemetryData,
  sampleLiveTokenSpeedInput,
  updateLiveTokenSpeedWindow,
  type LiveTokenSpeedWindowState,
  type TurnTelemetrySnapshot,
} from "@t3tools/client-runtime/turn-telemetry";
import {
  type LimitPace,
  type LimitPoolWindow,
  paceOf,
  paceRemainingPercent,
  remainingPercent,
} from "@t3tools/shared/usageLimits";
import {
  formatDuration,
  formatQuotaBalancePair,
  limitsNotice,
  providerReportedQuotaTitle,
  quotaLinkIssueLabel,
} from "@t3tools/shared/usageLimitsCopy";
import { Link } from "@tanstack/react-router";
import { Clock3Icon, DollarSignIcon, LayersIcon } from "lucide-react";
import { msg, T, useGT, useLocale, useMessages } from "gt-react";
import { type ReactNode, useContext, useEffect, useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { usePrimarySettings } from "../../hooks/useSettings";
import { formatContextWindowTokens } from "../../lib/contextWindow";
import { cn } from "../../lib/utils";
import { environmentThreadDetails } from "../../state/threads";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { LocalUsageEstimate } from "../usage/LocalUsageEstimate";
import { ProviderReportedCheck } from "../usage/ProviderReportedCheck";
import { UsageVerificationActions } from "../usage/UsageVerificationActions";
import { formatContextWindowCompactionMessage } from "./compaction.logic";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import {
  nextPoolReset,
  poolSources,
  resolveThreadDetailsLimits,
  resolveThreadHttpQuotas,
} from "./ThreadDetailsUsage.logic";
import type { ThreadDetailsUsageInput } from "./ThreadDetailsUsage";

const PACE_LABEL: Record<LimitPace, string> = {
  ahead: msg("Ahead of pace"),
  on: msg("On pace"),
  under: msg("Under pace"),
};

type UsageTone = "error" | "warning" | null;

function quotaTone(left: number): UsageTone {
  if (left <= 10) return "error";
  if (left <= 20) return "warning";
  return null;
}

function ContextRingIcon({ percent }: { readonly percent: number }) {
  const clamped = Math.max(0, Math.min(100, percent));
  const r = 5.5;
  const circumference = 2 * Math.PI * r;
  const offset = circumference * (1 - clamped / 100);
  return (
    <svg aria-hidden viewBox="0 0 16 16" className="size-3.5 shrink-0 -rotate-90">
      <circle
        cx="8"
        cy="8"
        r={r}
        fill="none"
        stroke="currentColor"
        strokeOpacity="0.22"
        strokeWidth="2"
      />
      <circle
        cx="8"
        cy="8"
        r={r}
        fill="none"
        stroke="var(--color-info)"
        strokeWidth="2"
        strokeLinecap="round"
        strokeDasharray={circumference}
        strokeDashoffset={offset}
      />
    </svg>
  );
}

function MetricTile({
  label,
  icon,
  value,
  unit,
  highlight = false,
}: {
  readonly label: string;
  readonly icon: ReactNode;
  readonly value: string;
  readonly unit?: string | undefined;
  readonly highlight?: boolean;
}) {
  return (
    <div className="flex flex-col gap-1.5 rounded-xl border border-border/60 bg-muted/40 px-2.5 py-2 dark:border-white/[0.08] dark:bg-white/[0.04]">
      <div className="flex items-center justify-between gap-1.5 text-2xs text-muted-foreground">
        <span className="truncate">{label}</span>
        <span className="shrink-0 opacity-75">{icon}</span>
      </div>
      <div className="flex items-baseline gap-1 tabular-nums">
        <span
          className={cn(
            "text-sm font-semibold tracking-tight",
            highlight ? "text-success" : "text-foreground",
          )}
        >
          {value}
        </span>
        {unit ? <span className="text-2xs text-muted-foreground">{unit}</span> : null}
      </div>
    </div>
  );
}

function useLiveTurnTelemetry({
  threadRef,
  telemetry,
  contextWindow,
  model,
}: {
  readonly threadRef?: ScopedThreadRef | null | undefined;
  readonly telemetry: TurnTelemetrySnapshot | null;
  readonly contextWindow: ContextWindowSnapshot | null;
  readonly model: string | null;
}): TurnTelemetrySnapshot | null {
  const registry = useContext(RegistryContext);
  const priceOverrides = usePrimarySettings((settings) => settings.usagePriceOverrides);
  const isActive = threadRef != null && (telemetry?.runningCount ?? 0) > 0;
  const [liveSample, setLiveSample] = useState<{
    readonly nowMs: number;
    readonly speedWindow: LiveTokenSpeedWindowState;
  }>(() => ({
    nowMs: Date.now(),
    speedWindow: EMPTY_LIVE_TOKEN_SPEED_WINDOW,
  }));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to a 500ms wall-clock sampler while streaming so sliding-window live TPS/TTFT/context tick without re-rendering ChatView
  useEffect(() => {
    if (!isActive || threadRef == null) return;
    const sampleOnce = () => {
      const nowMs = Date.now();
      const projection = registry.get(environmentThreadDetails.threadAtom(threadRef))?.projection;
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
            contextWindow,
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
    const timer = window.setInterval(sampleOnce, 500);
    return () => window.clearInterval(timer);
  }, [contextWindow, isActive, registry, threadRef]);

  if (threadRef == null) return telemetry;
  const projection = registry.get(environmentThreadDetails.threadAtom(threadRef))?.projection;
  if (projection === undefined) return telemetry;
  const activeProviderThread =
    projection.providerThreads.find(
      (candidate) => candidate.id === projection.thread.activeProviderThreadId,
    ) ?? null;
  return deriveTurnTelemetry({
    runs: projection.runs,
    providerTurns: projection.providerTurns,
    visibleTurnItems: projection.visibleTurnItems,
    streamedTurnItems: projection.turnItems,
    subagents: projection.subagents,
    contextWindow,
    activeProviderThreadId: activeProviderThread?.id ?? null,
    activeModel: model,
    priceOverrides,
    nowMs: isActive ? liveSample.nowMs : undefined,
    liveSpeedWindow: isActive ? liveSample.speedWindow : null,
  });
}

function ContextSegmentsCard({
  usage,
  telemetry,
}: {
  readonly usage: ContextWindowSnapshot;
  readonly telemetry: TurnTelemetrySnapshot | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const usedTokens = telemetry?.contextUsedTokens ?? usage.usedTokens;
  const maxTokens =
    telemetry?.contextMaxTokens != null && telemetry.contextMaxTokens > 0
      ? telemetry.contextMaxTokens
      : usage.maxTokens != null && usage.maxTokens > 0
        ? usage.maxTokens
        : null;
  const usedPct =
    telemetry?.contextUsedPercent != null
      ? Math.max(0, Math.min(100, telemetry.contextUsedPercent))
      : maxTokens !== null && usage.usedPercentage !== null
        ? Math.max(0, Math.min(100, usage.usedPercentage))
        : null;
  const threshold = usage.autoCompactThreshold ?? null;
  const tickPct =
    maxTokens !== null && threshold !== null && threshold > 0 && threshold < maxTokens
      ? (threshold / maxTokens) * 100
      : null;
  const seg = telemetry?.contextSegments ?? null;
  const usedLabel = formatContextWindowTokens(usedTokens);
  const maxLabel = maxTokens !== null ? formatContextWindowTokens(maxTokens) : null;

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
        ? [
            {
              key: "total",
              pct: usedPct,
              cls: usedPct >= 90 ? "bg-error" : usedPct >= 80 ? "bg-warning" : "bg-blue-500",
            },
          ]
        : [];

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <div
            tabIndex={0}
            className="flex flex-col gap-2 rounded-xl border border-border/60 bg-muted/40 px-2.5 py-2 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring dark:border-white/[0.08] dark:bg-white/[0.04]"
          />
        }
      >
        <div className="flex items-center justify-between gap-2 text-xs">
          <span className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
            <LayersIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <span className="truncate">{gt("Context window")}</span>
          </span>
          <span className="shrink-0 tabular-nums text-foreground">
            {usedPct !== null ? (
              <>
                <span className="font-semibold">{usedPct.toFixed(1)}%</span>{" "}
                <span className="text-2xs text-muted-foreground">
                  ({usedLabel} / {maxLabel})
                </span>
              </>
            ) : (
              <span className="text-2xs text-muted-foreground">{usedLabel}</span>
            )}
          </span>
        </div>
        <div
          aria-hidden
          className="relative flex h-1.5 w-full overflow-hidden rounded-full bg-muted-foreground/20"
        >
          {segments.map((entry) => (
            <span
              key={entry.key}
              className={cn(
                "h-full shrink-0 border-r border-background/70 last:border-r-0",
                entry.cls,
              )}
              style={{ width: `${entry.pct}%` }}
            />
          ))}
          {tickPct !== null ? (
            <span
              className="absolute inset-y-0 w-px bg-foreground/80"
              style={{ left: `clamp(1px, ${tickPct}%, calc(100% - 1px))` }}
            />
          ) : null}
        </div>
      </TooltipTrigger>
      <TooltipPopup side="left" sideOffset={12}>
        <div className="flex flex-col gap-0.5">
          <span className="text-foreground">
            {usedPct !== null
              ? gt("Context: {used}% used", { used: Math.round(usedPct) })
              : gt("Context: {usedTokens} tokens used", { usedTokens: usedLabel })}
          </span>
          {maxTokens !== null ? (
            <span className="text-muted-foreground">
              {gt("{used} of {max} tokens", {
                used: usedTokens.toLocaleString(locale),
                max: maxTokens.toLocaleString(locale),
              })}
            </span>
          ) : null}
          {threshold !== null && threshold > 0 ? (
            <span className="text-muted-foreground">
              {formatContextWindowCompactionMessage(threshold, m)}
            </span>
          ) : null}
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}

function QuotaMiniCard({
  label,
  left,
  tick,
  resetLabel,
  tooltip,
  valueText,
  ariaValue,
  neutral,
}: {
  readonly label: string;
  readonly left: number;
  readonly tick: number | null;
  readonly resetLabel: string | null;
  readonly tooltip: ReactNode;
  readonly valueText?: string;
  readonly ariaValue?: string;
  readonly neutral?: boolean;
}) {
  const gt = useGT();
  const tone = neutral ? null : quotaTone(left);
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Link
            to="/usage"
            aria-label={ariaValue ?? gt("{label}: {left}% left", { label, left })}
            className="flex flex-col gap-1.5 rounded-xl border border-border/60 bg-muted/40 px-2.5 py-2 outline-none transition-colors hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring dark:border-white/[0.08] dark:bg-white/[0.04] dark:hover:bg-white/[0.08]"
          />
        }
      >
        <div className="flex items-baseline justify-between gap-2 text-xs">
          <span className="truncate font-medium text-muted-foreground">{label}</span>
          <span
            className={cn(
              "shrink-0 font-semibold tabular-nums",
              tone === "error"
                ? "text-error-foreground"
                : tone === "warning"
                  ? "text-warning-foreground"
                  : "text-foreground",
            )}
          >
            {valueText ?? `${left}%`}
          </span>
        </div>
        <div
          aria-hidden
          className="relative h-1.5 w-full overflow-hidden rounded-full bg-muted-foreground/20"
        >
          {left > 0 ? (
            <span
              className={cn(
                "absolute inset-y-0 left-0 rounded-full",
                tone === "error" ? "bg-error" : tone === "warning" ? "bg-warning" : "bg-success/90",
              )}
              style={{ width: `max(${left}%, 4px)` }}
            />
          ) : null}
          {tick !== null ? (
            <span
              className="absolute inset-y-0 w-px -translate-x-1/2 bg-foreground/75"
              style={{ left: `clamp(1px, ${tick}%, calc(100% - 1px))` }}
            />
          ) : null}
        </div>
        {resetLabel ? (
          <span className="truncate text-3xs text-muted-foreground">{resetLabel}</span>
        ) : null}
      </TooltipTrigger>
      <TooltipPopup side="left" sideOffset={12}>
        <div className="flex flex-col gap-0.5">
          {tooltip}
          <span className="text-muted-foreground">{gt("Open usage")}</span>
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}

function WindowQuotaMiniCard({
  window,
  now,
  accountLabel,
  remainingBalanceUsd,
  totalBalanceUsd,
  unlimited,
}: {
  readonly window: ServerProviderUsageWindow;
  readonly now: number;
  readonly accountLabel?: string;
  readonly remainingBalanceUsd?: number;
  readonly totalBalanceUsd?: number;
  readonly unlimited?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const left = remainingPercent(window);
  const pace = paceOf(window, now);
  const timeLeft = paceRemainingPercent(window, now);
  const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
  const resetDuration =
    window.resetsAt && resetsAt > now ? formatDuration(resetsAt - now, m) : null;
  const balanceText = unlimited
    ? gt("Unlimited")
    : formatQuotaBalancePair({ remainingBalanceUsd, totalBalanceUsd }, locale);
  return (
    <QuotaMiniCard
      label={window.label}
      left={unlimited ? 100 : left}
      tick={unlimited ? null : timeLeft}
      resetLabel={resetDuration}
      {...(balanceText !== null ? { valueText: balanceText } : {})}
      {...(unlimited
        ? { ariaValue: gt("{label}: Unlimited", { label: window.label }), neutral: true }
        : balanceText !== null
          ? { ariaValue: gt("{label}: {balance}", { label: window.label, balance: balanceText }) }
          : {})}
      tooltip={
        <>
          <span className="text-foreground">
            {unlimited
              ? gt("{label}: Unlimited", { label: window.label })
              : balanceText !== null
                ? gt("{label}: {balance}", { label: window.label, balance: balanceText })
                : gt("{label}: {left}% left", { label: window.label, left })}
          </span>
          {accountLabel ? <span className="text-muted-foreground">{accountLabel}</span> : null}
          {pace && timeLeft !== null ? (
            <span className="text-muted-foreground">
              {m(PACE_LABEL[pace])} · {gt("{timeLeft}% of the window left", { timeLeft })}
            </span>
          ) : null}
          {window.resetsAt && resetsAt > now && resetDuration ? (
            <span className="text-muted-foreground">
              {gt("Resets in {duration} · {time}", {
                duration: resetDuration,
                time: formatUpcomingTimestamp(window.resetsAt, timestampFormat, now, undefined, m),
              })}
            </span>
          ) : null}
        </>
      }
    />
  );
}

function PoolQuotaMiniCard({
  window,
  now,
}: {
  readonly window: LimitPoolWindow;
  readonly now: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const left = window.remainingPercent;
  const accounts = window.members.length;
  const from = poolSources(window);
  const sourceLabels = [...from.hubs, ...(from.signedIn ? [gt("Signed-in accounts")] : [])];
  const next = nextPoolReset(window, now);
  const resetsAt = next?.member.window.resetsAt;
  const reset =
    next && resetsAt
      ? {
          duration: formatDuration(next.at - now, m),
          time: formatUpcomingTimestamp(resetsAt, timestampFormat, now, undefined, m),
        }
      : null;
  return (
    <QuotaMiniCard
      label={window.label}
      left={left}
      tick={window.paceRemainingPercent}
      resetLabel={reset?.duration ?? null}
      tooltip={
        <>
          <span className="text-foreground">
            {accounts > 1
              ? gt("{label}: {left}% left across {accounts} accounts", {
                  label: window.label,
                  left,
                  accounts,
                })
              : gt("{label}: {left}% left", { label: window.label, left })}
          </span>
          {window.pace ? (
            <span className="text-muted-foreground">{m(PACE_LABEL[window.pace])}</span>
          ) : null}
          {next && reset ? (
            <span className="text-muted-foreground">
              {accounts > 1
                ? gt("+{percent}% in {duration} · {time}", {
                    percent: next.restoresPercent,
                    ...reset,
                  })
                : gt("Resets in {duration} · {time}", reset)}
            </span>
          ) : null}
          {sourceLabels.length > 0 ? (
            <span className="text-muted-foreground">
              {gt("From {sources}", { sources: sourceLabels.join(", ") })}
            </span>
          ) : null}
        </>
      }
    />
  );
}

function InstanceQuotaSection({
  limits,
  now,
  compact,
}: {
  readonly limits: ServerProviderUsageLimits;
  readonly now: number;
  readonly compact: boolean;
}) {
  const m = useMessages();
  const notice = limitsNotice(limits, m);
  if (notice) {
    return (
      <div>
        <p className="text-xs text-muted-foreground">{notice}</p>
        {limits.unavailable?.actionUrl ? (
          <UsageVerificationActions url={limits.unavailable.actionUrl} showCopy={false} />
        ) : null}
      </div>
    );
  }
  return (
    <div className={cn("grid gap-1.5", compact ? "grid-cols-2" : "grid-cols-2")}>
      {limits.windows.map((window) => (
        <WindowQuotaMiniCard key={window.id} window={window} now={now} />
      ))}
    </div>
  );
}

export function ThreadTelemetryHud({
  providerInstanceId = null,
  model = null,
  providers = [],
  sources = [],
  contextWindow = null,
  telemetry = null,
  threadRef = null,
  layout = "panel",
  showContext = true,
  showQuotas = true,
}: Partial<ThreadDetailsUsageInput> & {
  readonly layout?: "panel" | "wide";
  readonly showContext?: boolean;
  readonly showQuotas?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const nowMinute = useNowMinute();
  const now = Date.parse(`${nowMinute}:00Z`);
  const liveTelemetry = useLiveTurnTelemetry({
    threadRef,
    telemetry,
    contextWindow,
    model,
  });
  const resolved = showQuotas
    ? resolveThreadDetailsLimits(providerInstanceId, model, providers, sources, now)
    : null;
  const provider = providers.find(({ instanceId }) => instanceId === providerInstanceId);
  const quotas = showQuotas ? resolveThreadHttpQuotas(provider ?? providerInstanceId, sources) : [];
  const showTelemetry = hasTurnTelemetryData(liveTelemetry);
  const visibleContextWindow = showContext ? contextWindow : null;

  if (!showTelemetry && visibleContextWindow === null && !resolved && quotas.length === 0) {
    return null;
  }

  const runningCount = liveTelemetry?.runningCount ?? 0;
  const tpsValue = liveTelemetry?.tps ?? null;
  const ttftValue = liveTelemetry?.ttftSeconds ?? null;
  const cacheValue = liveTelemetry?.cacheHitPercent ?? null;
  const costText = formatTelemetryUsdCost(
    liveTelemetry?.turnCostUsd ?? null,
    liveTelemetry?.turnCostCurrency ?? null,
  );

  const body = (
    <div className="space-y-2" data-thread-telemetry-hud>
      {showTelemetry ? (
        <>
          <div className="flex items-center justify-between gap-2 px-0.5 text-xs">
            <span className="flex items-center gap-1.5 font-medium text-muted-foreground">
              <span
                aria-hidden
                className={cn(
                  "size-2 rounded-full",
                  runningCount > 0 ? "bg-success" : "bg-muted-foreground/60",
                )}
              />
              <span>{gt("{count} running", { count: runningCount })}</span>
            </span>
            {liveTelemetry.measuredModel ? (
              <span className="truncate text-2xs text-muted-foreground">
                {liveTelemetry.measuredModel}
              </span>
            ) : null}
          </div>

          <div
            className={cn(
              "grid gap-1.5",
              layout === "wide" ? "grid-cols-2 sm:grid-cols-4" : "grid-cols-2",
            )}
          >
            <MetricTile
              label={gt("Live speed")}
              icon={
                <span
                  aria-hidden
                  className={cn(
                    "inline-block size-2 rounded-full",
                    tpsValue !== null ? "bg-success" : "bg-muted-foreground/50",
                  )}
                />
              }
              value={tpsValue !== null ? `${Math.round(tpsValue)}` : "-"}
              unit={tpsValue !== null ? gt("tok/s") : undefined}
              highlight={tpsValue !== null}
            />
            <MetricTile
              label={gt("First token")}
              icon={<Clock3Icon className="size-3" aria-hidden />}
              value={ttftValue !== null ? ttftValue.toFixed(1) : "-"}
              unit={ttftValue !== null ? gt("s", { $context: "seconds abbreviation" }) : undefined}
            />
            <MetricTile
              label={gt("Cache hit")}
              icon={<LayersIcon className="size-3" aria-hidden />}
              value={cacheValue !== null ? `${cacheValue.toFixed(1)}%` : "-"}
              highlight={cacheValue !== null && cacheValue >= 50}
            />
            <MetricTile
              label={gt("Turn cost")}
              icon={<DollarSignIcon className="size-3" aria-hidden />}
              value={costText}
            />
          </div>
        </>
      ) : null}

      {visibleContextWindow !== null ? (
        <ContextSegmentsCard usage={visibleContextWindow} telemetry={liveTelemetry} />
      ) : null}

      {resolved || quotas.length > 0 ? (
        <div className="space-y-1.5">
          {resolved?.kind === "instance" && provider?.driver === "antigravity" ? (
            <div className="space-y-0.5 px-0.5">
              <p className="text-xs font-medium text-foreground">
                {providerReportedQuotaTitle("Antigravity", m)}
              </p>
              {resolved.limits.windows.length > 0 ? (
                <ProviderReportedCheck checkedAt={resolved.limits.checkedAt} />
              ) : null}
            </div>
          ) : null}

          {resolved?.kind === "estimate" ? (
            <div className="rounded-xl border border-border/60 bg-muted/40 px-2.5 py-2 dark:border-white/[0.08] dark:bg-white/[0.04]">
              <LocalUsageEstimate estimate={resolved.estimate} />
            </div>
          ) : resolved?.kind === "pool" ? (
            <div className="grid grid-cols-2 gap-1.5">
              {resolved.windows.map((window) => (
                <PoolQuotaMiniCard key={window.id} window={window} now={now} />
              ))}
            </div>
          ) : resolved?.kind === "instance" &&
            (quotas.length === 0 || limitsNotice(resolved.limits, m) === null) ? (
            <InstanceQuotaSection limits={resolved.limits} now={now} compact={layout === "panel"} />
          ) : null}

          {quotas.length > 0 ? (
            <div className="grid grid-cols-2 gap-1.5">
              {quotas.map(
                ({
                  key,
                  accountLabel,
                  window,
                  remainingBalanceUsd,
                  totalBalanceUsd,
                  unlimited,
                }) => (
                  <WindowQuotaMiniCard
                    key={key}
                    window={window}
                    now={now}
                    accountLabel={accountLabel}
                    {...(remainingBalanceUsd !== undefined ? { remainingBalanceUsd } : {})}
                    {...(totalBalanceUsd !== undefined ? { totalBalanceUsd } : {})}
                    {...(unlimited ? { unlimited } : {})}
                  />
                ),
              )}
            </div>
          ) : null}

          {resolved?.kind === "linkIssue" &&
          (quotas.length === 0 || resolved.issue !== "missing") ? (
            <p className="text-xs text-muted-foreground">
              {quotaLinkIssueLabel(resolved.issue, m)}
            </p>
          ) : null}
          {resolved?.kind === "pool" && resolved.incomplete ? (
            <p className="text-xs text-muted-foreground">
              <T>Some accounts that may serve this model have unread quotas.</T>
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );

  if (layout === "wide") {
    return <div className="p-3">{body}</div>;
  }

  return (
    <ThreadDetailsSection
      headingId="thread-details-telemetry-heading"
      title={gt("Telemetry and quotas")}
      showHeading={false}
    >
      <div className="px-2 pb-1">{body}</div>
    </ThreadDetailsSection>
  );
}

function ThreadTelemetryFloatingPillWhenLimitsPresent(
  props: Partial<ThreadDetailsUsageInput> & { readonly bottom: number },
) {
  const nowMinute = useNowMinute();
  const now = Date.parse(`${nowMinute}:00Z`);
  const resolved = resolveThreadDetailsLimits(
    props.providerInstanceId ?? null,
    props.model ?? null,
    props.providers ?? [],
    props.sources ?? [],
    now,
  );
  const provider = (props.providers ?? []).find(
    ({ instanceId }) => instanceId === (props.providerInstanceId ?? null),
  );
  const quotas = resolveThreadHttpQuotas(
    provider ?? props.providerInstanceId ?? null,
    props.sources ?? [],
  );
  if (!resolved && quotas.length === 0) {
    return null;
  }
  return <ThreadTelemetryFloatingPillContent {...props} />;
}

export function ThreadTelemetryFloatingPill(
  props: Partial<ThreadDetailsUsageInput> & { readonly bottom: number },
) {
  const showTelemetry = hasTurnTelemetryData(props.telemetry ?? null);
  if (!showTelemetry && (props.contextWindow ?? null) === null) {
    return <ThreadTelemetryFloatingPillWhenLimitsPresent {...props} />;
  }
  return <ThreadTelemetryFloatingPillContent {...props} />;
}

function ThreadTelemetryFloatingPillContent({
  bottom,
  providerInstanceId = null,
  model = null,
  providers = [],
  sources = [],
  contextWindow = null,
  telemetry = null,
  threadRef = null,
}: Partial<ThreadDetailsUsageInput> & { readonly bottom: number }) {
  const gt = useGT();
  const liveTelemetry = useLiveTurnTelemetry({
    threadRef,
    telemetry,
    contextWindow,
    model,
  });

  const runningCount = liveTelemetry?.runningCount ?? 0;
  const tpsText =
    liveTelemetry?.tps != null ? gt("{tps} t/s", { tps: Math.round(liveTelemetry.tps) }) : null;
  const ttftText =
    liveTelemetry?.ttftSeconds != null
      ? gt("{seconds}s", { seconds: liveTelemetry.ttftSeconds.toFixed(1) })
      : null;
  const cacheText =
    liveTelemetry?.cacheHitPercent != null ? `${liveTelemetry.cacheHitPercent.toFixed(1)}%` : null;
  const ctxPct = liveTelemetry?.contextUsedPercent ?? contextWindow?.usedPercentage ?? null;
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
  const pillParts: ReadonlyArray<{ readonly key: string; readonly node: ReactNode }> = [
    ...(tpsText !== null
      ? [{ key: "tps", node: <span className="font-semibold text-success">{tpsText}</span> }]
      : []),
    ...(ttftText !== null ? [{ key: "ttft", node: <span>{ttftText}</span> }] : []),
    ...(cacheText !== null
      ? [{ key: "cache", node: <span className="font-semibold text-success">{cacheText}</span> }]
      : []),
    ...(ctxPct !== null
      ? [
          {
            key: "ctx",
            node: (
              <span className="inline-flex items-center gap-1">
                <ContextRingIcon percent={ctxPct} />
                <span>{Math.round(ctxPct)}%</span>
              </span>
            ),
          },
        ]
      : []),
  ];

  return (
    <div
      className="pointer-events-none absolute right-3 z-25 hidden sm:block"
      style={{ bottom }}
      data-chat-telemetry-corner
    >
      <div className="pointer-events-auto flex items-center gap-2">
        <span className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground drop-shadow-xs">
          <span
            aria-hidden
            className={cn(
              "size-2 rounded-full",
              runningCount > 0 ? "bg-success" : "bg-muted-foreground/70",
            )}
          />
          <span>{gt("{count} running", { count: runningCount })}</span>
        </span>
        <Popover>
          <PopoverTrigger
            render={
              <Button variant="glass" size="xs" data-chat-telemetry-pill aria-label={summaryLabel}>
                <span className="flex items-center gap-1.5 tabular-nums">
                  {pillParts.length > 0 ? (
                    pillParts.map((part, index) => (
                      <span key={part.key} className="inline-flex items-center gap-1.5">
                        {index > 0 ? (
                          <span className="text-muted-foreground/50" aria-hidden>
                            |
                          </span>
                        ) : null}
                        {part.node}
                      </span>
                    ))
                  ) : (
                    <span className="text-muted-foreground">-</span>
                  )}
                </span>
              </Button>
            }
          />
          <PopoverPopup side="top" align="end" sideOffset={8} padding="none">
            <div className="w-[min(27.5rem,calc(100vw-2rem))]">
              <ThreadTelemetryHud
                providerInstanceId={providerInstanceId}
                model={model}
                providers={providers}
                sources={sources}
                contextWindow={contextWindow}
                telemetry={liveTelemetry}
                layout="wide"
              />
            </div>
          </PopoverPopup>
        </Popover>
      </div>
    </div>
  );
}
