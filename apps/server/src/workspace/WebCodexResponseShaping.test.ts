import { describe, expect, it } from "vite-plus/test";
import {
  ensureTextContentForStructuredResult,
  pruneRepeatedJobAttentionInPayload,
} from "./WebCodexResponseShaping.ts";

describe("WebCodex response shaping", () => {
  it("deduplicates exact failure summaries and preserves distinct stream attribution", () => {
    const structuredContent = {
      error: "Command failed",
      output: { stdout_tail: "result", stderr_tail: "diagnostic" },
    };
    const distinctText = { type: "text", text: "Command failed\n\nstdout_tail:\ndiagnostic" };
    expect(
      ensureTextContentForStructuredResult({
        result: {
          structuredContent,
          content: [
            { type: "text", text: "Command failed\n\nstderr_tail:\ndiagnostic" },
            distinctText,
            { type: "image", data: "AQ==" },
          ],
        },
      }),
    ).toEqual({
      result: {
        structuredContent,
        content: [
          distinctText,
          { type: "image", data: "AQ==" },
          { type: "text", text: JSON.stringify(structuredContent) },
        ],
      },
    });
  });

  it("acknowledges terminal notices once and still exposes them to list_jobs", () => {
    const tracker = {
      ackedTerminalJobIds: new Set<string>(),
      userStoppedJobIds: new Set<string>(),
    };
    const payload = {
      result: {
        structuredContent: {
          output: { job_attention: { items: [{ job_id: "wc_job_1", status: "failed" }] } },
        },
      },
    };
    const first = pruneRepeatedJobAttentionInPayload(payload, "read_files", tracker);
    expect(first.payload).toEqual(payload);
    expect(first.tracker.ackedTerminalJobIds).toEqual(new Set(["wc_job_1"]));
    expect(tracker.ackedTerminalJobIds.size).toBe(0);
    const second = pruneRepeatedJobAttentionInPayload(payload, "read_files", first.tracker);
    expect(second.payload).toEqual({ result: { structuredContent: { output: {} } } });
    expect(pruneRepeatedJobAttentionInPayload(payload, "list_jobs", first.tracker).payload).toEqual(
      payload,
    );
  });
});
