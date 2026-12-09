import type { ServerProviderUsageEstimate } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const MIN_CALIBRATION_CYCLES = 3;

export type AntigravityQuotaOutcome = "success" | "exhausted" | "transient" | "ambiguous";
export type AntigravityRetrySource = "absolute" | "relative";

export interface AntigravityQuotaObservation {
  readonly startedAt: number;
  readonly observedAt: number;
  readonly calls: number;
  readonly tokens: number;
  readonly complete: boolean;
  readonly outcome: AntigravityQuotaOutcome;
  readonly retryAt: number | null;
  readonly retrySource: AntigravityRetrySource | null;
}

interface Boundary {
  readonly earliest: number;
  readonly latest: number;
  readonly firstBlockAt: number;
}

interface Episode {
  readonly firstBlock: AntigravityQuotaObservation;
  readonly lastBlock: AntigravityQuotaObservation;
  readonly retry: AntigravityQuotaObservation | undefined;
  readonly clockConsistent: boolean;
}

interface Cycle {
  readonly boundary: Boundary | undefined;
  readonly observations: ReadonlyArray<AntigravityQuotaObservation>;
  readonly episode: Episode | undefined;
  readonly nextBoundary?: Boundary;
}

function median(values: ReadonlyArray<number>) {
  const sorted = values.toSorted((a, b) => a - b);
  return (
    (sorted[Math.floor((sorted.length - 1) / 2)]! + sorted[Math.floor(sorted.length / 2)]!) / 2
  );
}

function recoveryBoundary(episode: Episode, success: AntigravityQuotaObservation): Boundary {
  const earliest = episode.lastBlock.observedAt;
  const latest = success.startedAt;
  const direct = episode.retry?.retryAt;
  const clock =
    episode.clockConsistent &&
    episode.retry?.retrySource === "absolute" &&
    direct != null &&
    direct >= earliest &&
    direct <= latest
      ? direct
      : undefined;
  return {
    earliest: clock ?? earliest,
    latest: clock ?? latest,
    firstBlockAt: episode.firstBlock.observedAt,
  };
}

function recoveries(observations: ReadonlyArray<AntigravityQuotaObservation>) {
  const cycles: Array<Cycle> = [];
  let boundary: Boundary | undefined;
  let episode: Episode | undefined;
  let samples: Array<AntigravityQuotaObservation> = [];
  for (const observation of observations) {
    if (observation.outcome === "exhausted") {
      const retry =
        observation.retryAt != null && observation.retryAt > observation.observedAt
          ? observation
          : undefined;
      const priorClock = episode?.retry?.retrySource === "absolute" ? episode.retry.retryAt : null;
      const newClock = retry?.retrySource === "absolute" ? retry.retryAt : null;
      const clockConsistent =
        (episode?.clockConsistent ?? true) &&
        (priorClock === null || newClock === null || Math.abs(priorClock - newClock) <= MINUTE);
      if (episode === undefined) samples.push(observation);
      episode = {
        firstBlock: episode?.firstBlock ?? observation,
        lastBlock: observation,
        retry:
          newClock !== null || priorClock === null ? (retry ?? episode?.retry) : episode?.retry,
        clockConsistent,
      };
      continue;
    }
    if (
      episode !== undefined &&
      observation.outcome === "success" &&
      observation.startedAt >= episode.lastBlock.observedAt
    ) {
      const nextBoundary = recoveryBoundary(episode, observation);
      cycles.push({ boundary, observations: samples, episode, nextBoundary });
      boundary = nextBoundary;
      episode = undefined;
      samples = [];
    }
    if (episode === undefined) {
      samples.push(observation);
    } else if (observation.calls > 0 || observation.tokens > 0) {
      // Work already in flight can finish after a block. It widens the threshold and cannot prove recovery.
      samples.push({ ...observation, complete: false });
    }
  }
  return { ended: cycles, current: { boundary, observations: samples, episode } satisfies Cycle };
}

const midpoint = (boundary: Boundary) => (boundary.earliest + boundary.latest) / 2;

function repeatablePeriod(boundaries: ReadonlyArray<Boundary>): number | undefined {
  const recent = boundaries.slice(-4);
  if (recent.length < 3) return undefined;
  const intervals = recent.slice(1).map((boundary, i) => midpoint(boundary) - midpoint(recent[i]!));
  const period = median(intervals);
  if (period < 30 * MINUTE || period > 7 * DAY) return undefined;
  const tolerance = Math.max(MINUTE, Math.min(10 * MINUTE, period * 0.05));
  if (
    recent.some((boundary) => boundary.latest - boundary.earliest > tolerance) ||
    intervals.some((interval) => Math.abs(interval - period) > tolerance)
  )
    return undefined;
  // Identical blocking and recovery offsets also fit a rolling wait; require varied blocking times.
  const blockingLeads = recent.map((boundary) => midpoint(boundary) - boundary.firstBlockAt);
  if (Math.max(...blockingLeads) - Math.min(...blockingLeads) <= 2 * tolerance) return undefined;
  return period;
}

function partitionCycle(cycle: Cycle, period: number | undefined) {
  const boundary = cycle.boundary;
  const end = cycle.episode?.firstBlock.observedAt ?? cycle.observations.at(-1)?.observedAt;
  if (boundary === undefined || end === undefined) return { current: cycle, earlier: [] };
  const earlier: Array<ReadonlyArray<AntigravityQuotaObservation>> = [];
  let current = cycle;
  if (period !== undefined) {
    const origin = midpoint(boundary);
    const index = Math.max(0, Math.floor((end - origin) / period));
    if (index > 0) {
      const groups = new Map<number, Array<AntigravityQuotaObservation>>();
      for (const observation of cycle.observations) {
        const first = Math.max(0, Math.floor((observation.startedAt - origin) / period));
        const last = Math.max(0, Math.floor((observation.observedAt - origin) / period));
        if (first !== last) continue;
        const group = groups.get(first) ?? [];
        group.push(observation);
        groups.set(first, group);
      }
      for (const [key, sample] of groups) if (key < index) earlier.push(sample);
      current = {
        ...cycle,
        boundary: {
          ...boundary,
          earliest: boundary.earliest + index * period,
          latest: boundary.latest + index * period,
        },
        observations: groups.get(index) ?? [],
      };
    }
  }
  return { current, earlier };
}

type Metric = "tokens" | "calls";

const sum = (observations: ReadonlyArray<AntigravityQuotaObservation>, metric: Metric) =>
  observations.reduce((total, observation) => total + observation[metric], 0);

function samplesFor(cycles: ReadonlyArray<Cycle>, metric: Metric) {
  const samples = cycles.flatMap(({ boundary, observations, episode, nextBoundary }) => {
    if (
      boundary === undefined ||
      episode === undefined ||
      boundary.latest - boundary.earliest > HOUR ||
      episode.firstBlock.observedAt - boundary.latest > 7 * DAY ||
      (metric === "tokens" && observations.some((sample) => !sample.complete))
    )
      return [];
    const observedMass = sum(observations, metric);
    if (observedMass <= 0) return [];
    const priorMasses = observations
      .filter((sample) => sample.outcome === "success" && sample[metric] > 0)
      .map((sample) => sample[metric]);
    if (priorMasses.length === 0) return [];
    const reset =
      nextBoundary !== undefined
        ? midpoint(nextBoundary)
        : episode.clockConsistent && episode.retry?.retrySource === "absolute"
          ? episode.retry.retryAt
          : undefined;
    const interval = reset == null ? undefined : reset - midpoint(boundary);
    return [{ observedMass, upper: observedMass + median(priorMasses), interval }];
  });
  const intervals = samples.flatMap(({ interval }) =>
    interval === undefined || interval <= 0 ? [] : [interval],
  );
  if (intervals.length === 0) return samples;
  const comparableInterval = median(intervals);
  return samples.filter(
    ({ interval }) =>
      interval === undefined ||
      (interval >= 0.75 * comparableInterval && interval <= 1.25 * comparableInterval),
  );
}

const percent = (mass: number, capacity: number) =>
  Math.round(Math.min(100, (100 * mass) / capacity));
const iso = (instant: number) => DateTime.formatIso(DateTime.makeUnsafe(instant));

export interface AntigravityUsageCalibration {
  readonly windowDurationMs: number | undefined;
  readonly medianTokensToExhaustion?: number;
  readonly medianCallsToExhaustion?: number;
}

export function calibrateAntigravityUsage(
  observations: ReadonlyArray<AntigravityQuotaObservation>,
  modelFamily: string,
  now: number,
): { estimate: ServerProviderUsageEstimate; calibration?: AntigravityUsageCalibration } {
  const { ended, current } = recoveries(observations);
  const cycles = [...ended, current];
  const period = repeatablePeriod(
    cycles.flatMap(({ boundary }) => (boundary === undefined ? [] : [boundary])),
  );
  const windows = cycles.map((cycle) => partitionCycle(cycle, period));
  const active = windows.at(-1)!.current;
  const scoped = windows.map(({ current }) => current);
  const eligibleCalls = modelFamily ? samplesFor(scoped, "calls") : [];
  const tokenCoverage = active.observations.every((observation) => observation.complete);
  const eligibleTokens = modelFamily && tokenCoverage ? samplesFor(scoped, "tokens") : [];
  const useTokens = eligibleTokens.length >= MIN_CALIBRATION_CYCLES;
  const metric = useTokens ? "tokens" : "calls";
  const samples = useTokens ? eligibleTokens : eligibleCalls;
  const localTokens = sum(active.observations, "tokens");
  const localCalls = sum(active.observations, "calls");
  const updatedAt = observations.at(-1)?.observedAt ?? now;
  const direct = active.episode?.retry?.retryAt;
  const observedRetry = observations.at(-1)?.retryAt;
  const retryAt = direct != null && direct > now ? direct : observedRetry;
  const nextBoundary =
    period === undefined || active.boundary === undefined
      ? undefined
      : Math.round((midpoint(active.boundary) + period) / MINUTE) * MINUTE;
  const reset: ServerProviderUsageEstimate["reset"] =
    retryAt != null && retryAt > now
      ? { kind: "direct", retryAfterAt: iso(retryAt) }
      : nextBoundary !== undefined && nextBoundary > now
        ? { kind: "estimated", estimatedResetAt: iso(nextBoundary) }
        : { kind: "unknown" };
  const base = {
    scope: "environment_local",
    confidence: "low",
    localTokens,
    localCalls,
    calibrationCycles: samples.length,
    ...(modelFamily ? { modelFamily } : {}),
    reset,
    updatedAt: iso(updatedAt),
  } as const;
  if (samples.length < MIN_CALIBRATION_CYCLES || active.boundary === undefined) {
    return { estimate: { ...base, state: "calibrating" } };
  }

  const observedLowerBound = Math.max(
    0,
    ...windows.flatMap(({ earlier }) =>
      earlier
        .filter(
          (observations) => !useTokens || observations.every((observation) => observation.complete),
        )
        .map((observations) => sum(observations, metric)),
    ),
  );
  const lower = Math.max(
    observedLowerBound,
    Math.min(...samples.map(({ observedMass }) => observedMass)),
  );
  const upper = Math.max(...samples.map(({ upper }) => upper));
  if (lower >= upper) return { estimate: { ...base, state: "calibrating" } };
  const capacity = Math.max(lower, median(samples.map(({ observedMass }) => observedMass)));
  const mass = useTokens ? localTokens : localCalls;
  return {
    estimate: {
      ...base,
      state: active.episode === undefined ? "estimated" : "exhausted",
      confidence: useTokens && period !== undefined ? "medium" : "low",
      usedPercent: percent(mass, capacity),
      minPercent: percent(mass, upper),
      maxPercent: percent(mass, lower),
    },
    calibration: {
      windowDurationMs: period,
      ...(useTokens
        ? { medianTokensToExhaustion: capacity }
        : { medianCallsToExhaustion: capacity }),
    },
  };
}

export function estimateAntigravityUsage(
  observations: ReadonlyArray<AntigravityQuotaObservation>,
  modelFamily: string,
  now: number,
): ServerProviderUsageEstimate {
  return calibrateAntigravityUsage(observations, modelFamily, now).estimate;
}
