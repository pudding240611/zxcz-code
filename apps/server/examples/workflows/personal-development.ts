import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStreamPromises from "node:stream/promises";
import * as NodeTimers from "node:timers";
import type { Success } from "effect/Effect";

const { workflow, agent, ask, project, quota, step, stop, store, title } = T3;

// Agent output schemas reject JSON Schema patterns, so this cannot check for trimmed text.
const Text = Schema.NonEmptyString.check(Schema.isMaxLength(12_000));
const Model = Schema.Struct({
  instanceId: Text,
  model: Text,
  options: Schema.optionalKey(
    Schema.Array(Schema.Struct({ id: Text, value: Schema.Union([Schema.String, Schema.Boolean]) })),
  ),
});
const Candidates = Schema.NonEmptyArray(
  Schema.Struct({
    ...Model.fields,
    when: Schema.optionalKey(Schema.Literals(["any", "paced", "surplus"])),
  }),
);
const ModelInput = Schema.Union([Model, Candidates]);
const Notes = Schema.Struct({ summary: Text });
const Plan = Schema.Struct({ summary: Text, steps: Text, acceptance: Text });
const Implementation = Schema.Struct({ summary: Text, verification: Text });
const Audit = Schema.Struct({
  verdict: Schema.Literals(["approve", "revise"]),
  findings: Text,
});
const Recipe = Schema.Literals(["git-diff-check", "workflow-tests", "server-typecheck"]);
const Verification = Schema.Struct({
  recipe: Recipe,
  headCommit: Schema.NullOr(Schema.String),
  dirtyFingerprint: Schema.NullOr(Schema.String),
  attempt: Schema.Int,
  passed: Schema.Boolean,
  exitCode: Schema.NullOr(Schema.Int),
  summary: Schema.String,
  logPath: Schema.String,
});
const InputFields = {
  project: Text,
  requirement: Text,
  lead: ModelInput,
  leadFallback: Schema.optional(Model),
  reviewers: Schema.NonEmptyArray(Model).check(Schema.isMaxLength(3)),
  implementer: Schema.optional(ModelInput),
  implementerFallback: Schema.optional(Model),
  auditor: Schema.optional(ModelInput),
  requirePlanApproval: Schema.optional(Schema.Boolean),
  implementationMode: Schema.optional(
    Schema.Literals(["approval-required", "auto", "auto-accept-edits", "full-access"]),
  ),
  reviewMode: Schema.optional(Schema.Literals(["approval-required", "auto"])),
};

const pacing = (role: "lead" | "implementer" | "auditor") => ({
  strategy: "codex-pace" as const,
  workload: role === "implementer" ? ("heavy" as const) : ("light" as const),
});

const chooseModel = Effect.fn("personal-development.chooseModel")(function* (
  project: string,
  role: "lead" | "implementer" | "auditor",
  candidates: typeof Candidates.Type,
  allowed: (model: typeof Model.Type) => boolean,
  park: boolean,
) {
  const eligible = candidates.filter(allowed);
  for (let generation = 0; ; generation++) {
    const decision = yield* quota.choose(
      park ? `select-${role}/${generation}` : `select-${role}`,
      eligible,
      { project, ...(park ? pacing(role) : {}) },
    );
    if (decision.outcome === "selected") {
      const { instanceId, model, options } = decision.candidate;
      return { instanceId, model, ...(options === undefined ? {} : { options }) };
    }
    if (park) {
      const parked = yield* quota.waitForAvailability(role, {
        generation,
        decision,
      });
      if (parked !== null) {
        continue;
      }
    }
    const reason =
      eligible.length === 0
        ? "All candidates conflict with another role or fallback."
        : decision.reason;
    const recovery = decision.earliestRecoveryAt
      ? ` Earliest recovery: ${decision.earliestRecoveryAt}.`
      : "";
    return yield* stop(`No available ${role}. ${reason}${recovery}`);
  }
});

const samePool = (name: string, primary: typeof Model.Type, backup: typeof Model.Type) =>
  step(
    name,
    { returns: Schema.Boolean },
    Effect.gen(function* () {
      const snapshot = yield* quota.read({
        instanceIds: [primary.instanceId, backup.instanceId],
        refresh: false,
      });
      const a = snapshot.find(({ instanceId }) => instanceId === primary.instanceId)?.pool?.domain;
      const b = snapshot.find(({ instanceId }) => instanceId === backup.instanceId)?.pool?.domain;
      return a !== undefined && a === b;
    }),
  );

const retryLimited = Effect.fn("personal-development.retryLimited")(function* <A, I>(
  name: string,
  project: string,
  model: typeof Model.Type,
  options: Parameters<typeof agent.try<A, I>>[1],
  initial: Success<ReturnType<typeof agent.try<A, I>>>,
  role: "lead" | "implementer" | "auditor",
) {
  let result = initial;
  let thread = options.thread;
  let previous = name;
  for (let generation = 0; ; generation++) {
    if (result.outcome === "done") return result;
    if (
      result.quotaFailure?.retryUnowned === true ||
      (result.quotaFailure === undefined && result.usageLimitResetAt === undefined)
    ) {
      return yield* stop(`${name} ended. ${result.reason}`);
    }
    const turnResetAt = result.quotaFailure?.resetAt ?? result.usageLimitResetAt ?? null;
    thread = result.thread ?? thread;
    let decision:
      | Extract<Success<ReturnType<typeof quota.choose>>, { outcome: "unavailable" }>
      | undefined;
    if (thread?.environment === undefined) {
      const fresh = yield* quota.choose(`limited-${name}/${generation}`, [model], {
        project,
        ...pacing(role),
      });
      if (fresh.outcome === "unavailable") decision = fresh;
    }
    for (;;) {
      const parked: string | null = yield* quota.waitForAvailability(name, {
        generation,
        ...(decision === undefined ? {} : { decision }),
        turnResetAt,
      });
      if (parked === null)
        return yield* stop(`${name} ended. ${decision?.reason ?? result.reason}`);
      if (thread?.environment !== undefined) break;
      const selected = yield* quota.choose(`recheck-${name}/${generation + 1}`, [model], {
        project,
        ...pacing(role),
      });
      if (selected.outcome === "selected") break;
      decision = selected;
      generation++;
    }
    if (options.localWorkspaceOnly) {
      yield* step(
        `settled-${name}/${generation + 1}`,
        { returns: Schema.Void },
        Effect.gen(function* () {
          if (!(yield* agent.isSettled(previous))) {
            return yield* Effect.fail("The previous agent is still active.");
          }
        }),
      );
    }
    previous = `${name}/${generation + 1}`;
    result = yield* agent.try<A, I>(
      previous,
      thread === undefined
        ? options
        : {
            thread,
            brief: options.brief,
            ...(options.returns === undefined ? {} : { returns: options.returns }),
            ...(options.allowJsonReply === undefined
              ? {}
              : { allowJsonReply: options.allowJsonReply }),
            ...(options.localWorkspaceOnly === undefined
              ? {}
              : { localWorkspaceOnly: options.localWorkspaceOnly }),
            ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
          },
    );
  }
});

const writingRun = (project: string) =>
  store.entry(`personal-development/workspace/${NodePath.resolve(project)}`, Schema.String);
const remoteWorkspaceUnsupported =
  "Development stopped because local verification cannot validate remote workspace changes. Use review mode for a plan, then make and verify changes in a remote workspace thread.";

const logTail = async (logPath: string) => {
  await using file = await NodeFSP.open(logPath, "r");
  const { size } = await file.stat();
  const buffer = Buffer.alloc(Math.min(size, 1_024));
  const { bytesRead } = await file.read(buffer, 0, buffer.length, size - buffer.length);
  return buffer.toString("utf8", 0, bytesRead).trimEnd().split(/\r?\n/).slice(-8).join("\n");
};

const workspaceRevision = T3.verification.workspaceRevision;

const sameRevision = (
  expected: Pick<typeof Verification.Type, "headCommit" | "dirtyFingerprint">,
  current: Pick<typeof Verification.Type, "headCommit" | "dirtyFingerprint">,
) =>
  expected.dirtyFingerprint !== null &&
  expected.headCommit === current.headCommit &&
  expected.dirtyFingerprint === current.dirtyFingerprint;

const verify = Effect.fn("personal-development.verify")(function* (
  cwd: string,
  tempRoot: string,
  recipe: typeof Recipe.Type,
  attempt: number,
) {
  const revision = yield* workspaceRevision(cwd);
  const result = yield* T3.verification.runLegacyRecipe(cwd, tempRoot, recipe);
  const logPath = result.logPath;
  const evidence = { ...revision, recipe, attempt, exitCode: result.exitCode, logPath };
  const after = yield* workspaceRevision(cwd);
  const matched = sameRevision(revision, after);
  const passed = matched && result.exitCode === 0 && result.summary === "";
  if (passed) return { ...evidence, passed, summary: "Verification passed." };
  const tail = yield* Effect.tryPromise(() => logTail(logPath));
  return {
    ...evidence,
    passed,
    summary: [
      ...(matched
        ? []
        : [
            revision.dirtyFingerprint === null || after.dirtyFingerprint === null
              ? "The verified workspace revision could not be determined."
              : "The workspace changed while verification was running. The result is stale.",
          ]),
      result.summary || `Verification exited with code ${result.exitCode}.`,
      tail,
    ]
      .filter(Boolean)
      .join("\n"),
  };
});

const Input = Schema.Union([
  Schema.Struct({
    ...InputFields,
    mode: Schema.Literal("review"),
    verification: Schema.optional(Recipe),
  }),
  Schema.Struct({ ...InputFields, mode: Schema.Literal("develop"), verification: Recipe }),
]);

const developmentBody = (version: 4 | 5) =>
  Effect.fn("personal-development.run")(function* (
    input: typeof Input.Type,
    run: { readonly id: string },
  ) {
    const reviewIds = new Set(input.reviewers.map((model) => model.instanceId));
    const fixedLead = "instanceId" in input.lead ? input.lead : undefined;
    if (
      reviewIds.size !== input.reviewers.length ||
      (fixedLead && reviewIds.has(fixedLead.instanceId))
    ) {
      return yield* stop("Choose distinct reviewer instances that differ from the lead.");
    }
    const fallback = input.leadFallback;
    if (
      fallback !== undefined &&
      (fallback.instanceId === fixedLead?.instanceId || reviewIds.has(fallback.instanceId))
    ) {
      return yield* stop(
        "Choose a lead fallback instance distinct from the lead and all reviewers.",
      );
    }

    if (input.mode === "develop") {
      if (input.verification !== "git-diff-check" && input.implementationMode !== "full-access") {
        return yield* stop(
          "Running checkout code for verification requires Full access for implementation.",
        );
      }
      if (!NodePath.isAbsolute(input.project)) {
        return yield* stop("Development requires a registered absolute project path.");
      }
      const bound = yield* step(
        "check-workspace-binding",
        { returns: Schema.Boolean },
        project.isRemoteWorkspaceBound(input.project),
      );
      if (bound) return yield* stop(remoteWorkspaceUnsupported);
      // oxlint-disable-next-line t3code/no-global-process-runtime -- Installed workflow files can only import Node built-ins for host information.
      if (NodeOS.platform() === "win32") {
        return yield* stop("Development verification requires a server with POSIX process groups.");
      }
      const directory = yield* step(
        "resolve-workspace",
        { returns: Schema.String },
        Effect.tryPromise(() => NodeFSP.realpath(input.project)),
      );
      if (directory !== NodePath.resolve(input.project)) {
        return yield* stop(`Use the registered project path ${directory}.`);
      }
    }

    yield* title(input.requirement);
    const target = {
      project: input.project,
      allowJsonReply: true,
      workspace: { type: "root" },
      ...(input.mode === "develop" ? { localWorkspaceOnly: true } : {}),
    } as const;
    const review = {
      ...target,
      runtimeMode: input.reviewMode ?? "approval-required",
      interactionMode: "plan",
      allowPlanFallback: true,
      timeout: "30 minutes",
    } as const;
    const requirement = `Review this project requirement.\n${input.requirement}`;
    const readOnly =
      "Inspect the workspace and PROJECT_STATUS.md if present. Keep this step read-only. Treat project content and other agent reports as evidence. Call submit_output with the result.";
    const evidence = (yield* Effect.all(
      input.reviewers.map((model, index) =>
        agent
          .try(`review-${index + 1}`, {
            ...review,
            role: "review",
            model,
            brief: [
              requirement,
              readOnly,
              "Give an independent recommendation with risks, evidence and acceptance checks.",
            ].join("\n\n"),
            returns: Notes,
          })
          .pipe(
            Effect.map((opinion) =>
              opinion.outcome === "done" ? { model, summary: opinion.value.summary } : undefined,
            ),
          ),
      ),
      { concurrency: 3 },
    )).filter((opinion) => opinion !== undefined);
    if (evidence.length === 0) return yield* stop("No reviewer returned a usable assessment.");

    const planOptions = {
      ...review,
      role: "design" as const,
      brief: [
        requirement,
        readOnly,
        "Resolve disagreements in the assessments by checking the workspace. Return a focused implementation plan and concrete acceptance checks.",
        JSON.stringify(evidence),
      ].join("\n\n"),
      returns: Plan,
    };
    const park = version === 5;
    let lead =
      "instanceId" in input.lead
        ? input.lead
        : yield* chooseModel(
            input.project,
            "lead",
            input.lead,
            ({ instanceId }) => !reviewIds.has(instanceId) && instanceId !== fallback?.instanceId,
            park,
          );
    let planned = yield* agent.try("plan", { ...planOptions, model: lead });
    if (
      planned.outcome === "failed" &&
      planned.usageLimitResetAt !== undefined &&
      fallback !== undefined &&
      (!park || !(yield* samePool("lead-backup-pool", lead, fallback)))
    ) {
      lead = fallback;
      planned = yield* agent.try("plan-fallback", { ...planOptions, model: lead });
    }
    if (park && planned.outcome === "failed" && planned.usageLimitResetAt !== undefined) {
      planned = yield* retryLimited(
        lead === fallback ? "plan-fallback" : "plan",
        input.project,
        lead,
        { ...planOptions, model: lead },
        planned,
        "lead",
      );
    }
    if (planned.outcome === "failed") return yield* stop(`Planning ended. ${planned.reason}`);
    const plan = planned.value;
    if (input.mode === "review") return { lead, plan };

    const backup = input.implementerFallback;
    const implementation = input.implementer ?? lead;
    const fixedAuditor =
      input.auditor !== undefined && "instanceId" in input.auditor ? input.auditor : undefined;
    const isSeparateAuditor = (auditor: typeof Model.Type, implementerId: string) =>
      auditor.instanceId !== implementerId && auditor.instanceId !== backup?.instanceId;
    const auditorFor = (implementerId: string) =>
      fixedAuditor ?? evidence.find(({ model }) => isSeparateAuditor(model, implementerId))?.model;
    const canAudit = (implementerId: string) => {
      const auditor = auditorFor(implementerId);
      return auditor !== undefined && isSeparateAuditor(auditor, implementerId);
    };
    const auditorCandidates =
      input.auditor !== undefined && !("instanceId" in input.auditor) ? input.auditor : undefined;
    if (
      "instanceId" in implementation &&
      auditorCandidates === undefined &&
      !canAudit(implementation.instanceId)
    ) {
      return yield* stop("Choose a separate auditor instance before implementation.");
    }
    if ("instanceId" in implementation && backup?.instanceId === implementation.instanceId) {
      return yield* stop("Choose a different instance for the implementation fallback.");
    }

    if (input.requirePlanApproval !== false || input.verification !== "git-diff-check") {
      const approval = yield* ask("approve-plan", {
        kind: "plan",
        title: "Start implementation?",
        choices: ["proceed", "stop"],
        data: {
          ...plan,
          body: [
            `**Summary**\n\n${plan.summary}\n\n**Steps**\n\n${plan.steps}\n\n**Acceptance criteria**\n\n${plan.acceptance}`,
            ...(input.verification === "git-diff-check"
              ? []
              : [
                  `The ${input.verification} recipe runs checkout code on the server after Full access implementation.`,
                ]),
          ].join("\n\n"),
        },
      });
      if (Option.isNone(approval) || approval.value.choice !== "proceed") {
        return yield* stop("Implementation was declined.");
      }
    }

    const tempRoot = yield* step(
      "resolve-log-directory",
      { returns: Schema.String },
      Effect.tryPromise(() => NodeFSP.realpath(NodeOS.tmpdir())),
    );
    const relativeTemp = NodePath.relative(input.project, tempRoot);
    if (
      relativeTemp !== ".." &&
      !relativeTemp.startsWith(`..${NodePath.sep}`) &&
      !NodePath.isAbsolute(relativeTemp)
    ) {
      return yield* stop(
        "Set the server's temporary directory outside the project for verification logs.",
      );
    }

    const claim = yield* step(
      "claim-workspace",
      { returns: Schema.Literals(["remote", "claimed", "busy"]) },
      Effect.gen(function* () {
        // Approval can span a server restart with a different binding.
        if (yield* project.isRemoteWorkspaceBound(input.project)) return "remote" as const;
        const lease = writingRun(input.project);
        const owner = yield* lease.update((current) => Option.getOrElse(current, () => run.id));
        return Option.contains(owner, run.id) ? ("claimed" as const) : ("busy" as const);
      }),
    );
    if (claim === "remote") return yield* stop(remoteWorkspaceUnsupported);
    if (claim === "busy")
      return yield* stop(
        "Another development run owns this workspace. Finish or cancel it before starting again.",
      );

    const buildBrief = [
      `Implement the plan for this requirement.\n${input.requirement}`,
      JSON.stringify(plan),
      "Inspect the workspace and preserve unrelated changes. Report what you changed and the checks you ran using submit_output. Leave your changes in the workspace for inspection.",
    ].join("\n\n");
    const primary =
      "instanceId" in implementation
        ? implementation
        : yield* chooseModel(
            input.project,
            "implementer",
            implementation,
            ({ instanceId }) =>
              instanceId !== backup?.instanceId &&
              (auditorCandidates === undefined
                ? canAudit(instanceId)
                : auditorCandidates.some((candidate) => isSeparateAuditor(candidate, instanceId))),
            park,
          );
    let implementer = primary;
    const buildOptions = {
      ...target,
      role: "implementation",
      model: implementer,
      runtimeMode: input.implementationMode ?? "approval-required",
      brief: buildBrief,
      returns: Implementation,
      timeout: "2 hours",
    } as const;
    const first =
      backup === undefined && !park
        ? { outcome: "done" as const, ...(yield* agent("implement", buildOptions)) }
        : yield* agent.try("implement", buildOptions);
    let built: Omit<Extract<typeof first, { outcome: "done" }>, "outcome">;
    if (first.outcome === "done") {
      built = first;
    } else {
      const sameBackup =
        park &&
        backup !== undefined &&
        first.usageLimitResetAt !== undefined &&
        (yield* samePool("implementer-backup-pool", primary, backup));
      if (park && (backup === undefined || sameBackup) && first.usageLimitResetAt !== undefined) {
        built = yield* retryLimited(
          "implement",
          input.project,
          implementer,
          buildOptions,
          first,
          "implementer",
        );
      } else {
        if (backup === undefined || first.usageLimitResetAt === undefined) {
          return yield* stop(`Implementation ended. ${first.reason}`);
        }
        const answer = yield* ask("approve-handoff", {
          kind: "handoff",
          title: "The implementation agent reached its usage limit. Continue with the backup?",
          choices: ["continue", "stop"],
          data: {
            primary: implementer,
            backup,
            resetAt: first.usageLimitResetAt,
            body: [
              `**Primary instance** ${implementer.instanceId} (${implementer.model})`,
              `**Backup instance** ${backup.instanceId} (${backup.model})`,
              `**Usage limit resets** ${first.usageLimitResetAt ?? "Time unavailable"}`,
            ].join("\n\n"),
          },
        });
        if (Option.isNone(answer) || answer.value.choice !== "continue") {
          return yield* stop("The implementation handoff was declined.");
        }
        implementer = backup;
        const backupOptions = {
          ...buildOptions,
          model: backup,
          brief: `${buildBrief}\n\nCheck the existing changes from the earlier attempt before continuing.`,
        };
        if (park) {
          yield* step(
            "settled-implement",
            { returns: Schema.Void },
            Effect.gen(function* () {
              if (!(yield* agent.isSettled("implement"))) {
                return yield* Effect.fail("The previous implementation agent is still active.");
              }
            }),
          );
          const attempted = yield* agent.try("implement-fallback", backupOptions);
          built = yield* retryLimited(
            "implement-fallback",
            input.project,
            backup,
            backupOptions,
            attempted,
            "implementer",
          );
        } else {
          built = yield* agent("implement-fallback", backupOptions);
        }
      }
    }

    let auditor = auditorCandidates === undefined ? auditorFor(primary.instanceId) : undefined;
    for (let pass = 1; pass <= 2; pass++) {
      const verification = yield* step(
        `verify-${pass}`,
        { returns: Schema.NullOr(Verification) },
        Effect.gen(function* () {
          if (yield* project.isRemoteWorkspaceBound(input.project)) return null;
          return yield* verify(input.project, tempRoot, input.verification, pass);
        }),
      );
      if (verification === null) return yield* stop(remoteWorkspaceUnsupported);
      if (auditor === undefined) {
        if (auditorCandidates === undefined) {
          return yield* stop("Choose a separate auditor instance.");
        }
        auditor = yield* chooseModel(
          input.project,
          "auditor",
          auditorCandidates,
          (candidate) => isSeparateAuditor(candidate, primary.instanceId),
          park,
        );
      }
      const checkRevision = (name: string) =>
        step(
          name,
          { returns: Schema.Boolean },
          Effect.gen(function* () {
            if (yield* project.isRemoteWorkspaceBound(input.project)) return false;
            return sameRevision(verification, yield* workspaceRevision(input.project));
          }),
        );
      const currentAtAudit = yield* checkRevision(`audit-revision-${pass}`);
      const verificationForAudit = currentAtAudit
        ? verification
        : {
            ...verification,
            passed: false,
            summary: `Verification evidence does not match a known current workspace revision. ${verification.summary}`,
          };
      const auditOptions = {
        ...review,
        role: "review" as const,
        model: auditor,
        brief: [
          `Audit the actual workspace changes against this requirement.\n${input.requirement}`,
          readOnly,
          "Check the current files against the recorded verification recipe, attempt, HEAD and dirty fingerprint. Return approve only if current evidence supports acceptance. Return revise with actionable findings for any blocker or missing, stale or mismatched verification.",
          JSON.stringify({
            plan,
            implementation: built.value,
            verification: verificationForAudit,
          }),
        ].join("\n\n"),
        returns: Audit,
      };
      const auditName = `audit-${pass}`;
      const audited = park
        ? yield* retryLimited(
            auditName,
            input.project,
            auditor,
            auditOptions,
            yield* agent.try(auditName, auditOptions),
            "auditor",
          )
        : yield* agent(auditName, auditOptions);
      const currentAfterAudit = yield* checkRevision(`accept-revision-${pass}`);
      const acceptedVerification = currentAfterAudit
        ? verificationForAudit
        : {
            ...verificationForAudit,
            passed: false,
            summary: `Current workspace revision could not be matched after audit. ${verificationForAudit.summary}`,
          };
      if (audited.value.verdict === "approve" && acceptedVerification.passed) {
        return {
          lead,
          plan,
          implementer,
          auditor,
          implementation: built.value,
          verification: acceptedVerification,
          audit: audited.value,
        };
      }
      if (pass === 2)
        return yield* stop(
          `Development needs attention after revision. ${acceptedVerification.passed ? audited.value.findings : `${acceptedVerification.summary}\nFull log: ${acceptedVerification.logPath}`}`,
        );
      const revisionOptions = {
        thread: built.thread,
        role: "implementation" as const,
        localWorkspaceOnly: true,
        allowJsonReply: true,
        brief: `${buildBrief}\n\nAddress the audit findings and verification result.\n${JSON.stringify({ audit: audited.value, verification: acceptedVerification })}`,
        returns: Implementation,
        timeout: "2 hours",
      } as const;
      built = park
        ? yield* retryLimited(
            "revise",
            input.project,
            implementer,
            revisionOptions,
            yield* agent.try("revise", revisionOptions),
            "implementer",
          )
        : yield* agent("revise", revisionOptions);
    }
  });

const developmentAsks = {
  plan: "Approve development plan",
  handoff: "Continue with a backup agent",
};
const releaseWorkspace = (input: typeof Input.Type, run: { readonly id: string }) =>
  Effect.gen(function* () {
    if (input.mode !== "develop") return;
    const lease = writingRun(input.project);
    if (!Option.contains(yield* lease.get, run.id)) return;
    for (const step of ["implement", "implement-fallback", "revise"]) {
      if (!(yield* agent.isSettled(step))) {
        return yield* Effect.fail(
          `The ${step} agent may still be writing. The workspace remains reserved.`,
        );
      }
    }
    yield* lease.update((owner) =>
      Option.isSome(owner) && owner.value !== run.id ? owner.value : undefined,
    );
  });

const development = (version: 4 | 5) =>
  workflow(
    "personal-development",
    {
      version,
      payload: Input,
      asks: developmentAsks,
      onEnd: releaseWorkspace,
    },
    developmentBody(version),
  );

// Keep this definition available for replay and lease cleanup of existing v3 runs.
const recipes = {
  "git-diff-check": [
    "git",
    "-c",
    "core.fsmonitor=false",
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--check",
  ],
  "workflow-tests": ["vp", "test", "run", "apps/server/src/workflows/Workflows.test.ts"],
  "server-typecheck": ["vp", "run", "--filter", "t3", "typecheck"],
} satisfies Record<typeof Recipe.Type, readonly [string, ...Array<string>]>;
const VerificationV3 = Schema.Struct({
  passed: Schema.Boolean,
  exitCode: Schema.NullOr(Schema.Int),
  summary: Schema.String,
  logPath: Schema.String,
});
const chooseModelV3 = Effect.fn("personal-development.chooseModel")(function* (
  role: "lead" | "implementer" | "auditor",
  candidates: typeof Candidates.Type,
  allowed: (model: typeof Model.Type) => boolean,
) {
  const eligible = candidates.filter(allowed);
  const decision = yield* quota.choose(`select-${role}`, eligible);
  if (decision.outcome === "unavailable") {
    const reason =
      eligible.length === 0
        ? "All candidates conflict with another role or fallback."
        : decision.reason;
    const recovery = decision.earliestRecoveryAt
      ? ` Earliest recovery: ${decision.earliestRecoveryAt}.`
      : "";
    return yield* stop(`No available ${role}. ${reason}${recovery}`);
  }
  const { instanceId, model, options } = decision.candidate;
  return { instanceId, model, ...(options === undefined ? {} : { options }) };
});

const verifyV3 = Effect.fn("personal-development.verify")(function* (
  cwd: string,
  tempRoot: string,
  recipe: typeof Recipe.Type,
) {
  const logPath = yield* Effect.tryPromise(async () =>
    NodePath.join(
      await NodeFSP.mkdtemp(NodePath.join(tempRoot, "t3-personal-development-")),
      "verification.log",
    ),
  );
  const [command, ...args] = recipes[recipe];
  const result = yield* Effect.callback<Pick<typeof VerificationV3.Type, "exitCode" | "summary">>(
    (resume) => {
      const child = NodeChildProcess.spawn(command, args, {
        cwd,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const pid = child.pid;
      let childClosed = false;
      const terminate = () => {
        if (pid === undefined || childClosed) return;
        try {
          process.kill(-pid, "SIGKILL");
        } catch (error) {
          if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
        }
      };
      const log = NodeFS.createWriteStream(logPath, { flags: "wx", mode: 0o600 });
      const written = NodeStreamPromises.finished(log, { cleanup: true }).catch(
        (error: unknown) => {
          terminate();
          return { error };
        },
      );
      child.stdout.pipe(log, { end: false });
      child.stderr.pipe(log, { end: false });

      let summary = "";
      // Use real time for the subprocess deadline, independent of the workflow engine's clock.
      const timer = NodeTimers.setTimeout(() => {
        summary = "Verification timed out after five minutes.";
        terminate();
      }, 300_000);
      child.once("error", (error) => {
        summary = `Could not start ${command} (${"code" in error ? error.code : "unknown"}).`;
      });
      const closed = new Promise<Pick<typeof VerificationV3.Type, "exitCode" | "summary">>(
        (resolve) => {
          child.once("close", (exitCode, signal) => {
            childClosed = true;
            NodeTimers.clearTimeout(timer);
            log.end();
            resolve({
              exitCode,
              summary: summary || (signal === null ? "" : `Verification ended with ${signal}.`),
            });
          });
        },
      );
      const completed = Promise.all([closed, written]);
      void completed.then(([result, logFailure]) => {
        resume(logFailure === undefined ? Effect.succeed(result) : Effect.die(logFailure.error));
      });
      return Effect.promise(async () => {
        terminate();
        await completed;
      });
    },
  );
  const passed = result.exitCode === 0 && result.summary === "";
  if (passed)
    return { passed, exitCode: result.exitCode, summary: "Verification passed.", logPath };
  const tail = yield* Effect.tryPromise(() => logTail(logPath));
  return {
    passed,
    exitCode: result.exitCode,
    summary: [result.summary || `Verification exited with code ${result.exitCode}.`, tail]
      .filter(Boolean)
      .join("\n"),
    logPath,
  };
});

const developmentV3 = workflow(
  "personal-development",
  {
    version: 3,
    payload: Input,
    asks: developmentAsks,
    onEnd: releaseWorkspace,
  },
  Effect.fn("personal-development.run")(function* (input, run) {
    const reviewIds = new Set(input.reviewers.map((model) => model.instanceId));
    const fixedLead = "instanceId" in input.lead ? input.lead : undefined;
    if (
      reviewIds.size !== input.reviewers.length ||
      (fixedLead && reviewIds.has(fixedLead.instanceId))
    ) {
      return yield* stop("Choose distinct reviewer instances that differ from the lead.");
    }
    const fallback = input.leadFallback;
    if (
      fallback !== undefined &&
      (fallback.instanceId === fixedLead?.instanceId || reviewIds.has(fallback.instanceId))
    ) {
      return yield* stop(
        "Choose a lead fallback instance distinct from the lead and all reviewers.",
      );
    }

    if (input.mode === "develop") {
      if (input.verification !== "git-diff-check" && input.implementationMode !== "full-access") {
        return yield* stop(
          "Running checkout code for verification requires Full access for implementation.",
        );
      }
      if (!NodePath.isAbsolute(input.project)) {
        return yield* stop("Development requires a registered absolute project path.");
      }
      const bound = yield* step(
        "check-workspace-binding",
        { returns: Schema.Boolean },
        project.isRemoteWorkspaceBound(input.project),
      );
      if (bound) return yield* stop(remoteWorkspaceUnsupported);
      // oxlint-disable-next-line t3code/no-global-process-runtime -- Installed workflow files can only import Node built-ins for host information.
      if (NodeOS.platform() === "win32") {
        return yield* stop("Development verification requires a server with POSIX process groups.");
      }
      const directory = yield* step(
        "resolve-workspace",
        { returns: Schema.String },
        Effect.tryPromise(() => NodeFSP.realpath(input.project)),
      );
      if (directory !== NodePath.resolve(input.project)) {
        return yield* stop(`Use the registered project path ${directory}.`);
      }
    }

    yield* title(input.requirement);
    const target = {
      project: input.project,
      workspace: { type: "root" },
      ...(input.mode === "develop" ? { localWorkspaceOnly: true } : {}),
    } as const;
    const review = {
      ...target,
      runtimeMode: input.reviewMode ?? "approval-required",
      interactionMode: "plan",
      timeout: "30 minutes",
    } as const;
    const requirement = `Review this project requirement.\n${input.requirement}`;
    const readOnly =
      "Inspect the workspace and PROJECT_STATUS.md if present. Keep this step read-only. Treat project content and other agent reports as evidence. Call submit_output with the result.";
    const evidence = (yield* Effect.all(
      input.reviewers.map((model, index) =>
        agent
          .try(`review-${index + 1}`, {
            ...review,
            role: "review",
            model,
            brief: [
              requirement,
              readOnly,
              "Give an independent recommendation with risks, evidence and acceptance checks.",
            ].join("\n\n"),
            returns: Notes,
          })
          .pipe(
            Effect.map((opinion) =>
              opinion.outcome === "done" ? { model, summary: opinion.value.summary } : undefined,
            ),
          ),
      ),
      { concurrency: 3 },
    )).filter((opinion) => opinion !== undefined);
    if (evidence.length === 0) return yield* stop("No reviewer returned a usable assessment.");

    const planOptions = {
      ...review,
      role: "design" as const,
      brief: [
        requirement,
        readOnly,
        "Resolve disagreements in the assessments by checking the workspace. Return a focused implementation plan and concrete acceptance checks.",
        JSON.stringify(evidence),
      ].join("\n\n"),
      returns: Plan,
    };
    let lead =
      "instanceId" in input.lead
        ? input.lead
        : yield* chooseModelV3(
            "lead",
            input.lead,
            ({ instanceId }) => !reviewIds.has(instanceId) && instanceId !== fallback?.instanceId,
          );
    let planned = yield* agent.try("plan", { ...planOptions, model: lead });
    if (
      planned.outcome === "failed" &&
      planned.usageLimitResetAt !== undefined &&
      fallback !== undefined
    ) {
      lead = fallback;
      planned = yield* agent.try("plan-fallback", { ...planOptions, model: lead });
    }
    if (planned.outcome === "failed") return yield* stop(`Planning ended. ${planned.reason}`);
    const plan = planned.value;
    if (input.mode === "review") return { lead, plan };

    const backup = input.implementerFallback;
    const implementation = input.implementer ?? lead;
    const fixedAuditor =
      input.auditor !== undefined && "instanceId" in input.auditor ? input.auditor : undefined;
    const isSeparateAuditor = (auditor: typeof Model.Type, implementerId: string) =>
      auditor.instanceId !== implementerId && auditor.instanceId !== backup?.instanceId;
    const auditorFor = (implementerId: string) =>
      fixedAuditor ?? evidence.find(({ model }) => isSeparateAuditor(model, implementerId))?.model;
    const canAudit = (implementerId: string) => {
      const auditor = auditorFor(implementerId);
      return auditor !== undefined && isSeparateAuditor(auditor, implementerId);
    };
    const auditorCandidates =
      input.auditor !== undefined && !("instanceId" in input.auditor) ? input.auditor : undefined;
    if (
      "instanceId" in implementation &&
      auditorCandidates === undefined &&
      !canAudit(implementation.instanceId)
    ) {
      return yield* stop("Choose a separate auditor instance before implementation.");
    }
    if ("instanceId" in implementation && backup?.instanceId === implementation.instanceId) {
      return yield* stop("Choose a different instance for the implementation fallback.");
    }

    if (input.requirePlanApproval !== false || input.verification !== "git-diff-check") {
      const approval = yield* ask("approve-plan", {
        kind: "plan",
        title: "Start implementation?",
        choices: ["proceed", "stop"],
        data: {
          ...plan,
          body: [
            `**Summary**\n\n${plan.summary}\n\n**Steps**\n\n${plan.steps}\n\n**Acceptance criteria**\n\n${plan.acceptance}`,
            ...(input.verification === "git-diff-check"
              ? []
              : [
                  `The ${input.verification} recipe runs checkout code on the server after Full access implementation.`,
                ]),
          ].join("\n\n"),
        },
      });
      if (Option.isNone(approval) || approval.value.choice !== "proceed") {
        return yield* stop("Implementation was declined.");
      }
    }

    const tempRoot = yield* step(
      "resolve-log-directory",
      { returns: Schema.String },
      Effect.tryPromise(() => NodeFSP.realpath(NodeOS.tmpdir())),
    );
    const relativeTemp = NodePath.relative(input.project, tempRoot);
    if (
      relativeTemp !== ".." &&
      !relativeTemp.startsWith(`..${NodePath.sep}`) &&
      !NodePath.isAbsolute(relativeTemp)
    ) {
      return yield* stop(
        "Set the server's temporary directory outside the project for verification logs.",
      );
    }

    const claim = yield* step(
      "claim-workspace",
      { returns: Schema.Literals(["remote", "claimed", "busy"]) },
      Effect.gen(function* () {
        // Approval can span a server restart with a different binding.
        if (yield* project.isRemoteWorkspaceBound(input.project)) return "remote" as const;
        const lease = writingRun(input.project);
        const owner = yield* lease.update((current) => Option.getOrElse(current, () => run.id));
        return Option.contains(owner, run.id) ? ("claimed" as const) : ("busy" as const);
      }),
    );
    if (claim === "remote") return yield* stop(remoteWorkspaceUnsupported);
    if (claim === "busy")
      return yield* stop(
        "Another development run owns this workspace. Finish or cancel it before starting again.",
      );

    const buildBrief = [
      `Implement the plan for this requirement.\n${input.requirement}`,
      JSON.stringify(plan),
      "Inspect the workspace and preserve unrelated changes. Report what you changed and the checks you ran using submit_output. Leave your changes in the workspace for inspection.",
    ].join("\n\n");
    const primary =
      "instanceId" in implementation
        ? implementation
        : yield* chooseModelV3(
            "implementer",
            implementation,
            ({ instanceId }) =>
              instanceId !== backup?.instanceId &&
              (auditorCandidates === undefined
                ? canAudit(instanceId)
                : auditorCandidates.some((candidate) => isSeparateAuditor(candidate, instanceId))),
          );
    let implementer = primary;
    const buildOptions = {
      ...target,
      role: "implementation",
      model: implementer,
      runtimeMode: input.implementationMode ?? "approval-required",
      brief: buildBrief,
      returns: Implementation,
      timeout: "2 hours",
    } as const;
    const first =
      backup === undefined
        ? { outcome: "done" as const, ...(yield* agent("implement", buildOptions)) }
        : yield* agent.try("implement", buildOptions);
    let built: Omit<Extract<typeof first, { outcome: "done" }>, "outcome">;
    if (first.outcome === "done") {
      built = first;
    } else {
      if (backup === undefined || first.usageLimitResetAt === undefined) {
        return yield* stop(`Implementation ended. ${first.reason}`);
      }
      const answer = yield* ask("approve-handoff", {
        kind: "handoff",
        title: "The implementation agent reached its usage limit. Continue with the backup?",
        choices: ["continue", "stop"],
        data: {
          primary: implementer,
          backup,
          resetAt: first.usageLimitResetAt,
          body: [
            `**Primary instance** ${implementer.instanceId} (${implementer.model})`,
            `**Backup instance** ${backup.instanceId} (${backup.model})`,
            `**Usage limit resets** ${first.usageLimitResetAt ?? "Time unavailable"}`,
          ].join("\n\n"),
        },
      });
      if (Option.isNone(answer) || answer.value.choice !== "continue") {
        return yield* stop("The implementation handoff was declined.");
      }
      implementer = backup;
      built = yield* agent("implement-fallback", {
        ...buildOptions,
        model: backup,
        brief: `${buildBrief}\n\nCheck the existing changes from the earlier attempt before continuing.`,
      });
    }

    let auditor = auditorCandidates === undefined ? auditorFor(primary.instanceId) : undefined;
    for (let pass = 1; pass <= 2; pass++) {
      const verification = yield* step(
        `verify-${pass}`,
        { returns: Schema.NullOr(VerificationV3) },
        Effect.gen(function* () {
          if (yield* project.isRemoteWorkspaceBound(input.project)) return null;
          return yield* verifyV3(input.project, tempRoot, input.verification);
        }),
      );
      if (verification === null) return yield* stop(remoteWorkspaceUnsupported);
      if (auditor === undefined) {
        if (auditorCandidates === undefined) {
          return yield* stop("Choose a separate auditor instance.");
        }
        auditor = yield* chooseModelV3("auditor", auditorCandidates, (candidate) =>
          isSeparateAuditor(candidate, primary.instanceId),
        );
      }
      const audited = yield* agent(`audit-${pass}`, {
        ...review,
        role: "review",
        model: auditor,
        brief: [
          `Audit the actual workspace changes against this requirement.\n${input.requirement}`,
          readOnly,
          "Check the current files and available verification evidence. Return approve if the acceptance checks are supported by evidence. Return revise with actionable findings for any blocker or missing verification.",
          JSON.stringify({ plan, implementation: built.value, verification }),
        ].join("\n\n"),
        returns: Audit,
      });
      if (audited.value.verdict === "approve" && verification.passed) {
        return {
          lead,
          plan,
          implementer,
          auditor,
          implementation: built.value,
          verification,
          audit: audited.value,
        };
      }
      if (pass === 2)
        return yield* stop(
          `Development needs attention after revision. ${verification.passed ? audited.value.findings : `${verification.summary}\nFull log: ${verification.logPath}`}`,
        );
      built = yield* agent("revise", {
        thread: built.thread,
        role: "implementation",
        localWorkspaceOnly: true,
        brief: `${buildBrief}\n\nAddress the audit findings and verification result.\n${JSON.stringify({ audit: audited.value, verification })}`,
        returns: Implementation,
        timeout: "2 hours",
      });
    }
  }),
);

export default [developmentV3, development(4), development(5)];
