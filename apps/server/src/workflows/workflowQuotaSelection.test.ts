import { ProviderDriverKind } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import {
  selectQuotaCandidate,
  type QuotaCandidate,
  type QuotaReading,
  type QuotaSnapshot,
} from "./workflowQuotaSelection.ts";

const now = Date.parse("2026-11-29T12:00:00.000Z");
const at = (minutes: number) => DateTime.formatIso(DateTime.makeUnsafe(now + minutes * 60_000));
const claude = ProviderDriverKind.make("claudeAgent");
const first = { instanceId: "first", model: "claude-opus" };
const second = { instanceId: "second", model: "claude-opus" };
const high = {
  ...first,
  options: [{ id: "effort", value: "high" }],
  when: "surplus",
} as const;
const session = { id: "five_hour", kind: "session", usedPercent: 10 } as const;
const weekly = {
  id: "seven_day",
  kind: "weekly",
  usedPercent: 40,
  windowDurationMins: 10_080,
  resetsAt: at(5_040),
} as const;
const monthly = {
  id: "monthly",
  kind: "monthly",
  usedPercent: 45,
  windowDurationMins: 43_200,
  resetsAt: at(21_600),
} as const;
const native = (
  instanceId: string,
  windows: QuotaReading["windows"],
  checkedAt: string | null = at(0),
): QuotaSnapshot[number] => ({
  instanceId,
  driver: claude,
  status: windows.length > 0 ? "known" : "unknown",
  checkedAt,
  windows,
});
const pool = (
  ...readings: readonly {
    readonly windows: QuotaReading["windows"];
    readonly models?: readonly string[];
    readonly checkedAt?: string;
  }[]
) => ({
  ...native("first", []),
  status: "known" as const,
  pool: {
    incomplete: false,
    readings: readings.map((reading) => ({
      driver: claude,
      count: 1,
      checkedAt: at(0),
      ...reading,
    })),
  },
});

it.each([
  {
    name: "honors order when both candidates qualify",
    windows: [session, weekly],
    expected: first,
  },
  {
    name: "skips exhausted windows with no reset",
    windows: [{ ...weekly, usedPercent: 100, resetsAt: undefined }],
    expected: second,
  },
  {
    name: "ignores a spent window once it has reset",
    windows: [{ ...session, usedPercent: 100, resetsAt: at(0) }],
    expected: first,
  },
  {
    name: "keeps a short cooldown active until its timestamp",
    windows: [{ ...session, usedPercent: 100, resetsAt: at(2) }],
    expected: second,
  },
  {
    name: "skips short windows at the threshold",
    windows: [{ ...session, usedPercent: 90 }],
    expected: second,
  },
  {
    name: "deprioritizes weekly usage ahead of pace",
    windows: [{ ...weekly, usedPercent: 66 }],
    expected: second,
  },
  {
    name: "accepts usage at the upper pace margin",
    windows: [{ ...weekly, usedPercent: 65 }],
    expected: first,
  },
  {
    name: "deprioritizes monthly usage ahead of pace",
    windows: [{ ...monthly, usedPercent: 66 }],
    expected: second,
  },
])("$name", ({ windows, expected }) => {
  expect(
    selectQuotaCandidate(
      [first, second],
      [native("first", windows), native("second", [session])],
      now,
    ),
  ).toMatchObject({ outcome: "selected", candidate: expected });
});

it("honors all three overrides and falls back to the first non-exhausted ordinary candidate", () => {
  const snapshot = [
    native(
      "first",
      [
        { ...session, usedPercent: 89 },
        { ...weekly, usedPercent: 56 },
      ],
      at(-10),
    ),
    native("second", [{ ...weekly, usedPercent: 70 }]),
  ];
  expect(
    selectQuotaCandidate([first, second], snapshot, now, { sessionThresholdPercent: 88 }),
  ).toMatchObject({ candidate: first, reason: expect.stringContaining("short window") });
  expect(
    selectQuotaCandidate([first, second], snapshot, now, { aheadMarginPercent: 5 }),
  ).toMatchObject({ candidate: first, reason: expect.stringContaining("running ahead") });
  expect(
    selectQuotaCandidate([first, second], snapshot, now, { maxAgeMs: 5 * 60_000 }),
  ).toMatchObject({ candidate: first, reason: expect.stringContaining("unknown or stale") });
});

it.each([
  {
    name: "every long window is below elapsed pace",
    windows: [session, weekly, monthly],
    expected: high,
  },
  {
    name: "a long window is exactly on pace",
    windows: [weekly, { ...monthly, usedPercent: 50 }],
    expected: first,
  },
  {
    name: "a long window has no duration",
    windows: [weekly, { ...monthly, windowDurationMins: undefined }],
    expected: first,
  },
  { name: "there are only short windows", windows: [session], expected: first },
  { name: "nothing was reported", windows: [], expected: first },
  {
    name: "the reading is stale even though it reported exhaustion",
    windows: [{ ...weekly, usedPercent: 100 }],
    checkedAt: at(-16),
    expected: first,
  },
])("surplus requires fresh evidence when $name", ({ windows, checkedAt, expected }) => {
  expect(
    selectQuotaCandidate<QuotaCandidate>([high, first], [native("first", windows, checkedAt)], now),
  ).toMatchObject({ outcome: "selected", candidate: expected });
});

it("requires short-window headroom for surplus", () => {
  expect(selectQuotaCandidate([high], [native("first", [session])], now)).toMatchObject({
    outcome: "unavailable",
    earliestRecoveryAt: null,
  });
  expect(
    selectQuotaCandidate([high], [native("first", [{ ...session, usedPercent: 95 }, weekly])], now),
  ).toMatchObject({
    outcome: "unavailable",
  });
});

it("applies Claude scoped weekly windows and explicit model and provider scopes", () => {
  const scoped = [
    session,
    { ...weekly, id: "seven_day_opus", usedPercent: 100 },
    { ...weekly, modelIds: ["model-a"], usedPercent: 100 },
    { ...monthly, providerIds: ["vendor"], usedPercent: 100 },
  ];
  const snapshot = [native("first", scoped)];
  for (const model of ["claude-opus", "model-a", "vendor/model-b"]) {
    expect(selectQuotaCandidate([{ ...first, model }], snapshot, now).outcome).toBe("unavailable");
  }
  expect(selectQuotaCandidate([{ ...first, model: "claude-sonnet" }], snapshot, now).outcome).toBe(
    "selected",
  );
});

it("does not apply the optional Codex credit cap on top of the subscription windows", () => {
  const credit = { ...monthly, id: "individual", usedPercent: 100 };
  const codex = {
    ...native("first", []),
    driver: ProviderDriverKind.make("codex"),
    status: "known" as const,
  };
  expect(selectQuotaCandidate([first], [{ ...codex, windows: [credit] }], now).outcome).toBe(
    "unavailable",
  );
  expect(
    selectQuotaCandidate(
      [first],
      [{ ...codex, windows: [credit, { ...weekly, id: "primary" }] }],
      now,
    ).outcome,
  ).toBe("selected");
});

it("selects Claude subscription surplus independently of the optional paid overage limit", () => {
  const overage = { ...monthly, id: "monthly_spend", usedPercent: 100 };
  expect(selectQuotaCandidate([high], [native("first", [weekly, overage])], now)).toMatchObject({
    outcome: "selected",
    candidate: high,
  });
  expect(selectQuotaCandidate([first], [native("first", [overage])], now).outcome).toBe(
    "unavailable",
  );
});

it("uses the hub model routes and only requires one account that can run the model", () => {
  const model = { ...first, model: "claude-opus(high)[1m]" };
  const spent = { ...weekly, usedPercent: 100 };
  const oneSpent = { windows: [spent], models: ["claude-opus"] };
  const clear = { windows: [weekly], models: ["claude-opus"] };
  const otherModel = { windows: [weekly], models: ["claude-sonnet"] };
  expect(selectQuotaCandidate([model], [pool(oneSpent, clear, otherModel)], now).outcome).toBe(
    "selected",
  );
  expect(selectQuotaCandidate([model], [pool(oneSpent, otherModel)], now).outcome).toBe(
    "unavailable",
  );
  expect(selectQuotaCandidate([model], [pool(oneSpent, { windows: [] })], now).outcome).toBe(
    "selected",
  );
  const incomplete = pool(oneSpent);
  expect(
    selectQuotaCandidate(
      [model],
      [{ ...incomplete, pool: { ...incomplete.pool, incomplete: true } }],
      now,
    ),
  ).toMatchObject({ outcome: "selected", reason: expect.stringContaining("unknown") });
  expect(
    selectQuotaCandidate(
      [high],
      [pool(clear, { windows: [session], models: ["claude-opus"] })],
      now,
    ).outcome,
  ).toBe("unavailable");
});

it.each([
  { unreadModels: [], expected: "selected" },
  { unreadModels: ["devin/claude-opus"], expected: "selected" },
  { unreadModels: ["gpt-6.2-sol"], expected: "unavailable" },
  { unreadModels: ["gpt-6.2-sol(high)"], expected: "unavailable" },
])("checks surplus against unread hub models $unreadModels", ({ unreadModels, expected }) => {
  const codex = ProviderDriverKind.make("codex");
  const candidate = { ...high, model: "gpt-6.2-sol(high)[1m]" };
  const snapshot = pool({ windows: [weekly], models: ["gpt-6.2-sol"] });
  const gateway = {
    ...snapshot,
    driver: codex,
    pool: {
      ...snapshot.pool,
      unreadModels,
      readings: snapshot.pool.readings.map((reading) => ({ ...reading, driver: codex })),
    },
  };
  expect(selectQuotaCandidate([candidate], [gateway], now).outcome).toBe(expected);
});

it("computes the earliest usable account across candidates after each account's last blocker resets", () => {
  const spentSession = { ...session, usedPercent: 100 };
  const spentWeek = { ...weekly, usedPercent: 100 };
  const gateway = pool(
    {
      windows: [
        { ...spentSession, resetsAt: at(5) },
        { ...spentWeek, resetsAt: at(60) },
      ],
    },
    { windows: [{ ...spentSession, resetsAt: at(30) }, weekly] },
    { windows: [spentSession] },
  );
  const pick = (minutes: number) =>
    selectQuotaCandidate(
      [first, second],
      [gateway, native("second", [{ ...spentWeek, resetsAt: at(minutes) }])],
      now,
    );
  expect(pick(90)).toMatchObject({ outcome: "unavailable", earliestRecoveryAt: at(30) });
  expect(pick(20)).toMatchObject({ outcome: "unavailable", earliestRecoveryAt: at(20) });
  expect(selectQuotaCandidate([first], [native("first", [spentSession])], now)).toMatchObject({
    outcome: "unavailable",
    earliestRecoveryAt: null,
  });
  expect(selectQuotaCandidate([first], [], now)).toMatchObject({
    outcome: "unavailable",
    reason: expect.stringContaining("enabled or configured"),
  });
});

it("conserves weekly Devin quota by choosing the cheaper lead", () => {
  const fable = { ...first, model: "devin/claude-fable-5-2", when: "paced" } as const;
  const opus = {
    ...first,
    model: "devin/claude-opus-5-5",
    options: [{ id: "effort", value: "low" }],
  } as const;
  const snapshot = pool({
    models: [fable.model, opus.model],
    windows: [{ ...weekly, usedPercent: 44, resetsAt: at(8_640) }],
  });
  expect(selectQuotaCandidate([fable, opus], [snapshot], now)).toMatchObject({
    candidate: opus,
    reason: expect.stringContaining("weekly 56% remaining (resets in 6d), 44% used at 14% elapsed"),
  });
});

it("uses reset cards from the routed Codex account to budget for higher effort", () => {
  const codex = ProviderDriverKind.make("codex");
  const execute = { ...high, model: "gpt-6.2-sol" };
  const other = { ...second, model: "other-model" };
  const routed = {
    driver: codex,
    count: 1,
    checkedAt: at(0),
    models: [execute.model],
    windows: [
      { ...session, id: "primary", usedPercent: 70, resetsAt: at(70) },
      { ...weekly, id: "secondary", usedPercent: 80 },
    ],
    resetCredits: { availableCount: 3, nextExpiresAt: at(60) },
  };
  const unrelated = { ...routed, models: [other.model] };
  const choose = (reading: typeof routed) =>
    selectQuotaCandidate(
      [execute, other],
      [
        {
          ...native("first", []),
          driver: codex,
          pool: { incomplete: false, readings: [reading, unrelated] },
        },
        native("second", [weekly]),
      ],
      now,
    );
  expect(choose(routed)).toMatchObject({
    candidate: execute,
    reason: expect.stringContaining("3 reset cards available"),
  });
  expect(
    choose({ ...routed, resetCredits: { ...routed.resetCredits, nextExpiresAt: at(0) } }),
  ).toMatchObject({ candidate: other });
  const spent = {
    ...routed,
    windows: routed.windows.map((window) => ({ ...window, usedPercent: 100 })),
  };
  expect(choose(spent)).toMatchObject({ candidate: other });
  expect(
    selectQuotaCandidate(
      [execute],
      [{ ...native("first", spent.windows), driver: codex, resetCredits: spent.resetCredits }],
      now,
    ),
  ).toMatchObject({
    outcome: "unavailable",
    reason: expect.stringContaining("A manual reset card redemption may help"),
    earliestRecoveryAt: weekly.resetsAt,
  });
});

it("spends surplus near the weekly reset on high effort", () => {
  expect(
    selectQuotaCandidate(
      [high, first],
      [native("first", [{ ...weekly, usedPercent: 70, resetsAt: at(180) }])],
      now,
    ),
  ).toMatchObject({
    candidate: high,
    reason: expect.stringContaining("weekly 30% remaining (resets in 3h)"),
  });
});

it("ignores quota readings ahead of a rolled-back clock", () => {
  for (const when of ["paced", "surplus"] as const) {
    const candidate = { ...first, when };
    for (const future of [
      native("first", [session, weekly], at(2)),
      pool({ windows: [session, weekly], checkedAt: at(2) }),
    ]) {
      expect(selectQuotaCandidate([candidate], [future], now)).toMatchObject({
        outcome: "unavailable",
      });
    }
    expect(
      selectQuotaCandidate([candidate], [native("first", [session, weekly], at(1))], now),
    ).toMatchObject({ outcome: "selected", candidate });
  }
});

const codex = ProviderDriverKind.make("codex");
const codexSeat = (
  instanceId: string,
  short: number,
  long: number,
  {
    sessionReset = 240,
    weeklyReset = 7_200,
    expiry,
  }: {
    sessionReset?: number;
    weeklyReset?: number;
    expiry?: number;
  } = {},
): QuotaSnapshot[number] => ({
  instanceId,
  driver: codex,
  status: "known",
  checkedAt: at(0),
  windows: [
    { id: "primary", kind: "session", usedPercent: short, resetsAt: at(sessionReset) },
    { id: "secondary", kind: "weekly", usedPercent: long, resetsAt: at(weeklyReset) },
  ],
  ...(expiry === undefined
    ? {}
    : { resetCredits: { availableCount: 1, nextExpiresAt: at(expiry) } }),
});
const codexCandidates = ["first", "second"].map((instanceId) => ({
  instanceId,
  model: "gpt-5.6-sol",
}));
const heavyPace = { strategy: "codex-pace", workload: "heavy" } as const;

it("ranks Codex by usable headroom, renewal urgency and card expiry while preserving legacy order", () => {
  const choices = [codexSeat("first", 70, 40), codexSeat("second", 10, 30, { sessionReset: 25 })];
  expect(selectQuotaCandidate(codexCandidates, choices, now)).toMatchObject({
    candidate: codexCandidates[0],
  });
  expect(selectQuotaCandidate(codexCandidates, choices, now, heavyPace)).toMatchObject({
    candidate: codexCandidates[1],
    diagnostics: {
      headroomPct: 70,
      normalUrgency: 4,
      windows: [
        { hoursUntilReset: 25 / 60, burnRateRecommendationPctPerHour: 216 },
        expect.anything(),
      ],
    },
  });
  const cards = [codexSeat("first", 70, 40, { expiry: 120, sessionReset: 60 }), choices[1]!];
  expect(selectQuotaCandidate(codexCandidates, cards, now, heavyPace)).toMatchObject({
    candidate: codexCandidates[0],
    diagnostics: { expiringCreditSoon: true },
  });
  const renewsFirst = [
    codexSeat("first", 70, 40, { expiry: 120, sessionReset: 60, weeklyReset: 90 }),
    choices[1]!,
  ];
  expect(selectQuotaCandidate(codexCandidates, renewsFirst, now, heavyPace)).toMatchObject({
    candidate: codexCandidates[1],
  });
  const depleted = [codexSeat("first", 100, 40, { expiry: 120 }), choices[1]!];
  expect(selectQuotaCandidate(codexCandidates, depleted, now, heavyPace)).toMatchObject({
    candidate: codexCandidates[1],
  });
});

it("requires both fresh windows for heavy work, with recovery at the first seat's final blocker", () => {
  const a = codexSeat("first", 100, 100, { sessionReset: 10, weeklyReset: 5_000 });
  const b = codexSeat("second", 100, 5, { sessionReset: 60 });
  expect(selectQuotaCandidate(codexCandidates, [a, b], now, heavyPace)).toMatchObject({
    outcome: "unavailable",
    code: "quota_exhausted",
    earliestRecoveryAt: at(60),
  });
  const budget = codexSeat("second", 81, 30);
  expect(selectQuotaCandidate(codexCandidates, [a, budget], now, heavyPace)).toMatchObject({
    outcome: "unavailable",
    code: "mixed",
    earliestRecoveryAt: at(5_000),
  });
  const stale = codexSeat("second", 20, 30, { sessionReset: -1 });
  expect(selectQuotaCandidate(codexCandidates, [stale], now, heavyPace)).toMatchObject({
    outcome: "unavailable",
    diagnostics: { observation: "incomplete" },
  });
});

it("retains the latest exhausted-seat reset when other gateway seats qualify for heavy work", () => {
  const clear = codexSeat("healthy", 10, 20);
  const spent = codexSeat("exhausted", 100, 100, { sessionReset: 60, weeklyReset: 180 });
  const late = codexSeat("late", 100, 20, { sessionReset: 240 });
  const budget = codexSeat("budget", 81, 30);
  const gateway = (seats: ReadonlyArray<QuotaSnapshot[number]>, incomplete = false) => ({
    ...clear,
    instanceId: "first",
    pool: {
      incomplete,
      readings: seats.map(({ driver, windows, checkedAt }) => ({
        driver,
        windows,
        checkedAt,
        count: 1,
      })),
    },
  });
  const select = (snapshot: QuotaSnapshot[number]) =>
    selectQuotaCandidate(codexCandidates.slice(0, 1), [snapshot], now, heavyPace);
  expect(select(gateway([clear, spent, late]))).toMatchObject({
    outcome: "unavailable",
    code: "quota_exhausted",
    earliestRecoveryAt: at(240),
  });
  expect(select(gateway([clear, spent, budget]))).toMatchObject({
    outcome: "unavailable",
    code: "budget_policy",
    earliestRecoveryAt: null,
  });
  expect(select(gateway([clear, spent], true))).toMatchObject({
    outcome: "unavailable",
    code: "mixed",
    earliestRecoveryAt: null,
  });
});
