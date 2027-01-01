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

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timeout: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      timeout = setTimeout(() => reject(new Error(message)), timeoutMs);
    }),
  ]).finally(() => {
    if (timeout) clearTimeout(timeout);
  });
}

function sanitizedBarrierFailure(error: unknown): string {
  if (error instanceof Error) {
    let code = "";
    try {
      const candidate = "code" in error ? error.code : undefined;
      if (typeof candidate === "string" && /^[A-Z0-9]{5}$/.test(candidate)) {
        code = ` code ${candidate}`;
      }
    } catch {
      code = "";
    }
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
              throw new Error("PostgreSQL race operations completed before reaching the barrier");
            },
            () => new Promise<never>(() => {}),
          ),
          Promise.race(operations.map((operation, index) =>
            operation.then(
              () => new Promise<never>(() => {}),
              (error) => {
                throw new Error(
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
        message.includes("Timed out waiting for independent PostgreSQL operations") ||
        message.includes("Timed out waiting for independent PostgreSQL lock waiters")
      ) {
        const operationSummary = operationStates
          .map((state, index) => `${index + 1}:${state}`)
          .join(",");
        const snapshot = barrier.diagnosticSnapshot?.();
        throw new Error(
          `${message} operations=${operationSummary || "none"}${snapshot ? ` ${snapshot}` : ""}`,
        );
      }
      throw error;
    }
    if (
      backendPids.length !== operationCount ||
      new Set(backendPids).size !== operationCount ||
      backendPids.some((pid) => !Number.isInteger(pid) || pid <= 0)
    ) {
      throw new Error("PostgreSQL race barrier did not observe distinct competing backends");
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
