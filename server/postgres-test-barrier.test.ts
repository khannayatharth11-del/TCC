import assert from "node:assert/strict";
import test from "node:test";
import {
  createPostgresRaceDiagnostic,
  matchPostgresBarrierCandidates,
  runConcurrentOperationsAtPostgresBarrier,
  sanitizePostgresRaceError,
  type PostgresRaceBarrierController,
} from "./postgres-test-barrier";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function createBarrierController(options: {
  waitForCompetitors?: (signal: AbortSignal) => Promise<number[]>;
  rollbackReleases?: boolean;
  diagnosticSnapshot?: () => string;
} = {}) {
  const releaseGate = deferred<void>();
  const observedPids = [7101, 7102];
  const state = {
    acquired: false,
    released: false,
    rolledBack: false,
    cancelled: false,
    closed: false,
  };
  const barrier: PostgresRaceBarrierController = {
    async acquire() {
      state.acquired = true;
    },
    waitForCompetitors(signal) {
      if (options.waitForCompetitors) return options.waitForCompetitors(signal);
      return Promise.resolve(observedPids);
    },
    async release() {
      state.released = true;
      releaseGate.resolve();
    },
    async rollback() {
      state.rolledBack = true;
      if (options.rollbackReleases !== false) releaseGate.resolve();
    },
    observedBackendPids() {
      return observedPids;
    },
    async cancelOperations() {
      state.cancelled = true;
      releaseGate.resolve();
    },
    async close() {
      state.closed = true;
    },
    diagnosticSnapshot: options.diagnosticSnapshot,
  };
  return { barrier, releaseGate, state, observedPids };
}

test("PostgreSQL barrier waits for distinct independent backends before release", async () => {
  const { barrier, releaseGate, state, observedPids } = createBarrierController();
  const result = await runConcurrentOperationsAtPostgresBarrier(
    barrier,
    2,
    () => [
      releaseGate.promise.then(() => "first"),
      releaseGate.promise.then(() => "second"),
    ],
    { timeoutMs: 100 },
  );

  assert.deepEqual(result.results, ["first", "second"]);
  assert.deepEqual(result.backendPids, observedPids);
  assert.equal(new Set(result.backendPids).size, 2);
  assert.equal(state.released, true);
  assert.equal(state.rolledBack, false);
  assert.equal(state.closed, true);
});

test("PostgreSQL barrier timeout rolls back, cancels blocked work, and closes the controller", async () => {
  const { barrier, releaseGate, state } = createBarrierController({
    rollbackReleases: false,
    waitForCompetitors: (signal) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("barrier wait aborted")), { once: true });
    }),
  });
  await assert.rejects(
    runConcurrentOperationsAtPostgresBarrier(
      barrier,
      2,
      () => [
        releaseGate.promise.then(() => "first"),
        releaseGate.promise.then(() => "second"),
      ],
      { timeoutMs: 10 },
    ),
    /Timed out waiting for independent PostgreSQL operations/,
  );

  assert.equal(state.rolledBack, true);
  assert.equal(state.cancelled, true);
  assert.equal(state.closed, true);
});

test("PostgreSQL barrier timeout includes sanitized operation and polling diagnostics", async () => {
  const { barrier, releaseGate, state } = createBarrierController({
    rollbackReleases: false,
    diagnosticSnapshot: () => "attempts=2 elapsedMs=10 observedCandidates=1 relevantCandidates=1 distinctBackends=1 backends=7101:active:Lock:transactionid:blocking=9001:coordinator=true expectedPredicates=1:true,2:false",
    waitForCompetitors: (signal) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("barrier wait aborted")), { once: true });
    }),
  });
  await assert.rejects(
    runConcurrentOperationsAtPostgresBarrier(
      barrier,
      2,
      () => [
        Promise.resolve("resolved"),
        releaseGate.promise.then(() => "second"),
      ],
      { timeoutMs: 10 },
    ),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /operations=1:resolved,2:started/);
      assert.match(error.message, /attempts=2 elapsedMs=10/);
      assert.match(error.message, /observedCandidates=1/);
      assert.match(error.message, /expectedPredicates=1:true,2:false/);
      return true;
    },
  );

  assert.equal(state.rolledBack, true);
  assert.equal(state.cancelled, true);
  assert.equal(state.closed, true);
});

test("PostgreSQL barrier preserves valid zero-backend diagnostic snapshots", async () => {
  for (const observedCandidates of [0, 2]) {
    const snapshot =
      `attempts=12 elapsedMs=50 observedCandidates=${observedCandidates} ` +
      "relevantCandidates=0 distinctBackends=0 backends=none " +
      "expectedPredicates=1:false,2:false";

    const { barrier, releaseGate, state } = createBarrierController({
      diagnosticSnapshot: () => snapshot,
      waitForCompetitors: async () => {
        throw createPostgresRaceDiagnostic(
          "barrier-wait",
          "Timed out waiting for independent PostgreSQL lock waiters",
        );
      },
    });

    await assert.rejects(
      runConcurrentOperationsAtPostgresBarrier(
        barrier,
        2,
        () => [
          releaseGate.promise.then(() => "first"),
          releaseGate.promise.then(() => "second"),
        ],
        { timeoutMs: 100 },
      ),
      (error: unknown) => {
        const sanitized = sanitizePostgresRaceError(error);
        assert.ok(sanitized.message.includes(snapshot));
        assert.match(sanitized.message, /operations=1:started,2:started/);
        return true;
      },
    );

    assert.equal(state.rolledBack, true);
    assert.equal(state.closed, true);
  }
});

test("PostgreSQL barrier rejects malformed zero-backend diagnostic snapshots", async () => {
  const prefix =
    "attempts=12 elapsedMs=50 observedCandidates=0 relevantCandidates=0 ";

  const snapshots = [
    prefix + "distinctBackends=1 backends=none expectedPredicates=1:false,2:false",
    prefix + "distinctBackends=0 backends=none expectedPredicates=2:false,1:false",
    prefix + "distinctBackends=0 backends=none expectedPredicates=1:false,3:false",
    prefix + "distinctBackends=0 backends=none expectedPredicates=1:false password=synthetic-secret",
  ];

  for (const snapshot of snapshots) {
    const { barrier, releaseGate, state } = createBarrierController({
      diagnosticSnapshot: () => snapshot,
      waitForCompetitors: async () => {
        throw createPostgresRaceDiagnostic(
          "barrier-wait",
          "Timed out waiting for independent PostgreSQL lock waiters",
        );
      },
    });

    await assert.rejects(
      runConcurrentOperationsAtPostgresBarrier(
        barrier,
        2,
        () => [
          releaseGate.promise.then(() => "first"),
          releaseGate.promise.then(() => "second"),
        ],
        { timeoutMs: 100 },
      ),
      (error: unknown) => {
        const sanitized = sanitizePostgresRaceError(error);
        assert.equal(
          sanitized.message,
          "Timed out waiting for independent PostgreSQL lock waiters operations=1:started,2:started",
        );
        return true;
      },
    );

    assert.equal(state.rolledBack, true);
    assert.equal(state.closed, true);
  }
});

test("PostgreSQL barrier reports sanitized operation rejection before synchronization", async () => {
  const { barrier, releaseGate, state } = createBarrierController({
    waitForCompetitors: (signal) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("barrier wait aborted")), { once: true });
    }),
  });
  await assert.rejects(
    runConcurrentOperationsAtPostgresBarrier(
      barrier,
      2,
      () => [
        Promise.reject(new Error("password=do-not-print")),
        releaseGate.promise.then(() => "second"),
      ],
      { timeoutMs: 10 },
    ),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /race operation 1 rejected before reaching the barrier \(Error\)/);
      assert.equal(error.message.includes("do-not-print"), false);
      return true;
    },
  );

  assert.equal(state.rolledBack, true);
  assert.equal(state.cancelled, false);
  assert.equal(state.closed, true);
});

test("PostgreSQL barrier diagnostic falls back for sensitive custom error names", async () => {
  const { barrier, releaseGate, state } = createBarrierController({
    waitForCompetitors: (signal) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("barrier wait aborted")), { once: true });
    }),
  });
  const sensitive = new Error("password=message-secret");
  sensitive.name = "password=name-secret";
  Object.assign(sensitive, { code: "23505" });
  await assert.rejects(
    runConcurrentOperationsAtPostgresBarrier(
      barrier,
      2,
      () => [
        Promise.reject(sensitive),
        releaseGate.promise.then(() => "second"),
      ],
      { timeoutMs: 10 },
    ),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /race operation 1 rejected before reaching the barrier \(UnknownError code 23505\)/);
      assert.equal(error.message.includes("name-secret"), false);
      assert.equal(error.message.includes("message-secret"), false);
      return true;
    },
  );

  assert.equal(state.rolledBack, true);
  assert.equal(state.cancelled, false);
  assert.equal(state.closed, true);
});

test("PostgreSQL barrier failure before release cleans up blocked operations", async () => {
  const { barrier, releaseGate, state } = createBarrierController();
  await assert.rejects(
    runConcurrentOperationsAtPostgresBarrier(
      barrier,
      2,
      () => [
        releaseGate.promise.then(() => "first"),
        releaseGate.promise.then(() => "second"),
      ],
      {
        timeoutMs: 100,
        beforeRelease: async () => {
          throw new Error("synthetic release failure");
        },
      },
    ),
    /synthetic release failure/,
  );

  assert.equal(state.rolledBack, true);
  assert.equal(state.cancelled, false);
  assert.equal(state.closed, true);
});

test("PostgreSQL barrier rejects duplicate backend identities and cancels pending operations", async () => {
  const { barrier, releaseGate, state } = createBarrierController({
    waitForCompetitors: async () => [7101, 7101],
  });
  await assert.rejects(
    runConcurrentOperationsAtPostgresBarrier(
      barrier,
      2,
      () => [
        releaseGate.promise.then(() => "first"),
        releaseGate.promise.then(() => "second"),
      ],
      { timeoutMs: 100 },
    ),
    /did not observe distinct competing backends/,
  );

  assert.equal(state.rolledBack, true);
  assert.equal(state.cancelled, false);
  assert.equal(state.closed, true);
});

  test("blocker-chain matcher accepts two directly blocked competitors", () => {
    const matched = matchPostgresBarrierCandidates([
      { pid: 7101, state: "active", wait_event_type: "Lock", blocking_pids: [9001], query: "SELECT ... FOR UPDATE" },
      { pid: 7102, state: "active", wait_event_type: "Lock", blocking_pids: [9001], query: "SELECT ... FOR UPDATE" },
    ], ["FOR UPDATE", "FOR UPDATE"], 9001);
    assert.deepEqual(matched, [7101, 7102]);
  });

  test("blocker-chain matcher accepts direct and transitive coordinator blocking", () => {
    const matched = matchPostgresBarrierCandidates([
      { pid: 7101, state: "active", wait_event_type: "Lock", blocking_pids: [9001], query: "SELECT ... FOR UPDATE" },
      { pid: 7102, state: "active", wait_event_type: "Lock", blocking_pids: [7103], query: "SELECT ... FOR UPDATE" },
      { pid: 7103, state: "active", wait_event_type: "Lock", blocking_pids: [9001], query: "SELECT ... other" },
    ], ["FOR UPDATE", "FOR UPDATE"], 9001);
    assert.deepEqual(matched, [7101, 7102]);
  });

  test("blocker-chain matcher accepts multi-hop coordinator blocking", () => {
    const matched = matchPostgresBarrierCandidates([
      { pid: 7101, state: "active", wait_event_type: "Lock", blocking_pids: [7102], query: "SELECT ... FOR UPDATE" },
      { pid: 7102, state: "active", wait_event_type: "Lock", blocking_pids: [7103], query: "SELECT ... other" },
      { pid: 7103, state: "active", wait_event_type: "Lock", blocking_pids: [9001], query: "SELECT ... other" },
    ], ["FOR UPDATE"], 9001);
    assert.deepEqual(matched, [7101]);
  });

  test("blocker-chain matcher rejects unrelated chains and cycles without coordinator reachability", () => {
    assert.equal(matchPostgresBarrierCandidates([
      { pid: 7101, state: "active", wait_event_type: "Lock", blocking_pids: [7102], query: "SELECT ... FOR UPDATE" },
      { pid: 7102, state: "active", wait_event_type: "Lock", blocking_pids: [7101], query: "SELECT ... other" },
    ], ["FOR UPDATE"], 9001), undefined);
    assert.equal(matchPostgresBarrierCandidates([
      { pid: 7101, state: "active", wait_event_type: "Lock", blocking_pids: [7102], query: "SELECT ... FOR UPDATE" },
      { pid: 7102, state: "active", wait_event_type: "Lock", blocking_pids: [9100], query: "SELECT ... other" },
    ], ["FOR UPDATE"], 9001), undefined);
  });

  test("blocker-chain matcher handles invalid identities and excludes coordinator", () => {
    assert.deepEqual(matchPostgresBarrierCandidates([
      { pid: "bad", state: "active", wait_event_type: "Lock", blocking_pids: [9001], query: "SELECT ... FOR UPDATE" },
      { pid: undefined, state: "active", wait_event_type: "Lock", blocking_pids: [9001], query: "SELECT ... FOR UPDATE" },
      { pid: 7101, state: "active", wait_event_type: "Lock", blocking_pids: ["bad", 9001], query: "SELECT ... FOR UPDATE" },
      { pid: 7102, state: "active", wait_event_type: "Lock", blocking_pids: undefined, query: "SELECT ... FOR UPDATE" },
      { pid: 7103, state: "active", wait_event_type: "Lock", blocking_pids: [9001], query: "SELECT ... FOR UPDATE" },
      { pid: 9001, state: "active", wait_event_type: "Lock", blocking_pids: [9001], query: "SELECT ... FOR UPDATE" },
    ], ["FOR UPDATE", "FOR UPDATE"], 9001), [7101, 7103]);
  });

  test("blocker-chain matcher supports duplicate predicates and overlapping assignment", () => {
    assert.deepEqual(matchPostgresBarrierCandidates([
      { pid: 7101, state: "active", wait_event_type: "Lock", blocking_pids: [9001], query: "SELECT ... FOR UPDATE" },
      { pid: 7102, state: "active", wait_event_type: "Lock", blocking_pids: [9001], query: "SELECT ... FOR UPDATE" },
    ], ["FOR UPDATE", "FOR UPDATE"], 9001), [7101, 7102]);
    assert.deepEqual(matchPostgresBarrierCandidates([
      { pid: 7101, state: "active", wait_event_type: "Lock", blocking_pids: [9001], query: "FOR UPDATE DELETE" },
      { pid: 7102, state: "active", wait_event_type: "Lock", blocking_pids: [9001], query: "FOR UPDATE" },
    ], ["FOR UPDATE", "DELETE"], 9001), [7102, 7101]);
  });

  test("blocker-chain matcher rejects nonmatching queries and inactive lock waits", () => {
    assert.equal(matchPostgresBarrierCandidates([
      { pid: 7101, state: "active", wait_event_type: "Lock", blocking_pids: [9001], query: "SELECT ... DELETE" },
    ], ["FOR UPDATE"], 9001), undefined);
    assert.equal(matchPostgresBarrierCandidates([
      { pid: 7101, state: "idle", wait_event_type: "Lock", blocking_pids: [9001], query: "SELECT ... FOR UPDATE" },
      { pid: 7102, state: "active", wait_event_type: "IO", blocking_pids: [9001], query: "SELECT ... FOR UPDATE" },
    ], ["FOR UPDATE", "FOR UPDATE"], 9001), undefined);
  });

  test("race error sanitization suppresses raw database messages and preserves nested SQLSTATE", () => {
    const raw = Object.assign(new Error("password=do-not-print token_hash=secret"), { code: "XX000" });
    const sanitized = sanitizePostgresRaceError(raw, "acceptance-expiry");
    assert.match(sanitized.message, /^acceptance-expiry: Error code XX000$/);
    assert.equal(sanitized.message.includes("do-not-print"), false);
    assert.equal(sanitized.message.includes("secret"), false);

    const nestedCause = Object.assign(new Error("database detail"), { code: "40P01" });
    const nested = Object.assign(new Error("deadlock detected"), { cause: nestedCause });
    const nestedSanitized = sanitizePostgresRaceError(nested, "acceptance-expiry");
    assert.equal(nestedSanitized.message, "acceptance-expiry: Error code 40P01");
  });

  test("race error sanitization preserves fixed labels and controlled timeout diagnostics", () => {
    const timeout = sanitizePostgresRaceError(
      createPostgresRaceDiagnostic(
        "barrier-wait",
        "Timed out waiting for independent PostgreSQL operations at the barrier operations=1:started,2:resolved attempts=2",
      ),
      "acceptance-revocation",
    );
    assert.equal(
      timeout.message,
      "acceptance-revocation: Timed out waiting for independent PostgreSQL operations at the barrier operations=1:started,2:resolved attempts=2",
    );
    const operationState = sanitizePostgresRaceError(
      createPostgresRaceDiagnostic(
        "operation-state",
        "PostgreSQL race operation 1 rejected before reaching the barrier (Error code 40P01)",
      ),
      "acceptance-expiry",
    );
    assert.equal(
      operationState.message,
      "acceptance-expiry: PostgreSQL race operation 1 rejected before reaching the barrier (Error code 40P01)",
    );
  });

  test("race error sanitization preserves aggregate cleanup semantics", () => {
    const aggregate = new AggregateError([
      createPostgresRaceDiagnostic(
        "barrier-wait",
        "Timed out waiting for independent PostgreSQL operations at the barrier",
      ),
      Object.assign(new Error("password=do-not-print"), { code: "XX000" }),
    ], "PostgreSQL race barrier failed and cleanup was incomplete");
    const sanitized = sanitizePostgresRaceError(aggregate, "acceptance-expiry");
    assert.ok(sanitized instanceof AggregateError);
    assert.equal(sanitized.message, "acceptance-expiry: PostgreSQL race barrier failed and cleanup was incomplete");
    assert.deepEqual(
      sanitized.errors.map((item: unknown) => item instanceof Error ? item.message : String(item)),
      ["Timed out waiting for independent PostgreSQL operations at the barrier", "Error code XX000"],
    );
  });

  test("race error sanitization handles cyclic causes safely", () => {
    const cyclic = new Error("secret");
    Object.assign(cyclic, { cause: cyclic });
    const sanitized = sanitizePostgresRaceError(cyclic, "acceptance-expiry");
    assert.equal(sanitized.message, "acceptance-expiry: Error");
    assert.equal(sanitized.message.includes("secret"), false);
});

test("race error sanitization rejects arbitrary approved-prefix messages", () => {
    const arbitrary = new Error(
      "Timed out waiting for independent PostgreSQL operations at the barrier password=do-not-print",
    );
    const sanitized = sanitizePostgresRaceError(arbitrary, "acceptance-expiry");
    assert.equal(sanitized.message, "acceptance-expiry: Error");
    assert.equal(sanitized.message.includes("do-not-print"), false);
});

test("race error sanitization bounds recursive aggregate traversal", () => {
    const first = new AggregateError([], "first");
    const second = new AggregateError([], "second");
    Object.assign(first, { errors: [second] });
    Object.assign(second, { errors: [first] });
    const mutual = sanitizePostgresRaceError(first, "acceptance-expiry");
    assert.ok(mutual instanceof AggregateError);
    assert.ok(mutual.errors[0] instanceof AggregateError);
    assert.equal(mutual.errors[0].errors[0]?.message, "AggregateError cycle");

    const self = new AggregateError([], "self");
    Object.assign(self, { errors: [self] });
    const recursive = sanitizePostgresRaceError(self, "acceptance-expiry");
    assert.ok(recursive instanceof AggregateError);
    assert.equal(recursive.errors[0]?.message, "AggregateError cycle");

    const nested = new AggregateError([
      new AggregateError([
        new AggregateError([
          new AggregateError([
            new AggregateError([], "deep"),
          ], "depth-4"),
        ], "depth-3"),
      ], "depth-2"),
    ], "depth-1");
    const excessive = sanitizePostgresRaceError(nested, "acceptance-expiry");
    assert.ok(excessive instanceof AggregateError);
    let deepest: unknown = excessive.errors[0];
    for (let index = 0; index < 3; index += 1) {
      assert.ok(deepest instanceof AggregateError);
      deepest = deepest.errors[0];
    }
    assert.ok(deepest instanceof Error);
    assert.equal(deepest.message, "AggregateError nesting limit");

    const many = new AggregateError(
      Array.from({ length: 12 }, (_, index) => new Error(`child-${index}`)),
      "many",
    );
    const bounded = sanitizePostgresRaceError(many, "acceptance-expiry");
    assert.ok(bounded instanceof AggregateError);
    assert.equal(bounded.errors.length, 9);
    assert.equal(bounded.errors[8]?.message, "Additional aggregate children omitted");
});
