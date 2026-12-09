import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useId } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { useEnvironment } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { remoteWorkspaceEnvironment } from "../../state/remoteWorkspace";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../ui/table";

export function ProjectRemoteWorkspaceJobs({
  environmentId,
  projectId,
  target,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  target: string;
}) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const environmentTimeZone = useEnvironment(environmentId)?.serverConfig?.environment.timeZone;
  const query = useEnvironmentQuery(
    remoteWorkspaceEnvironment.projectJobs(environmentId, projectId, target),
  );
  const jobs = query.data?.jobs ?? [];
  const titleId = useId();

  function jobTime(seconds: number | null) {
    if (seconds === null) return gt("Not available");
    const date = new Date(seconds * 1000);
    if (Number.isNaN(date.getTime())) return gt("Not available");
    const iso = date.toISOString();
    return (
      <time dateTime={iso}>
        {formatDateTimeTimestamp(iso, timestampFormat, environmentTimeZone)}
      </time>
    );
  }

  return (
    <section aria-labelledby={titleId} className="space-y-2 rounded-lg border border-border/60 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 id={titleId} className="text-sm font-medium">
          <T>Remote validation jobs</T>
        </h4>
        <Button size="xs" variant="outline" disabled={query.isPending} onClick={query.refresh}>
          <T>Refresh jobs</T>
        </Button>
      </div>
      {query.isPending ? (
        <p role="status" className="text-xs text-muted-foreground">
          <T>Loading remote validation jobs…</T>
        </p>
      ) : query.error !== null ? (
        <p role="alert" className="text-xs text-destructive-foreground">
          <T>Could not load remote validation jobs.</T>
        </p>
      ) : jobs.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          <T>No remote validation jobs yet.</T>
        </p>
      ) : (
        <Table aria-labelledby={titleId}>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">
                <T>Job ID</T>
              </TableHead>
              <TableHead scope="col">
                <T>Action</T>
              </TableHead>
              <TableHead scope="col">
                <T>Status</T>
              </TableHead>
              <TableHead scope="col">
                <T>Created at</T>
              </TableHead>
              <TableHead scope="col">
                <T>Started at</T>
              </TableHead>
              <TableHead scope="col">
                <T>Ended at</T>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {jobs.map((job) => (
              <TableRow key={job.jobId}>
                <TableCell>
                  <code>{job.jobId}</code>
                </TableCell>
                <TableCell>{job.action ?? gt("Not available")}</TableCell>
                <TableCell>{job.status}</TableCell>
                <TableCell>{jobTime(job.createdAt)}</TableCell>
                <TableCell>{jobTime(job.startedAt)}</TableCell>
                <TableCell>{jobTime(job.endedAt)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      {!query.isPending && query.error === null && query.data?.truncated ? (
        <p className="text-xs text-muted-foreground">
          <T>WebCodex returned only some of the jobs.</T>
        </p>
      ) : null}
    </section>
  );
}
