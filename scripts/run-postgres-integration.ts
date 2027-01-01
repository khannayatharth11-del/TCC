import { pathToFileURL } from "node:url";
import {
  clearPostgresTestEnvironment,
  createPostgresRunnerWorkspace,
  loadPostgresTarget,
  runPostgresTestRunner,
  runTwoTargetDatabasePreflight,
} from "./postgres-test-host";
import {
  runOnlyAfterSafetyPreflight,
  type DisposablePostgresContainerProof,
} from "../server/postgres-test-safety";
import { parseIntegrationCliArguments } from "./postgres-test-integration-cli";

export interface IntegrationOrchestrationDependencies {
  createWorkspace(): ReturnType<typeof createPostgresRunnerWorkspace>;
  loadTarget(kind: "integration" | "rehearsal", mountInspector?: undefined, requireProtectedState?: boolean): Promise<{
    target: Parameters<typeof runPostgresTestRunner>[0];
    containerId: string;
    runId: string;
    expectedClusterIdentity?: string;
    expectedCredentialExpiry?: string;
  }>;
  runPreflight(
    integration: Parameters<typeof runTwoTargetDatabasePreflight>[0],
    rehearsal: Parameters<typeof runTwoTargetDatabasePreflight>[1],
    workspace: ReturnType<typeof createPostgresRunnerWorkspace>,
    options?: { integrationRequireEmpty?: boolean; rehearsalRequireEmpty?: boolean },
  ): Promise<{ integrationProof: DisposablePostgresContainerProof }>;
  runRunner(
    target: Parameters<typeof runPostgresTestRunner>[0],
    proof: DisposablePostgresContainerProof,
    kind: "integration" | "rehearsal",
    operation: "integration-migrate" | "integration-tests",
    workspace: ReturnType<typeof createPostgresRunnerWorkspace>,
    requireEmpty: boolean,
  ): Promise<{ exitCode: number }>;
  clearEnvironment(): void;
}

const defaultDependencies: IntegrationOrchestrationDependencies = {
  createWorkspace: createPostgresRunnerWorkspace,
  loadTarget: (kind, mountInspector, requireProtectedState) =>
    loadPostgresTarget(kind, mountInspector, requireProtectedState),
  runPreflight: runTwoTargetDatabasePreflight,
  runRunner: runPostgresTestRunner,
  clearEnvironment: clearPostgresTestEnvironment,
};

export async function runIntegrationOrchestration(
  args: readonly string[],
  dependencies: IntegrationOrchestrationDependencies = defaultDependencies,
): Promise<number> {
  const mode = parseIntegrationCliArguments(args);
  let workspace: ReturnType<typeof createPostgresRunnerWorkspace> | undefined;
  try {
    workspace = dependencies.createWorkspace();
    const requireProtectedState = mode === "integration-tests-only";
    const [integration, rehearsal] = await Promise.all([
      dependencies.loadTarget("integration", undefined, requireProtectedState),
      dependencies.loadTarget("rehearsal", undefined, requireProtectedState),
    ]);
    if (mode === "integration-tests-only") {
      const preflight = await dependencies.runPreflight(
        integration,
        rehearsal,
        workspace,
        { integrationRequireEmpty: false, rehearsalRequireEmpty: true },
      );
      const tests = await dependencies.runRunner(
        integration.target,
        preflight.integrationProof,
        "integration",
        "integration-tests",
        workspace,
        false,
      );
      return tests.exitCode;
    }
    const preflight = await dependencies.runPreflight(integration, rehearsal, workspace);
    const migration = await dependencies.runRunner(
      integration.target,
      preflight.integrationProof,
      "integration",
      "integration-migrate",
      workspace,
      true,
    );
    if (migration.exitCode !== 0) return migration.exitCode;
    const tests = await dependencies.runRunner(
      integration.target,
      preflight.integrationProof,
      "integration",
      "integration-tests",
      workspace,
      false,
    );
    return tests.exitCode;
  } finally {
    try {
      workspace?.cleanup();
    } finally {
      dependencies.clearEnvironment();
    }
  }
}

async function main(args: readonly string[] = process.argv.slice(2)): Promise<void> {
  try {
    const exitCode = await runIntegrationOrchestration(args);
    if (typeof exitCode === "number") process.exitCode = exitCode;
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "PostgreSQL integration safety preflight failed";
    console.error(message);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}
