const { quota, workflow } = T3;

export default workflow(
  "quota-parking",
  { version: 1, payload: Schema.Null, returns: Schema.String },
  Effect.fn("test.quotaParking")(function* () {
    yield* quota.waitForAvailability("implement", { generation: 0, turnResetAt: null });
    return "rechecked";
  }),
);
