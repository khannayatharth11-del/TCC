export interface PostgresRaceBarrierController {
  acquire(): Promise<void>;
  waitForCompetitors(signal: AbortSignal): Promise<number[]>;
  release(): Promise<void>;
  rollback(): Promise<void>;
  observedBackendPids(): number[];
  cancelOperations(backendPids: number[]): Promise<void>;
  close(): Promise<void>;
  diagnosticSnapshot?(): string;
}

export interface PostgresRaceBarrierResult<T> {
  results: T[];
  backendPids: number[];
}

const diagnosticBrand = Symbol("PostgresRaceDiagnostic");
const AGGREGATE_MAX_DEPTH = 4;
const AGGREGATE_MAX_CHILDREN = 8;

type PostgresRaceDiagnosticKind = "barrier-wait" | "operation-state" | "barrier";

interface PostgresRaceDiagnosticError extends Error {
  readonly [diagnosticBrand]: true;
  readonly diagnosticKind: PostgresRaceDiagnosticKind;
}

function createDiagnosticError(
  kind: PostgresRaceDiagnosticKind,
  message: string,
): PostgresRaceDiagnosticError {
  const error = new Error(message) as PostgresRaceDiagnosticError;
  Object.defineProperty(error, diagnosticBrand, { value: true });
  Object.defineProperty(error, "diagnosticKind", { value: kind });
  return error;
}

export function createPostgresRaceDiagnostic(
  kind: PostgresRaceDiagnosticKind,
  message: string,
): Error {
  return createDiagnosticError(kind, message);
}

function isPostgresRaceDiagnostic(error: unknown): error is PostgresRaceDiagnosticError {
  return error instanceof Error &&
    (error as Partial<PostgresRaceDiagnosticError>)[diagnosticBrand] === true;
}

export interface PostgresBarrierSnapshotRow {
  pid: unknown;
  state: unknown;
  wait_event_type: unknown;
  blocking_pids: unknown;
  query: unknown;
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : undefined;
}

function blockerIdentities(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return value.map(positiveInteger).filter((pid): pid is number => pid !== undefined);
}

function reachesCoordinator(
  startPid: number,
  coordinatorPid: number,
  graph: Map<number, number[]>,
): boolean {
  const visited = new Set<number>();
  const pending = [startPid];
  while (pending.length > 0) {
    const pid = pending.pop();
    if (pid === undefined || visited.has(pid)) continue;
    visited.add(pid);
    if (pid === coordinatorPid) return true;
    for (const blockerPid of graph.get(pid) ?? []) {
      if (!visited.has(blockerPid)) pending.push(blockerPid);
    }
  }
  return false;
}

export function matchPostgresBarrierCandidates(
  snapshot: PostgresBarrierSnapshotRow[],
  expectedQueries: string[],
  coordinatorPid: number,
): number[] | undefined {
  const validCoordinatorPid = positiveInteger(coordinatorPid);
  if (!validCoordinatorPid) return undefined;

  const graph = new Map<number, number[]>();
  const rowsByPid = new Map<number, PostgresBarrierSnapshotRow>();
  for (const row of snapshot) {
    const pid = positiveInteger(row.pid);
    if (!pid || pid === validCoordinatorPid) continue;
    graph.set(pid, blockerIdentities(row.blocking_pids));
    rowsByPid.set(pid, row);
  }

  const candidates: Array<{ pid: number; query: string }> = [];
  rowsByPid.forEach((row, pid) => {
    if (
      row.state === "active" &&
      row.wait_event_type === "Lock" &&
      typeof row.query === "string" &&
      reachesCoordinator(pid, validCoordinatorPid, graph)
    ) {
      candidates.push({ pid, query: row.query });
    }
  });

  const assign = (index: number, usedPids: Set<number>, assignment: number[]): number[] | undefined => {
    if (index === expectedQueries.length) return assignment;
    const needle = expectedQueries[index]?.toLowerCase();
    if (needle === undefined) return undefined;
    for (const candidate of candidates) {
      if (usedPids.has(candidate.pid) || !candidate.query.toLowerCase().includes(needle)) continue;
      usedPids.add(candidate.pid);
      assignment.push(candidate.pid);
      const result = assign(index + 1, usedPids, assignment);
      if (result) return result;
      assignment.pop();
      usedPids.delete(candidate.pid);
    }
    return undefined;
  };

  return assign(0, new Set(), []);
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timeout: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      timeout = setTimeout(() => reject(createDiagnosticError("barrier-wait", message)), timeoutMs);
    }),
  ]).finally(() => {
    if (timeout) clearTimeout(timeout);
  });
}

function boundedSqlState(error: unknown): string | undefined {
  let current: unknown = error;
  const seen = new Set<object>();
  for (let depth = 0; depth < 4 && current !== undefined && current !== null; depth += 1) {
    if ((typeof current === "object" || typeof current === "function") && seen.has(current)) break;
    if (typeof current === "object" || typeof current === "function") seen.add(current);
    try {
      if (
        typeof current === "object" &&
        "code" in current &&
        typeof current.code === "string" &&
        /^[A-Z0-9]{5}$/.test(current.code)
      ) {
        return current.code;
      }
    } catch {
      // Continue bounded cause traversal.
    }
    try {
      current = typeof current === "object" && current !== null
        ? "cause" in current ? current.cause : undefined
        : undefined;
    } catch {
      break;
    }
  }
  return undefined;
}

function sanitizedBarrierFailure(error: unknown): string {
  if (error instanceof Error) {
    const sqlState = boundedSqlState(error);
    const code = sqlState ? ` code ${sqlState}` : "";
    let name = "UnknownError";
    try {
      name = safeBarrierErrorName(error.name);
    } catch {
      name = "UnknownError";
    }
    return `${name}${code}`;
  }
  return typeof error;
}

function safeErrorMessage(error: Error): string {
  try {
    return typeof error.message === "string" ? error.message : "";
  } catch {
    return "";
  }
}

function sanitizeDiagnosticSnapshot(snapshot: string): string | undefined {
    const match =
      /^attempts=(\d+) elapsedMs=(\d+) observedCandidates=(\d+) relevantCandidates=(\d+) distinctBackends=(\d+) backends=(.*) expectedPredicates=(none|\d+:(?:true|false)(?:,\d+:(?:true|false))*)$/
        .exec(snapshot);
    if (!match) return undefined;
    const distinctBackends = Number(match[5]);
    const backendPart = match[6];
    const expectedPredicates = match[7];
    if (backendPart === "none") {
      if (distinctBackends !== 0) return undefined;
    } else {
      const details = backendPart.split(",");
      if (details.length !== distinctBackends) return undefined;
      const seenPids = new Set<number>();
      const detailPattern =
        /^(\d+):(active|idle|idle in transaction|idle in transaction \(aborted\)|fastpath function call|disabled|other):(Lock|IO|LWLock|Client|Activity|IPC|BufferPin|Timeout|Extension|Network|Other):(transactionid|tuple|relation|extend|page|object|userlock|speculative token|advisory|buffer_content|buffer_io|buffer_mapping|buffer_pin|lock_manager|wal_write|wal_sync|data_sync|data_write|Other):blocking=(none|\d+(?:\+\d+)*):coordinator=(true|false)$/;
      for (const detail of details) {
        const detailMatch = detailPattern.exec(detail);
        if (!detailMatch) return undefined;
        const pid = Number(detailMatch[1]);
        if (!Number.isInteger(pid) || pid <= 0 || seenPids.has(pid)) return undefined;
        seenPids.add(pid);
      }
    }
    if (expectedPredicates === "none") return snapshot;
    const predicateIndices = expectedPredicates.split(",").map((predicate) =>
      Number(predicate.split(":")[0]),
    );
    if (predicateIndices.some((index, position) => index !== position + 1)) {
      return undefined;
    }
    return snapshot;
}

function sanitizePostgresRaceErrorWithBounds(
  error: unknown,
  raceLabel: "acceptance-revocation" | "acceptance-expiry" | undefined,
  depth: number,
  seenAggregates: Set<object>,
): Error | AggregateError {
  const prefix = raceLabel ? `${raceLabel}: ` : "";
  if (isPostgresRaceDiagnostic(error)) {
    return new Error(`${prefix}${safeErrorMessage(error)}`);
  }
  if (error instanceof AggregateError) {
    if (seenAggregates.has(error)) {
      return new Error(`${prefix}AggregateError cycle`);
    }
    seenAggregates.add(error);
    if (depth >= AGGREGATE_MAX_DEPTH) {
      return new Error(`${prefix}AggregateError nesting limit`);
    }
    let aggregateErrors: unknown[] = [];
    try {
      aggregateErrors = Array.isArray(error.errors) ? error.errors : [];
    } catch {
      aggregateErrors = [];
    }
    const boundedChildren = aggregateErrors.slice(0, AGGREGATE_MAX_CHILDREN);
    const sanitizedErrors = boundedChildren.map((item: unknown) =>
      sanitizePostgresRaceErrorWithBounds(item, undefined, depth + 1, seenAggregates),
    );
    if (aggregateErrors.length > AGGREGATE_MAX_CHILDREN) {
      sanitizedErrors.push(new Error("Additional aggregate children omitted"));
    }
    return new AggregateError(
      sanitizedErrors,
      `${prefix}PostgreSQL race barrier failed and cleanup was incomplete`,
    );
  }
  if (error instanceof Error) {
    const message = safeErrorMessage(error);
    return new Error(`${prefix}${sanitizedBarrierFailure(error)}`);
  }
  return new Error(`${prefix}unknown`);
}

export function sanitizePostgresRaceError(
  error: unknown,
  raceLabel?: "acceptance-revocation" | "acceptance-expiry",
): Error | AggregateError {
  return sanitizePostgresRaceErrorWithBounds(error, raceLabel, 0, new Set());
}

function safeBarrierErrorName(name: string): string {
  const recognized = new Set([
    "AggregateError",
    "EvalError",
    "RangeError",
    "ReferenceError",
    "SyntaxError",
    "TypeError",
    "URIError",
    "ZodError",
  ]);
  if (name === "Error") return "Error";
  if (name === "error") return "PostgreSQLError";
  return recognized.has(name) ? name : "UnknownError";
}

async function settlesWithin<T>(promise: Promise<T>, timeoutMs: number): Promise<boolean> {
  try {
    await withTimeout(promise, timeoutMs, "PostgreSQL race cleanup timed out");
    return true;
  } catch {
    return false;
  }
}

export async function runConcurrentOperationsAtPostgresBarrier<T>(
  barrier: PostgresRaceBarrierController,
  operationCount: number,
  startOperations: () => Promise<T>[],
  options: {
    timeoutMs: number;
    beforeRelease?: () => Promise<void>;
  },
): Promise<PostgresRaceBarrierResult<T>> {
  const abortWait = new AbortController();
  let acquired = false;
  let released = false;
  let operations: Promise<T>[] = [];
  const operationStates: Array<"started" | "resolved" | "rejected"> = [];
  let allOperations: Promise<T[]> | undefined;
  let backendPids: number[] = [];
  let results: T[] | undefined;
  let primaryError: unknown;
  let hasPrimaryError = false;
  const cleanupErrors: unknown[] = [];

  try {
    await barrier.acquire();
    acquired = true;
    operations = startOperations().map((operation, index) => {
      operationStates[index] = "started";
      return operation.then(
        (result) => {
          operationStates[index] = "resolved";
          return result;
        },
        (error) => {
          operationStates[index] = "rejected";
          throw error;
        },
      );
    });
    allOperations = Promise.all(operations);
    if (operations.length !== operationCount || operationCount < 2) {
      throw new Error("PostgreSQL barrier requires the expected competing operations");
    }

    try {
      backendPids = await withTimeout(
        Promise.race([
          barrier.waitForCompetitors(abortWait.signal),
          allOperations.then(
            () => {
              throw createDiagnosticError(
                "operation-state",
                "PostgreSQL race operations completed before reaching the barrier",
              );
            },
            () => new Promise<never>(() => {}),
          ),
          Promise.race(operations.map((operation, index) =>
            operation.then(
              () => new Promise<never>(() => {}),
              (error) => {
                throw createDiagnosticError(
                  "operation-state",
                  `PostgreSQL race operation ${index + 1} rejected before reaching the barrier (${sanitizedBarrierFailure(error)})`,
                );
              },
            ),
          )),
        ]),
        options.timeoutMs,
        "Timed out waiting for independent PostgreSQL operations at the barrier",
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (
        isPostgresRaceDiagnostic(error) &&
        error.diagnosticKind === "barrier-wait" &&
        (
          message === "Timed out waiting for independent PostgreSQL operations at the barrier" ||
          message === "Timed out waiting for independent PostgreSQL lock waiters"
        )
      ) {
        const operationSummary = operationStates
          .map((state, index) => `${index + 1}:${state}`)
          .join(",");
        const snapshot = sanitizeDiagnosticSnapshot(barrier.diagnosticSnapshot?.() ?? "");
        const controlled = createDiagnosticError(
          "barrier-wait",
          `${message} operations=${operationSummary || "none"}${snapshot ? ` ${snapshot}` : ""}`,
        );
        throw controlled;
      }
      throw error;
    }
    if (
      backendPids.length !== operationCount ||
      new Set(backendPids).size !== operationCount ||
      backendPids.some((pid) => !Number.isInteger(pid) || pid <= 0)
    ) {
      throw createDiagnosticError(
        "barrier",
        "PostgreSQL race barrier did not observe distinct competing backends",
      );
    }

    if (options.beforeRelease) {
      await withTimeout(
        options.beforeRelease(),
        options.timeoutMs,
        "PostgreSQL race barrier pre-release step timed out",
      );
    }
    await withTimeout(
      barrier.release(),
      options.timeoutMs,
      "PostgreSQL race barrier release timed out",
    );
    released = true;
    results = await withTimeout(
      allOperations,
      options.timeoutMs,
      "PostgreSQL race operations timed out after barrier release",
    );
  } catch (error) {
    primaryError = error;
    hasPrimaryError = true;
  } finally {
    abortWait.abort();
    if (acquired && !released) {
      try {
        await barrier.rollback();
      } catch (error) {
        cleanupErrors.push(error);
      }
    }

    const allSettledOperations = Promise.allSettled(operations);
    if (allOperations && !(await settlesWithin(allSettledOperations, options.timeoutMs))) {
      try {
        await barrier.cancelOperations(barrier.observedBackendPids());
      } catch (error) {
        cleanupErrors.push(error);
      }
      if (!(await settlesWithin(allSettledOperations, options.timeoutMs))) {
        cleanupErrors.push(new Error("PostgreSQL race operations did not settle after cancellation"));
      }
    }

    try {
      await barrier.close();
    } catch (error) {
      cleanupErrors.push(error);
    }
  }

  if (hasPrimaryError || cleanupErrors.length > 0) {
    if (cleanupErrors.length > 0) {
      throw new AggregateError(
        hasPrimaryError ? [primaryError, ...cleanupErrors] : cleanupErrors,
        "PostgreSQL race barrier failed and cleanup was incomplete",
      );
    }
    throw primaryError;
  }
  if (!results) throw new Error("PostgreSQL race barrier did not return operation results");
  return { results, backendPids };
}
