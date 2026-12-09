const { proposals, step, workflow } = T3;

export default workflow(
  "collect-proposals",
  { version: 1, payload: Schema.Struct({}), returns: Schema.String },
  Effect.fn("test.collectProposals")(function* () {
    const submitted = yield* step(
      "submit",
      { returns: proposals.SubmitResult },
      proposals.submit({
        projectId: "eval-project",
        title: "Reuse test fixtures",
        body: "Build one fixture for both tests.",
      }),
    );
    const pulled = yield* step(
      "pull",
      { returns: proposals.PullMuseResult },
      proposals.pullMuse({ projectId: "eval-project", sources: ["ideas"] }),
    );
    return `${submitted.outcome}:${pulled.sources.ideas?.inserted}`;
  }),
);
