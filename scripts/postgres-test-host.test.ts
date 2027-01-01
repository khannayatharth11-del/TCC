import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import test from "node:test";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  APPROVED_POSTGRES_RUNNER_IMAGE,
  APPROVED_POSTGRES_RUNNER_IMAGE_DIGEST,
  APPROVED_POSTGRES_IMAGE_DIGEST,
  POSTGRES_RUNNER_HOLD_COMMAND,
  disposablePostgresNetworkAlias,
  disposablePostgresVolumeName,
  parseDisposablePostgresTarget,
  runOnlyAfterSafetyPreflight,
  type DisposablePostgresContainerProof,
  type DisposablePostgresTarget,
  type DockerContainerInspection,
  type DockerImageInspection,
  type DockerNetworkInspection,
  type PostgresRunnerOperation,
  type VerifiedPostgresDatabase,
} from "../server/postgres-test-safety";
import {
  makePlannedPostgresTargets,
} from "./postgres-test-provisioner";
import {
  buildPostgresRunnerCreateArguments,
  buildPostgresRunnerWorkloadExecArguments,
  createPostgresRunnerWorkspace,
  isPathWithinDirectory,
  runPostgresTestRunner,
  resolvePostgresRunnerDependenciesRoot,
  runTwoTargetDatabasePreflight,
  loadPostgresTarget,
  stagePostgresRunnerSource,
  type DockerCommandAdapter,
  type DockerCommandOptions,
  type DockerCommandResult,
  type DisposablePostgresRunnerWorkspace,
  type PostgresRunnerHostAdapter,
} from "./postgres-test-host";

test("protected target loading rejects incomplete secret and bootstrap state", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "cyberconnect-pg-state-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const secretDirectory = join(directory, "protected");
  mkdirSync(join(secretDirectory, "application"), { recursive: true, mode: 0o700 });
  const credentialPath = join(secretDirectory, "application", "connection.json");
  const integrationDatabaseName =
    `cyberconnect_test_${integrationRunId.replace(/-/g, "")}`;
  const integrationRoleName =
    `cyberconnect_app_${integrationRunId.replace(/-/g, "")}`;
  writeFileSync(credentialPath, JSON.stringify({
    databaseUrl:
      `postgresql://${integrationRoleName}:secret@cyberconnect-postgres-${integrationRunId}:5432/${integrationDatabaseName}`,
    databaseName: integrationDatabaseName,
    roleName: integrationRoleName,
    runId: integrationRunId,
  }));
  const secretStatePath = join(directory, "secret-state.json");
  const resourceManifestPath = join(directory, "manifest.json");
  const secretState = {
    schemaVersion: 1,
    status: "partial",
    updatedAt: new Date().toISOString(),
    resourceManifestPath,
    targets: [
      {
        purpose: "integration",
        runId: integrationRunId,
        databaseName: integrationDatabaseName,
        roleName: integrationRoleName,
        secretDirectory,
        bootstrapPasswordReference: {
          provider: "private-file",
          referenceId: `bootstrap-${integrationRunId}`,
        },
        applicationPasswordReference: {
          provider: "private-file",
          referenceId: `application-${integrationRunId}`,
        },
        bootstrapSqlReference: {
          provider: "private-file",
          referenceId: `sql-${integrationRunId}`,
        },
        applicationCredentialReference: {
          provider: "private-file",
          referenceId: `connection-${integrationRunId}`,
        },
      },
      {
        purpose: "rehearsal",
        runId: rehearsalRunId,
        databaseName: `cyberconnect_test_${rehearsalRunId.replace(/-/g, "")}`,
        roleName: `cyberconnect_app_${rehearsalRunId.replace(/-/g, "")}`,
        secretDirectory,
        bootstrapPasswordReference: {
          provider: "private-file",
          referenceId: `bootstrap-${rehearsalRunId}`,
        },
        applicationPasswordReference: {
          provider: "private-file",
          referenceId: `application-${rehearsalRunId}`,
        },
        bootstrapSqlReference: {
          provider: "private-file",
          referenceId: `sql-${rehearsalRunId}`,
        },
        applicationCredentialReference: {
          provider: "private-file",
          referenceId: `connection-${rehearsalRunId}`,
        },
      },
    ],
  };
  writeFileSync(secretStatePath, JSON.stringify(secretState), { mode: 0o600 });
  const previous = process.env.CYBERCONNECT_PG_TEST_SECRET_STATE;
  process.env.CYBERCONNECT_PG_TEST_SECRET_STATE = secretStatePath;
  t.after(() => {
    if (previous === undefined) {
      delete process.env.CYBERCONNECT_PG_TEST_SECRET_STATE;
    } else {
      process.env.CYBERCONNECT_PG_TEST_SECRET_STATE = previous;
    }
  });
  await assert.rejects(
    () => loadPostgresTarget("integration"),
    /secret state is not complete/,
  );

  writeFileSync(secretStatePath, JSON.stringify({
    ...secretState,
    status: "complete",
  }), { mode: 0o600 });
  const bootstrapStatePath = join(directory, "bootstrap-state.json");
  writeFileSync(bootstrapStatePath, JSON.stringify({
    schemaVersion: 1,
    status: "partial",
    updatedAt: new Date().toISOString(),
    resourceManifestPath,
    daemonId: "daemon-identity-1234",
    postgresImageReference:
      `docker.io/library/postgres@sha256:${APPROVED_POSTGRES_IMAGE_DIGEST}`,
    currentStage: "compatibility-intent",
    failureStage: "compatibility-intent",
    pendingResource: {
      purpose: "integration",
      kind: "manifest",
      name: "bootstrap-state.json",
    },
    targets: [
      {
        purpose: "integration",
        runId: integrationRunId,
        containerName: `cyberconnect-postgres-db-${integrationRunId}`,
        containerId: integrationContainerId,
        volumeName: `cyberconnect-postgres-${integrationRunId}`,
        networkName: `cyberconnect-postgres-net-${integrationRunId}`,
        networkAlias: `cyberconnect-postgres-${integrationRunId}`,
        bootstrapContainerName:
          `cyberconnect-postgres-bootstrap-${integrationRunId}`,
        databaseName: integrationDatabaseName,
        roleName: integrationRoleName,
      },
      {
        purpose: "rehearsal",
        runId: rehearsalRunId,
        containerName: `cyberconnect-postgres-db-${rehearsalRunId}`,
        containerId: rehearsalContainerId,
        volumeName: `cyberconnect-postgres-${rehearsalRunId}`,
        networkName: `cyberconnect-postgres-net-${rehearsalRunId}`,
        networkAlias: `cyberconnect-postgres-${rehearsalRunId}`,
        bootstrapContainerName:
          `cyberconnect-postgres-bootstrap-${rehearsalRunId}`,
        databaseName: `cyberconnect_test_${rehearsalRunId.replace(/-/g, "")}`,
        roleName: `cyberconnect_app_${rehearsalRunId.replace(/-/g, "")}`,
      },
    ],
  }), { mode: 0o600 });
  await assert.rejects(
    () => loadPostgresTarget("integration"),
    /bootstrap state is not complete/,
  );
});

test("tests-only continuation requires protected-state credential paths for both targets", async () => {
  const previous = process.env.CYBERCONNECT_PG_TEST_SECRET_STATE;
  const previousMigration = process.env.CYBERCONNECT_PG_MIGRATION_SECRET_STATE;
  delete process.env.CYBERCONNECT_PG_TEST_SECRET_STATE;
  delete process.env.CYBERCONNECT_PG_MIGRATION_SECRET_STATE;
  try {
    await assert.rejects(
      loadPostgresTarget("integration", undefined, true),
      /secret state path is required/,
    );
  } finally {
    if (previous === undefined) delete process.env.CYBERCONNECT_PG_TEST_SECRET_STATE;
    else process.env.CYBERCONNECT_PG_TEST_SECRET_STATE = previous;
    if (previousMigration === undefined) delete process.env.CYBERCONNECT_PG_MIGRATION_SECRET_STATE;
    else process.env.CYBERCONNECT_PG_MIGRATION_SECRET_STATE = previousMigration;
  }
});

test("runner target loading validates persisted manifests and secret files before returning credentials", async (t) => {
  const { stateDirectory, secretDirectories } = createCompleteProtectedFixture();
  t.after(() => {
    rmSync(stateDirectory, { recursive: true, force: true });
    for (const secretDirectory of secretDirectories) {
      rmSync(secretDirectory, { recursive: true, force: true });
      rmSync(`${secretDirectory}/application/connection.json.saved`, {
        force: true,
      });
    }
  });
  const secretStatePath = join(stateDirectory, "secret-state.json");
  const previous = process.env.CYBERCONNECT_PG_TEST_SECRET_STATE;
  const previousMigration = process.env.CYBERCONNECT_PG_MIGRATION_SECRET_STATE;
  process.env.CYBERCONNECT_PG_TEST_SECRET_STATE = secretStatePath;
  process.env.CYBERCONNECT_PG_MIGRATION_SECRET_STATE = secretStatePath;
  t.after(() => {
    if (previous === undefined) {
      delete process.env.CYBERCONNECT_PG_TEST_SECRET_STATE;
    } else {
      process.env.CYBERCONNECT_PG_TEST_SECRET_STATE = previous;
    }
    if (previousMigration === undefined) {
      delete process.env.CYBERCONNECT_PG_MIGRATION_SECRET_STATE;
    } else {
      process.env.CYBERCONNECT_PG_MIGRATION_SECRET_STATE = previousMigration;
    }
  });
  const mountInspector = {
    async inspectMount(path: string) {
      return path.startsWith("/dev/shm")
        ? {
          target: "/dev/shm",
          filesystemType: "tmpfs",
          options: ["rw", "nosuid", "nodev"],
        }
        : {
          target: "/",
          filesystemType: "overlay",
          options: ["rw", "nosuid", "nodev"],
        };
    },
  };
  const integration = await loadPostgresTarget("integration", mountInspector);
  const rehearsal = await loadPostgresTarget("rehearsal", mountInspector);
  assert.equal(integration.target.databaseName, `cyberconnect_test_${integrationRunId.replace(/-/g, "")}`);
  assert.equal(integration.target.username, `cyberconnect_app_${integrationRunId.replace(/-/g, "")}`);
  assert.equal(rehearsal.target.databaseName, `cyberconnect_test_${rehearsalRunId.replace(/-/g, "")}`);

  const credentialPath = join(secretDirectories[0], "application", "connection.json");
  const credentialContents = readFileSync(credentialPath, "utf8");
  const credentialValue = JSON.parse(credentialContents) as Record<string, unknown>;
  const restoreCredential = () => {
    rmSync(credentialPath, { recursive: true, force: true });
    writeFileSync(credentialPath, credentialContents, { mode: 0o400 });
    chmodSync(credentialPath, 0o400);
  };

  rmSync(credentialPath);
  await assert.rejects(
    () => loadPostgresTarget("integration", mountInspector),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message.includes(password), false);
      assert.equal(error.message.includes(credentialValue.databaseUrl as string), false);
      return true;
    },
  );
  restoreCredential();

  const savedCredentialPath = `${credentialPath}.saved`;
  renameSync(credentialPath, savedCredentialPath);
  symlinkSync(savedCredentialPath, credentialPath);
  await assert.rejects(
    () => loadPostgresTarget("integration", mountInspector),
    /credential file is missing or unsafe|unsafe ownership or permissions/,
  );
  rmSync(credentialPath);
  renameSync(savedCredentialPath, credentialPath);

  chmodSync(credentialPath, 0o600);
  await assert.rejects(
    () => loadPostgresTarget("integration", mountInspector),
    /unsafe ownership or permissions/,
  );
  chmodSync(credentialPath, 0o400);

  chmodSync(credentialPath, 0o600);
  writeFileSync(credentialPath, "{", { mode: 0o400 });
  chmodSync(credentialPath, 0o400);
  await assert.rejects(
    () => loadPostgresTarget("integration", mountInspector),
    /malformed/,
  );
  restoreCredential();

  credentialValue.databaseUrl = "postgresql://not-the-role:secret@wrong-host:1111/wrong-database";
  chmodSync(credentialPath, 0o600);
  writeFileSync(credentialPath, JSON.stringify(credentialValue), { mode: 0o400 });
  chmodSync(credentialPath, 0o400);
  await assert.rejects(
    () => loadPostgresTarget("integration", mountInspector),
    /malformed/,
  );
});

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const integrationRunId = "0b4a1f2c-7d3e-4a56-8b90-123456789abc";
const rehearsalRunId = "1b4a1f2c-7d3e-4a56-8b90-123456789abc";
const integrationContainerId = "a".repeat(64);
const rehearsalContainerId = "d".repeat(64);
const runnerContainerId = "b".repeat(64);
const password = "runner-unit-test-password-0123456789-ABC";

function createCompleteProtectedFixture() {
  const stateDirectory = mkdtempSync(join(tmpdir(), "cyberconnect-pg-recovery-state-"));
  const planned = makePlannedPostgresTargets([integrationRunId, rehearsalRunId]);
  const resourceManifestPath = join(stateDirectory, "manifest.json");
  const updatedAt = new Date().toISOString();
  const timestamps = {
    compatibilityVerifiedAt: updatedAt,
    bootstrapCreatedAt: updatedAt,
    bootstrapStartedAt: updatedAt,
    databaseInitializedAt: updatedAt,
    databaseVerifiedAt: updatedAt,
    bootstrapRetiredAt: updatedAt,
    bootstrapStoppedAt: updatedAt,
    bootstrapRemovedAt: updatedAt,
    secretSourceDeletedAt: updatedAt,
    finalStartedAt: updatedAt,
    finalAttestedAt: updatedAt,
    readyAt: updatedAt,
  };
  const secretDirectories = planned.map(() =>
    mkdtempSync(join("/dev/shm", "cyberconnect-pg-secrets-"))
  ) as [string, string];
  const targets = planned.map((target, index) => {
    const secretDirectory = secretDirectories[index]!;
    const applicationDirectory = join(secretDirectory, "application");
    mkdirSync(applicationDirectory, { mode: 0o700 });
    const databaseName = `cyberconnect_test_${target.runId.replace(/-/g, "")}`;
    const roleName = `cyberconnect_app_${target.runId.replace(/-/g, "")}`;
    const connectionPath = join(applicationDirectory, "connection.json");
    writeFileSync(connectionPath, JSON.stringify({
      databaseUrl:
        `postgresql://${roleName}:${password}@${target.networkAlias}:5432/${databaseName}`,
      databaseName,
      roleName,
      runId: target.runId,
    }), { mode: 0o400 });
    chmodSync(connectionPath, 0o400);
    return {
      purpose: target.purpose,
      runId: target.runId,
      containerName: target.containerName,
      containerId: index === 0 ? integrationContainerId : rehearsalContainerId,
      volumeName: target.volumeName,
      networkName: target.networkName,
      networkAlias: target.networkAlias,
      databaseName,
      roleName,
      bootstrapContainerName: `cyberconnect-postgres-bootstrap-${target.runId}`,
      bootstrapContainerId: `${index === 0 ? "e" : "f"}${"a".repeat(63)}`,
      clusterIdentity: index === 0 ? "123456789012345678" : "223456789012345678",
      secretDirectory,
      bootstrapSecretDirectory: join(secretDirectory, "bootstrap"),
      applicationCredentialReference: {
        provider: "private-file",
        referenceId: `connection-${target.runId}`,
      },
      credentialLifecycleOriginAt: updatedAt,
      credentialExpiry: new Date(Date.parse(updatedAt) + 24 * 60 * 60 * 1000).toISOString(),
      ...timestamps,
    };
  });
  const resourceTargets = planned.map((target, index) => ({
    purpose: target.purpose,
    runId: target.runId,
    containerName: target.containerName,
    containerId: index === 0 ? integrationContainerId : rehearsalContainerId,
    volumeName: target.volumeName,
    volumeCreatedAt: updatedAt,
    networkName: target.networkName,
    networkAlias: target.networkAlias,
    networkId: `${index === 0 ? "c" : "d"}${"a".repeat(63)}`,
    networkCreatedAt: updatedAt,
    containerCreatedAt: updatedAt,
    labels: target.containerLabels,
    volumeLabels: target.volumeLabels,
    networkLabels: target.networkLabels,
  }));
  const provisionerManifest = {
    schemaVersion: 2,
    status: "complete",
    updatedAt,
    daemonId: "daemon-identity-1234",
    operatorConfirmedExclusiveDaemonControl: true,
    postgresImageReference:
      `docker.io/library/postgres@sha256:${APPROVED_POSTGRES_IMAGE_DIGEST}`,
    targets: resourceTargets,
  };
  const bootstrapState = {
    schemaVersion: 1,
    status: "complete",
    updatedAt,
    resourceManifestPath,
    daemonId: "daemon-identity-1234",
    postgresImageReference:
      `docker.io/library/postgres@sha256:${APPROVED_POSTGRES_IMAGE_DIGEST}`,
    targets,
  };
  const secretState = {
    schemaVersion: 1,
    status: "complete",
    updatedAt,
    resourceManifestPath,
    targets: planned.map((target, index) => ({
      purpose: target.purpose,
      runId: target.runId,
      databaseName: targets[index]!.databaseName,
      roleName: targets[index]!.roleName,
      secretDirectory: secretDirectories[index],
      bootstrapPasswordReference: {
        provider: "private-file",
        referenceId: `bootstrap-${target.runId}`,
      },
      applicationPasswordReference: {
        provider: "private-file",
        referenceId: `application-${target.runId}`,
      },
      bootstrapSqlReference: {
        provider: "private-file",
        referenceId: `sql-${target.runId}`,
      },
      applicationCredentialReference: {
        provider: "private-file",
        referenceId: `connection-${target.runId}`,
      },
      credentialLifecycleOriginAt: updatedAt,
      credentialExpiry: new Date(Date.parse(updatedAt) + 24 * 60 * 60 * 1000).toISOString(),
    })),
  };
  for (const [name, value] of [
    ["manifest.json", provisionerManifest],
    ["bootstrap-state.json", bootstrapState],
    ["secret-state.json", secretState],
  ] as const) {
    writeFileSync(join(stateDirectory, name), `${JSON.stringify(value, null, 2)}\n`, {
      mode: 0o600,
    });
  }
  chmodSync(stateDirectory, 0o700);
  return { stateDirectory, secretDirectories };
}

interface WorkspaceFixture {
  parent: string;
  workspace: DisposablePostgresRunnerWorkspace;
}

interface FakeAdapterOptions {
  createError?: boolean;
  partialCreate?: boolean;
  collisionError?: boolean;
  startResult?: DockerCommandResult;
  workloadResult?: DockerCommandResult;
  extraRunnerNetwork?: boolean;
  extraCreatedNetworkMember?: boolean;
  extraRuntimeNetworkMember?: boolean;
  extraNetworkAfterWorkload?: boolean;
  missingDatabaseEndpoint?: boolean;
  missingRunnerNetworkMember?: boolean;
  missingRunnerContainerEndpoint?: boolean;
  wrongRuntimeNetworkId?: boolean;
  wrongRuntimeNetworkName?: boolean;
  wrongRunnerNetworkId?: boolean;
  wrongRunnerEndpoint?: boolean;
  wrongRunnerIdentity?: boolean;
  unauthorizedStartupCommand?: boolean;
  runtimeStartupCommandMismatch?: boolean;
  unexpectedGroupAdd?: boolean;
  runnerExitsBeforeAuthorization?: boolean;
  runnerTmpfsValue?: string;
  events?: string[];
}

interface FakeAdapterState {
  adapter: PostgresRunnerHostAdapter;
  createArgs?: string[];
  createEnvironment?: NodeJS.ProcessEnv;
  workloadArgs?: string[];
  secretFile?: string;
  secretExistedDuringCreate: boolean;
  secretModeDuringCreate?: number;
  secretContentsDuringCreate?: string;
  runnerRemoved: boolean;
  createAttempted: boolean;
  startAttempted: boolean;
  workloadExecuted: boolean;
  runnerContainerInspectionCount: number;
  runnerNetworkInspected: boolean;
  runtimeNetworkInspected: boolean;
  preflightTargetsInspected: string[];
}

function createWorkspace(): WorkspaceFixture {
  const parent = mkdtempSync(join(tmpdir(), "cyberconnect-postgres-runner-"));
  const sourceRoot = join(parent, "workspace");
  mkdirSync(sourceRoot);
  return {
    parent,
    workspace: {
      sourceRoot,
      dependenciesRoot: realpathSync(join(projectRoot, "node_modules")),
      cleanup() {
        rmSync(parent, { recursive: true, force: true });
      },
    },
  };
}

function makeTarget(runId: string, databaseName: string): {
  target: DisposablePostgresTarget;
  containerId: string;
  runId: string;
} {
  const networkAlias = disposablePostgresNetworkAlias(runId);
  return {
    target: parseDisposablePostgresTarget(
      `postgresql://cyber_test_role:${password}@${networkAlias}:5432/${databaseName}`,
      "CYBERCONNECT_PG_TEST_DATABASE_URL",
      networkAlias,
      undefined,
      new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    ),
    containerId: runId === integrationRunId
      ? integrationContainerId
      : rehearsalContainerId,
    runId,
  };
}

const integration = makeTarget(integrationRunId, "cyberconnect_test");
const rehearsal = makeTarget(rehearsalRunId, "cyberconnect_migration_test");

function makeProof(
  target: DisposablePostgresTarget,
  containerId: string,
  runId: string,
  networkId: string,
): DisposablePostgresContainerProof {
  return {
    containerId,
    runId,
    volumeName: disposablePostgresVolumeName(runId),
    networkId,
    networkName: `network-${runId.slice(0, 8)}`,
    networkAlias: target.hostname,
    clusterIdentity: runId === integrationRunId ? "72623859790382856" : "72623859790382857",
    dataDirectory: "/var/lib/postgresql/18/docker",
    imageDigest: "e7213419f07ddec4185ba84d357ab644cf19c52e7ef95ac59ff37cb6c8e1c763",
    containerAddresses: [runId === integrationRunId ? "172.30.0.2" : "172.31.0.2"],
    databasePort: 5432,
  };
}

const integrationProof = makeProof(
  integration.target,
  integration.containerId,
  integration.runId,
  "network-integration",
);
const rehearsalProof = makeProof(
  rehearsal.target,
  rehearsal.containerId,
  rehearsal.runId,
  "network-rehearsal",
);

function runnerImage(): DockerImageInspection {
  return {
    Id: `sha256:${"c".repeat(64)}`,
    RepoDigests: [APPROVED_POSTGRES_RUNNER_IMAGE],
    Os: "linux",
    Architecture: "amd64",
    Config: {
      Entrypoint: ["docker-entrypoint.sh"],
      Cmd: ["node"],
      Env: [],
      Volumes: null,
    },
  };
}

function argumentAfter(args: string[], option: string): string {
  const index = args.indexOf(option);
  assert.notEqual(index, -1, `expected Docker argument ${option}`);
  const value = args[index + 1];
  assert.ok(value, `expected value after Docker argument ${option}`);
  return value;
}

function mountSource(args: string[], targetPath: string): string {
  const suffix = `,target=${targetPath},readonly`;
  const value = args.find((argument) =>
    argument.startsWith("type=bind,source=") && argument.endsWith(suffix)
  );
  assert.ok(value, `expected read-only bind mount at ${targetPath}`);
  return value.slice("type=bind,source=".length, -suffix.length);
}

function makeRunnerContainer(
  args: string[],
  containerId: string,
  proof: DisposablePostgresContainerProof,
  workspace: DisposablePostgresRunnerWorkspace,
  runnerStarted: boolean,
  options: FakeAdapterOptions,
  tmpfsValue = "rw,noexec,nosuid,nodev,size=536870912,mode=1777",
): DockerContainerInspection {
  const operationLabel = args.find((argument) =>
    argument.startsWith("com.cyberconnect.postgres-runner.operation=")
  );
  const operation = operationLabel?.split("=")[1] as PostgresRunnerOperation | undefined;
  assert.ok(operation);
  const networkId = argumentAfter(args, "--network");
  const runnerName = argumentAfter(args, "--name");
  const secretSource = mountSource(args, "/run/secrets/postgres-test.json");
  const hostMounts = [
    { Type: "bind" as const, Source: workspace.sourceRoot, Target: "/workspace", ReadOnly: true },
    {
      Type: "bind" as const,
      Source: workspace.dependenciesRoot,
      Target: "/workspace/node_modules",
      ReadOnly: true,
    },
    {
      Type: "bind" as const,
      Source: secretSource,
      Target: "/run/secrets/postgres-test.json",
      ReadOnly: true,
    },
  ];
  const runnerEndpointId = "f".repeat(64);
  const runnerAddress = options.wrongRunnerEndpoint ? "172.30.0.4" : "172.30.0.3";
  let networkSettings: DockerContainerInspection["NetworkSettings"]["Networks"] =
    runnerStarted && !options.missingRunnerContainerEndpoint
      ? {
        [proof.networkName]: {
          NetworkID: options.wrongRunnerNetworkId ? "wrong-network" : networkId,
          EndpointID: options.wrongRunnerEndpoint ? "a".repeat(64) : runnerEndpointId,
          IPAddress: runnerAddress,
          Aliases: [],
        },
      }
      : null;
  if (options.extraRunnerNetwork) {
    networkSettings ??= {};
    networkSettings.unexpected = { NetworkID: "external-network", IPAddress: "192.168.10.2" };
  }
  const imageId = runnerImage().Id!;
  return {
    Id: options.wrongRunnerIdentity && runnerStarted ? "c".repeat(64) : containerId,
    Name: `/${runnerName}`,
    Image: imageId,
    Path: "docker-entrypoint.sh",
    Args: options.unauthorizedStartupCommand
      ? ["node", "-e", "process.exit(0)"]
      : options.runtimeStartupCommandMismatch && runnerStarted
      ? ["node", "-e", "process.exit(0)"]
      : [...POSTGRES_RUNNER_HOLD_COMMAND],
    Created: new Date().toISOString(),
    RestartCount: 0,
    State: runnerStarted && !options.runnerExitsBeforeAuthorization
      ? { Running: true, Status: "running" }
      : { Running: false, Status: runnerStarted ? "exited" : "created" },
    Config: {
      Image: APPROVED_POSTGRES_RUNNER_IMAGE,
      Entrypoint: ["docker-entrypoint.sh"],
      Cmd: options.unauthorizedStartupCommand
        ? ["node", "-e", "process.exit(0)"]
        : [...POSTGRES_RUNNER_HOLD_COMMAND],
      Env: [
        "NODE_ENV=test",
        "HOME=/tmp",
        "TMPDIR=/tmp",
        "npm_config_cache=/tmp/npm-cache",
        "CYBERCONNECT_POSTGRES_RUNNER_SECRET_FILE=/run/secrets/postgres-test.json",
      ],
      Labels: {
        "com.cyberconnect.postgres-runner": "true",
        "com.cyberconnect.postgres-runner.run-id": proof.runId,
        "com.cyberconnect.postgres-runner.operation": operation,
        "com.cyberconnect.postgres-runner.managed-by": "cyberconnect-test-orchestrator",
      },
      Volumes: null,
      User: "1000:1000",
      WorkingDir: "/workspace",
    },
    HostConfig: {
      Binds: [],
      Mounts: hostMounts,
      Devices: [],
      CapAdd: [],
      CapDrop: ["ALL"],
      GroupAdd: options.unexpectedGroupAdd ? ["0"] : [],
      Privileged: false,
      NetworkMode: networkId,
      RestartPolicy: { Name: "no" },
      PortBindings: null,
      ReadonlyRootfs: true,
      SecurityOpt: ["no-new-privileges:true"],
      PidsLimit: 128,
      Memory: 2 * 1024 * 1024 * 1024,
      NanoCpus: 2_000_000_000,
      ShmSize: 64 * 1024 * 1024,
      PidMode: "",
      IpcMode: "private",
      UTSMode: "",
      Tmpfs: { "/tmp": tmpfsValue },
      Dns: [],
      ExtraHosts: [],
      Links: [],
    },
    NetworkSettings: {
      Ports: {},
      Networks: networkSettings,
    },
    Mounts: hostMounts.map((mount) => ({
      Type: mount.Type,
      Name: "",
      Source: mount.Source,
      Destination: mount.Target,
      RW: false,
    })),
  };
}

function verifiedDatabase(
  target: DisposablePostgresTarget,
  proof: DisposablePostgresContainerProof,
): VerifiedPostgresDatabase {
  return {
    containerId: proof.containerId,
    runId: proof.runId,
    volumeName: proof.volumeName,
    networkId: proof.networkId,
    clusterIdentity: proof.clusterIdentity!,
    targetHostname: target.hostname,
    targetPort: target.port,
    databaseName: target.databaseName,
    databaseOid: "16384",
    serverAddress: proof.containerAddresses[0]!,
    serverPort: proof.databasePort,
  };
}

function makeFakeAdapter(
  workspace: DisposablePostgresRunnerWorkspace,
  options: FakeAdapterOptions = {},
): FakeAdapterState {
  const proofByRunId = new Map([
    [integrationProof.runId, integrationProof],
    [rehearsalProof.runId, rehearsalProof],
  ]);
  const state = {
    createArgs: undefined as string[] | undefined,
    createEnvironment: undefined as NodeJS.ProcessEnv | undefined,
    workloadArgs: undefined as string[] | undefined,
    secretFile: undefined as string | undefined,
    secretExistedDuringCreate: false,
    secretModeDuringCreate: undefined as number | undefined,
    secretContentsDuringCreate: undefined as string | undefined,
    runnerRemoved: false,
    createAttempted: false,
    startAttempted: false,
    workloadExecuted: false,
    runnerContainerInspectionCount: 0,
    runnerNetworkInspected: false,
    runtimeNetworkInspected: false,
    preflightTargetsInspected: [] as string[],
  };
  let currentRunnerStarted = false;

  const commands: DockerCommandAdapter = {
    exec(args: string[], commandOptions: DockerCommandOptions): string {
      if (args[0] === "create") {
        state.createAttempted = true;
        state.runnerRemoved = false;
        currentRunnerStarted = false;
        state.runnerContainerInspectionCount = 0;
        state.createArgs = args;
        state.createEnvironment = commandOptions.env;
        options.events?.push("create");
        state.secretFile = mountSource(args, "/run/secrets/postgres-test.json");
        state.secretExistedDuringCreate = existsSync(state.secretFile);
        if (state.secretExistedDuringCreate) {
          state.secretModeDuringCreate = statSync(state.secretFile).mode & 0o777;
          state.secretContentsDuringCreate = readFileSync(state.secretFile, "utf8");
        }
        if (options.createError) {
          throw new Error("mock Docker create failure");
        }
        return runnerContainerId;
      }
      if (args[0] === "rm") {
        state.runnerRemoved = true;
        currentRunnerStarted = false;
        options.events?.push("remove");
        return "";
      }
      throw new Error(`unexpected Docker exec command: ${args[0]}`);
    },
    spawn(args: string[]): DockerCommandResult {
      if (args[0] === "ps") {
        return options.collisionError
          ? { status: 1, stdout: "", stderr: "mock Docker ps failure" }
          : { status: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "start") {
        state.startAttempted = true;
        options.events?.push("start");
        const result = options.startResult ?? { status: 0, stdout: "", stderr: "" };
        currentRunnerStarted = result.status === 0;
        return result;
      }
      if (args[0] === "exec") {
        state.workloadExecuted = true;
        state.workloadArgs = args;
        options.events?.push("workload");
        return options.workloadResult ?? { status: 0, stdout: "", stderr: "" };
      }
      throw new Error(`unexpected Docker spawn command: ${args[0]}`);
    },
  };

  const adapter: PostgresRunnerHostAdapter = {
    commands,
    assertLocalDockerEndpoint() {},
    assertRunnerHostUser() {},
    inspectTarget(_target, _containerId, runId) {
      state.preflightTargetsInspected.push(`container:${runId}`);
      options.events?.push(`container:${runId}`);
      const proof = proofByRunId.get(runId);
      if (!proof) throw new Error("unrecognized mock run ID");
      return proof;
    },
    inspectRunnerImage: runnerImage,
    inspectRunnerContainer(id) {
      if (!state.createArgs) throw new Error("runner create arguments were not captured");
      state.runnerContainerInspectionCount += 1;
      const networkId = argumentAfter(state.createArgs, "--network");
      const proof = networkId === integrationProof.networkId ? integrationProof : rehearsalProof;
      const inspectOptions = {
        ...options,
        wrongRunnerIdentity:
          options.wrongRunnerIdentity && state.runnerContainerInspectionCount === 2,
      };
      return makeRunnerContainer(
        state.createArgs,
        id,
        proof,
        workspace,
        currentRunnerStarted,
        inspectOptions,
        options.runnerTmpfsValue,
      );
    },
    inspectRunnerByName() {
      if (!options.createError || !options.partialCreate || !state.createArgs) return undefined;
      const networkId = argumentAfter(state.createArgs, "--network");
      const proof = networkId === integrationProof.networkId ? integrationProof : rehearsalProof;
      return makeRunnerContainer(
        state.createArgs,
        runnerContainerId,
        proof,
        workspace,
        false,
        options,
        options.runnerTmpfsValue,
      );
    },
    inspectNetwork(networkId): DockerNetworkInspection {
      state.runnerNetworkInspected = true;
      const proof = networkId === integrationProof.networkId ? integrationProof : rehearsalProof;
      if (state.runnerRemoved) {
        options.events?.push(`network:cleanup:${proof.runId}`);
      } else if (currentRunnerStarted) {
        state.runtimeNetworkInspected = true;
        options.events?.push(`network:runtime:${proof.runId}`);
      } else {
        options.events?.push(`network:created:${proof.runId}`);
      }
      const containers: NonNullable<DockerNetworkInspection["Containers"]> = {};
      if (options.missingDatabaseEndpoint) {
        containers[proof.containerId] = {};
      } else {
        containers[proof.containerId] = {
          EndpointID: "e".repeat(64),
          IPv4Address: `${proof.containerAddresses[0]}/16`,
        };
      }
      if (!state.runnerRemoved && currentRunnerStarted && !options.runnerExitsBeforeAuthorization) {
        if (!options.missingRunnerNetworkMember) {
          containers[runnerContainerId] = {
            EndpointID: "f".repeat(64),
            IPv4Address: "172.30.0.3/16",
          };
        }
        if (
          options.extraRuntimeNetworkMember ||
          options.extraNetworkAfterWorkload && state.workloadExecuted
        ) {
          containers["e".repeat(64)] = {};
        }
      } else if (!state.runnerRemoved && options.extraCreatedNetworkMember) {
        containers["e".repeat(64)] = {};
      }
      return {
        Id: currentRunnerStarted && options.wrongRuntimeNetworkId ? "wrong-network" : networkId,
        Name: currentRunnerStarted && options.wrongRuntimeNetworkName
          ? "wrong-network-name"
          : proof.networkName,
        Created: "2026-12-12T23:53:13.899190544Z",
        Driver: "bridge",
        Internal: true,
        Containers: containers,
      };
    },
    assertVolumeExclusive() {},
    assertNetworkContainsOnlyDatabase() {},
  };
  return Object.assign(state, { adapter });
}

function writeFixtureFile(root: string, relativePath: string, content: string): void {
  const file = join(root, relativePath);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function trackedApplicationSourcePaths(): string[] {
  return execFileSync("git", [
    "ls-files",
    "server/*.ts",
    "scripts/*.ts",
    "shared/**/*.ts",
    "client/src/**/*.ts",
    "client/src/**/*.tsx",
  ], { cwd: projectRoot, encoding: "utf8" })
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .sort();
}

function stagedDependencyCompleteness(
  stagedRoot: string,
  entryPath: string,
): string[] {
  const missing: string[] = [];
  const visited = new Set<string>();
  const queue = [entryPath];
  const resolveLocalSpecifier = (specifier: string, importer: string): string | undefined => {
    if (specifier.startsWith("@shared/")) {
      return join("shared", specifier.slice("@shared/".length));
    }
    if (specifier.startsWith("@/")) {
      return join("client", "src", specifier.slice("@/".length));
    }
    if (specifier.startsWith("./") || specifier.startsWith("../")) {
      return relative(stagedRoot, resolve(dirname(join(stagedRoot, importer)), specifier));
    }
    return undefined;
  };
  const resolveCandidate = (relativePath: string): string | undefined => {
    const candidate = join(stagedRoot, relativePath);
    const candidates = existsSync(candidate)
      ? [candidate]
      : [
        `${candidate}.ts`,
        `${candidate}.tsx`,
        `${candidate}.js`,
        `${candidate}.jsx`,
        `${candidate}.mjs`,
        `${candidate}.cjs`,
        join(candidate, "index.ts"),
        join(candidate, "index.tsx"),
        join(candidate, "index.js"),
        join(candidate, "index.jsx"),
      ];
    return candidates.find((path) => existsSync(path));
  };
  while (queue.length) {
    const importer = queue.shift()!;
    if (visited.has(importer)) continue;
    visited.add(importer);
    const importerPath = join(stagedRoot, importer);
    if (!existsSync(importerPath)) {
      missing.push(importer);
      continue;
    }
    const source = readFileSync(importerPath, "utf8");
    const importPattern =
      /(?:from\s*|import\s*\(\s*|import\s*)["']([^"']+)["']/g;
    for (const match of source.matchAll(importPattern)) {
      const specifier = match[1]!;
      const localSpecifier = resolveLocalSpecifier(specifier, importer);
      if (!localSpecifier) continue;
      const resolved = resolveCandidate(localSpecifier);
      if (!resolved) {
        missing.push(`${specifier} (${importer})`);
        continue;
      }
      queue.push(relative(stagedRoot, resolved));
    }
  }
  return [...new Set(missing)].sort();
}

test("existing-state credential expiry is stable and rejects expired, malformed or extended values", async (t) => {
  const { stateDirectory, secretDirectories } = createCompleteProtectedFixture();
  t.after(() => {
    rmSync(stateDirectory, { recursive: true, force: true });
    for (const secretDirectory of secretDirectories) rmSync(secretDirectory, { recursive: true, force: true });
  });
  const secretStatePath = join(stateDirectory, "secret-state.json");
  const previous = process.env.CYBERCONNECT_PG_TEST_SECRET_STATE;
  process.env.CYBERCONNECT_PG_TEST_SECRET_STATE = secretStatePath;
  t.after(() => {
    if (previous === undefined) delete process.env.CYBERCONNECT_PG_TEST_SECRET_STATE;
    else process.env.CYBERCONNECT_PG_TEST_SECRET_STATE = previous;
  });
  const mountInspector = { async inspectMount(path: string) { return path.startsWith("/dev/shm")
    ? { target: "/dev/shm", filesystemType: "tmpfs", options: ["rw", "nosuid", "nodev"] }
    : { target: "/", filesystemType: "overlay", options: ["rw", "nosuid", "nodev"] }; } };
  const first = await loadPostgresTarget("integration", mountInspector);
  const second = await loadPostgresTarget("integration", mountInspector);
  assert.equal(first.target.credentialExpiry, second.target.credentialExpiry);

  const state = JSON.parse(readFileSync(secretStatePath, "utf8")) as { targets: Array<Record<string, unknown>> };
  const originalOrigin = state.targets[0]!.credentialLifecycleOriginAt as string;
  const originalExpiry = state.targets[0]!.credentialExpiry as string;
  state.targets[0]!.credentialExpiry = new Date(Date.parse(originalOrigin) + 25 * 60 * 60 * 1000).toISOString();
  writeFileSync(secretStatePath, JSON.stringify(state));
  await assert.rejects(() => loadPostgresTarget("integration", mountInspector), /credential lifecycle metadata is missing or inconsistent/);

  state.targets[0]!.credentialExpiry = "not-a-date";
  writeFileSync(secretStatePath, JSON.stringify(state));
  await assert.rejects(() => loadPostgresTarget("integration", mountInspector), /Protected secret state manifest is malformed/);

  state.targets[0]!.credentialLifecycleOriginAt = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
  state.targets[0]!.credentialExpiry = new Date(Date.parse(state.targets[0]!.credentialLifecycleOriginAt as string) + 24 * 60 * 60 * 1000).toISOString();
  writeFileSync(secretStatePath, JSON.stringify(state));
  await assert.rejects(() => loadPostgresTarget("integration", mountInspector), /credential lifecycle metadata is missing or inconsistent/);

  delete state.targets[0]!.credentialLifecycleOriginAt;
  state.targets[0]!.credentialExpiry = originalExpiry;
  writeFileSync(secretStatePath, JSON.stringify(state));
  await assert.rejects(() => loadPostgresTarget("integration", mountInspector), /credential lifecycle metadata is missing or inconsistent/);
});

test("cross-manifest credential lifecycle consistency rejects missing, shifted, interrupted and expired state", async (t) => {
  const { stateDirectory, secretDirectories } = createCompleteProtectedFixture();
  t.after(() => {
    rmSync(stateDirectory, { recursive: true, force: true });
    for (const secretDirectory of secretDirectories) rmSync(secretDirectory, { recursive: true, force: true });
  });
  const secretStatePath = join(stateDirectory, "secret-state.json");
  const bootstrapStatePath = join(stateDirectory, "bootstrap-state.json");
  const previous = process.env.CYBERCONNECT_PG_TEST_SECRET_STATE;
  process.env.CYBERCONNECT_PG_TEST_SECRET_STATE = secretStatePath;
  t.after(() => {
    if (previous === undefined) delete process.env.CYBERCONNECT_PG_TEST_SECRET_STATE;
    else process.env.CYBERCONNECT_PG_TEST_SECRET_STATE = previous;
  });
  const mountInspector = { async inspectMount(path: string) { return path.startsWith("/dev/shm")
    ? { target: "/dev/shm", filesystemType: "tmpfs", options: ["rw", "nosuid", "nodev"] }
    : { target: "/", filesystemType: "overlay", options: ["rw", "nosuid", "nodev"] }; } };
  const load = () => loadPostgresTarget("integration", mountInspector);
  await load();

  const secret = JSON.parse(readFileSync(secretStatePath, "utf8")) as { targets: Array<Record<string, unknown>> };
  const bootstrap = JSON.parse(readFileSync(bootstrapStatePath, "utf8")) as { targets: Array<Record<string, unknown>> };
  const originalOrigin = secret.targets[0]!.credentialLifecycleOriginAt as string;
  const originalExpiry = secret.targets[0]!.credentialExpiry as string;
  const restore = () => {
    secret.targets[0]!.credentialLifecycleOriginAt = originalOrigin;
    secret.targets[0]!.credentialExpiry = originalExpiry;
    bootstrap.targets[0]!.credentialLifecycleOriginAt = originalOrigin;
    bootstrap.targets[0]!.credentialExpiry = originalExpiry;
    writeFileSync(secretStatePath, JSON.stringify(secret));
    writeFileSync(bootstrapStatePath, JSON.stringify(bootstrap));
  };

  delete secret.targets[0]!.credentialExpiry;
  writeFileSync(secretStatePath, JSON.stringify(secret));
  await assert.rejects(load, /credential lifecycle metadata is missing or inconsistent/);
  restore();

  delete bootstrap.targets[0]!.credentialLifecycleOriginAt;
  writeFileSync(bootstrapStatePath, JSON.stringify(bootstrap));
  await assert.rejects(load, /credential lifecycle metadata is missing or inconsistent/);
  restore();

  secret.targets[0]!.credentialExpiry = new Date(Date.parse(originalExpiry) + 60_000).toISOString();
  writeFileSync(secretStatePath, JSON.stringify(secret));
  await assert.rejects(load, /credential lifecycle metadata is missing or inconsistent/);
  restore();

  secret.targets[0]!.credentialLifecycleOriginAt = new Date(Date.parse(originalOrigin) + 60_000).toISOString();
  writeFileSync(secretStatePath, JSON.stringify(secret));
  await assert.rejects(load, /credential lifecycle metadata is missing or inconsistent/);
  restore();

  secret.targets[0]!.credentialLifecycleOriginAt = new Date(Date.parse(originalOrigin) + 60_000).toISOString();
  secret.targets[0]!.credentialExpiry = new Date(Date.parse(originalExpiry) + 60_000).toISOString();
  writeFileSync(secretStatePath, JSON.stringify(secret));
  await assert.rejects(load, /credential lifecycle metadata is missing or inconsistent/);
  restore();

  delete secret.targets[0]!.credentialLifecycleOriginAt;
  delete secret.targets[0]!.credentialExpiry;
  writeFileSync(secretStatePath, JSON.stringify(secret));
  await assert.rejects(load, /credential lifecycle metadata is missing or inconsistent/);
  restore();

  const expiredOrigin = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
  const expiredExpiry = new Date(Date.parse(expiredOrigin) + 24 * 60 * 60 * 1000).toISOString();
  secret.targets[0]!.credentialLifecycleOriginAt = expiredOrigin;
  secret.targets[0]!.credentialExpiry = expiredExpiry;
  bootstrap.targets[0]!.credentialLifecycleOriginAt = expiredOrigin;
  bootstrap.targets[0]!.credentialExpiry = expiredExpiry;
  writeFileSync(secretStatePath, JSON.stringify(secret));
  writeFileSync(bootstrapStatePath, JSON.stringify(bootstrap));
  await assert.rejects(load, /credential lifecycle metadata is invalid or expired/);
});

test("source staging excludes credential files and private configuration directories", () => {
  const parent = mkdtempSync(join(tmpdir(), "postgres-stage-sensitive-test-"));
  const source = join(parent, "repository");
  const destination = join(parent, "staged");
  mkdirSync(source);
  writeFixtureFile(source, "src/app.ts", "safe source\n");
  for (const name of [".npmrc", ".netrc", ".pgpass", ".pypirc", ".git-credentials"]) {
    writeFixtureFile(source, name, "credential material");
  }
  for (const directory of [".aws", ".config", ".docker", ".kube", ".ssh", ".npm"]) {
    writeFixtureFile(source, `${directory}/credentials.json`, "private configuration");
  }
  writeFixtureFile(source, "terraform.tfvars", "cloud_secret = \"fixture\"");
  writeFixtureFile(source, "server/secrets.ts", "export const safeSource = true;\n");
  writeFixtureFile(source, "src/secrets.ts", "excluded arbitrary source\n");
  writeFixtureFile(source, "nested/server/secrets.ts", "excluded unauthorized basename\n");
  writeFixtureFile(source, "server/secret-utils.ts", "excluded arbitrary secret source\n");
  writeFixtureFile(source, "secrets/server/secrets.ts", "excluded private parent source\n");

  try {
    stagePostgresRunnerSource(source, destination);
    assert.equal(readFileSync(join(destination, "src/app.ts"), "utf8"), "safe source\n");
    assert.equal(
      readFileSync(join(destination, "server/secrets.ts"), "utf8"),
      "export const safeSource = true;\n",
    );
    assert.equal(existsSync(join(destination, "src/secrets.ts")), false);
    assert.equal(existsSync(join(destination, "nested/server/secrets.ts")), false);
    assert.equal(existsSync(join(destination, "server/secret-utils.ts")), false);
    assert.equal(existsSync(join(destination, "secrets/server/secrets.ts")), false);
    for (const name of [".npmrc", ".netrc", ".pgpass", ".pypirc", ".git-credentials"]) {
      assert.equal(existsSync(join(destination, name)), false, `${name} must not be staged`);
    }
    for (const directory of [".aws", ".config", ".docker", ".kube", ".ssh", ".npm"]) {
      assert.equal(existsSync(join(destination, directory)), false, `${directory} must not be staged`);
    }
    assert.equal(existsSync(join(destination, "terraform.tfvars")), false);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("real runner workspace has an empty dependency mount point and preserves repository dependencies", () => {
  const repositoryDependencies = resolvePostgresRunnerDependenciesRoot(projectRoot);
  const repositoryDependencyStatBefore = lstatSync(repositoryDependencies);
  const repositoryDependencyEntriesBefore = readdirSync(repositoryDependencies).sort();
  const workspace = createPostgresRunnerWorkspace();
  const sourceRoot = workspace.sourceRoot;
  const stagedRoot = realpathSync(sourceRoot);
  const stagedDependenciesMount = join(stagedRoot, "node_modules");

  try {
    const stagedDependenciesStat = lstatSync(stagedDependenciesMount);
    assert.equal(stagedDependenciesStat.isSymbolicLink(), false);
    assert.equal(stagedDependenciesStat.isDirectory(), true);
    assert.deepEqual(readdirSync(stagedDependenciesMount), []);
    assert.equal(isPathWithinDirectory(stagedRoot, realpathSync(stagedDependenciesMount)), true);
    assert.equal(workspace.dependenciesRoot, repositoryDependencies);
    assert.equal(isPathWithinDirectory(stagedRoot, workspace.dependenciesRoot), false);
    assert.equal(existsSync(join(stagedRoot, "node_modules", "tsx")), false);
    assert.equal(existsSync(join(stagedRoot, "server", "postgres-test-runner.ts")), true);
    assert.equal(existsSync(join(stagedRoot, "server", "secrets.ts")), true);
    assert.equal(
      readFileSync(join(stagedRoot, "server", "secrets.ts"), "utf8"),
      readFileSync(join(projectRoot, "server", "secrets.ts"), "utf8"),
    );
    const missingTrackedSource = trackedApplicationSourcePaths()
      .filter((path) => !existsSync(join(stagedRoot, path)));
    assert.deepEqual(missingTrackedSource, []);
  } finally {
    workspace.cleanup();
  }

  const repositoryDependencyStatAfter = lstatSync(repositoryDependencies);
  assert.equal(existsSync(sourceRoot), false);
  assert.deepEqual(readdirSync(repositoryDependencies).sort(), repositoryDependencyEntriesBefore);
  assert.deepEqual(
    {
      dev: repositoryDependencyStatAfter.dev,
      ino: repositoryDependencyStatAfter.ino,
      size: repositoryDependencyStatAfter.size,
      mtimeMs: repositoryDependencyStatAfter.mtimeMs,
      ctimeMs: repositoryDependencyStatAfter.ctimeMs,
    },
    {
      dev: repositoryDependencyStatBefore.dev,
      ino: repositoryDependencyStatBefore.ino,
      size: repositoryDependencyStatBefore.size,
      mtimeMs: repositoryDependencyStatBefore.mtimeMs,
      ctimeMs: repositoryDependencyStatBefore.ctimeMs,
    },
  );
});

test("real staged integration workload dependency graph resolves required local modules", () => {
  const workspace = createPostgresRunnerWorkspace();
  try {
    assert.deepEqual(
      stagedDependencyCompleteness(
        realpathSync(workspace.sourceRoot),
        "server/postgres-integration.test.ts",
      ),
      [],
    );
  } finally {
    workspace.cleanup();
  }
});

test("source staging rejects symlinks to sensitive files and private directories", () => {
  const parent = mkdtempSync(join(tmpdir(), "postgres-stage-symlink-test-"));
  const source = join(parent, "repository");
  const destination = join(parent, "staged");
  mkdirSync(source);
  writeFixtureFile(source, ".pgpass", "password");
  writeFixtureFile(source, ".aws/credentials", "cloud password");
  writeFixtureFile(parent, "outside-secrets.ts", "outside source\n");
  mkdirSync(join(source, "server"));
  symlinkSync(
    join(parent, "outside-secrets.ts"),
    join(source, "server", "secrets.ts"),
  );
  symlinkSync(join(source, ".pgpass"), join(source, "ordinary-config-link"));

  try {
    assert.throws(
      () => stagePostgresRunnerSource(source, destination),
      /rejects symbolic links/,
    );
    assert.equal(existsSync(join(destination, "server", "secrets.ts")), false);
    rmSync(join(source, "ordinary-config-link"));
    symlinkSync(join(source, ".aws"), join(source, "ordinary-directory-link"));
    assert.throws(
      () => stagePostgresRunnerSource(source, destination),
      /rejects symbolic links/,
    );
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("dependency root validation accepts only an in-repository real node_modules directory", () => {
  const parent = mkdtempSync(join(tmpdir(), "postgres-dependencies-root-test-"));
  const repository = join(parent, "repository");
  const dependencies = join(repository, "node_modules");
  mkdirSync(dependencies, { recursive: true });

  try {
    assert.equal(
      resolvePostgresRunnerDependenciesRoot(repository),
      realpathSync(dependencies),
    );
    assert.equal(isPathWithinDirectory(realpathSync(repository), realpathSync(dependencies)), true);
    assert.equal(isPathWithinDirectory(realpathSync(repository), realpathSync(repository)), false);
    assert.equal(
      isPathWithinDirectory(realpathSync(repository), `${realpathSync(repository)}-sibling/node_modules`),
      false,
    );
    assert.equal(
      isPathWithinDirectory(realpathSync(repository), resolve(repository, "..", "outside", "node_modules")),
      false,
    );
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("dependency root validation rejects external and internal symlinks", () => {
  const parent = mkdtempSync(join(tmpdir(), "postgres-dependencies-symlink-test-"));
  const repository = join(parent, "repository");
  const dependencies = join(repository, "node_modules");
  const internalDependencies = join(repository, "internal-dependencies");
  const externalDependencies = join(parent, "external-node_modules");
  mkdirSync(repository);
  mkdirSync(internalDependencies);
  mkdirSync(externalDependencies);

  try {
    symlinkSync(externalDependencies, dependencies, "dir");
    assert.throws(
      () => resolvePostgresRunnerDependenciesRoot(repository),
      /real node_modules directory inside the repository/,
    );
    rmSync(dependencies);
    symlinkSync(internalDependencies, dependencies, "dir");
    assert.throws(
      () => resolvePostgresRunnerDependenciesRoot(repository),
      /real node_modules directory inside the repository/,
    );
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("dependency root validation rejects files and missing node_modules", () => {
  const parent = mkdtempSync(join(tmpdir(), "postgres-dependencies-invalid-test-"));
  const repository = join(parent, "repository");
  mkdirSync(repository);

  try {
    assert.throws(() => resolvePostgresRunnerDependenciesRoot(repository));
    writeFileSync(join(repository, "node_modules"), "not a directory");
    assert.throws(
      () => resolvePostgresRunnerDependenciesRoot(repository),
      /real node_modules directory inside the repository/,
    );
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("runner create args use the pinned image and isolated read-only configuration", () => {
  const workspace = createWorkspace();
  const secretFile = join(workspace.parent, "postgres-test.json");
  const environment = {
    NODE_ENV: "test",
    CYBERCONNECT_POSTGRES_RUNNER_SECRET_FILE: "/run/secrets/postgres-test.json",
  };
  try {
    const args = buildPostgresRunnerCreateArguments({
      name: "cyberconnect-postgres-runner-unit",
      networkId: integrationProof.networkId,
      sourceRoot: workspace.workspace.sourceRoot,
      dependenciesRoot: workspace.workspace.dependenciesRoot,
      secretFileSource: secretFile,
      proof: integrationProof,
      operation: "preflight",
      environment,
    });
    assert.equal(args.filter((argument) => argument === "--network").length, 1);
    assert.equal(argumentAfter(args, "--network"), integrationProof.networkId);
    assert.equal(args.includes("--publish"), false);
    assert.equal(args.includes("-p"), false);
    assert.equal(args.some((argument) => argument.includes("docker.sock")), false);
    assert.equal(args.includes(APPROVED_POSTGRES_RUNNER_IMAGE), true);
    assert.equal(
      APPROVED_POSTGRES_RUNNER_IMAGE,
      `docker.io/library/node@sha256:${APPROVED_POSTGRES_RUNNER_IMAGE_DIGEST}`,
    );
    assert.equal(argumentAfter(args, "--user"), "1000:1000");
    const mounts = args.filter((argument) => argument.startsWith("type=bind,source="));
    assert.equal(mounts.length, 3);
    assert.ok(mounts.some((mount) => mount.endsWith(",target=/workspace,readonly")));
    assert.ok(mounts.some((mount) => mount.endsWith(",target=/workspace/node_modules,readonly")));
    assert.ok(mounts.some((mount) =>
      mount.endsWith(",target=/run/secrets/postgres-test.json,readonly")
    ));
    assert.ok(args.includes("--read-only"));
    assert.ok(args.includes("--cap-drop"));
    assert.ok(args.includes("ALL"));
    assert.ok(args.includes("--security-opt"));
    assert.ok(args.includes("no-new-privileges:true"));
    const imageIndex = args.indexOf(APPROVED_POSTGRES_RUNNER_IMAGE);
    assert.deepEqual(args.slice(imageIndex + 1), POSTGRES_RUNNER_HOLD_COMMAND);
    const workloadArgs = buildPostgresRunnerWorkloadExecArguments(runnerContainerId, "preflight");
    assert.deepEqual(workloadArgs, [
      "exec",
      "--user",
      "1000:1000",
      "--workdir",
      "/workspace",
      runnerContainerId,
      "node",
      "/workspace/node_modules/tsx/dist/cli.mjs",
      "/workspace/server/postgres-test-runner.ts",
      "preflight",
    ]);
    assert.equal(JSON.stringify(workloadArgs).includes(integration.target.connectionString), false);
    assert.throws(
      () => buildPostgresRunnerWorkloadExecArguments("short-id", "preflight"),
      /full verified container ID/,
    );
  } finally {
    workspace.workspace.cleanup();
  }
});

test("runner execution rejects missing expected credential expiry", async () => {
  const workspace = createWorkspace();
  const fake = makeFakeAdapter(workspace.workspace);
  try {
    await assert.rejects(
      runPostgresTestRunner(
        { ...integration.target, credentialExpiry: undefined },
        integrationProof,
        "integration",
        "preflight",
        workspace.workspace,
        true,
        fake.adapter,
      ),
      /requires an exact expected credential expiry/,
    );
  } finally {
    workspace.workspace.cleanup();
  }
});

test("host runner uses one internal network and removes its secret file after success", async () => {
  const workspace = createWorkspace();
  const fake = makeFakeAdapter(workspace.workspace);
  try {
    const result = await runPostgresTestRunner(
      integration.target,
      integrationProof,
      "integration",
      "preflight",
      workspace.workspace,
      true,
      fake.adapter,
    );
    assert.equal(result.exitCode, 0);
    assert.equal(fake.createAttempted, true);
    assert.equal(fake.runnerNetworkInspected, true);
    assert.equal(fake.runtimeNetworkInspected, true);
    assert.equal(fake.workloadExecuted, true);
    assert.equal(fake.secretExistedDuringCreate, true);
    assert.equal(fake.secretModeDuringCreate, 0o400);
    assert.ok(fake.secretContentsDuringCreate?.includes(integration.target.connectionString));
    assert.equal(existsSync(fake.secretFile!), false);
    assert.equal(fake.runnerRemoved, true);

    const args = fake.createArgs!;
    assert.equal(args.filter((argument) => argument === "--network").length, 1);
    assert.equal(argumentAfter(args, "--network"), integrationProof.networkId);
    assert.equal(args.includes("--publish"), false);
    assert.equal(args.some((argument) => argument.includes("docker.sock")), false);
    assert.equal(args.includes(APPROVED_POSTGRES_RUNNER_IMAGE), true);
    assert.ok(fake.createEnvironment);
    assert.equal(fake.createEnvironment.DATABASE_URL, undefined);
    assert.equal(
      fake.createEnvironment.CYBERCONNECT_POSTGRES_RUNNER_SECRET_FILE,
      "/run/secrets/postgres-test.json",
    );
    assert.equal(JSON.stringify(args).includes(integration.target.connectionString), false);
    assert.equal(
      JSON.stringify(fake.createEnvironment).includes(integration.target.connectionString),
      false,
    );
  } finally {
    workspace.workspace.cleanup();
  }
});

test("runner /tmp tmpfs requires the exact 1777 option set", async () => {
  const cases = [
    { value: "rw,noexec,nosuid,nodev,size=536870912,mode=1777", accepted: true },
    { value: "rw,noexec,nosuid,nodev,size=536870912,mode=0777", accepted: false },
    { value: "rw,noexec,nosuid,nodev,size=536870912,mode=0700", accepted: false },
    { value: "rw,noexec,nosuid,nodev,size=536870912", accepted: false },
    { value: "rw,noexec,nosuid,nodev,size=536870912,mode=1777,exec", accepted: false },
    { value: "rw,rw,noexec,nosuid,nodev,size=536870912,mode=1777", accepted: false },
  ];

  for (const { value, accepted } of cases) {
    const workspace = createWorkspace();
    const fake = makeFakeAdapter(workspace.workspace, { runnerTmpfsValue: value });
    try {
      const run = runPostgresTestRunner(
        integration.target,
        integrationProof,
        "integration",
        "preflight",
        workspace.workspace,
        true,
        fake.adapter,
      );
      if (accepted) {
        assert.equal((await run).exitCode, 0, `tmpfs options ${value} should be accepted`);
      } else {
        await assert.rejects(
          run,
          /created-state configuration verification failed/,
          `tmpfs options ${value} should be rejected`,
        );
      }
      assert.equal(fake.runnerRemoved, true);
      assert.equal(existsSync(fake.secretFile!), false);
    } finally {
      workspace.workspace.cleanup();
    }
  }
});

test("host runner rejects unexpected network attachment and still cleans resources", async () => {
  const workspace = createWorkspace();
  const fake = makeFakeAdapter(workspace.workspace, { extraRunnerNetwork: true });
  try {
    await assert.rejects(runPostgresTestRunner(
      integration.target,
      integrationProof,
      "integration",
      "preflight",
      workspace.workspace,
      true,
      fake.adapter,
    ), /created-state configuration has an unexpected network attachment/);
    assert.equal(fake.runnerRemoved, true);
    assert.equal(existsSync(fake.secretFile!), false);
  } finally {
    workspace.workspace.cleanup();
  }
});

test("workload authorization follows inert startup and complete runtime attestation", async () => {
  const workspace = createWorkspace();
  const events: string[] = [];
  const fake = makeFakeAdapter(workspace.workspace, { events });
  try {
    const result = await runPostgresTestRunner(
      integration.target,
      integrationProof,
      "integration",
      "preflight",
      workspace.workspace,
      true,
      fake.adapter,
    );
    assert.equal(result.exitCode, 0);
    assert.deepEqual(events.filter((event) =>
      ["network:created", "start", "network:runtime", "workload", "remove"].some((part) =>
        event.startsWith(part)
      )
    ), [
      `network:created:${integrationRunId}`,
      "start",
      `network:runtime:${integrationRunId}`,
      "workload",
      `network:runtime:${integrationRunId}`,
      "remove",
    ]);
    assert.deepEqual(fake.workloadArgs, buildPostgresRunnerWorkloadExecArguments(
      runnerContainerId,
      "preflight",
    ));
    assert.equal(JSON.stringify(fake.workloadArgs).includes(integration.target.connectionString), false);
  } finally {
    workspace.workspace.cleanup();
  }
});

test("runtime attestation failures prevent workload execution and clean the runner secret", async () => {
  const cases: Array<{
    options: FakeAdapterOptions;
    message: RegExp;
    started: boolean;
    workloadExecuted?: boolean;
  }> = [
    {
      options: { extraCreatedNetworkMember: true },
      message: /created-state network membership verification failed/,
      started: false,
    },
    {
      options: { unauthorizedStartupCommand: true },
      message: /created-state configuration verification failed/,
      started: false,
    },
    {
      options: { runtimeStartupCommandMismatch: true },
      message: /inert startup command changed before authorization/,
      started: true,
    },
    {
      options: { unexpectedGroupAdd: true },
      message: /created-state configuration verification failed/,
      started: false,
    },
    {
      options: { extraRuntimeNetworkMember: true },
      message: /runtime network membership verification failed/,
      started: true,
    },
    {
      options: { extraNetworkAfterWorkload: true },
      message: /runtime network membership verification failed/,
      started: true,
      workloadExecuted: true,
    },
    {
      options: { missingRunnerNetworkMember: true },
      message: /runtime network membership verification failed/,
      started: true,
    },
    {
      options: { missingRunnerContainerEndpoint: true },
      message: /runtime endpoint is missing/,
      started: true,
    },
    {
      options: { missingDatabaseEndpoint: true },
      message: /database runtime endpoint is missing/,
      started: true,
    },
    {
      options: { wrongRuntimeNetworkId: true },
      message: /runtime network identity mismatch/,
      started: true,
    },
    {
      options: { wrongRuntimeNetworkName: true },
      message: /runtime network identity mismatch/,
      started: true,
    },
    {
      options: { wrongRunnerNetworkId: true },
      message: /runtime network identity mismatch/,
      started: true,
    },
    {
      options: { wrongRunnerEndpoint: true },
      message: /runtime endpoint is missing or mismatched/,
      started: true,
    },
    {
      options: { wrongRunnerIdentity: true },
      message: /identity changed before runtime authorization/,
      started: true,
    },
    {
      options: { runnerExitsBeforeAuthorization: true },
      message: /exited before runtime authorization/,
      started: true,
    },
  ];

  for (const { options, message, started, workloadExecuted } of cases) {
    const workspace = createWorkspace();
    const fake = makeFakeAdapter(workspace.workspace, options);
    try {
      await assert.rejects(runPostgresTestRunner(
        integration.target,
        integrationProof,
        "integration",
        "integration-migrate",
        workspace.workspace,
        true,
        fake.adapter,
      ), message);
      assert.equal(fake.startAttempted, started);
      assert.equal(fake.workloadExecuted, workloadExecuted ?? false);
      assert.equal(fake.runnerRemoved, true);
      assert.equal(existsSync(fake.secretFile!), false);
    } finally {
      workspace.workspace.cleanup();
    }
  }
});

test("integration and rehearsal preflights finish before migration and failures block it", async () => {
  const workspace = createWorkspace();
  try {
    const successEvents: string[] = [];
    const successAdapter = makeFakeAdapter(workspace.workspace, { events: successEvents });
    const executePreflight = async (
      target: DisposablePostgresTarget,
      proof: DisposablePostgresContainerProof,
      kind: "integration" | "rehearsal",
    ): Promise<{ exitCode: number; stdout: string }> => {
      successEvents.push(`preflight:${kind}`);
      return {
        exitCode: 0,
        stdout: `VERIFIED_POSTGRES_DATABASE=${JSON.stringify(verifiedDatabase(target, proof))}`,
      };
    };
    const exitCode = await runOnlyAfterSafetyPreflight(
      async () => {
        await runTwoTargetDatabasePreflight(
          integration,
          rehearsal,
          workspace.workspace,
          {},
          successAdapter.adapter,
          executePreflight,
        );
      },
      async () => {
        successEvents.push("migration");
        return 0;
      },
    );
    assert.equal(exitCode, 0);
    assert.deepEqual(successEvents, [
      `container:${integrationRunId}`,
      `container:${rehearsalRunId}`,
      "preflight:integration",
      "preflight:rehearsal",
      "migration",
    ]);

    for (const failedTarget of ["integration", "rehearsal"] as const) {
      const events: string[] = [];
      const adapter = makeFakeAdapter(workspace.workspace, { events });
      let migrations = 0;
      await assert.rejects(runOnlyAfterSafetyPreflight(
        async () => {
          await runTwoTargetDatabasePreflight(
            integration,
            rehearsal,
            workspace.workspace,
            {},
            adapter.adapter,
            async (target, proof, kind) => {
              events.push(`preflight:${kind}`);
              if (kind === failedTarget) throw new Error(`${kind} preflight failed`);
              return {
                exitCode: 0,
                stdout: `VERIFIED_POSTGRES_DATABASE=${JSON.stringify(verifiedDatabase(target, proof))}`,
              };
            },
          );
        },
        async () => {
          migrations += 1;
          return 0;
        },
      ));
      assert.equal(migrations, 0);
      assert.ok(!events.includes("migration"));
    }
  } finally {
    workspace.workspace.cleanup();
  }
});

test("integration and rehearsal runners attest and execute on separate networks", async () => {
  const workspace = createWorkspace();
  const events: string[] = [];
  const fake = makeFakeAdapter(workspace.workspace, { events });
  try {
    for (const [target, proof, kind] of [
      [integration.target, integrationProof, "integration"],
      [rehearsal.target, rehearsalProof, "rehearsal"],
    ] as const) {
      const result = await runPostgresTestRunner(
        target,
        proof,
        kind,
        "preflight",
        workspace.workspace,
        true,
        fake.adapter,
      );
      assert.equal(result.exitCode, 0);
    }

    assert.deepEqual(events.filter((event) => event.startsWith("network:")), [
      `network:created:${integrationRunId}`,
      `network:runtime:${integrationRunId}`,
      `network:runtime:${integrationRunId}`,
      `network:cleanup:${integrationRunId}`,
      `network:created:${rehearsalRunId}`,
      `network:runtime:${rehearsalRunId}`,
      `network:runtime:${rehearsalRunId}`,
      `network:cleanup:${rehearsalRunId}`,
    ]);
  } finally {
    workspace.workspace.cleanup();
  }
});

test("runner operation failures remove the runner and clear the secret file", async () => {
  const workspace = createWorkspace();
  const timeoutError = Object.assign(new Error("timed out"), { code: "ETIMEDOUT" });
  const fake = makeFakeAdapter(workspace.workspace, {
    startResult: {
      status: null,
      stdout: "",
      stderr: "",
      error: timeoutError,
    },
  });
  try {
    await assert.rejects(runPostgresTestRunner(
      integration.target,
      integrationProof,
      "integration",
      "preflight",
      workspace.workspace,
      true,
      fake.adapter,
    ), /startup failed or exceeded its bounded startup time/);
    assert.equal(fake.runnerRemoved, true);
    assert.equal(existsSync(fake.secretFile!), false);
  } finally {
    workspace.workspace.cleanup();
  }

  const workloadWorkspace = createWorkspace();
  const workloadTimeout = makeFakeAdapter(workloadWorkspace.workspace, {
    workloadResult: {
      status: null,
      stdout: "",
      stderr: "",
      error: timeoutError,
    },
  });
  try {
    await assert.rejects(runPostgresTestRunner(
      integration.target,
      integrationProof,
      "integration",
      "preflight",
      workloadWorkspace.workspace,
      true,
      workloadTimeout.adapter,
    ), /workload execution failed or exceeded its/);
    assert.equal(workloadTimeout.workloadExecuted, true);
    assert.equal(workloadTimeout.runnerRemoved, true);
    assert.equal(existsSync(workloadTimeout.secretFile!), false);
  } finally {
    workloadWorkspace.workspace.cleanup();
  }
});

test("runner propagates a nonzero workload exit status after cleanup", async () => {
  const workspace = createWorkspace();
  const fake = makeFakeAdapter(workspace.workspace, {
    workloadResult: { status: 17, stdout: "", stderr: "" },
  });
  try {
    const result = await runPostgresTestRunner(
      integration.target,
      integrationProof,
      "integration",
      "integration-migrate",
      workspace.workspace,
      true,
      fake.adapter,
    );
    assert.equal(result.exitCode, 17);
    assert.equal(fake.workloadExecuted, true);
    assert.equal(fake.runnerRemoved, true);
    assert.equal(existsSync(fake.secretFile!), false);
  } finally {
    workspace.workspace.cleanup();
  }
});

test("partial runner creation failure discovers and removes only its owned container", async () => {
  const workspace = createWorkspace();
  const fake = makeFakeAdapter(workspace.workspace, {
    createError: true,
    partialCreate: true,
  });
  try {
    await assert.rejects(runPostgresTestRunner(
      integration.target,
      integrationProof,
      "integration",
      "preflight",
      workspace.workspace,
      true,
      fake.adapter,
    ), /could not be created without pulling an image/);
    assert.equal(fake.runnerRemoved, true);
    assert.equal(existsSync(fake.secretFile!), false);
  } finally {
    workspace.workspace.cleanup();
  }
});

test("Docker command failures fail closed and clean temporary secrets", async () => {
  const workspace = createWorkspace();
  const collision = makeFakeAdapter(workspace.workspace, { collisionError: true });
  try {
    await assert.rejects(runPostgresTestRunner(
      integration.target,
      integrationProof,
      "integration",
      "preflight",
      workspace.workspace,
      true,
      collision.adapter,
    ), /name is not unique/);
    assert.equal(collision.createAttempted, false);
    assert.equal(collision.secretFile, undefined);
  } finally {
    workspace.workspace.cleanup();
  }

  const createFailure = makeFakeAdapter(workspace.workspace, { createError: true });
  try {
    await assert.rejects(runPostgresTestRunner(
      integration.target,
      integrationProof,
      "integration",
      "preflight",
      workspace.workspace,
      true,
      createFailure.adapter,
    ), /could not be created without pulling an image/);
    assert.equal(createFailure.runnerRemoved, false);
    assert.equal(existsSync(createFailure.secretFile!), false);
  } finally {
    workspace.workspace.cleanup();
  }
});

