import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderDriverKind,
  type MemorySearchResult,
  type MemorySaveInput,
  type ServerSettings as ServerSettingsType,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../persistence/Migrations.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CrossProjectMemory from "./CrossProjectMemory.ts";
import {
  hasSensitiveMemoryContent,
  redactSensitiveExcerpt,
  renderMemoryDigest,
} from "./MemoryContent.ts";

const projectId = ProjectId.make("memory-project");
const otherId = ProjectId.make("other-project");
const project = { scope: "project", projectId } as const;
const other = { scope: "project", projectId: otherId } as const;
const global = { scope: "global" } as const;
const environment = { scope: "environment" } as const;
const note = {
  ...project,
  kind: "convention",
  title: "Build notes",
  content: "Keep builds incremental.",
} as const;

const insertProject = Effect.fn("test.insertMemoryProject")(function* (id: ProjectId) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
    VALUES (${id}, 'Demo', '/repo', '[]', '', '')
  `;
});

const withMemory = <A, E, R>(program: Effect.Effect<A, E, R>, from121 = false) => {
  const database = Layer.effectDiscard(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA foreign_keys = ON`;
      if (from121) {
        yield* runMigrations({ toMigrationInclusive: 121 });
        yield* insertProject(projectId);
        const applied = yield* runMigrations();
        assert.includeMembers(
          applied.map(([, name]) => name),
          ["CrossProjectMemory", "CrossProjectMemoryContainment", "MemoryConsolidationProvenance"],
        );
      } else {
        yield* runMigrations();
        yield* insertProject(projectId);
      }
      yield* insertProject(otherId);
    }),
  ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));
  return program.pipe(
    Effect.provide(
      CrossProjectMemory.layer.pipe(Layer.provideMerge(database), Layer.provide(NodeCrypto.layer)),
    ),
  );
};

describe("CrossProjectMemory", () => {
  it.effect.each([false, true])("saves and searches after migration (upgrade=%s)", (upgrade) =>
    withMemory(
      Effect.gen(function* () {
        const bank = yield* CrossProjectMemory.CrossProjectMemory;
        const { memory } = yield* bank.save(
          {
            ...note,
            title: " ＣＩ 流程 ",
            content: "逐步运行\r\n检查状态",
            topics: ["Ｆｏｏ", "foo", "部署"],
          },
          "cli",
        );
        assert.deepInclude(memory, {
          title: "CI 流程",
          content: "逐步运行\n检查状态",
          topics: ["foo", "部署"],
          status: "active",
          revision: 1,
        });
        assert.deepEqual(memory.source, { kind: "cli", projectId });
        assert.deepEqual(yield* bank.get({ id: memory.id }), memory);
        const hits = yield* bank.search({ ...project, query: "流", topic: "ＦＯＯ" });
        assert.deepEqual(
          hits.memories.map(({ id }) => id),
          [memory.id],
        );
        assert.isEmpty((yield* bank.search({ ...other, query: "流" })).memories);
        assert.isEmpty((yield* bank.search({ ...project, query: "c" })).memories);
      }),
      upgrade,
    ),
  );

  it.effect("ranks title and body matches and binds both cursor types to their query", () =>
    withMemory(
      Effect.gen(function* () {
        const bank = yield* CrossProjectMemory.CrossProjectMemory;
        const save = (fields: Partial<Pick<MemorySaveInput, "title" | "content" | "pinned">>) =>
          bank.save({ ...note, ...fields }, "user");
        const { memory: pinnedBody } = yield* save({
          title: "Rollout",
          content: "检查 builds before deploy",
          pinned: true,
        });
        const { memory: both } = yield* save({
          title: "检查 Builds",
          content: "Run builds every day.",
        });
        const { memory: title } = yield* save({
          title: "检查 BUILDＳ",
          content: "Compare the artifacts.",
        });
        yield* bank.save({ ...note, ...other, title: "检查 builds", pinned: true }, "user");
        const filter = { ...project, query: "检查 builds", limit: 2 };
        const page = yield* bank.search(filter);
        assert.deepEqual(
          page.memories.map(({ id }) => id),
          [both.id, title.id],
        );
        assert.isFalse(page.approximate);
        const cursor = page.nextCursor;
        assert.isNotNull(cursor);
        if (cursor === null) return;
        const next = yield* bank.search({ ...filter, cursor });
        assert.deepEqual(
          next.memories.map(({ id }) => id),
          [pinnedBody.id],
        );
        assert.isNull(next.nextCursor);
        for (const invalid of [
          { ...filter, cursor: cursor.slice(1) },
          { ...filter, cursor, query: "artifacts" },
          { ...filter, cursor, topic: "ci" },
          { ...filter, ...other, cursor },
        ])
          assert.equal((yield* bank.search(invalid).pipe(Effect.flip)).reason, "invalid_input");
        yield* bank.update({ id: title.id, expectedRevision: 1, patch: { pinned: true } });
        assert.equal(
          (yield* bank.search({ ...filter, cursor }).pipe(Effect.flip)).reason,
          "invalid_input",
        );

        const list = yield* bank.list({ ...project, limit: 1 });
        assert.isNotNull(list.nextCursor);
        if (list.nextCursor === null) return;
        const after = yield* bank.list({ ...project, cursor: list.nextCursor });
        assert.isFalse(after.memories.some((row) => row.id === list.memories[0]?.id));
        assert.equal(
          (yield* bank
            .list({ ...project, status: "archived", cursor: list.nextCursor })
            .pipe(Effect.flip)).reason,
          "invalid_input",
        );
        for (const literal of ["%' OR 1=1 --", '"*%_[]', "%"]) {
          assert.isEmpty((yield* bank.search({ ...project, query: literal })).memories);
        }
      }),
    ),
  );

  it.effect("bounds the candidate window and uses the covering term lookup", () =>
    withMemory(
      Effect.gen(function* () {
        const bank = yield* CrossProjectMemory.CrossProjectMemory;
        const sql = yield* SqlClient.SqlClient;
        yield* Effect.forEach(
          Array.from({ length: 257 }, (_, i) => i),
          (i) =>
            bank.save(
              { ...note, title: "Common build", content: `Observation number ${i}` },
              "user",
            ),
          { discard: true },
        );
        yield* bank.save(
          { ...note, ...other, title: "Common build", content: "Another project." },
          "user",
        );
        const seen = new Set();
        let cursor: string | null = null;
        for (let page = 0; page < 6; page += 1) {
          const result: MemorySearchResult = yield* bank.search({
            ...project,
            query: "common",
            limit: 50,
            ...(cursor === null ? {} : { cursor }),
          });
          assert.isTrue(result.approximate);
          for (const row of result.memories) seen.add(row.id);
          cursor = result.nextCursor;
          if (cursor === null) break;
        }
        assert.isNull(cursor);
        assert.equal(seen.size, 256);
        const plan = yield* sql<{ detail: string }>`
        EXPLAIN QUERY PLAN SELECT memory_id FROM cross_project_memory_terms
        WHERE scope_key = ${`P:${projectId}`} AND status = 'active' AND term IN ('common', 'build')
      `;
        assert.isTrue(
          plan.some(({ detail }) =>
            detail.includes("COVERING INDEX cross_project_memory_term_lookup"),
          ),
        );
      }),
    ),
  );

  it.effect("validates scalar and UTF-8 limits after normalization", () =>
    withMemory(
      Effect.gen(function* () {
        const bank = yield* CrossProjectMemory.CrossProjectMemory;
        const title = "界".repeat(120);
        const content = "界".repeat(1_200);
        const topics = ["界".repeat(32)];
        const { memory } = yield* bank.save({ ...note, title, content, topics }, "user");
        assert.deepInclude(memory, { title, content, topics });
        const supplementary = "😀".repeat(90);
        assert.equal(
          (yield* bank.save({ ...note, title: supplementary, content: "UTF-8 test" }, "user"))
            .memory.title,
          supplementary,
        );
        const invalid = [
          { title: "a".repeat(121) },
          { title: "😀".repeat(91) },
          { content: "a".repeat(1_201) },
          { content: "😀".repeat(901) },
          { title: "\u0007safe" },
          { title: "\ud800" },
          { content: "a\u0085b" },
          { topics: ["a".repeat(33)] },
          { topics: ["😀".repeat(25)] },
          { topics: Array.from({ length: 9 }, (_, i) => `topic${i}`) },
        ];
        for (const patch of invalid) {
          assert.equal(
            (yield* bank.save({ ...note, ...patch }, "user").pipe(Effect.flip)).reason,
            "invalid_input",
          );
        }
        assert.equal(
          (yield* bank.search({ ...project, query: "😀".repeat(121) }).pipe(Effect.flip)).reason,
          "invalid_input",
        );
      }),
    ),
  );

  it.effect("rejects credentials before saving or editing and permits precise placeholders", () =>
    withMemory(
      Effect.gen(function* () {
        const bank = yield* CrossProjectMemory.CrossProjectMemory;
        const sql = yield* SqlClient.SqlClient;
        const marker = "waveeightfixtureqz";
        const rejected = [
          `-----BEGIN OPENSSH PRIVATE KEY-----\n${marker}\n-----END OPENSSH PRIVATE KEY-----`,
          `Authorization: Basic ${marker}`,
          `Authorization: Bearer ${marker}`,
          `eyJfixturepayload.eyJsecondsegment.${marker}`,
          `ghp_${marker}1234567890`,
          `sk-proj-${marker}1234567890`,
          `AIza${marker}12345678901234567`,
          "AKIA1234567890ABCDEF",
          `https://user:${marker}@example.test/`,
          `postgresql://user:${marker}@db.example.test:5432/demo`,
          `https://example.test/a?X-Amz-Signature=${marker}`,
          `password = '${marker}'`,
          `API_KEY=\`${marker}\``,
          `{\n  "password":\n    "${marker}"\n}`,
          `{\n  "apiKey"\n    :\n    "${marker}"\n}`,
          `A\u200bPI_KEY%3D${marker}`,
          `%41uthorization%3A%20Bearer%20${marker}`,
        ];
        const safe =
          '部署检查\nThe project has a token: budget.\n{"password":\n "redacted"}\nAPI_KEY=<api-key>\nAuthorization: Bearer <token>\nclient_secret=process.env.CLIENT_SECRET\npassword=${DB_PASSWORD}\nSee https://example.test/guides/auth?tab=manual and https://example.test/?sig=%3Ctoken%3E';
        const { memory } = yield* bank.save({ ...note, content: safe, topics: ["部署"] }, "user");
        for (const content of rejected) {
          const saveError = yield* bank.save({ ...note, content }, "user").pipe(Effect.flip);
          assert.equal(saveError.reason, "sensitive_content");
          assert.notInclude(saveError.message, marker);
          const updateError = yield* bank
            .update({ id: memory.id, expectedRevision: 1, patch: { content } })
            .pipe(Effect.flip);
          assert.equal(updateError.reason, "sensitive_content");
          assert.notInclude(updateError.message, marker);
        }
        assert.equal(
          (yield* bank.save({ ...note, title: `password=${marker}` }, "user").pipe(Effect.flip))
            .reason,
          "sensitive_content",
        );
        assert.equal(
          (yield* bank.save({ ...note, topics: [`token=${marker}`] }, "user").pipe(Effect.flip))
            .reason,
          "sensitive_content",
        );
        assert.deepEqual(yield* bank.get({ id: memory.id }), memory);
        assert.notInclude(JSON.stringify(yield* sql`SELECT * FROM cross_project_memories`), marker);
        assert.notInclude(
          JSON.stringify(yield* sql`SELECT * FROM cross_project_memory_terms`),
          marker,
        );
        assert.notInclude(
          JSON.stringify(yield* sql`SELECT * FROM cross_project_memory_topics`),
          marker,
        );
        assert.equal((yield* sql`SELECT * FROM cross_project_memories`).length, 1);
        assert.equal(
          (yield* bank.search({ ...project, query: "部署" })).memories[0]?.id,
          memory.id,
        );
      }),
    ),
  );

  it.effect(
    "serializes concurrent duplicates and revision conflicts and rolls back failed indexing",
    () =>
      withMemory(
        Effect.gen(function* () {
          const bank = yield* CrossProjectMemory.CrossProjectMemory;
          const sql = yield* SqlClient.SqlClient;
          const first = yield* Effect.all(
            [
              bank.save(note, "user"),
              bank.save(
                {
                  ...note,
                  content: "Keep builds\n incremental.",
                  title: "Duplicate",
                  pinned: true,
                },
                "cli",
              ),
            ],
            { concurrency: "unbounded" },
          );
          assert.deepEqual(first.map(({ outcome }) => outcome).sort(), ["created", "duplicate"]);
          assert.deepEqual(first[0].memory, first[1].memory);
          const { id } = first[0].memory;
          const edits = yield* Effect.all(
            [
              bank
                .update({ id, expectedRevision: 1, patch: { content: "Incremental indexing" } })
                .pipe(Effect.result),
              bank.update({ id, expectedRevision: 1, patch: { pinned: true } }).pipe(Effect.result),
            ],
            { concurrency: "unbounded" },
          );
          assert.equal(edits.filter(Result.isSuccess).length, 1);
          assert.equal(edits.find(Result.isFailure)?.failure.reason, "revision_conflict");
          assert.deepEqual(
            yield* sql`SELECT owner_edited FROM cross_project_memories WHERE memory_id = ${id}`,
            [{ owner_edited: 1 }],
          );
          const before = yield* bank.get({ id });
          const indexBefore = yield* sql`SELECT * FROM cross_project_memory_terms ORDER BY term`;
          yield* sql`
        CREATE TRIGGER fail_term BEFORE INSERT ON cross_project_memory_terms
        WHEN NEW.term = 'rollbacktest' BEGIN SELECT RAISE(ABORT, 'fixture'); END
      `;
          assert.equal(
            (yield* bank
              .update({ id, expectedRevision: before.revision, patch: { content: "rollbacktest" } })
              .pipe(Effect.flip)).reason,
            "unavailable",
          );
          assert.deepEqual(yield* bank.get({ id }), before);
          assert.deepEqual(
            yield* sql`SELECT * FROM cross_project_memory_terms ORDER BY term`,
            indexBefore,
          );
        }),
      ),
  );

  it.effect("supersedes within a lineage and checks archive and restore collisions", () =>
    withMemory(
      Effect.gen(function* () {
        const bank = yield* CrossProjectMemory.CrossProjectMemory;
        const { memory: first } = yield* bank.save(note, "user");
        const key = { id: first.id, expectedRevision: 1 };
        assert.equal(
          (yield* bank.save({ ...note, ...other, supersedes: key }, "user").pipe(Effect.flip))
            .reason,
          "not_found",
        );
        yield* bank.save({ ...note, content: "A different active note." }, "user");
        assert.equal(
          (yield* bank
            .save({ ...note, content: "A different active note.", supersedes: key }, "user")
            .pipe(Effect.flip)).reason,
          "replacement_active",
        );
        assert.equal((yield* bank.get({ id: first.id })).status, "active");
        const { memory: second } = yield* bank.save(
          { ...note, content: "A replacement note.", supersedes: key },
          "user",
        );
        assert.deepInclude(second, {
          lineageId: first.lineageId,
          supersedesId: first.id,
          revision: 1,
        });
        assert.deepInclude(yield* bank.get({ id: first.id }), { status: "archived", revision: 2 });
        assert.isEmpty((yield* bank.search({ ...project, query: "incremental" })).memories);
        assert.equal(
          (yield* bank.search({ ...project, status: "archived", query: "incremental" })).memories[0]
            ?.id,
          first.id,
        );
        assert.equal((yield* bank.restore(key).pipe(Effect.flip)).reason, "revision_conflict");
        assert.equal(
          (yield* bank.restore({ ...key, expectedRevision: 2 }).pipe(Effect.flip)).reason,
          "replacement_active",
        );
        yield* bank.archive({ id: second.id, expectedRevision: 1 });
        const { memory: duplicate } = yield* bank.save(note, "user");
        assert.equal(
          (yield* bank.restore({ ...key, expectedRevision: 2 }).pipe(Effect.flip)).reason,
          "replacement_active",
        );
        yield* bank.archive({ id: duplicate.id, expectedRevision: 1 });
        assert.deepInclude(yield* bank.restore({ ...key, expectedRevision: 2 }), {
          status: "active",
          revision: 3,
        });
        assert.equal(
          (yield* bank.search({ ...project, query: "incremental" })).memories[0]?.id,
          first.id,
        );
      }),
    ),
  );

  it.effect(
    "hides soft-deleted projects and cascades hard deletion through stored records and policy",
    () =>
      withMemory(
        Effect.gen(function* () {
          const bank = yield* CrossProjectMemory.CrossProjectMemory;
          const sql = yield* SqlClient.SqlClient;
          const { memory } = yield* bank.save({ ...note, topics: ["build"] }, "user");
          yield* bank.save(
            {
              ...note,
              supersedes: { id: memory.id, expectedRevision: 1 },
              content: "Use short builds.",
              topics: ["build"],
            },
            "user",
          );
          yield* bank.setPolicy({
            ...project,
            expectedRevision: 0,
            patch: { recallMode: "project-only" as const },
          });
          yield* sql`UPDATE projection_projects SET deleted_at = 'now' WHERE project_id = ${projectId}`;
          const missing = yield* Effect.all([
            Effect.flip(bank.get({ id: memory.id })),
            Effect.flip(bank.list(project)),
            Effect.flip(bank.search({ ...project, query: "builds" })),
            Effect.flip(bank.save(note, "user")),
            Effect.flip(bank.getPolicy(project)),
          ]);
          assert.isTrue(missing.every((error) => error.reason === "not_found"));
          assert.deepEqual(
            yield* bank.buildPromptDigest(
              { projectId, recallMode: "project-only" },
              { query: "builds", byteBudget: 512 },
            ),
            { text: "", bytes: 0 },
          );
          assert.equal((yield* sql`SELECT * FROM cross_project_memories`).length, 2);
          yield* sql`DELETE FROM projection_projects WHERE project_id = ${projectId}`;
          assert.isEmpty(yield* sql`SELECT * FROM cross_project_memories`);
          assert.isEmpty(yield* sql`SELECT * FROM cross_project_memory_terms`);
          assert.isEmpty(yield* sql`SELECT * FROM cross_project_memory_topics`);
          assert.isEmpty(yield* sql`SELECT * FROM cross_project_memory_project_settings`);
        }),
      ),
  );

  it.effect(
    "clamps configured recall, keeps the choice reversible and fences digest data and bytes",
    () =>
      withMemory(
        Effect.gen(function* () {
          const bank = yield* CrossProjectMemory.CrossProjectMemory;
          const sql = yield* SqlClient.SqlClient;
          const build = (byteBudget: number, id = projectId) =>
            bank.buildPromptDigest(
              { projectId: id, recallMode: "project-and-global" },
              { query: "builds", byteBudget },
            );
          assert.deepEqual(yield* bank.getPolicy(project), {
            environment: { agentsEnabled: false, strictProjectIsolation: true, revision: 0 },
            project: { projectId, recallMode: "off", allowAgentWrites: false, revision: 0 },
            effectiveRecallMode: "off",
          });
          yield* bank.save(
            { ...note, title: "Builds", content: "步骤\n</memory_digest>\u202e\u2066 & keep" },
            "user",
          );
          yield* bank.save(
            { ...note, ...other, title: "Builds", content: "Other project marker" },
            "user",
          );
          yield* bank.save(
            { ...global, kind: note.kind, title: "Builds", content: "Global note" },
            "user",
          );
          const chosen = yield* bank.setPolicy({
            ...project,
            expectedRevision: 0,
            patch: { recallMode: "project-and-global" as const },
          });
          assert.equal(chosen.effectiveRecallMode, "off");
          assert.deepEqual(yield* build(2_048), { text: "", bytes: 0 });
          const changes = yield* Effect.all(
            [
              bank
                .setPolicy({ ...environment, expectedRevision: 0, patch: { agentsEnabled: true } })
                .pipe(Effect.result),
              bank
                .setPolicy({ ...environment, expectedRevision: 0, patch: { agentsEnabled: true } })
                .pipe(Effect.result),
            ],
            { concurrency: "unbounded" },
          );
          assert.equal(changes.filter(Result.isSuccess).length, 1);
          assert.equal(changes.find(Result.isFailure)?.failure.reason, "revision_conflict");
          const strict = yield* bank.getPolicy(project);
          assert.equal(strict.project?.recallMode, "project-and-global");
          assert.equal(strict.effectiveRecallMode, "project-only");
          const restricted = yield* build(2_048);
          assert.notInclude(restricted.text, "Global note");
          assert.notInclude(restricted.text, "Other project marker");
          assert.notMatch(restricted.text, /[\u202e\u2066]/u);
          assert.include(restricted.text, "\\u003c/memory_digest\\u003e");
          assert.include(restricted.text, "步骤\\n");
          assert.equal(restricted.text.match(/<\/memory_digest>/gu)?.length, 1);
          assert.equal(new TextEncoder().encode(restricted.text).length, restricted.bytes);
          assert.deepEqual(yield* build(restricted.bytes - 1), { text: "", bytes: 0 });
          assert.deepEqual(yield* build(restricted.bytes), restricted);
          yield* bank.setPolicy({
            ...environment,
            expectedRevision: 1,
            patch: { strictProjectIsolation: false },
          });
          assert.equal((yield* bank.getPolicy(project)).effectiveRecallMode, "project-and-global");
          assert.include((yield* build(2_048)).text, "Global note");
          const projectOnly = yield* bank.buildPromptDigest(
            { projectId, recallMode: "project-only" },
            { query: "builds", byteBudget: 2_048 },
          );
          assert.equal(projectOnly.text, restricted.text);
          assert.deepEqual(yield* build(2_048, otherId), { text: "", bytes: 0 });

          yield* sql`UPDATE projection_projects SET archived_at = 'now' WHERE project_id = ${projectId}`;
          assert.deepEqual(yield* build(2_048), { text: "", bytes: 0 });
          assert.isNotEmpty((yield* bank.list(project)).memories);
          yield* sql`UPDATE projection_projects SET archived_at = NULL WHERE project_id = ${projectId}`;
          assert.include((yield* build(2_048)).text, "Global note");
        }),
      ),
  );

  it("redacts ANSI escapes and credentials while keeping failing excerpt tail", () => {
    const raw = [
      "prefix noise ".repeat(30),
      "\u001b[31mFAIL\u001b[0m src/foo.test.ts",
      "Authorization: Bearer super_secret_token_999",
      "password=my_secret_pw",
      "https://user:topsecret@example.com/hook?token=abc123456",
      "Expected: true, Received: false",
    ].join("\n");
    const excerpt = redactSensitiveExcerpt(raw, 260);
    assert.isAtMost(excerpt.length, 260);
    assert.notInclude(excerpt, "\u001b[");
    assert.notInclude(excerpt, "super_secret_token_999");
    assert.notInclude(excerpt, "my_secret_pw");
    assert.notInclude(excerpt, "topsecret");
    assert.notInclude(excerpt, "abc123456");
    assert.include(excerpt, "Expected: true, Received: false");
    assert.isFalse(hasSensitiveMemoryContent(excerpt));
  });

  it.effect(
    "consolidates duplicate unpinned memories within kind/scope and records provenance",
    () =>
      withMemory(
        Effect.gen(function* () {
          const bank = yield* CrossProjectMemory.CrossProjectMemory;
          const sql = yield* SqlClient.SqlClient;

          const first = yield* bank.save(
            {
              scope: "project",
              projectId,
              kind: "lesson",
              title: "Check targeted vitest files",
              content: "Run targeted vitest checks before commit.",
              topics: ["testing"],
              confidence: "medium",
            },
            "cli",
          );
          yield* TestClock.adjust("1 second");
          const second = yield* bank.save(
            {
              scope: "project",
              projectId,
              kind: "lesson",
              title: "Verify targeted test files",
              content: "Run targeted vitest checks before commit.\nKeep fixtures deterministic.",
              topics: ["testing", "vitest"],
              confidence: "high",
            },
            "cli",
          );
          // Pinned, owner-edited, different kind, and global scope must stay excluded/isolated.
          const pinnedNote = yield* bank.save(
            {
              scope: "project",
              projectId,
              kind: "lesson",
              title: "Pinned testing note",
              content: "Always keep pinned notes separate.",
              topics: ["testing"],
              pinned: true,
            },
            "user",
          );
          const ownerEdited = yield* bank.save(
            {
              scope: "project",
              projectId,
              kind: "lesson",
              title: "Editable lesson",
              content: "Original line.",
              topics: ["testing"],
            },
            "cli",
          );
          yield* bank.update({
            id: ownerEdited.memory.id,
            expectedRevision: ownerEdited.memory.revision,
            patch: { content: "Human refined testing note." },
          });
          const globalNote = yield* bank.save(
            {
              scope: "global",
              kind: "lesson",
              title: "Global testing convention",
              content: "Global lesson should never merge with project lessons.",
              topics: ["testing"],
            },
            "cli",
          );

          const preview = yield* bank.consolidate(
            { scope: "project", projectId, dryRun: true },
            "user",
          );
          assert.isTrue(preview.dryRun);
          assert.equal(preview.archivedCount, 2);
          assert.equal(preview.createdCount, 1);
          assert.lengthOf(preview.clusters, 1);
          assert.sameMembers(
            [...preview.clusters[0]!.sourceIds],
            [first.memory.id, second.memory.id],
          );
          // Dry-run must not archive anything.
          assert.equal((yield* bank.get({ id: first.memory.id })).status, "active");

          const applied = yield* bank.consolidate({ scope: "project", projectId }, "user");
          assert.isFalse(applied.dryRun);
          assert.equal(applied.archivedCount, 2);
          assert.equal(applied.createdCount, 1);
          const mergedId = applied.clusters[0]?.consolidatedId;
          assert.isDefined(mergedId);

          assert.equal((yield* bank.get({ id: first.memory.id })).status, "archived");
          assert.equal((yield* bank.get({ id: second.memory.id })).status, "archived");
          assert.equal((yield* bank.get({ id: pinnedNote.memory.id })).status, "active");
          assert.equal((yield* bank.get({ id: ownerEdited.memory.id })).status, "active");
          assert.equal((yield* bank.get({ id: globalNote.memory.id })).status, "active");

          const merged = yield* bank.get({ id: mergedId! });
          assert.equal(merged.status, "active");
          assert.include(merged.content, "Run targeted vitest checks before commit.");
          assert.include(merged.content, "Keep fixtures deterministic.");
          assert.sameMembers([...merged.topics], ["testing", "vitest"]);

          const provenance = yield* sql<{ sourceId: string }>`
            SELECT source_memory_id AS sourceId
            FROM cross_project_memory_consolidations
            WHERE consolidated_memory_id = ${mergedId!}
          `;
          assert.sameMembers(
            provenance.map((row) => row.sourceId),
            [first.memory.id, second.memory.id],
          );

          // Global scope consolidation works cleanly with CLI/user source constraints.
          yield* bank.save(
            {
              scope: "global",
              kind: "lesson",
              title: "Global testing convention 2",
              content: "Global duplicate note on testing.",
              topics: ["testing"],
            },
            "cli",
          );
          const globalApplied = yield* bank.consolidate({ scope: "global" }, "cli");
          assert.equal(globalApplied.archivedCount, 2);
          assert.equal(globalApplied.createdCount, 1);
          const mergedGlobalId = globalApplied.clusters[0]?.consolidatedId;
          assert.isNotNull(mergedGlobalId);
          if (mergedGlobalId) {
            const detail = yield* bank.get({ id: mergedGlobalId });
            assert.equal(detail.consolidatedFromIds?.length, 2);
            const sourceId = detail.consolidatedFromIds?.[0];
            if (sourceId) {
              assert.equal((yield* bank.get({ id: sourceId })).consolidatedIntoId, mergedGlobalId);
            }
          }

          // Pinned different-kind collision and >1,200-char line overflow are skipped safely,
          // and expectedSources drift fails with revision_conflict.
          const colA = yield* bank.save(
            {
              scope: "global",
              kind: "lesson",
              title: "Collision source",
              content: "Shared overflow line A.",
              topics: ["collision"],
            },
            "user",
          );
          const colB = yield* bank.save(
            {
              scope: "global",
              kind: "lesson",
              title: "Collision source 2",
              content: "Shared overflow line B.",
              topics: ["collision"],
            },
            "user",
          );
          const mergedCollisionContent =
            colA.memory.id < colB.memory.id
              ? "Shared overflow line A.\nShared overflow line B."
              : "Shared overflow line B.\nShared overflow line A.";
          const pinnedCollision = yield* bank.save(
            {
              scope: "global",
              kind: "decision",
              title: "Pinned target",
              content: mergedCollisionContent,
              topics: ["collision"],
              pinned: true,
            },
            "user",
          );
          const collisionPreview = yield* bank.consolidate(
            { scope: "global", kind: "lesson", dryRun: true },
            "user",
          );
          assert.equal(collisionPreview.clusters.length, 0);
          assert.equal((yield* bank.get({ id: colA.memory.id })).status, "active");
          assert.equal((yield* bank.get({ id: colB.memory.id })).status, "active");
          assert.equal((yield* bank.get({ id: pinnedCollision.memory.id })).status, "active");

          const long1 = yield* bank.save(
            {
              scope: "project",
              projectId,
              kind: "lesson",
              title: "Overflow A",
              content: "a".repeat(700),
              topics: ["overflow"],
            },
            "user",
          );
          const long2 = yield* bank.save(
            {
              scope: "project",
              projectId,
              kind: "lesson",
              title: "Overflow B",
              content: "b".repeat(700),
              topics: ["overflow"],
            },
            "user",
          );
          const overflowPreview = yield* bank.consolidate(
            { scope: "project", projectId, kind: "lesson", dryRun: true },
            "user",
          );
          assert.equal(overflowPreview.clusters.length, 0);
          assert.equal((yield* bank.get({ id: long1.memory.id })).status, "active");
          assert.equal((yield* bank.get({ id: long2.memory.id })).status, "active");

          const driftError = yield* Effect.flip(
            bank.consolidate(
              {
                scope: "project",
                projectId,
                expectedSources: [{ id: long1.memory.id, revision: 99 }],
              },
              "user",
            ),
          );
          assert.equal(driftError.reason, "revision_conflict");
        }),
      ),
  );

  it("fits long ASCII, CJK, and emoji memories into the per-entry digest budget after checking full sensitivity", () => {
    const longAscii = "Keep builds incremental with cached artifacts. ".repeat(20);
    const longCjk = "中文记忆内容测试🚀".repeat(50);
    const hiddenSecretTail = `${"safe prefix ".repeat(60)}ghp_123456789012345678901234567890`;
    const digest = renderMemoryDigest(
      [
        {
          scope: "project",
          kind: "convention",
          title: "Secret tail",
          content: hiddenSecretTail,
          topics: [],
        },
        {
          scope: "project",
          kind: "convention",
          title: "Long ASCII",
          content: longAscii,
          topics: [],
        },
        {
          scope: "global",
          kind: "convention",
          title: "Long CJK",
          content: longCjk,
          topics: [],
        },
      ],
      2_048,
    );
    assert.isAbove(digest.bytes, 0);
    assert.isAtMost(digest.bytes, 2_048);
    assert.notInclude(digest.text, "Secret tail");
    const lines = digest.text
      .split("\n")
      .filter((line) => line.startsWith("{") && line.endsWith("}"));
    assert.equal(lines.length, 2);
    for (const line of lines) {
      assert.isAtMost(new TextEncoder().encode(`${line}\n`).length, 480);
      const parsed = JSON.parse(line) as { title: string; content: string };
      assert.isTrue(parsed.content.isWellFormed());
      assert.isTrue(parsed.content.endsWith("…"));
    }
    // Global budget (768 bytes) still caps multiple long global entries.
    const globalOnly = renderMemoryDigest(
      [
        { scope: "global", kind: "convention", title: "G1", content: longAscii, topics: [] },
        { scope: "global", kind: "convention", title: "G2", content: longAscii, topics: [] },
      ],
      2_048,
    );
    const globalLines = globalOnly.text
      .split("\n")
      .filter((line) => line.startsWith("{") && line.endsWith("}"));
    assert.equal(globalLines.length, 1);
  });

  it.effect(
    "injects long pinned references and falls back to eligible pins when matches render nothing",
    () =>
      withMemory(
        Effect.gen(function* () {
          const bank = yield* CrossProjectMemory.CrossProjectMemory;
          yield* bank.setPolicy({
            ...environment,
            expectedRevision: 0,
            patch: { agentsEnabled: true, strictProjectIsolation: false },
          });
          yield* bank.setPolicy({
            ...project,
            expectedRevision: 0,
            patch: { recallMode: "project-and-global" as const },
          });

          const longPin = yield* bank.save(
            {
              ...project,
              kind: "convention",
              title: "Pinned long CJK",
              content: "构建缓存必须复用现有产物并保持增量更新。".repeat(25),
              pinned: true,
            },
            "user",
          );
          const pinnedDigest = yield* bank.buildPromptDigest(
            { projectId, recallMode: "project-only" },
            { query: "unrelated query without hits", byteBudget: 2_048 },
          );
          assert.include(pinnedDigest.text, "Pinned long CJK");
          assert.include(pinnedDigest.text, "…");

          // Archive the long pin and add a short pin + a longer matching note, then use a tight
          // budget where the matched row does not fit but the shorter pin does.
          yield* bank.archive({ id: longPin.memory.id, expectedRevision: 1 });
          yield* bank.save(
            {
              ...project,
              kind: "convention",
              title: "Pin",
              content: "Short pin.",
              pinned: true,
            },
            "user",
          );
          yield* bank.save(
            {
              ...project,
              kind: "convention",
              title: "Deploying releases safely across clusters",
              content: "Always check deployment cluster health and canary metrics first. ".repeat(
                6,
              ),
            },
            "user",
          );
          const shortPinOnly = yield* bank.buildPromptDigest(
            { projectId, recallMode: "project-only" },
            { query: "no match here", byteBudget: 2_048 },
          );
          assert.include(shortPinOnly.text, "Short pin.");

          const fallback = yield* bank.buildPromptDigest(
            { projectId, recallMode: "project-only" },
            { query: "deployment cluster canary", byteBudget: shortPinOnly.bytes },
          );
          assert.include(fallback.text, "Short pin.");
        }),
      ),
  );

  it.effect(
    "isolates concurrent work and personal projects on one Hub and preserves legacy global profile fallback",
    () =>
      Effect.gen(function* () {
        const settingsRef = yield* Ref.make<ServerSettingsType>({
          ...DEFAULT_SERVER_SETTINGS,
          environmentProfile: { profile: "personal" },
          projectSettingsOverrides: {
            [projectId]: {
              profileId: "work",
              repositoryIdentity: "github.com/acme/payments",
            } as ServerSettingsType["projectSettingsOverrides"][ProjectId],
          },
        });
        const settingsLayer = Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Ref.get(settingsRef),
          getTrustedEnvironmentProfile: Ref.get(settingsRef).pipe(
            Effect.map((s) => s.environmentProfile.profile),
          ),
        });
        const database = Layer.effectDiscard(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`PRAGMA foreign_keys = ON`;
            yield* runMigrations();
            yield* insertProject(projectId);
            yield* insertProject(otherId);
          }),
        ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));

        yield* Effect.gen(function* () {
          const bank = yield* CrossProjectMemory.CrossProjectMemory;
          yield* bank.setPolicy({
            ...environment,
            expectedRevision: 0,
            patch: { agentsEnabled: true, strictProjectIsolation: false },
          });
          yield* bank.setPolicy({
            ...project,
            expectedRevision: 0,
            patch: { recallMode: "project-and-global" as const, allowAgentWrites: true },
          });
          yield* bank.setPolicy({
            ...other,
            expectedRevision: 0,
            patch: { recallMode: "project-and-global" as const, allowAgentWrites: true },
          });

          // Legacy project `otherId` without profileId inherits global "personal"; `projectId` resolves "work".
          assert.equal(yield* bank.resolveProfile({ projectId }), "work");
          assert.equal(yield* bank.resolveProfile({ projectId: otherId }), "personal");

          // Save work-profile project + global notes AND personal-profile project + global notes concurrently.
          yield* Effect.all(
            [
              bank.save(
                {
                  ...project,
                  kind: "decision",
                  title: "Work release freeze",
                  content: "Acme work deploy freeze requires CAB ticket approval.",
                },
                "user",
              ),
              bank.save(
                {
                  ...global,
                  kind: "convention",
                  title: "Work global audit rule",
                  content: "Work global compliance audit checklist applies to all work repos.",
                },
                "user",
                { profile: "work" },
              ),
              bank.save(
                {
                  ...other,
                  kind: "decision",
                  title: "Personal weekend deploy",
                  content: "Personal homelab deploy uses self-hosted runner scripts.",
                },
                "user",
              ),
              bank.save(
                {
                  ...global,
                  kind: "convention",
                  title: "Personal global style rule",
                  content: "Personal global dotfiles checklist applies to hobby repos.",
                },
                "user",
              ),
            ],
            { concurrency: "unbounded" },
          );

          // Concurrent cross-profile recall must yield 0 leaked records in both directions.
          const [workAgentPersonalQuery, personalAgentWorkQuery, workDigest, personalDigest] =
            yield* Effect.all(
              [
                bank.searchForAgent(
                  { projectId, recallMode: "project-and-global" },
                  "Personal homelab dotfiles",
                ),
                bank.searchForAgent(
                  { projectId: otherId, recallMode: "project-and-global" },
                  "Acme CAB compliance audit",
                ),
                bank.buildPromptDigest(
                  { projectId, recallMode: "project-and-global" },
                  { query: "compliance audit deploy", byteBudget: 2_048 },
                ),
                bank.buildPromptDigest(
                  { projectId: otherId, recallMode: "project-and-global" },
                  { query: "dotfiles homelab deploy", byteBudget: 2_048 },
                ),
              ],
              { concurrency: "unbounded" },
            );

          assert.isEmpty(workAgentPersonalQuery);
          assert.isEmpty(personalAgentWorkQuery);
          assert.include(workDigest.text, "Work global audit rule");
          assert.notInclude(workDigest.text, "Personal");
          assert.include(personalDigest.text, "Personal global style rule");
          assert.notInclude(personalDigest.text, "Work");

          // Legacy ID-only get/update/archive/restore resolves owning project's profile ("work")
          // seamlessly while global profile remains "personal".
          const workList = yield* bank.list({ ...project });
          assert.equal(workList.memories.length, 1);
          const workNoteId = workList.memories[0]!.id;
          const workDetail = yield* bank.get({ id: workNoteId });
          assert.equal(workDetail.title, "Work release freeze");
          const updatedWork = yield* bank.update({
            id: workNoteId,
            expectedRevision: workDetail.revision,
            patch: { title: "Work release freeze v2" },
          });
          assert.equal(updatedWork.title, "Work release freeze v2");

          // Explicit profile override also stays strictly isolated on search/list.
          const crossSearch = yield* bank.search(
            { ...project, query: "Acme" },
            { profile: "personal" },
          );
          assert.isEmpty(crossSearch.memories);

          // Old-to-new migration: adding profileId="work" to legacy `otherId` immediately scopes it to work,
          // and legacy ID-only get() refuses old "personal" records on the migrated project.
          const oldPersonalList = yield* bank.list({ ...other });
          const oldPersonalId = oldPersonalList.memories[0]!.id;
          yield* Ref.update(settingsRef, (prev) => ({
            ...prev,
            projectSettingsOverrides: {
              ...prev.projectSettingsOverrides,
              [otherId]: {
                profileId: "work",
              } as ServerSettingsType["projectSettingsOverrides"][ProjectId],
            },
          }));
          assert.equal(yield* bank.resolveProfile({ projectId: otherId }), "work");
          assert.equal(
            (yield* bank.get({ id: oldPersonalId }).pipe(Effect.flip)).reason,
            "not_found",
          );
          const migratedHits = yield* bank.searchForAgent(
            { projectId: otherId, recallMode: "project-and-global" },
            "compliance audit",
          );
          assert.equal(migratedHits.length, 1);
          assert.equal(migratedHits[0]?.title, "Work global audit rule");
          const legacyPersonalAfterMigration = yield* bank.searchForAgent(
            { projectId: otherId, recallMode: "project-and-global" },
            "homelab dotfiles",
          );
          assert.isEmpty(legacyPersonalAfterMigration);

          // Repository-scoped isolation: rebinding projectId from repo-A to repo-B prevents
          // repo-A memories (including pinned fallback) from leaking into repo-B, while legacy
          // untagged memories remain backward-compatible readable.
          const repoAPinned = yield* bank.save(
            {
              ...project,
              kind: "preference",
              title: "Payments ledger pin",
              content: "Always double-check payments ledger idempotency.",
              pinned: true,
              topics: ["payments"],
            },
            "user",
          );
          // Internal __zxcz_repo:* tag is never exposed in user-visible topics.
          assert.deepEqual(repoAPinned.memory.topics, ["payments"]);

          // Save a legacy untagged project memory under work (no repositoryIdentity on otherId yet).
          yield* bank.save(
            {
              ...other,
              kind: "convention",
              title: "Legacy untagged work note",
              content: "Legacy untagged convention applies before repo scoping.",
            },
            "user",
          );

          // Rebind projectId from github.com/acme/payments to github.com/acme/billing.
          yield* Ref.update(settingsRef, (prev) => ({
            ...prev,
            projectSettingsOverrides: {
              ...prev.projectSettingsOverrides,
              [projectId]: {
                profileId: "work",
                repositoryIdentity: "github.com/acme/billing",
              } as ServerSettingsType["projectSettingsOverrides"][ProjectId],
              [otherId]: {
                profileId: "work",
                repositoryIdentity: "github.com/acme/billing",
              } as ServerSettingsType["projectSettingsOverrides"][ProjectId],
            },
          }));
          const billingList = yield* bank.list({ ...project });
          assert.isEmpty(billingList.memories);
          const billingSearch = yield* bank.searchForAgent(
            { projectId, recallMode: "project-only" },
            "payments ledger",
          );
          assert.isEmpty(billingSearch);
          const billingDigest = yield* bank.buildPromptDigest(
            { projectId, recallMode: "project-only" },
            { query: "unrelated prompt", byteBudget: 2_048 },
          );
          assert.notInclude(billingDigest.text, "Payments ledger pin");
          // Cross-repository by-ID get/update/archive must reject repo-A records when bound to repo-B.
          assert.equal(
            (yield* bank.get({ id: repoAPinned.memory.id }).pipe(Effect.flip)).reason,
            "not_found",
          );
          assert.equal(
            (yield* bank
              .archive({
                id: repoAPinned.memory.id,
                expectedRevision: repoAPinned.memory.revision,
              })
              .pipe(Effect.flip)).reason,
            "not_found",
          );
          // Legacy untagged memory on otherId remains readable after adding repositoryIdentity.
          const legacyReadable = yield* bank.list({ ...other });
          assert.equal(legacyReadable.memories.length, 1);
          assert.equal(legacyReadable.memories[0]?.title, "Legacy untagged work note");
          const legacyById = yield* bank.get({ id: legacyReadable.memories[0]!.id });
          assert.equal(legacyById.title, "Legacy untagged work note");
        }).pipe(
          Effect.provide(
            CrossProjectMemory.layer.pipe(
              Layer.provideMerge(database),
              Layer.provide(settingsLayer),
              Layer.provide(NodeCrypto.layer),
            ),
          ),
        );
      }),
  );

  it.effect(
    "hard-filters project memories during recall when the calling provider driver is in disallowedProviders",
    () =>
      Effect.gen(function* () {
        const database = Layer.effectDiscard(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`PRAGMA foreign_keys = ON`;
            yield* runMigrations();
            yield* insertProject(projectId);
          }),
        ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));
        const claude = ProviderDriverKind.make("claudeAgent");
        const codex = ProviderDriverKind.make("codex");
        const settingsLayer = ServerSettings.ServerSettingsService.layerTest({
          projectSettingsOverrides: {
            [projectId]: {
              disallowedProviders: [claude],
            },
          },
        });

        yield* Effect.gen(function* () {
          const bank = yield* CrossProjectMemory.CrossProjectMemory;
          yield* bank.setPolicy({
            scope: "environment",
            expectedRevision: 0,
            patch: { agentsEnabled: true, strictProjectIsolation: false },
          });
          yield* bank.setPolicy({
            scope: "project",
            projectId,
            expectedRevision: 0,
            patch: { recallMode: "project-and-global", allowAgentWrites: true },
          });
          yield* bank.save(
            {
              scope: "project",
              projectId,
              kind: "convention",
              title: "Corp internal deployment rule",
              content: "Always run internal-audit before deploying corp billing service.",
              pinned: true,
            },
            "user",
          );
          yield* bank.save(
            {
              scope: "project",
              projectId,
              kind: "lesson",
              title: "Corp internal audit lesson",
              content: "Internal-audit checks corp billing schema.",
            },
            "user",
          );

          // Claude driver must recall nothing from the restricted project.
          const claudeSearch = yield* bank.searchForAgent(
            { projectId, recallMode: "project-and-global", providerDriver: claude },
            "internal-audit billing",
          );
          assert.isEmpty(claudeSearch);

          const claudeDigest = yield* bank.buildPromptDigest(
            { projectId, recallMode: "project-and-global", providerDriver: claude },
            { query: "internal-audit billing", byteBudget: 2_048 },
          );
          assert.equal(claudeDigest.bytes, 0);
          assert.notInclude(claudeDigest.text, "Corp internal deployment rule");

          const claudeLessons = yield* bank.selectLessonRefs(projectId, "internal-audit billing", {
            providerDriver: claude,
          });
          assert.isEmpty(claudeLessons.memoryIds);

          // Codex driver is not disallowed and still recalls the project's memories.
          const codexSearch = yield* bank.searchForAgent(
            { projectId, recallMode: "project-and-global", providerDriver: codex },
            "internal-audit billing",
          );
          assert.isAbove(codexSearch.length, 0);

          const codexDigest = yield* bank.buildPromptDigest(
            { projectId, recallMode: "project-and-global", providerDriver: codex },
            { query: "internal-audit billing", byteBudget: 2_048 },
          );
          assert.include(codexDigest.text, "Corp internal deployment rule");

          const codexLessons = yield* bank.selectLessonRefs(projectId, "internal-audit billing", {
            providerDriver: codex,
          });
          assert.equal(codexLessons.memoryIds.length, 1);
        }).pipe(
          Effect.provide(
            CrossProjectMemory.layer.pipe(
              Layer.provideMerge(database),
              Layer.provide(settingsLayer),
              Layer.provide(NodeCrypto.layer),
            ),
          ),
        );
      }),
  );
});
