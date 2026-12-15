import { type EnvironmentId, isListedThreadLineage } from "@t3tools/contracts";

import type { EnvironmentProject, EnvironmentThreadShell } from "./models.ts";
import { projectKey } from "./entities.ts";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

export function planProjectRemoval<
  Thread extends Pick<EnvironmentThreadShell, "id" | "environmentId" | "projectId" | "lineage">,
>(
  options: {
    readonly members: ReadonlyArray<
      Pick<EnvironmentProject, "id" | "environmentId" | "title" | "workspaceRoot"> & {
        readonly environmentLabel?: string | null;
      }
    >;
    readonly groupMemberCount: number;
    readonly hasOtherMembers: boolean;
    readonly displayName: string;
    readonly threads: ReadonlyArray<Thread>;
    /** The members' threads this client does not hold: older settled threads its shell left out. */
    readonly unloadedThreadCount?: number;
    /** Read together with the thread list, before asking for confirmation. */
    readonly snapshotSequence?: (environmentId: EnvironmentId) => number | undefined;
  },
  resolve: MFunctionType = mFallback,
) {
  const { members, groupMemberCount, hasOtherMembers, displayName, threads } = options;
  const memberKey = ({ environmentId, id }: Pick<EnvironmentProject, "id" | "environmentId">) =>
    projectKey({ environmentId, projectId: id });
  const memberKeys = new Set(members.map(memberKey));
  const projectThreads = threads.filter((thread) => memberKeys.has(projectKey(thread)));
  const listedThreads = projectThreads.filter((thread) => isListedThreadLineage(thread.lineage));
  // Side chats and subagents go with their parent but never show in thread lists.
  const threadCount = listedThreads.length + (options.unloadedThreadCount ?? 0);
  const isWholeGroup = members.length === groupMemberCount;
  const targetKind = hasOtherMembers || !isWholeGroup ? "checkout" : "project";
  const singleMember = members.length === 1 ? members[0]! : null;
  const targetLabel = singleMember?.title ?? displayName;
  const confirmationMessage = [
    threadCount > 0
      ? targetKind === "checkout"
        ? resolve(
            msg(
              '{count, plural, one {Remove checkout "{label}" and delete its {count} thread?} other {Remove checkout "{label}" and delete its {count} threads?}}',
              { count: threadCount, label: targetLabel },
            ),
          )
        : resolve(
            msg(
              '{count, plural, one {Remove project "{label}" and delete its {count} thread?} other {Remove project "{label}" and delete its {count} threads?}}',
              { count: threadCount, label: targetLabel },
            ),
          )
      : targetKind === "checkout"
        ? resolve(msg('Remove checkout "{label}"?', { label: targetLabel }))
        : resolve(msg('Remove project "{label}"?', { label: targetLabel })),
    ...(singleMember
      ? [
          resolve(msg("Path: {path}", { path: singleMember.workspaceRoot })),
          ...(singleMember.environmentLabel
            ? [
                resolve(
                  msg("Environment: {environment}", {
                    environment: singleMember.environmentLabel,
                  }),
                ),
              ]
            : []),
        ]
      : [resolve(msg("This removes {count} grouped project entries.", { count: members.length }))]),
    ...(threadCount > 0
      ? [
          resolve(
            msg(
              "Those threads and any archived threads are deleted from zxcz Code. Provider sessions are kept.",
            ),
          ),
        ]
      : [
          resolve(
            msg("Any archived threads are deleted from zxcz Code. Provider sessions are kept."),
          ),
        ]),
    isWholeGroup && !hasOtherMembers
      ? resolve(msg("This removes only the project entries, not the files on disk."))
      : resolve(msg("Other entries in this grouped project are unaffected.")),
    resolve(msg("This action cannot be undone.")),
  ].join("\n");

  const emptyConfirmation = { expectedThreadIds: [], snapshotSequence: 0 };
  const confirmations = new Map(
    members.map((member) => [
      memberKey(member),
      {
        expectedThreadIds: listedThreads.flatMap((thread) =>
          thread.environmentId === member.environmentId && thread.projectId === member.id
            ? [thread.id]
            : [],
        ),
        // Without a shell watermark, only the explicitly listed IDs were confirmed.
        snapshotSequence: options.snapshotSequence?.(member.environmentId) ?? 0,
      },
    ]),
  );
  const confirmedThreads = (member: Pick<EnvironmentProject, "id" | "environmentId">) =>
    confirmations.get(memberKey(member)) ?? emptyConfirmation;

  return { projectThreads, isWholeGroup, targetKind, confirmationMessage, confirmedThreads };
}
