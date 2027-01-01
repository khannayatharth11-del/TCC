import assert from "node:assert/strict";
import test from "node:test";
import { runIntegrationOrchestration, type IntegrationOrchestrationDependencies } from "./run-postgres-integration";
import type { DisposablePostgresContainerProof } from "../server/postgres-test-safety";

const proof: DisposablePostgresContainerProof = {
  containerId: "a".repeat(64),
  runId: "12345678-1234-4123-8123-123456789abc",
  volumeName: "cyberconnect-postgres-12345678-1234-4123-8123-123456789abc",
  networkId: "network-id",
  networkName: "cyberconnect-test",
  networkAlias: "cyberconnect-postgres-12345678-1234-4123-8123-123456789abc",
  clusterIdentity: "123456789012345678",
  dataDirectory: "/var/lib/postgresql/18/docker",
  imageDigest: "b".repeat(64),
  containerAddresses: ["172.30.0.2"],
  databasePort: 5432,
};
const target = {
  connectionString: "postgresql://cyberconnect_app_test:DummyOnly0123456789abcdefGHIJKLMN@cyberconnect-postgres-12345678-1234-4123-8123-123456789abc:5432/cyberconnect_test_12345678123441238123123456789abc",
  hostname: "cyberconnect-postgres-12345678-1234-4123-8123-123456789abc",
  port: 5432,
  databaseName: "cyberconnect_test_12345678123441238123123456789abc",
  username: "cyberconnect_app_12345678123441238123123456789abc",
  credentialExpiry: new Date(Date.now() + 60_000).toISOString(),
};
const integration = { target, containerId: proof.containerId, runId: proof.runId, expectedClusterIdentity: proof.clusterIdentity, expectedCredentialExpiry: target.credentialExpiry };
const rehearsal = { ...integration, runId: "22345678-1234-4123-8123-123456789abc", containerId: "b".repeat(64) };

function makeDependencies(sequence: string[], runnerFailure?: Error) {
  let cleaned = 0;
  let cleared = 0;
  const dependencies: IntegrationOrchestrationDependencies = {
    createWorkspace() {
      sequence.push("workspace");
      return { sourceRoot: "/workspace", dependenciesRoot: "/workspace/node_modules", cleanup() { cleaned += 1; } };
    },
    async loadTarget(kind, _mount, requireProtectedState) {
      sequence.push(`load:${kind}:${requireProtectedState}`);
      return kind === "integration" ? integration : rehearsal;
    },
    async runPreflight(_integration, _rehearsal, _workspace, options) {
      sequence.push(`preflight:${options?.integrationRequireEmpty}:${options?.rehearsalRequireEmpty}`);
      return { integrationProof: proof };
    },
    async runRunner(_target, _proof, kind, operation) {
      sequence.push(`runner:${kind}:${operation}`);
      if (runnerFailure) throw runnerFailure;
      return { exitCode: 0 };
    },
    clearEnvironment() {
      cleared += 1;
      sequence.push("clear");
    },
  };
  return { dependencies, cleanup: () => cleaned, cleared: () => cleared };
}

test("default orchestration performs preflight, migration, tests and cleanup", async () => {
  const sequence: string[] = [];
  const state = makeDependencies(sequence);
  assert.equal(await runIntegrationOrchestration([], state.dependencies), 0);
  assert.deepEqual(sequence, [
    "workspace", "load:integration:false", "load:rehearsal:false", "preflight:undefined:undefined",
    "runner:integration:integration-migrate", "runner:integration:integration-tests", "clear",
  ]);
  assert.equal(state.cleanup(), 1);
  assert.equal(state.cleared(), 1);
});

test("tests-only orchestration requires protected state, preflights both targets, and never migrates", async () => {
  const sequence: string[] = [];
  const state = makeDependencies(sequence);
  assert.equal(await runIntegrationOrchestration(["--integration-tests-only"], state.dependencies), 0);
  assert.deepEqual(sequence, [
    "workspace", "load:integration:true", "load:rehearsal:true", "preflight:false:true",
    "runner:integration:integration-tests", "clear",
  ]);
  assert.equal(sequence.some((entry) => entry.includes("integration-migrate")), false);
});

test("failed preflight and schema verification failures prevent test execution", async () => {
  const sequence: string[] = [];
  const state = makeDependencies(sequence);
  state.dependencies.runPreflight = async () => { sequence.push("preflight-failed"); throw new Error("preflight failed"); };
  await assert.rejects(runIntegrationOrchestration(["--integration-tests-only"], state.dependencies), /preflight failed/);
  assert.equal(sequence.some((entry) => entry.startsWith("runner:")), false);

  const schemaSequence: string[] = [];
  const schemaState = makeDependencies(schemaSequence, new Error("migrated schema verification failed"));
  await assert.rejects(runIntegrationOrchestration(["--integration-tests-only"], schemaState.dependencies), /migrated schema verification failed/);
  assert.equal(schemaSequence.some((entry) => entry === "runner:integration:integration-tests"), true);
  assert.equal(schemaSequence.some((entry) => entry.includes("integration-migrate")), false);
});

test("continuation does not automatically fall back after default failure", async () => {
  const sequence: string[] = [];
  const state = makeDependencies(sequence, new Error("migration failed"));
  await assert.rejects(runIntegrationOrchestration([], state.dependencies), /migration failed/);
  assert.equal(sequence.some((entry) => entry === "runner:integration:integration-tests"), false);
  assert.equal(sequence.some((entry) => entry === "preflight:false:true"), false);
});
