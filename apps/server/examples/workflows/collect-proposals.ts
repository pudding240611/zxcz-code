// Set the registered project ID for scheduled runs. For a manual run, use t3 workflow start
// collect-proposals with a unique --key and --input '{"scheduledAt":"manual","projectId":"your-project-id"}'.
const { every, proposals, step, Tick, workflow } = T3;
const defaultProjectId = "replace-with-your-project-id";

export default workflow(
  "collect-proposals",
  {
    version: 1,
    payload: Schema.Struct({
      ...Tick.fields,
      projectId: Schema.optionalKey(Schema.NonEmptyString),
    }),
    returns: proposals.PullMuseResult,
    triggers: [every("1 hour")],
  },
  ({ projectId = defaultProjectId }) =>
    step(
      "pull-muse",
      { returns: proposals.PullMuseResult },
      proposals.pullMuse({ projectId, sources: ["ideas", "goals", "feed"], limit: 20 }),
    ),
);
