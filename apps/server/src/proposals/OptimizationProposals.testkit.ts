import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { ProjectId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import ProjectsMigration from "../persistence/Migrations/005_Projections.ts";
import ProjectArchiveMigration from "../persistence/Migrations/076_ProjectionProjectsPinArchive.ts";
import MemoryMigration from "../persistence/Migrations/122_CrossProjectMemory.ts";
import MemoryContainmentMigration from "../persistence/Migrations/123_CrossProjectMemoryContainment.ts";
import EnvironmentProfileMemoryScopeMigration from "../persistence/Migrations/131_EnvironmentProfileMemoryScope.ts";
import WorkflowsMigration from "../persistence/Migrations/110_Workflows.ts";
import IterationMigration from "../persistence/Migrations/124_AutonomousIteration.ts";
import ProposalsMigration from "../persistence/Migrations/120_OptimizationProposals.ts";
import * as OptimizationProposals from "./OptimizationProposals.ts";

export const projectId = ProjectId.make("proposals-test");
export const otherProjectId = ProjectId.make("proposals-other-test");

const layerDatabase = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA foreign_keys = ON`;
    yield* ProjectsMigration;
    yield* ProjectArchiveMigration;
    yield* ProposalsMigration;
    yield* MemoryMigration;
    yield* MemoryContainmentMigration;
    yield* EnvironmentProfileMemoryScopeMigration;
    yield* WorkflowsMigration;
    yield* IterationMigration;
    for (const id of [projectId, otherProjectId]) {
      yield* sql`
        INSERT INTO projection_projects
          (project_id, title, workspace_root, scripts_json, created_at, updated_at)
        VALUES (${id}, 'Test project', '/work/project', '[]', '', '')
      `;
    }
  }),
).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })));

export const layerCollector = OptimizationProposals.layer.pipe(
  Layer.provideMerge(layerDatabase),
  Layer.provide(NodeCrypto.layer),
);
