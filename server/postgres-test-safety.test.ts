import assert from "node:assert/strict";
import test from "node:test";
import {
  APPROVED_POSTGRES_IMAGE_DIGEST,
  APPROVED_POSTGRES_RUNNER_IMAGE,
  APPROVED_POSTGRES_RUNNER_IMAGE_DIGEST,
  assertDifferentVerifiedDatabases,
  assertLocalDockerEndpoint,
  assertCreatedDisposablePostgresContainer,
  assertRecoverableCreatedDisposablePostgresContainer,
  assertDisposablePostgresContainer,
  assertPostgresContainerDeviceIsolation,
  assertPostgresContainerEnvironment,
  assertPostgresContainerNamespaceIsolation,
  assertPostgresDatabaseAccessBoundary,
  assertDifferentDisposableDatabases,
  assertEmptyPostgresCatalog,
  assertPostgresDatabaseIdentity,
  collectApplicablePostgresRoleDatabaseSettings,
  preflightDisposablePostgresTargets,
  assertPostgresDnsResolution,
  assertPostgresRunnerHasNoDockerAccess,
  assertPostgresRunnerDeviceIsolation,
  assertPostgresRunnerNetworkAttachments,
  assertPostgresRunnerCreatedNetwork,
  assertPostgresRunnerCreatedNetworkAttachments,
  assertPostgresRunnerCreatedState,
  assertPostgresRunnerNamespaceIsolation,
  assertPostgresRunnerPrivilegeBoundary,
  assertPostgresRunnerNetwork,
  assertPostgresRunnerRuntimeEndpoint,
  assertPostgresRunnerRuntimeState,
  POSTGRES_RUNNER_HOLD_COMMAND,
  assertApprovedPostgresRunnerImage,
  assertDockerMetadataConfig,
  parseDockerJsonSingle,
  parseDisposablePostgresTarget,
  parseIntegrationTestEntryTarget,
  parseRunnerProof,
  parseLiveCredentialExpiry,
  parsePostgresClusterIdentity,
  parseDisposableRunId,
  parsePostgresDataDirectory,
  disposablePostgresVolumeName,
  disposablePostgresNetworkAlias,
  validateDisposablePostgresContainerRequirements,
  verifyDisposablePostgresDatabase,
  hasNoPublishedDockerPorts,
  redactPostgresSecrets,
  runOnlyAfterSafetyPreflight,
  withPostgresRunnerCleanup,
  type DockerContainerInspection,
  type DockerImageInspection,
  type DockerVolumeInspection,
  type DisposablePostgresContainerProof,
  type PostgresCatalogInventory,
  type PostgresDatabaseIdentity,
  type PostgresDatabaseAccess,
} from "./postgres-test-safety";

const dummyPassword = "only-for-unit-tests-not-a-valid-secret-0123456789";
const containerId = "a".repeat(64);
const otherContainerId = "d".repeat(64);
const runId = "0b4a1f2c-7d3e-4a56-8b90-123456789abc";
const rehearsalRunId = "1b4a1f2c-7d3e-4a56-8b90-123456789abc";
const networkAlias = disposablePostgresNetworkAlias(runId);
const rehearsalNetworkAlias = disposablePostgresNetworkAlias(rehearsalRunId);
const safeUrl = `postgresql://cyber_test_role:${dummyPassword}@${networkAlias}:5432/cyberconnect_test`;
const target = parseDisposablePostgresTarget(
  safeUrl,
  "CYBERCONNECT_PG_TEST_DATABASE_URL",
  networkAlias,
);
const volumeName = disposablePostgresVolumeName(runId);
const digest = APPROVED_POSTGRES_IMAGE_DIGEST;
const imageRef = `docker.io/library/postgres@sha256:${digest}`;
const pinnedPostgresDataDirectory = "/var/lib/postgresql/18/docker";
const pinnedPostgresVolumePath = "/var/lib/postgresql";
const approvedPostgresImageEnvironment = [
  "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  "LANG=C.UTF-8",
  "PG_MAJOR=18",
  "PG_VERSION=18.7",
  `PGDATA=${pinnedPostgresDataDirectory}`,
];
const recentContainerCreation = new Date(Date.now() - 10_000).toISOString();
const recentVolumeCreation = new Date(Date.now() - 15_000).toISOString();
const containerProof: DisposablePostgresContainerProof = {
  containerId,
  runId,
  volumeName,
  networkId: "network-id",
  networkName: "cyberconnect-test",
  networkAlias,
  clusterIdentity: "72623859790382856",
  dataDirectory: pinnedPostgresDataDirectory,
  imageDigest: digest,
  containerAddresses: ["172.30.0.2"],
  databasePort: 5432,
};

function emptyInventory(): PostgresCatalogInventory {
  return {
    publicSchemaPresent: true,
    unexpectedSchemas: [],
    relations: [],
    routines: [],
    types: [],
    extensions: [],
    operators: [],
    accessMethods: [],
    textSearchObjects: [],
    collationsAndConversions: [],
    statistics: [],
    languages: [],
    foreignObjects: [],
    eventTriggers: [],
    defaultPrivileges: [],
    publications: [],
    subscriptions: [],
    largeObjects: [],
    roleDatabaseSettings: [],
    migrationJournal: [],
  };
}

function safeDatabaseIdentity(): PostgresDatabaseIdentity {
  return {
    database_name: "cyberconnect_test",
    connected_role: "cyber_test_role",
    authenticated_role: "cyber_test_role",
    authenticated_role_oid: "16385",
    server_address: "172.30.0.2",
    server_port: 5432,
    server_version_num: 180007,
    database_oid: "16384",
    is_database_owner: true,
    can_login: true,
    is_superuser: false,
    can_create_database: false,
    can_create_role: false,
    can_replicate: false,
    bypasses_rls: false,
    credential_expiry: new Date(Date.now() + 60_000),
    inherited_role_count: 0,
    other_owned_database_count: 0,
  };
}

function safeDatabaseAccess(): PostgresDatabaseAccess[] {
  return [
    {
      database_oid: "1",
      database_name: "template1",
      is_template: true,
      allows_connections: true,
      can_connect: false,
    },
    {
      database_oid: "4",
      database_name: "template0",
      is_template: true,
      allows_connections: false,
      can_connect: false,
    },
    {
      database_oid: "5",
      database_name: "postgres",
      is_template: false,
      allows_connections: true,
      can_connect: false,
    },
    {
      database_oid: "16384",
      database_name: "cyberconnect_test",
      is_template: false,
      allows_connections: true,
      can_connect: true,
    },
  ];
}

function safeContainerInspection(): DockerContainerInspection {
  return {
    Id: containerId,
    Image: `sha256:${"c".repeat(64)}`,
    Created: recentContainerCreation,
    RestartCount: 0,
    State: { Running: true },
    Config: {
      Image: imageRef,
      Entrypoint: ["docker-entrypoint.sh"],
      Cmd: ["postgres"],
      Env: [`PGDATA=${pinnedPostgresDataDirectory}`],
      Labels: {
        "com.cyberconnect.disposable-postgres": "true",
        "com.cyberconnect.disposable-postgres.run-id": runId,
        "com.cyberconnect.disposable-postgres.volume-name": volumeName,
        "com.cyberconnect.disposable-postgres.managed-by": "cyberconnect-test-provisioner",
        "com.cyberconnect.disposable-postgres.network-alias": networkAlias,
      },
      Volumes: { [pinnedPostgresVolumePath]: {} },
      User: "",
      WorkingDir: "",
    },
    HostConfig: {
      Binds: null,
      Mounts: [{
        Type: "volume",
        Source: volumeName,
        Target: pinnedPostgresVolumePath,
        ReadOnly: false,
        VolumeOptions: { NoCopy: true },
      }],
      Devices: null,
      DeviceRequests: null,
      DeviceCgroupRules: null,
      CapAdd: null,
      Privileged: false,
      NetworkMode: "cyberconnect-test",
      RestartPolicy: { Name: "no" },
      PortBindings: null,
      PidMode: "",
      IpcMode: "private",
      UTSMode: "",
    },
    NetworkSettings: {
      Ports: { "5432/tcp": null },
      Networks: {
        "cyberconnect-test": {
          NetworkID: "network-id",
          EndpointID: "e".repeat(64),
          IPAddress: "172.30.0.2",
          Aliases: [networkAlias],
        },
      },
    },
    Mounts: [{
      Type: "volume",
      Name: volumeName,
      Destination: pinnedPostgresVolumePath,
      RW: true,
    }],
  };
}

function safeCreatedContainerInspection(): DockerContainerInspection {
  const container = safeContainerInspection();
  container.State = {
    Running: false,
    Status: "created",
    StartedAt: "0001-01-01T00:00:00Z",
    FinishedAt: "0001-01-01T00:00:00Z",
  };
  const network = container.NetworkSettings.Networks!["cyberconnect-test"]!;
  network.NetworkID = "";
  network.EndpointID = "";
  network.IPAddress = "";
  return container;
}

function safeCreatedNetworkInspection() {
  return { ...safeNetworkInspection(), Containers: {} };
}

function safeVolumeInspection(): DockerVolumeInspection[] {
  return [{
    Name: volumeName,
    Driver: "local",
    Scope: "local",
    CreatedAt: recentVolumeCreation,
    Labels: {
      "com.cyberconnect.disposable-postgres": "true",
      "com.cyberconnect.disposable-postgres.run-id": runId,
      "com.cyberconnect.disposable-postgres.purpose": "postgres-data",
      "com.cyberconnect.disposable-postgres.managed-by": "cyberconnect-test-provisioner",
    },
    Options: null,
  }];
}

function safeImageInspection(
  repoDigests: string[] | null = [imageRef],
  env: string[] | null = [`PGDATA=${pinnedPostgresDataDirectory}`],
  entrypoint: string[] | null = ["docker-entrypoint.sh"],
  cmd: string[] | null = ["postgres"],
): DockerImageInspection {
  return {
    RepoDigests: repoDigests,
    Config: {
      Entrypoint: entrypoint,
      Cmd: cmd,
      Env: env,
      Volumes: { [pinnedPostgresVolumePath]: {} },
      User: "",
      WorkingDir: "",
    },
  };
}

function safeNetworkInspection(networkId = "network-id") {
  return {
    Id: networkId,
    Name: "cyberconnect-test",
    Created: "2026-12-12T23:53:13.899190544Z",
    Driver: "bridge",
    Scope: "local",
    Internal: true,
    Containers: { [containerId]: {} },
  };
}

function assertSafeContainer(
  container = safeContainerInspection(),
  volumes = safeVolumeInspection(),
  attachedContainerIds = [containerId],
  expectedRunId = runId,
  image = safeImageInspection(),
) {
  return assertDisposablePostgresContainer(
    target,
    containerId,
    expectedRunId,
    container,
    image,
    safeNetworkInspection(),
    volumes,
    attachedContainerIds,
  );
}

function assertSafeCreatedContainer(
  container = safeCreatedContainerInspection(),
  network = safeCreatedNetworkInspection(),
  volumes = safeVolumeInspection(),
  attachedContainerIds = [containerId],
) {
  return assertCreatedDisposablePostgresContainer(
    target,
    containerId,
    runId,
    container,
    safeImageInspection(),
    network,
    volumes,
    attachedContainerIds,
  );
}

test("disposable PostgreSQL target accepts only its exact attested internal-network alias", () => {
  const target = parseDisposablePostgresTarget(
    safeUrl,
    "CYBERCONNECT_PG_TEST_DATABASE_URL",
    networkAlias,
  );
  assert.equal(target.hostname, networkAlias);
  assert.equal(target.databaseName, "cyberconnect_test");
  assert.equal(target.username, "cyber_test_role");
  assert.equal(target.connectionString, safeUrl);
});

test("integration entry-point validation accepts generated identity and rejects direct invocation", () => {
  const suffix = runId.replace(/-/g, "");
  const generatedDatabase = `cyberconnect_test_${suffix}`;
  const generatedRole = `cyberconnect_app_${suffix}`;
  const generatedUrl = `postgresql://${generatedRole}:${dummyPassword}@${networkAlias}:5432/${generatedDatabase}`;
  const expiry = new Date(Date.now() + 60_000).toISOString();
  const proof = {
    ...containerProof,
    runId,
    networkAlias,
    volumeName: disposablePostgresVolumeName(runId),
  };
  const environment: NodeJS.ProcessEnv = {
    CYBERCONNECT_PG_TEST_RUN_ID: runId,
    CYBERCONNECT_PG_TEST_NETWORK_ALIAS: networkAlias,
    CYBERCONNECT_PG_TEST_CONTAINER_ID: proof.containerId,
    CYBERCONNECT_PG_TEST_DATABASE_URL: generatedUrl,
    CYBERCONNECT_POSTGRES_RUNNER_PROOF_JSON: JSON.stringify(proof),
    CYBERCONNECT_POSTGRES_RUNNER_CREDENTIAL_EXPIRY: expiry,
    DATABASE_URL: generatedUrl,
    DATABASE_TARGET: "development",
    DATABASE_EXPECTED_HOST: networkAlias,
  };
  const parsed = parseIntegrationTestEntryTarget(environment);
  assert.equal(parsed.target.databaseName, generatedDatabase);
  assert.equal(parsed.target.username, generatedRole);
  assert.equal(parsed.target.credentialExpiry, expiry);
  assert.equal(parsed.proof.containerId, proof.containerId);

  assert.throws(() => parseIntegrationTestEntryTarget({ ...environment, CYBERCONNECT_POSTGRES_RUNNER_PROOF_JSON: undefined }), /proof is missing/);
  assert.throws(() => parseIntegrationTestEntryTarget({ ...environment, CYBERCONNECT_PG_TEST_CONTAINER_ID: otherContainerId }), /container identity does not match/);
  assert.throws(() => parseIntegrationTestEntryTarget({ ...environment, CYBERCONNECT_PG_TEST_RUN_ID: undefined }), /CYBERCONNECT_PG_TEST_RUN_ID/);
  assert.throws(() => parseIntegrationTestEntryTarget({ ...environment, CYBERCONNECT_PG_TEST_NETWORK_ALIAS: "another-alias" }), /attested internal-network alias/);
  assert.throws(() => parseIntegrationTestEntryTarget({ ...environment, CYBERCONNECT_POSTGRES_RUNNER_CREDENTIAL_EXPIRY: "not-a-date" }), /missing, malformed or expired/);
  assert.throws(() => parseIntegrationTestEntryTarget({ ...environment, CYBERCONNECT_POSTGRES_RUNNER_PROOF_JSON: "not-json" }), /proof is malformed/);
  assert.throws(() => parseIntegrationTestEntryTarget({
    ...environment,
    CYBERCONNECT_POSTGRES_RUNNER_PROOF_JSON: JSON.stringify({ ...proof, runId: rehearsalRunId }),
  }), /proof does not match/);
});

test("live credential expiry parser rejects missing, empty, malformed and expired values", () => {
  for (const value of ["", "not-a-date", new Date(Date.now() - 1_000).toISOString()]) {
    assert.throws(() => parseLiveCredentialExpiry(value), /missing, malformed or expired/);
  }
  const future = new Date(Date.now() + 60_000).toISOString();
  assert.equal(parseLiveCredentialExpiry(future), future);
});

test("disposable PostgreSQL target rejects malformed expected credential expiry", () => {
  assert.throws(() => parseDisposablePostgresTarget(
    safeUrl,
    "CYBERCONNECT_PG_TEST_DATABASE_URL",
    networkAlias,
    undefined,
    "not-a-date",
  ), /credential expiry is malformed/);
});

test("disposable PostgreSQL target rejects missing, malformed, remote, and non-test targets", () => {
  for (const value of [
    undefined,
    "not-a-url",
    `postgresql://cyber_test_role:${dummyPassword}@example.com/cyberconnect_test`,
    `postgresql://cyber_test_role:${dummyPassword}@${networkAlias}/cyberconnect`,
    `postgresql://postgres:${dummyPassword}@${networkAlias}/cyberconnect_test`,
    `postgresql://cyber_test_role:${dummyPassword}@${networkAlias}/cyberconnect_test?host=example.com`,
    `postgresql://cyber_test_role@${networkAlias}/cyberconnect_test`,
  ]) {
    assert.throws(
      () => parseDisposablePostgresTarget(
        value,
        "CYBERCONNECT_PG_TEST_DATABASE_URL",
        networkAlias,
      ),
    );
  }

  assert.throws(
    () => parseDisposablePostgresTarget(
      `postgresql://cyber_test_role:xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx@${networkAlias}:5432/cyberconnect_test`,
      "CYBERCONNECT_PG_TEST_DATABASE_URL",
      networkAlias,
    ),
  );
  assert.throws(
    () => parseDisposablePostgresTarget(safeUrl, "CYBERCONNECT_PG_TEST_DATABASE_URL", "another-alias"),
    /exact attested PostgreSQL network alias/,
  );
});

test("disposable PostgreSQL target rejects loopback and arbitrary remote hosts", () => {
  for (const hostname of ["127.0.0.1", "::1", "db.example.test"]) {
    assert.throws(() => parseDisposablePostgresTarget(
      `postgres://cc_test:${dummyPassword}@${hostname}:5432/cyberconnect_test`,
      "CYBERCONNECT_PG_TEST_DATABASE_URL",
      networkAlias,
    ));
  }
});

test("migration rehearsal refuses to reuse the application integration database", () => {
  const first = parseDisposablePostgresTarget(
    safeUrl,
    "CYBERCONNECT_PG_TEST_DATABASE_URL",
    networkAlias,
  );
  assert.throws(() => assertDifferentDisposableDatabases(first, first));
  assert.doesNotThrow(() => assertDifferentDisposableDatabases(
    first,
    parseDisposablePostgresTarget(
      `postgresql://cyber_test_role:${dummyPassword}@${rehearsalNetworkAlias}:5432/cyberconnect_migration_test`,
      "CYBERCONNECT_PG_MIGRATION_DATABASE_URL",
      rehearsalNetworkAlias,
    ),
  ));
});

test("per-run resource identifiers must be fresh UUIDv4 values", () => {
  assert.equal(parseDisposableRunId(runId, "run ID"), runId);
  for (const invalid of ["", "not-a-uuid", runId.replace("-4", "-1")]) {
    assert.throws(() => parseDisposableRunId(invalid, "run ID"));
  }
});

test("isolated target proof requires a pinned official image on an isolated internal network", () => {
  assert.doesNotThrow(() => assertLocalDockerEndpoint("unix:///var/run/docker.sock"));
  assert.throws(() => assertLocalDockerEndpoint("tcp://127.0.0.1:2376"), /local Unix-socket/);
  assert.doesNotThrow(() => assertDisposablePostgresContainer(
    target,
    containerId,
    runId,
    safeContainerInspection(),
    safeImageInspection(),
    safeNetworkInspection(),
    safeVolumeInspection(),
    [containerId],
  ));

  const nonInternalNetwork = { ...safeNetworkInspection(), Internal: false };
  assert.throws(
    () => assertDisposablePostgresContainer(
      target,
      containerId,
      runId,
      safeContainerInspection(),
      safeImageInspection(),
      nonInternalNetwork,
      safeVolumeInspection(),
      [containerId],
    ),
    /internal Docker network/,
  );

  const unpinnedContainer = safeContainerInspection();
  unpinnedContainer.Config.Image = "docker.io/library/postgres@sha256:" + "f".repeat(64);
  assert.throws(
    () => assertDisposablePostgresContainer(
      target,
      containerId,
      runId,
      unpinnedContainer,
      safeImageInspection(),
      safeNetworkInspection(),
      safeVolumeInspection(),
      [containerId],
    ),
    /disposable-instance requirements/,
  );

  const namedVolume = { ...safeVolumeInspection()[0]!, Name: "shared-production-data" };
  assert.throws(
    () => assertDisposablePostgresContainer(
      target,
      containerId,
      runId,
      safeContainerInspection(),
      safeImageInspection(),
      safeNetworkInspection(),
      [namedVolume],
      [containerId],
    ),
    /fresh, run-owned, and exclusively attached/,
  );
});

test("shared disposable-container requirement checks identify each failed predicate", () => {
  const passingContainer = safeContainerInspection();
  const passingImage = safeImageInspection();
  const passingChecks = validateDisposablePostgresContainerRequirements(
    target,
    containerId,
    runId,
    passingContainer,
    passingImage,
    "running",
    Date.now(),
  );
  assert.ok(passingChecks.length >= 25);
  assert.ok(passingChecks.every((check) => check.passed));
  assert.doesNotThrow(() => assertSafeContainer(passingContainer, safeVolumeInspection(), [containerId], runId, passingImage));

  const failures: Array<{
    code: string;
    mutate: (container: DockerContainerInspection, image: DockerImageInspection) => void;
    assertionError?: RegExp;
  }> = [
    { code: "container-id", mutate: (container) => { container.Id = otherContainerId; } },
    { code: "container-created-time", mutate: (container) => { container.Created = "invalid"; } },
    {
      code: "container-age-not-future",
      mutate: (container) => { container.Created = new Date(Date.now() + 10 * 60_000).toISOString(); },
    },
    {
      code: "container-age-within-limit",
      mutate: (container) => { container.Created = new Date(Date.now() - 60 * 24 * 60 * 60_000).toISOString(); },
    },
    { code: "container-state", mutate: (container) => { container.State.Running = false; } },
    { code: "container-health", mutate: (container) => { container.State.Health = { Status: "unhealthy" }; } },
    { code: "image-reference", mutate: (container) => { container.Config.Image = "postgres:latest"; } },
    { code: "image-repository-digest", mutate: (_container, image) => { image.RepoDigests = [`postgres@sha256:${"f".repeat(64)}`]; } },
    { code: "image-id", mutate: (container) => { container.Image = "not-an-image-id"; } },
    { code: "image-entrypoint", mutate: (_container, image) => { image.Config.Entrypoint = ["sh"]; } },
    { code: "container-entrypoint", mutate: (container) => { container.Config.Entrypoint = ["sh"]; } },
    { code: "image-command", mutate: (_container, image) => { image.Config.Cmd = ["sleep"]; } },
    { code: "container-command", mutate: (container) => { container.Config.Cmd = ["sleep"]; } },
    { code: "container-user", mutate: (container) => { container.Config.User = "postgres"; } },
    {
      code: "container-working-directory",
      mutate: (container) => { container.Config.WorkingDir = "/tmp"; },
    },
    {
      code: "container-environment",
      mutate: (container) => { container.Config.Env = [...(container.Config.Env ?? []), "POSTGRES_PASSWORD=do-not-show"]; },
      assertionError: /unapproved or credential-bearing environment variable/,
    },
    {
      code: "postgres-data-directory",
      mutate: (container) => { container.Config.Env = [`PGDATA=/tmp/postgres-data`]; },
      assertionError: /contains an invalid PostgreSQL data directory/,
    },
    { code: "label-disposable", mutate: (container) => { container.Config.Labels!["com.cyberconnect.disposable-postgres"] = "false"; } },
    { code: "label-run-id", mutate: (container) => { container.Config.Labels!["com.cyberconnect.disposable-postgres.run-id"] = rehearsalRunId; } },
    { code: "label-volume-name", mutate: (container) => { container.Config.Labels!["com.cyberconnect.disposable-postgres.volume-name"] = "unexpected-volume"; } },
    { code: "label-network-alias", mutate: (container) => { container.Config.Labels!["com.cyberconnect.disposable-postgres.network-alias"] = "unexpected-alias"; } },
    { code: "label-managed-by", mutate: (container) => { container.Config.Labels!["com.cyberconnect.disposable-postgres.managed-by"] = "unexpected-manager"; } },
    { code: "privileged", mutate: (container) => { container.HostConfig.Privileged = true; } },
    { code: "capabilities", mutate: (container) => { container.HostConfig.CapAdd = ["NET_ADMIN"]; } },
    {
      code: "devices",
      mutate: (container) => { container.HostConfig.Devices = [{}]; },
      assertionError: /must not request devices or device allocations/,
    },
    {
      code: "namespaces",
      mutate: (container) => { container.HostConfig.PidMode = "host"; },
      assertionError: /must use private\/default PID, IPC, and UTS namespaces/,
    },
    { code: "host-bind-mounts", mutate: (container) => { container.HostConfig.Binds = ["/:/host"]; } },
    { code: "host-network-mode", mutate: (container) => { container.HostConfig.NetworkMode = "host"; } },
    { code: "restart-policy", mutate: (container) => { container.HostConfig.RestartPolicy.Name = "always"; } },
  ];
  assert.deepEqual(passingChecks.map((check) => check.code), failures.map((failure) => failure.code));

  for (const failure of failures) {
    const container = safeContainerInspection();
    const image = safeImageInspection();
    failure.mutate(container, image);
    const checks = validateDisposablePostgresContainerRequirements(
      target,
      containerId,
      runId,
      container,
      image,
      "running",
      Date.now(),
    );
    const result = checks.find((check) => check.code === failure.code);
    assert.equal(result?.passed, false, failure.code);
    assert.equal(result?.message.includes("do-not-show"), false, failure.code);
    assert.throws(
      () => assertSafeContainer(container, safeVolumeInspection(), [containerId], runId, image),
      failure.assertionError ?? /disposable-instance requirements/,
      failure.code,
    );
  }
});

test("created PostgreSQL container accepts Docker's unstarted internal-network inspection", () => {
  const container = safeCreatedContainerInspection();
  const network = safeCreatedNetworkInspection();
  const attachment = container.NetworkSettings.Networks![network.Name]!;

  assert.equal(container.State.Status, "created");
  assert.equal(container.HostConfig.NetworkMode, network.Name);
  assert.equal(attachment.NetworkID, "");
  assert.equal(attachment.EndpointID, "");
  assert.equal(attachment.IPAddress, "");
  assert.deepEqual(attachment.Aliases, [networkAlias]);
  assert.deepEqual(network.Containers, {});

  const proof = assertSafeCreatedContainer(container, network);
  assert.deepEqual(proof.containerAddresses, []);
});

test("normal age policy uses inclusive two-hour boundary", () => {
  const nowMs = Date.now();
  const checksAtAge = (ageMs: number) => validateDisposablePostgresContainerRequirements(
    target,
    containerId,
    runId,
    { ...safeContainerInspection(), Created: new Date(nowMs - ageMs).toISOString() },
    safeImageInspection(),
    "running",
    nowMs,
  );
  assert.equal(checksAtAge(2 * 60 * 60_000 - 1).find((check) => check.code === "container-age-within-limit")?.passed, true);
  assert.equal(checksAtAge(2 * 60 * 60_000).find((check) => check.code === "container-age-within-limit")?.passed, true);
  assert.equal(checksAtAge(2 * 60 * 60_000 + 1).find((check) => check.code === "container-age-within-limit")?.passed, false);
  assert.equal(checksAtAge(-2 * 60_000).find((check) => check.code === "container-age-not-future")?.passed, false);
  const malformed = safeContainerInspection();
  malformed.Created = "invalid";
  assert.equal(validateDisposablePostgresContainerRequirements(
    target, containerId, runId, malformed, safeImageInspection(), "running", nowMs,
  ).find((check) => check.code === "container-created-time")?.passed, false);
});

test("recovery age policy admits only owned never-started containers up to 24 hours", () => {
  const nowMs = Date.now();
  const createAgedResources = (ageMs: number) => {
    const container = safeCreatedContainerInspection();
    container.Created = new Date(nowMs - ageMs).toISOString();
    const volumes = safeVolumeInspection();
    volumes[0]!.CreatedAt = new Date(Date.parse(container.Created) - 10_000).toISOString();
    return { container, volumes };
  };
  const assertRecovery = (
    container: DockerContainerInspection,
    image = safeImageInspection(),
    network = safeCreatedNetworkInspection(),
    volumes = safeVolumeInspection(),
    attached = [containerId],
  ) => assertRecoverableCreatedDisposablePostgresContainer(
    target,
    containerId,
    runId,
    container,
    image,
    network,
    volumes,
    attached,
  );

  const ninetyNineMinutes = createAgedResources(99 * 60_000);
  assert.doesNotThrow(() => assertRecovery(
    ninetyNineMinutes.container,
    safeImageInspection(),
    safeCreatedNetworkInspection(),
    ninetyNineMinutes.volumes,
  ));
  assert.doesNotThrow(() => assertCreatedDisposablePostgresContainer(
    target,
    containerId,
    runId,
    ninetyNineMinutes.container,
    safeImageInspection(),
    safeCreatedNetworkInspection(),
    ninetyNineMinutes.volumes,
    [containerId],
  ));

  const exactlyTwentyFourHours = safeCreatedContainerInspection();
  exactlyTwentyFourHours.Created = new Date(nowMs - 24 * 60 * 60_000).toISOString();
  const exactRecoveryChecks = validateDisposablePostgresContainerRequirements(
    target,
    containerId,
    runId,
    exactlyTwentyFourHours,
    safeImageInspection(),
    "stopped",
    nowMs,
    "recovery",
  );
  assert.equal(exactRecoveryChecks.find((check) => check.code === "container-age-within-limit")?.passed, true);
  assert.equal(exactRecoveryChecks.find((check) => check.code === "recovery-never-started")?.passed, true);

  const overTwentyFourHours = createAgedResources(24 * 60 * 60_000 + 1);
  assert.throws(() => assertRecovery(
    overTwentyFourHours.container,
    safeImageInspection(),
    safeCreatedNetworkInspection(),
    overTwentyFourHours.volumes,
  ), /disposable-instance requirements/);

  const lifecycleFailures: Array<(container: DockerContainerInspection) => void> = [
    (container) => { container.State.StartedAt = new Date(nowMs - 10_000).toISOString(); },
    (container) => { container.State.FinishedAt = new Date(nowMs - 10_000).toISOString(); },
    (container) => { container.RestartCount = 1; },
    (container) => {
      container.State.Running = true;
      container.State.Status = "running";
    },
    (container) => {
      container.State.Status = "exited";
      container.State.FinishedAt = new Date(nowMs - 10_000).toISOString();
    },
    (container) => { container.State.Status = "dead"; },
    (container) => {
      container.State.Status = "restarting";
      container.State.Running = true;
      container.State.StartedAt = new Date(nowMs - 10_000).toISOString();
    },
    (container) => {
      container.State.Status = "paused";
      container.State.Running = true;
      container.State.StartedAt = new Date(nowMs - 10_000).toISOString();
    },
  ];
  const restartDoesNotResetAge = createAgedResources(99 * 60_000);
  restartDoesNotResetAge.container.RestartCount = 1;
  restartDoesNotResetAge.container.State.StartedAt = new Date(nowMs - 10_000).toISOString();
  assert.throws(() => assertRecovery(
    restartDoesNotResetAge.container,
    safeImageInspection(),
    safeCreatedNetworkInspection(),
    restartDoesNotResetAge.volumes,
  ), /disposable-instance requirements/);

  for (const mutate of lifecycleFailures) {
    const aged = createAgedResources(99 * 60_000);
    mutate(aged.container);
    assert.throws(() => assertRecovery(
      aged.container,
      safeImageInspection(),
      safeCreatedNetworkInspection(),
      aged.volumes,
    ), /disposable-instance requirements/);
  }

  const ownershipFailures: Array<{
    container?: DockerContainerInspection;
    image?: DockerImageInspection;
    network?: ReturnType<typeof safeCreatedNetworkInspection>;
    volumes?: ReturnType<typeof safeVolumeInspection>;
    attached?: string[];
  }> = [];
  const badLabels = createAgedResources(99 * 60_000);
  badLabels.container.Config.Labels!["com.cyberconnect.disposable-postgres.run-id"] = rehearsalRunId;
  ownershipFailures.push({ container: badLabels.container, volumes: badLabels.volumes });
  ownershipFailures.push({ image: safeImageInspection([`postgres@sha256:${"f".repeat(64)}`]) });
  ownershipFailures.push({ network: { ...safeCreatedNetworkInspection(), Internal: false } });
  const badVolume = createAgedResources(99 * 60_000);
  badVolume.volumes[0]!.Labels!["com.cyberconnect.disposable-postgres.run-id"] = rehearsalRunId;
  ownershipFailures.push({ container: badVolume.container, volumes: badVolume.volumes });
  ownershipFailures.push({ attached: [otherContainerId] });

  for (const failure of ownershipFailures) {
    const aged = createAgedResources(99 * 60_000);
    assert.throws(() => assertRecovery(
      failure.container ?? aged.container,
      failure.image ?? safeImageInspection(),
      failure.network ?? safeCreatedNetworkInspection(),
      failure.volumes ?? aged.volumes,
      failure.attached ?? [containerId],
    ), /disposable-instance requirements|internal Docker network|fresh, run-owned/);
  }
});

test("recovery volume attachments allow only explicitly authorized container IDs", () => {
  const bootstrapContainerId = "b".repeat(64);
  const otherBootstrapContainerId = "c".repeat(64);
  const container = safeCreatedContainerInspection();
  const image = safeImageInspection();
  const network = safeCreatedNetworkInspection();
  const volumes = safeVolumeInspection();

  assert.doesNotThrow(() => assertRecoverableCreatedDisposablePostgresContainer(
    target,
    containerId,
    runId,
    container,
    image,
    network,
    volumes,
    [containerId, bootstrapContainerId],
    [bootstrapContainerId],
  ));
  for (const attached of [
    [containerId],
    [containerId, bootstrapContainerId, otherContainerId],
    [containerId, bootstrapContainerId, bootstrapContainerId],
    [containerId, otherBootstrapContainerId],
  ]) {
    assert.throws(
      () => assertRecoverableCreatedDisposablePostgresContainer(
        target,
        containerId,
        runId,
        container,
        image,
        network,
        volumes,
        attached,
        [bootstrapContainerId],
      ),
      /fresh, run-owned, and exclusively attached/,
    );
  }
  assert.throws(
    () => assertCreatedDisposablePostgresContainer(
      target,
      containerId,
      runId,
      container,
      image,
      network,
      volumes,
      [containerId, bootstrapContainerId],
    ),
    /fresh, run-owned, and exclusively attached/,
  );
});

test("created PostgreSQL container rejects an incorrect network name or alias", () => {
  const wrongNetworkName = safeCreatedContainerInspection();
  wrongNetworkName.NetworkSettings.Networks = {
    "unexpected-network": wrongNetworkName.NetworkSettings.Networks!["cyberconnect-test"]!,
  };
  assert.throws(() => assertSafeCreatedContainer(wrongNetworkName), /internal Docker network/);

  const wrongAlias = safeCreatedContainerInspection();
  wrongAlias.NetworkSettings.Networks!["cyberconnect-test"]!.Aliases = ["unexpected-alias"];
  assert.throws(() => assertSafeCreatedContainer(wrongAlias), /internal Docker network/);

  const wrongMode = safeCreatedContainerInspection();
  wrongMode.HostConfig.NetworkMode = "another-network";
  assert.throws(() => assertSafeCreatedContainer(wrongMode), /internal Docker network/);

  const additionalNetwork = safeCreatedContainerInspection();
  additionalNetwork.NetworkSettings.Networks = {
    ...additionalNetwork.NetworkSettings.Networks,
    "unexpected-network": {
      NetworkID: "",
      EndpointID: "",
      IPAddress: "",
      Aliases: [networkAlias],
    },
  };
  assert.throws(() => assertSafeCreatedContainer(additionalNetwork), /internal Docker network/);

  const ipv6Network = safeCreatedContainerInspection();
  ipv6Network.NetworkSettings.Networks!["cyberconnect-test"]!.IPv6Gateway = "fd00::1";
  assert.throws(() => assertSafeCreatedContainer(ipv6Network), /internal Docker network/);
});

test("created PostgreSQL container rejects populated endpoint identity and address fields", () => {
  const populatedAttachments = [
    { NetworkID: "network-id" },
    { EndpointID: "e".repeat(64) },
    { IPAddress: "172.30.0.2" },
    { Gateway: "172.30.0.1" },
    { MacAddress: "02:42:ac:1e:00:02" },
  ];
  for (const populated of populatedAttachments) {
    const container = safeCreatedContainerInspection();
    Object.assign(container.NetworkSettings.Networks!["cyberconnect-test"]!, populated);
    assert.throws(() => assertSafeCreatedContainer(container), /internal Docker network/);
  }
});

test("created PostgreSQL container rejects any active internal-network membership", () => {
  const attachedNetwork = safeCreatedNetworkInspection();
  attachedNetwork.Containers = { [containerId]: {} };
  assert.throws(
    () => assertSafeCreatedContainer(safeCreatedContainerInspection(), attachedNetwork),
    /internal Docker network/,
  );

  const unexpectedMemberNetwork = safeCreatedNetworkInspection();
  unexpectedMemberNetwork.Containers = { [otherContainerId]: {} };
  assert.throws(
    () => assertSafeCreatedContainer(safeCreatedContainerInspection(), unexpectedMemberNetwork),
    /internal Docker network/,
  );
});

test("running PostgreSQL container requires its exact active network endpoint", () => {
  assert.doesNotThrow(() => assertSafeContainer());

  for (const invalidAttachment of [
    { NetworkID: "" },
    { EndpointID: "" },
    { IPAddress: "" },
    { EndpointID: "not-an-endpoint-id" },
    { IPAddress: "not-an-ip-address" },
    { IPv6Gateway: "fd00::1" },
  ]) {
    const container = safeContainerInspection();
    Object.assign(container.NetworkSettings.Networks!["cyberconnect-test"]!, invalidAttachment);
    assert.throws(() => assertSafeContainer(container), /internal Docker network/);
  }
});

test("created PostgreSQL network and volume isolation checks remain enforced", () => {
  const nonInternalNetwork = { ...safeCreatedNetworkInspection(), Internal: false };
  assert.throws(
    () => assertSafeCreatedContainer(safeCreatedContainerInspection(), nonInternalNetwork),
    /internal Docker network/,
  );
  const nonLocalNetwork = { ...safeCreatedNetworkInspection(), Scope: "swarm" };
  assert.throws(
    () => assertSafeCreatedContainer(safeCreatedContainerInspection(), nonLocalNetwork),
    /internal Docker network/,
  );
  assert.throws(
    () => assertSafeCreatedContainer(safeCreatedContainerInspection(), safeCreatedNetworkInspection(), []),
    /fresh, run-owned, and exclusively attached/,
  );
});

test("final PostgreSQL target accepts only approved pinned-image environment defaults", () => {
  const image = safeImageInspection(
    [imageRef],
    approvedPostgresImageEnvironment,
  );
  const container = safeContainerInspection();
  container.Config.Env = [...approvedPostgresImageEnvironment];

  assert.doesNotThrow(() => assertPostgresContainerEnvironment(
    image.Config.Env,
    container.Config.Env,
  ));
  assert.doesNotThrow(() =>
    assertSafeContainer(container, safeVolumeInspection(), [containerId], runId, image)
  );
});

test("final PostgreSQL target rejects secret and unexpected environment variables without leaking values", () => {
  const rejectedEnvironmentEntries = [
    "POSTGRES_PASSWORD=bootstrap-password-must-not-leak",
    "POSTGRES_PASSWORD_FILE=/run/secrets/bootstrap-password",
    "CYBERCONNECT_API_TOKEN=temporary-token-must-not-leak",
    "HTTP_PROXY=http://unexpected-proxy.invalid",
  ];

  for (const rejectedEntry of rejectedEnvironmentEntries) {
    const image = safeImageInspection(
      [imageRef],
      approvedPostgresImageEnvironment,
    );
    const container = safeContainerInspection();
    container.Config.Env = [...approvedPostgresImageEnvironment, rejectedEntry];

    assert.throws(
      () => assertSafeContainer(container, safeVolumeInspection(), [containerId], runId, image),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(
          error.message,
          /contains an unapproved or credential-bearing environment variable/,
        );
        assert.equal(error.message.includes(rejectedEntry.slice(rejectedEntry.indexOf("=") + 1)), false);
        return true;
      },
    );
  }
});

test("final PostgreSQL target rejects altered approved image environment defaults", () => {
  const container = safeContainerInspection();
  container.Config.Env = [...approvedPostgresImageEnvironment];
  container.Config.Env[1] = "LANG=unexpected";

  assert.throws(
    () => assertSafeContainer(
      container,
      safeVolumeInspection(),
      [containerId],
      runId,
      safeImageInspection([imageRef], approvedPostgresImageEnvironment),
    ),
    /environment does not match the approved PostgreSQL image/,
  );
});

test("final PostgreSQL target accepts empty device configuration", () => {
  const container = safeContainerInspection();
  container.HostConfig.DeviceRequests = [];
  container.HostConfig.DeviceCgroupRules = [];

  assert.doesNotThrow(() => assertPostgresContainerDeviceIsolation(container.HostConfig));
  assert.doesNotThrow(() => assertSafeContainer(container));
});

test("final PostgreSQL target rejects nonempty device requests", () => {
  const container = safeContainerInspection();
  container.HostConfig.DeviceRequests = [{
    Driver: "nvidia",
    Count: -1,
    DeviceIDs: ["all"],
    Capabilities: [["gpu"]],
    Options: {},
  }];

  assert.throws(
    () => assertSafeContainer(container),
    /must not request devices or device allocations/,
  );
});

test("final PostgreSQL target rejects nonempty device mappings", () => {
  const container = safeContainerInspection();
  container.HostConfig.Devices = [{
    PathOnHost: "/dev/example",
    PathInContainer: "/dev/example",
    CgroupPermissions: "rwm",
  }];

  assert.throws(
    () => assertSafeContainer(container),
    /PostgreSQL container must not request devices or device allocations/,
  );
});

test("final PostgreSQL target rejects nonempty device-cgroup rules", () => {
  const container = safeContainerInspection();
  container.HostConfig.DeviceCgroupRules = ["c 195:* rwm"];

  assert.throws(
    () => assertSafeContainer(container),
    /must not request devices or device allocations/,
  );
});

test("final PostgreSQL target accepts private/default namespace modes", () => {
  const hostConfig = safeContainerInspection().HostConfig;
  assert.equal(hostConfig.PidMode, "");
  assert.equal(hostConfig.IpcMode, "private");
  assert.equal(hostConfig.UTSMode, "");
  assert.doesNotThrow(() => assertPostgresContainerNamespaceIsolation(hostConfig));
  assert.doesNotThrow(() => assertSafeContainer());
});

for (const [description, namespaceChange] of [
  ["host PID mode", { PidMode: "host" }],
  ["shared PID mode", { PidMode: `container:${otherContainerId}` }],
  ["host IPC mode", { IpcMode: "host" }],
  ["shared IPC mode", { IpcMode: `container:${otherContainerId}` }],
  ["host UTS mode", { UTSMode: "host" }],
  ["shared UTS mode", { UTSMode: `container:${otherContainerId}` }],
] as const) {
  test(`final PostgreSQL target rejects ${description}`, () => {
    const container = safeContainerInspection();
    Object.assign(container.HostConfig, namespaceChange);

    assert.throws(
      () => assertSafeContainer(container),
      /must use private\/default PID, IPC, and UTS namespaces/,
    );
  });
}

test("PostgreSQL containers accept no host port mappings and reject every configured binding", () => {
  const secure = safeContainerInspection();
  assert.equal(hasNoPublishedDockerPorts(secure), true);
  assert.doesNotThrow(() => assertSafeContainer(secure));

  const explicitNullBinding = safeContainerInspection();
  explicitNullBinding.HostConfig.PortBindings = { "5432/tcp": null };
  assert.equal(hasNoPublishedDockerPorts(explicitNullBinding), false);
  assert.throws(() => assertSafeContainer(explicitNullBinding), /must not publish host ports/);

  const hostBinding = safeContainerInspection();
  hostBinding.HostConfig.PortBindings = {
    "5432/tcp": [{ HostIp: "127.0.0.1", HostPort: "5432" }],
  };
  assert.equal(hasNoPublishedDockerPorts(hostBinding), false);
  assert.throws(() => assertSafeContainer(hostBinding), /must not publish host ports/);

  const unexpectedRuntimePort = safeContainerInspection();
  unexpectedRuntimePort.NetworkSettings.Ports = {
    "5432/tcp": null,
    "80/tcp": [{ HostIp: "0.0.0.0", HostPort: "8080" }],
  };
  assert.equal(hasNoPublishedDockerPorts(unexpectedRuntimePort), false);
  assert.throws(() => assertSafeContainer(unexpectedRuntimePort), /must not publish host ports/);
});

test("runner network attestation permits exactly one expected internal network", () => {
  const safeNetwork = {
    Id: "network-id",
    Name: "cyberconnect-test",
    Created: "2026-12-12T23:53:13.899190544Z",
    Driver: "bridge",
    Internal: true,
    Containers: {
      [containerId]: {},
      [otherContainerId]: {},
    },
  };
  assert.doesNotThrow(() =>
    assertPostgresRunnerNetwork(
      safeNetwork,
      "network-id",
      "cyberconnect-test",
      containerId,
      otherContainerId,
    ),
  );
  assert.throws(
    () => assertPostgresRunnerNetwork({
      ...safeNetwork,
      Internal: false,
    }, "network-id", "cyberconnect-test", containerId, otherContainerId),
    /network identity mismatch/,
  );
  assert.throws(
    () => assertPostgresRunnerNetwork({
      ...safeNetwork,
      Containers: { ...safeNetwork.Containers, ["e".repeat(64)]: {} },
    }, "network-id", "cyberconnect-test", containerId, otherContainerId),
    /membership verification failed/,
  );
  assert.doesNotThrow(() => assertPostgresRunnerNetworkAttachments(
    { database: { NetworkID: "network-id", IPAddress: "172.30.0.3" } },
    "network-id",
  ));
  const invalidAttachments: NonNullable<DockerContainerInspection["NetworkSettings"]["Networks"]>[] = [
    {
      database: { NetworkID: "network-id", IPAddress: "172.30.0.3" },
      unexpected: { NetworkID: "external-network", IPAddress: "192.168.10.2" },
    },
    { external: { NetworkID: "external-network", IPAddress: "192.168.10.2" } },
    { database: { NetworkID: "network-id", IPAddress: "172.30.0.3", IPv6Address: "fd00::2/64" } },
  ];
  for (const attachedNetworks of invalidAttachments) {
    assert.throws(
      () => assertPostgresRunnerNetworkAttachments(attachedNetworks, "network-id"),
      /additional or missing PostgreSQL runner runtime endpoint|runtime network identity mismatch|Unexpected IPv6 PostgreSQL runner runtime endpoint/,
    );
  }
});

test("runner proof parser requires the approved pinned image digest", () => {
  const proof = {
    ...containerProof,
    imageDigest: "f".repeat(64),
  };
  assert.throws(() => parseRunnerProof(proof), /does not match the target run/);
});

test("runner accepts generated credentials only for the exact attested database, role and alias", async () => {
  const { parseDisposablePostgresTarget: parse, disposablePostgresNetworkAlias: alias } =
    await import("./postgres-test-safety");
  const id = "12345678-1234-4123-8123-123456789abc";
  const other = "22345678-1234-4123-8123-123456789abc";
  const suffix = id.replace(/-/g, "");
  const db = "cyberconnect_test_" + suffix;
  const role = "cyberconnect_app_" + suffix;
  const host = alias(id);
  const url = (name: string, user: string, hostname = host, password = "DummyOnly0123456789abcdefGHIJKLMN") =>
    `postgresql://${user}:${password}@${hostname}:5432/${name}`;
  assert.equal(parse(url(db, role), "TEST", host, id).databaseName, db);
  assert.throws(() => parse(url(db, role), "TEST", host));
  assert.throws(() => parse(url(db, role), "TEST", host, other));
  assert.throws(() => parse(url(db, role, alias(other)), "TEST", alias(other), id));
  assert.throws(() => parse(url(db + "x", role), "TEST", host, id));
  assert.throws(() => parse(url(db, role + "x"), "TEST", host, id));
  assert.throws(() => parse(url(db, "app_test"), "TEST", host, id));
  assert.throws(() => parse(url("app_test", role), "TEST", host, id));
  assert.throws(() => parse(url(db, role, host, "short"), "TEST", host, id));
  assert.doesNotThrow(() => parse(url("app_test", "app_test"), "TEST", host, id));
});

test("created runner attestation requires database-only active membership and no unrelated configuration", () => {
  const databaseOnlyNetwork = {
    Id: "network-id",
    Name: "cyberconnect-test",
    Created: "2026-12-12T23:53:13.899190544Z",
    Driver: "bridge",
    Internal: true,
    Containers: { [containerId]: {} },
  };
  assert.doesNotThrow(() => assertPostgresRunnerCreatedNetwork(
    databaseOnlyNetwork,
    "network-id",
    "cyberconnect-test",
    containerId,
  ));
  assert.doesNotThrow(() => assertPostgresRunnerCreatedNetworkAttachments(
    null,
    "network-id",
    "cyberconnect-test",
  ));
  assert.doesNotThrow(() => assertPostgresRunnerCreatedNetworkAttachments(
    { "cyberconnect-test": { NetworkID: "", IPAddress: "" } },
    "network-id",
    "cyberconnect-test",
  ));
  assert.throws(() => assertPostgresRunnerCreatedNetwork(
    { ...databaseOnlyNetwork, Id: "wrong-network" },
    "network-id",
    "cyberconnect-test",
    containerId,
  ), /created-state network identity mismatch/);
  assert.throws(() => assertPostgresRunnerCreatedNetwork(
    {
      ...databaseOnlyNetwork,
      Containers: { ...databaseOnlyNetwork.Containers, [otherContainerId]: {} },
    },
    "network-id",
    "cyberconnect-test",
    containerId,
  ), /created-state network membership verification failed/);
  assert.throws(() => assertPostgresRunnerCreatedNetworkAttachments(
    {
      "cyberconnect-test": {
        NetworkID: "network-id",
        EndpointID: "f".repeat(64),
        IPAddress: "",
      },
      unexpected: { NetworkID: "external-network", IPAddress: "192.168.10.2" },
    },
    "network-id",
    "cyberconnect-test",
  ), /unexpected network attachment/);

  const createdRunner = safeContainerInspection();
  createdRunner.Id = otherContainerId;
  createdRunner.State = { Running: false, Status: "created" };
  assert.doesNotThrow(() => assertPostgresRunnerCreatedState(createdRunner, otherContainerId));
  assert.throws(
    () => assertPostgresRunnerCreatedState(createdRunner, containerId),
    /created-state identity or status/,
  );
});

test("runtime attestation cross-checks the runner endpoint against the inspected network", () => {
  const runnerEndpointId = "f".repeat(64);
  const network = {
    Id: "network-id",
    Name: "cyberconnect-test",
    Created: "2026-12-12T23:53:13.899190544Z",
    Driver: "bridge",
    Internal: true,
    Containers: {
      [containerId]: {
        EndpointID: "e".repeat(64),
        IPv4Address: "172.30.0.2/16",
      },
      [otherContainerId]: {
        EndpointID: runnerEndpointId,
        IPv4Address: "172.30.0.3/16",
      },
    },
  };
  const runner = safeContainerInspection();
  runner.Id = otherContainerId;
  runner.State = { Running: true, Status: "running" };
  runner.Path = "docker-entrypoint.sh";
  runner.Args = [...POSTGRES_RUNNER_HOLD_COMMAND];
  runner.NetworkSettings.Networks = {
    "cyberconnect-test": {
      NetworkID: "network-id",
      EndpointID: runnerEndpointId,
      IPAddress: "172.30.0.3",
    },
  };

  assert.doesNotThrow(() => assertPostgresRunnerRuntimeState(runner, otherContainerId));
  assert.doesNotThrow(() => assertPostgresRunnerRuntimeEndpoint(
    runner,
    network,
    "network-id",
    "cyberconnect-test",
    containerId,
    otherContainerId,
    ["172.30.0.2"],
  ));
  assert.throws(
    () => assertPostgresRunnerRuntimeState(
      { ...runner, State: { Running: false, Status: "exited" } },
      otherContainerId,
    ),
    /exited before runtime authorization/,
  );
  assert.throws(
    () => assertPostgresRunnerRuntimeEndpoint(
      { ...runner, NetworkSettings: { ...runner.NetworkSettings, Networks: null } },
      network,
      "network-id",
      "cyberconnect-test",
      containerId,
      otherContainerId,
      ["172.30.0.2"],
    ),
    /runtime endpoint is missing/,
  );
  assert.throws(
    () => assertPostgresRunnerRuntimeEndpoint(
      {
        ...runner,
        NetworkSettings: {
          ...runner.NetworkSettings,
          Networks: {
            ...runner.NetworkSettings.Networks,
            unexpected: { NetworkID: "external-network", IPAddress: "192.168.10.2" },
          },
        },
      },
      network,
      "network-id",
      "cyberconnect-test",
      containerId,
      otherContainerId,
      ["172.30.0.2"],
    ),
    /additional PostgreSQL runner runtime endpoint/,
  );
  assert.throws(
    () => assertPostgresRunnerRuntimeEndpoint(
      runner,
      { ...network, Containers: { [otherContainerId]: network.Containers[otherContainerId]! } },
      "network-id",
      "cyberconnect-test",
      containerId,
      otherContainerId,
      ["172.30.0.2"],
    ),
    /database runtime endpoint is missing/,
  );
});

test("runner is denied Docker access and privileged capabilities", () => {
  assert.doesNotThrow(() => assertPostgresRunnerHasNoDockerAccess({}, [], false));
  assert.throws(
    () => assertPostgresRunnerHasNoDockerAccess({ DOCKER_HOST: "tcp://docker:2375" }, [], false),
    /must not have Docker socket/,
  );
  assert.throws(
    () => assertPostgresRunnerHasNoDockerAccess({}, ["/var/run/docker.sock"], false),
    /must not have Docker socket/,
  );
  assert.throws(
    () => assertPostgresRunnerHasNoDockerAccess({}, [], true),
    /must not have Docker socket/,
  );
  const safeHostConfig = {
    ...safeContainerInspection().HostConfig,
    CapDrop: ["ALL"],
    CapAdd: null,
  };
  assert.doesNotThrow(() => assertPostgresRunnerPrivilegeBoundary(safeHostConfig));
  assert.throws(
    () => assertPostgresRunnerPrivilegeBoundary({ ...safeHostConfig, Privileged: true }),
    /unprivileged/,
  );
  assert.throws(
    () => assertPostgresRunnerPrivilegeBoundary({ ...safeHostConfig, CapAdd: ["SYS_ADMIN"] }),
    /unprivileged/,
  );
  assert.throws(
    () => assertPostgresRunnerPrivilegeBoundary({ ...safeHostConfig, CapDrop: [] }),
    /unprivileged/,
  );
});

test("runner rejects device requests and device allocations", () => {
  const safeHostConfig = safeContainerInspection().HostConfig;
  for (const deviceRequests of [null, []]) {
    assert.doesNotThrow(() =>
      assertPostgresRunnerDeviceIsolation({ ...safeHostConfig, DeviceRequests: deviceRequests })
    );
  }
  assert.throws(
    () => assertPostgresRunnerDeviceIsolation({
      ...safeHostConfig,
      DeviceRequests: [{
        Driver: "nvidia",
        Count: -1,
        DeviceIDs: ["all"],
        Capabilities: [["gpu"]],
        Options: {},
      }],
    }),
    /must not request devices or device allocations/,
  );
  assert.throws(
    () => assertPostgresRunnerDeviceIsolation({
      ...safeHostConfig,
      Devices: [{ PathOnHost: "/dev/example", PathInContainer: "/dev/example" }],
    }),
    /must not request devices or device allocations/,
  );
  assert.throws(
    () => assertPostgresRunnerDeviceIsolation({
      ...safeHostConfig,
      DeviceCgroupRules: ["c 195:* rwm"],
    }),
    /must not request devices or device allocations/,
  );
});

test("runner requires private/default PID, IPC, and UTS namespaces", () => {
  const safeModes = {
    ...safeContainerInspection().HostConfig,
    PidMode: "",
    IpcMode: "private",
    UTSMode: "",
  };
  assert.doesNotThrow(() => assertPostgresRunnerNamespaceIsolation(safeModes));

  const rejectedModes: Array<{
    PidMode?: string;
    IpcMode?: string;
    UTSMode?: string;
  }> = [
    { PidMode: "host" },
    { PidMode: `container:${containerId}` },
    { PidMode: undefined },
    { IpcMode: "host" },
    { IpcMode: `container:${containerId}` },
    { IpcMode: "shareable" },
    { IpcMode: undefined },
    { UTSMode: "host" },
    { UTSMode: `container:${containerId}` },
    { UTSMode: undefined },
  ];
  for (const rejected of rejectedModes) {
    assert.throws(
      () => assertPostgresRunnerNamespaceIsolation({ ...safeModes, ...rejected }),
      /private\/default PID, IPC, and UTS namespaces/,
    );
  }
});

test("PostgreSQL runner accepts only the pinned official Node linux/amd64 image", () => {
  const image: DockerImageInspection = {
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
  assert.equal(
    APPROVED_POSTGRES_RUNNER_IMAGE,
    `docker.io/library/node@sha256:${APPROVED_POSTGRES_RUNNER_IMAGE_DIGEST}`,
  );
  assert.doesNotThrow(() => assertApprovedPostgresRunnerImage(image));
  assert.throws(() => assertApprovedPostgresRunnerImage({
    ...image,
    RepoDigests: [`docker.io/library/node@sha256:${"f".repeat(64)}`],
  }), /pinned official Node/);
  assert.throws(() => assertApprovedPostgresRunnerImage({
    ...image,
    Architecture: "arm64",
  }), /pinned official Node/);
});

test("database network alias resolves only to the attested container address", () => {
  assert.doesNotThrow(() =>
    assertPostgresDnsResolution(networkAlias, ["172.30.0.2"], containerProof),
  );
  for (const [hostname, addresses] of [
    [networkAlias, ["172.30.0.3"]],
    [networkAlias, ["172.30.0.2", "172.30.0.3"]],
    ["wrong-alias", ["172.30.0.2"]],
    [networkAlias, ["203.0.113.7"]],
  ] as const) {
    assert.throws(
      () => assertPostgresDnsResolution(hostname, [...addresses], containerProof),
      /did not resolve exclusively to the attested container address/,
    );
  }
});

test("pinned PostgreSQL image accepts only the approved digest and exact official repository references", () => {
  assert.doesNotThrow(() => assertSafeContainer(
    undefined,
    undefined,
    undefined,
    undefined,
    safeImageInspection([`postgres@sha256:${digest}`]),
  ));
  for (const repoDigests of [
    [`attacker.example/postgres@sha256:${digest}`],
    [`docker.io/library/postgres@sha256:${"f".repeat(64)}`],
    null,
    [imageRef, `postgres@sha256:${digest}`],
    [imageRef, `attacker.example/postgres@sha256:${digest}`],
  ]) {
    assert.throws(
      () => assertSafeContainer(
        undefined,
        undefined,
        undefined,
        undefined,
        safeImageInspection(repoDigests),
      ),
      /disposable-instance requirements/,
    );
  }
});

test("raw Docker JSON single-object parser fails closed", () => {
  assert.deepEqual(parseDockerJsonSingle([{"Config": {}}]), { Config: {} });
  for (const value of [[], [{}, {}], null, 1, "object", {}, [null], ["x"]]) {
    assert.throws(() => parseDockerJsonSingle(value), /container isolation could not be verified/);
  }
});

test("Docker metadata trust boundary preserves empty and legitimate nonempty values", () => {
  assert.doesNotThrow(() => assertDockerMetadataConfig({ User: "", WorkingDir: "" }, "fixture"));
  assert.doesNotThrow(() => assertDockerMetadataConfig({ User: "1000:1000", WorkingDir: "/workspace" }, "fixture"));
  for (const config of [
    {},
    { User: "", WorkingDir: undefined },
    { User: null, WorkingDir: "" },
    { User: "", WorkingDir: null },
    { User: 1000, WorkingDir: "" },
    { User: "", WorkingDir: 1 },
  ]) {
    assert.throws(() => assertDockerMetadataConfig(config, "fixture"), /metadata is absent or malformed/);
  }
  assert.throws(() => assertDockerMetadataConfig(null, "fixture"), /metadata is malformed/);
});

test("container metadata matches explicit or omitted pinned image defaults", () => {
  const checks = validateDisposablePostgresContainerRequirements(
    target, containerId, runId, safeContainerInspection(), safeImageInspection(), "running", Date.now(),
  );
  const userCheck = checks.find((check) => check.code === "container-user")!;
  const workingDirCheck = checks.find((check) => check.code === "container-working-directory")!;
  const emptyContainer = safeContainerInspection();
  const emptyImage = safeImageInspection();
  emptyContainer.Config.User = "";
  emptyImage.Config.User = "";
  emptyContainer.Config.WorkingDir = "";
  emptyImage.Config.WorkingDir = "";
  assert.equal(validateDisposablePostgresContainerRequirements(target, containerId, runId, emptyContainer, emptyImage, "running", Date.now()).find((check) => check.code === userCheck.code)?.passed, true);
  assert.equal(validateDisposablePostgresContainerRequirements(target, containerId, runId, emptyContainer, emptyImage, "running", Date.now()).find((check) => check.code === workingDirCheck.code)?.passed, true);

  const nonemptyContainer = safeContainerInspection();
  const nonemptyImage = safeImageInspection();
  nonemptyContainer.Config.User = "1000:1000";
  nonemptyImage.Config.User = "1000:1000";
  nonemptyContainer.Config.WorkingDir = "/workspace";
  nonemptyImage.Config.WorkingDir = "/workspace";
  assert.equal(validateDisposablePostgresContainerRequirements(target, containerId, runId, nonemptyContainer, nonemptyImage, "running", Date.now()).find((check) => check.code === userCheck.code)?.passed, true);
  assert.equal(validateDisposablePostgresContainerRequirements(target, containerId, runId, nonemptyContainer, nonemptyImage, "running", Date.now()).find((check) => check.code === workingDirCheck.code)?.passed, true);

  for (const mutate of [
    (container: DockerContainerInspection, image: DockerImageInspection) => { container.Config.User = undefined; image.Config.User = undefined; },
    (container: DockerContainerInspection, image: DockerImageInspection) => { container.Config.User = undefined; image.Config.User = ""; },
    (container: DockerContainerInspection, image: DockerImageInspection) => { Reflect.set(container.Config, "User", null); Reflect.set(image.Config, "User", null); },
    (container: DockerContainerInspection, image: DockerImageInspection) => { Reflect.set(container.Config, "User", 1); Reflect.set(image.Config, "User", 1); },
    (container: DockerContainerInspection, image: DockerImageInspection) => { Reflect.set(container.Config, "User", {}); Reflect.set(image.Config, "User", {}); },
  ]) {
    const container = safeContainerInspection();
    const image = safeImageInspection();
    mutate(container, image);
    assert.equal(validateDisposablePostgresContainerRequirements(target, containerId, runId, container, image, "running", Date.now()).find((check) => check.code === userCheck.code)?.passed, false);
  }
  for (const mutate of [
    (container: DockerContainerInspection, image: DockerImageInspection) => { container.Config.WorkingDir = undefined; image.Config.WorkingDir = undefined; },
    (container: DockerContainerInspection, image: DockerImageInspection) => { container.Config.WorkingDir = "/tmp"; image.Config.WorkingDir = undefined; },
    (container: DockerContainerInspection, image: DockerImageInspection) => { Reflect.set(container.Config, "WorkingDir", null); Reflect.set(image.Config, "WorkingDir", null); },
    (container: DockerContainerInspection, image: DockerImageInspection) => { Reflect.set(container.Config, "WorkingDir", 1); Reflect.set(image.Config, "WorkingDir", 1); },
    (container: DockerContainerInspection, image: DockerImageInspection) => { Reflect.set(container.Config, "WorkingDir", {}); Reflect.set(image.Config, "WorkingDir", {}); },
  ]) {
    const container = safeContainerInspection();
    const image = safeImageInspection();
    mutate(container, image);
    assert.equal(validateDisposablePostgresContainerRequirements(target, containerId, runId, container, image, "running", Date.now()).find((check) => check.code === workingDirCheck.code)?.passed, false);
  }
});

test("pinned image metadata permits omitted defaults but rejects malformed values", () => {
  for (const config of [
    {},
    { User: "" },
    { WorkingDir: "" },
    { User: "", WorkingDir: "" },
    { User: "postgres", WorkingDir: "/workspace" },
  ]) {
    assert.doesNotThrow(() =>
      assertDockerMetadataConfig(config, "image", true)
    );
  }

  for (const invalid of [null, 1, {}, [], true]) {
    for (const field of ["User", "WorkingDir"]) {
      assert.throws(() =>
        assertDockerMetadataConfig({ [field]: invalid }, "image", true),
        /metadata is absent or malformed/,
      );
    }
  }

  for (const config of [null, [], 1, "invalid"]) {
    assert.throws(() =>
      assertDockerMetadataConfig(config, "image", true),
      /metadata is malformed/,
    );
  }

  assert.throws(() =>
    assertDockerMetadataConfig({}, "container"),
    /metadata is absent or malformed/,
  );
});

test("live Docker omitted image defaults match explicit empty container metadata", () => {
  const container = safeContainerInspection();
  const image = safeImageInspection();

  container.Config.User = "";
  container.Config.WorkingDir = "";
  delete image.Config.User;
  delete image.Config.WorkingDir;

  assert.doesNotThrow(() =>
    assertSafeContainer(container, undefined, undefined, undefined, image)
  );

  for (const field of ["User", "WorkingDir"] as const) {
    for (const invalid of [undefined, null, 1, {}, [], true]) {
      const invalidContainer = safeContainerInspection();
      Reflect.set(invalidContainer.Config, field, invalid);

      assert.throws(() =>
        assertSafeContainer(invalidContainer, undefined, undefined, undefined, image),
        /disposable-instance requirements/,
      );
    }

    for (const invalid of [null, 1, {}, [], true]) {
      const invalidImage = safeImageInspection();
      Reflect.set(invalidImage.Config, field, invalid);

      assert.throws(() =>
        assertSafeContainer(container, undefined, undefined, undefined, invalidImage),
        /disposable-instance requirements/,
      );
    }

    const overriddenContainer = safeContainerInspection();
    overriddenContainer.Config[field] =
      field === "User" ? "root" : "/tmp";

    assert.throws(() =>
      assertSafeContainer(overriddenContainer, undefined, undefined, undefined, image),
      /disposable-instance requirements/,
    );
  }
});

test("container entrypoint and command exactly match the pinned official PostgreSQL image", () => {
  assert.doesNotThrow(() => assertSafeContainer());

  for (const entrypoint of [["/bin/sh"], null]) {
    const container = safeContainerInspection();
    container.Config.Entrypoint = entrypoint;
    assert.throws(() => assertSafeContainer(container), /disposable-instance requirements/);
  }
  for (const entrypoint of [["/bin/sh"], null]) {
    assert.throws(
      () => assertSafeContainer(
        undefined,
        undefined,
        undefined,
        undefined,
        safeImageInspection([imageRef], [`PGDATA=${pinnedPostgresDataDirectory}`], entrypoint),
      ),
      /disposable-instance requirements/,
    );
  }
  for (const command of [
    ["postgres", "-D", "/tmp/other-data"],
    ["postgres", "-c", "data_directory=/tmp/other-data"],
    null,
  ]) {
    const container = safeContainerInspection();
    container.Config.Cmd = command;
    assert.throws(() => assertSafeContainer(container), /disposable-instance requirements/);
  }
  assert.throws(
    () => assertSafeContainer(
      undefined,
      undefined,
      undefined,
      undefined,
      safeImageInspection([imageRef], [`PGDATA=${pinnedPostgresDataDirectory}`], undefined, ["postgres", "-D"]),
    ),
    /disposable-instance requirements/,
  );
});

test("container user and working directory cannot override pinned image defaults", () => {
  assert.doesNotThrow(() => assertSafeContainer());

  const userOverride = safeContainerInspection();
  userOverride.Config.User = "postgres";
  assert.throws(
    () => assertSafeContainer(userOverride),
    /disposable-instance requirements/,
  );

  const workingDirectoryOverride = safeContainerInspection();
  workingDirectoryOverride.Config.WorkingDir = "/tmp";
  assert.throws(
    () => assertSafeContainer(workingDirectoryOverride),
    /disposable-instance requirements/,
  );

  const imageDefaultMismatch = safeImageInspection();
  imageDefaultMismatch.Config.User = "postgres";
  assert.throws(
    () => assertSafeContainer(undefined, undefined, undefined, undefined, imageDefaultMismatch),
    /disposable-instance requirements/,
  );
});

test("PGDATA must be unique, absolute, normalized, under the approved root, and match the pinned image", () => {
  assert.equal(
    parsePostgresDataDirectory(
      ["PATH=/usr/bin", `PGDATA=${pinnedPostgresDataDirectory}`],
      "test env",
    ),
    pinnedPostgresDataDirectory,
  );
  const invalidEnvironments: Array<string[] | null> = [
    null,
    [],
    ["PGDATA"],
    ["PGDATA="],
    ["PGDATA=relative/path"],
    ["PGDATA=/tmp/other-data"],
    [
      `PGDATA=${pinnedPostgresDataDirectory}`,
      "PGDATA=/var/lib/postgresql/18/docker-alt",
    ],
    ["PGDATA=/var/lib/postgresql/../other"],
    ["PGDATA=/var/lib/postgresql2/data"],
  ];
  for (const environment of invalidEnvironments) {
    assert.throws(() => assertSafeContainer((() => {
      const container = safeContainerInspection();
      container.Config.Env = environment;
      return container;
    })()));
    assert.throws(() => assertSafeContainer(
      undefined,
      undefined,
      undefined,
      undefined,
      safeImageInspection([imageRef], environment),
    ));
  }

  const mismatchedContainer = safeContainerInspection();
  mismatchedContainer.Config.Env = ["PGDATA=/var/lib/postgresql/18/other"];
  assert.throws(
    () => assertSafeContainer(mismatchedContainer),
    /does not match the pinned image/,
  );
});

test("pinned PostgreSQL 18.7 image stores PGDATA below its declared parent volume", () => {
  const image = safeImageInspection();
  const container = safeContainerInspection();
  assert.equal(pinnedPostgresDataDirectory, "/var/lib/postgresql/18/docker");
  assert.equal(pinnedPostgresVolumePath, "/var/lib/postgresql");
  assert.equal(
    parsePostgresDataDirectory(image.Config.Env, "Pinned PostgreSQL image"),
    "/var/lib/postgresql/18/docker",
  );
  assert.deepEqual(Object.keys(image.Config.Volumes ?? {}), ["/var/lib/postgresql"]);
  assert.equal(container.Config.Env?.[0], "PGDATA=/var/lib/postgresql/18/docker");
  assert.equal(container.HostConfig.Mounts?.[0]?.Target, "/var/lib/postgresql");
  assert.equal(container.Mounts[0]?.Destination, "/var/lib/postgresql");
  assert.doesNotThrow(() => assertSafeContainer(container, undefined));
});

test("Docker named-volume mount must be exact, PGDATA-covering, read-write, and no-copy", () => {
  assert.doesNotThrow(() => assertSafeContainer());
  const dockerInspectionDefaults = safeContainerInspection();
  dockerInspectionDefaults.HostConfig.Mounts![0]!.VolumeOptions = {
    NoCopy: true,
    Labels: null,
    DriverConfig: null,
  };
  assert.doesNotThrow(() => assertSafeContainer(dockerInspectionDefaults));

  const invalidMounts = [
    [],
    [{ ...safeContainerInspection().HostConfig.Mounts![0]!, Type: "bind" }],
    [{ ...safeContainerInspection().HostConfig.Mounts![0]!, Source: "other-volume" }],
    [{ ...safeContainerInspection().HostConfig.Mounts![0]!, Target: "/tmp/postgres" }],
    [{
      ...safeContainerInspection().HostConfig.Mounts![0]!,
      Target: "/var/lib/postgresql/18/docker/child",
    }],
    [{
      ...safeContainerInspection().HostConfig.Mounts![0]!,
      VolumeOptions: { NoCopy: false },
    }],
    [{
      ...safeContainerInspection().HostConfig.Mounts![0]!,
      VolumeOptions: { NoCopy: true, Subpath: "other-data" },
    }],
    [
      safeContainerInspection().HostConfig.Mounts![0]!,
      safeContainerInspection().HostConfig.Mounts![0]!,
    ],
  ];
  for (const mounts of invalidMounts) {
    const container = safeContainerInspection();
    container.HostConfig.Mounts = mounts;
    assert.throws(
      () => assertSafeContainer(container),
      /fresh, run-owned, and exclusively attached/,
    );
  }

  const bindMount = safeContainerInspection();
  bindMount.HostConfig.Binds = ["/host/data:/var/lib/postgresql"];
  assert.throws(() => assertSafeContainer(bindMount), /disposable-instance requirements/);

  const anonymousVolume = safeContainerInspection();
  anonymousVolume.Mounts[0]!.Name = "";
  anonymousVolume.HostConfig.Mounts![0]!.Source = "";
  assert.throws(() => assertSafeContainer(anonymousVolume));
});

test("per-run volume attestation rejects reused volumes and stale run metadata", () => {
  const reusedVolume = safeVolumeInspection();
  reusedVolume[0]!.CreatedAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  assert.throws(() => assertSafeContainer(undefined, reusedVolume), /fresh, run-owned/);

  const mismatchedRunLabels = safeVolumeInspection();
  mismatchedRunLabels[0]!.Labels!["com.cyberconnect.disposable-postgres.run-id"] =
    "1b4a1f2c-7d3e-4a56-8b90-123456789abc";
  assert.throws(() => assertSafeContainer(undefined, mismatchedRunLabels), /fresh, run-owned/);

  const mismatchedContainerRun = safeContainerInspection();
  mismatchedContainerRun.Config.Labels!["com.cyberconnect.disposable-postgres.run-id"] =
    "1b4a1f2c-7d3e-4a56-8b90-123456789abc";
  assert.throws(() => assertSafeContainer(mismatchedContainerRun), /disposable-instance requirements/);

  assert.throws(
    () => assertSafeContainer(safeContainerInspection(), safeVolumeInspection(), [containerId, otherContainerId]),
    /fresh, run-owned, and exclusively attached/,
  );
});

test("per-run volume attestation requires exact labels and a mount covering PGDATA", () => {
  const missingLabels = safeVolumeInspection();
  missingLabels[0]!.Labels = null;
  assert.throws(() => assertSafeContainer(undefined, missingLabels), /fresh, run-owned/);

  const invalidMount = safeContainerInspection();
  invalidMount.Mounts[0]!.Destination = "/var/lib/postgresql/18/elsewhere";
  assert.throws(() => assertSafeContainer(invalidMount), /fresh, run-owned/);
});

test("identity SQL returns a mask-free IPv4 server address", async () => {
  let identityQuery = "";
  let ended = false;
  const fakePool = {
    async query(queryText: string) {
      if (queryText.includes("WITH RECURSIVE inherited_roles")) {
        identityQuery = queryText;
        return { rows: [safeDatabaseIdentity()] };
      }
      if (queryText.includes("has_database_privilege")) {
        return { rows: safeDatabaseAccess() };
      }
      throw new Error("unexpected query");
    },
    async end() {
      ended = true;
    },
  };
  await verifyDisposablePostgresDatabase(
    target,
    containerProof,
    { requireEmpty: false },
    () => fakePool,
  );
  assert.match(identityQuery, /host\(inet_server_addr\(\)\)/);
  assert.doesNotMatch(identityQuery, /inet_server_addr\(\)::text/);
  assert.equal(ended, true);
});

test("database identity requires exact durable credential expiry", () => {
  const identity = safeDatabaseIdentity();
  const expected = new Date(identity.credential_expiry!.getTime()).toISOString();
  assert.doesNotThrow(() => assertPostgresDatabaseIdentity(
    { ...target, credentialExpiry: expected }, containerProof, identity,
 ));
  assert.throws(() => assertPostgresDatabaseIdentity(
    { ...target, credentialExpiry: new Date(identity.credential_expiry!.getTime() + 1_000).toISOString() },
    containerProof,
    identity,
  ), /identity or test-only role privileges are unsafe/);
  assert.throws(() => assertPostgresDatabaseIdentity(
    { ...target, credentialExpiry: expected },
    containerProof,
    { ...identity, credential_expiry: new Date(Date.now() - 1_000) },
  ), /identity or test-only role privileges are unsafe/);
});

test("database identity requires the verified container address and a dedicated least-privilege role", () => {
  assert.equal(
    assertPostgresDatabaseIdentity(target, containerProof, safeDatabaseIdentity()).databaseOid,
    "16384",
  );
  assert.throws(
    () => assertPostgresDatabaseIdentity(target, containerProof, {
      ...safeDatabaseIdentity(),
      server_address: "203.0.113.7",
    }),
    /identity or test-only role privileges are unsafe/,
  );
  assert.throws(
    () => assertPostgresDatabaseIdentity(target, containerProof, {
      ...safeDatabaseIdentity(),
      authenticated_role: "unexpected_role",
    }),
    /identity or test-only role privileges are unsafe/,
  );
  assert.throws(
    () => assertPostgresDatabaseIdentity(target, containerProof, {
      ...safeDatabaseIdentity(),
      can_create_role: true,
    }),
    /identity or test-only role privileges are unsafe/,
  );
  for (const unsafePrivileges of [
    { is_superuser: true },
    { can_create_database: true },
    { can_replicate: true },
    { bypasses_rls: true },
  ]) {
    assert.throws(
      () => assertPostgresDatabaseIdentity(target, containerProof, {
        ...safeDatabaseIdentity(),
        ...unsafePrivileges,
      }),
      /identity or test-only role privileges are unsafe/,
    );
  }
  assert.throws(
    () => assertPostgresDatabaseIdentity(target, containerProof, {
      ...safeDatabaseIdentity(),
      inherited_role_count: 1,
    }),
    /identity or test-only role privileges are unsafe/,
  );
  assert.throws(
    () => assertPostgresDatabaseIdentity(target, containerProof, {
      ...safeDatabaseIdentity(),
      database_name: "another_database",
    }),
    /identity or test-only role privileges are unsafe/,
  );
  for (const badProof of [
    { ...containerProof, containerId: "not-a-container-id" },
    { ...containerProof, clusterIdentity: undefined },
    { ...containerProof, networkAlias: "another-postgres" },
    { ...containerProof, volumeName: "another-volume" },
    { ...containerProof, imageDigest: "f".repeat(64) },
    { ...containerProof, dataDirectory: "../unknown" },
  ]) {
    assert.throws(
      () => assertPostgresDatabaseIdentity(target, badProof, safeDatabaseIdentity()),
      /identity or test-only role privileges are unsafe/,
    );
  }
  assert.throws(
    () => assertPostgresDatabaseIdentity(target, containerProof, {
      ...safeDatabaseIdentity(),
      server_port: 5433,
    }),
    /identity or test-only role privileges are unsafe/,
  );
});

test("PostgreSQL 18 identity preflight avoids restricted data_directory while retaining host binding", async () => {
  const queries: string[] = [];
  const fakePool = {
    async query(queryText: string) {
      queries.push(queryText);
      if (queryText.includes("WITH RECURSIVE inherited_roles")) {
        return { rows: [safeDatabaseIdentity()] };
      }
      if (queryText.includes("has_database_privilege")) {
        return { rows: safeDatabaseAccess() };
      }
      throw new Error("unexpected test query");
    },
    async end() {},
  };
  const identity = await verifyDisposablePostgresDatabase(
    target,
    containerProof,
    { requireEmpty: false },
    () => fakePool,
  );
  assert.equal(identity.databaseName, target.databaseName);
  assert.match(queries[0] ?? "", /inet_server_addr\(\).*inet_server_port\(\)/s);
  assert.doesNotMatch(queries[0] ?? "", /data_directory|pg_control_system/i);
});

test("preflight reports bounded SQLSTATE diagnostics and fails closed on catalog errors", async () => {
  const secretDetail = "permission denied for secret=do-not-print";
  let queryCount = 0;
  const fakePool = {
    async query(queryText: string) {
      queryCount += 1;
      if (queryText.includes("WITH RECURSIVE inherited_roles")) {
        return { rows: [safeDatabaseIdentity()] };
      }
      if (queryText.includes("has_database_privilege")) {
        return { rows: safeDatabaseAccess() };
      }
      const error = new Error(secretDetail) as Error & { code: string };
      error.code = "42501";
      throw error;
    },
    async end() {},
  };
  await assert.rejects(
    verifyDisposablePostgresDatabase(
      target,
      containerProof,
      { requireEmpty: true },
      () => fakePool,
    ),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /catalog emptiness.*SQLSTATE: 42501; category: permission-denied/);
      assert.equal(error.message.includes(secretDetail), false);
      assert.equal(error.message.includes("do-not-print"), false);
      return true;
    },
  );
  assert.equal(queryCount, 3);
});

test("restricted data_directory SQLSTATE classification never exposes PostgreSQL diagnostics", async () => {
  const secretDetail = 'permission denied to examine "data_directory"; password=do-not-print';
  const fakePool = {
    async query() {
      const error = new Error(secretDetail) as Error & { code: string };
      error.code = "42501";
      throw error;
    },
    async end() {},
  };
  await assert.rejects(
    verifyDisposablePostgresDatabase(
      target,
      containerProof,
      { requireEmpty: false },
      () => fakePool,
    ),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /instance identity.*SQLSTATE: 42501; category: restricted-data-directory/);
      assert.equal(error.message.includes(secretDetail), false);
      assert.equal(error.message.includes("do-not-print"), false);
      return true;
    },
  );
});

test("every SQL preflight stage returns only bounded SQLSTATE diagnostics", async () => {
  const scenarios = [
    ["instance identity", (queryText: string) => queryText.includes("WITH RECURSIVE inherited_roles")],
    ["database access boundaries", (queryText: string) => queryText.includes("has_database_privilege")],
    ["catalog emptiness", (queryText: string) => queryText.includes("pg_namespace")],
    ["role/database settings", (queryText: string) => queryText.includes("pg_db_role_setting")],
  ] as const;
  for (const [stage, shouldFail] of scenarios) {
    const fakePool = {
      async query(queryText: string) {
        if (shouldFail(queryText)) {
          const error = new Error("query detail contains password=do-not-print") as Error & {
            code: string;
          };
          error.code = "42501";
          throw error;
        }
        if (queryText.includes("WITH RECURSIVE inherited_roles")) {
          return { rows: [safeDatabaseIdentity()] };
        }
        if (queryText.includes("has_database_privilege")) {
          return { rows: safeDatabaseAccess() };
        }
        if (queryText.includes("pg_namespace")) {
          return { rows: [emptyInventory()] };
        }
        return { rows: [] };
      },
      async end() {},
    };
    await assert.rejects(
      verifyDisposablePostgresDatabase(
        target,
        containerProof,
        { requireEmpty: true },
        () => fakePool,
      ),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, new RegExp(`${stage}.*SQLSTATE: 42501; category: permission-denied`));
        assert.equal(error.message.includes("do-not-print"), false);
        return true;
      },
    );
  }
});


test("catalog SQL uses text arrays compatible with the installed PostgreSQL driver", async () => {
  const { default: pg } = await import("pg");

  const parseTextArray = pg.types.getTypeParser(
    1009 as Parameters<typeof pg.types.getTypeParser>[0],
    "text",
  );

  assert.deepEqual(parseTextArray("{}"), []);
  assert.deepEqual(parseTextArray("{example}"), ["example"]);
  assert.deepEqual(
    parseTextArray("{first,second}"),
    ["first", "second"],
  );

  let inventoryQueries = 0;

  const fakePool = {
    async query(queryText: string) {
      if (queryText.includes("WITH RECURSIVE inherited_roles")) {
        return { rows: [safeDatabaseIdentity()] };
      }

      if (queryText.includes("has_database_privilege")) {
        return { rows: safeDatabaseAccess() };
      }

      if (queryText.includes("pg_namespace")) {
        inventoryQueries += 1;

        for (const expression of [
          "nspname",
          "extension.extname",
          "lanname",
          "evtname",
          "pubname",
          "subname",
        ]) {
          assert.ok(
            queryText.includes(`SELECT ${expression}::text`),
            `Missing text cast for ${expression}`,
          );
        }

        const inventory = emptyInventory();

        for (const field of [
          "unexpectedSchemas",
          "extensions",
          "languages",
          "eventTriggers",
          "publications",
          "subscriptions",
        ] as const) {
          inventory[field] = parseTextArray("{}");
        }

        return { rows: [inventory] };
      }

      if (queryText.includes("pg_db_role_setting")) {
        return { rows: [] };
      }

      throw new Error("Unexpected test query");
    },

    async end() {},
  };

  await verifyDisposablePostgresDatabase(
    target,
    containerProof,
    { requireEmpty: true },
    () => fakePool,
  );

  assert.equal(inventoryQueries, 1);
});

test("catalog preflight rejects unparsed PostgreSQL name arrays", async () => {
  const { default: pg } = await import("pg");

  const parseNameArray = pg.types.getTypeParser(
    1003 as Parameters<typeof pg.types.getTypeParser>[0],
    "text",
  );
  const unparsedArray = parseNameArray("{}");

  assert.equal(typeof unparsedArray, "string");

  const fakePool = {
    async query(queryText: string) {
      if (queryText.includes("WITH RECURSIVE inherited_roles")) {
        return { rows: [safeDatabaseIdentity()] };
      }

      if (queryText.includes("has_database_privilege")) {
        return { rows: safeDatabaseAccess() };
      }

      return {
        rows: [{
          ...emptyInventory(),
          unexpectedSchemas: unparsedArray,
        }],
      };
    },

    async end() {},
  };

  await assert.rejects(
    verifyDisposablePostgresDatabase(
      target,
      containerProof,
      { requireEmpty: true },
      () => fakePool,
    ),
    /catalog emptiness.*SQLSTATE: unavailable/,
  );
});

test("ambiguous identity and malformed catalog results cannot pass preflight", async () => {
  const emptyIdentityPool = {
    async query() { return { rows: [] }; },
    async end() {},
  };
  await assert.rejects(
    verifyDisposablePostgresDatabase(
      target,
      containerProof,
      { requireEmpty: false },
      () => emptyIdentityPool,
    ),
    /instance identity.*SQLSTATE: unavailable/,
  );

  const malformedCatalogPool = {
    async query(queryText: string) {
      if (queryText.includes("WITH RECURSIVE inherited_roles")) {
        return { rows: [safeDatabaseIdentity()] };
      }
      if (queryText.includes("has_database_privilege")) {
        return { rows: safeDatabaseAccess() };
      }
      return { rows: [{}] };
    },
    async end() {},
  };
  await assert.rejects(
    verifyDisposablePostgresDatabase(
      target,
      containerProof,
      { requireEmpty: true },
      () => malformedCatalogPool,
    ),
    /catalog emptiness.*SQLSTATE: unavailable/,
  );
});

test("target preflight rejects a changed cluster identity before database preflight", async () => {
  const rehearsalTarget = parseDisposablePostgresTarget(
    `postgresql://cyber_test_role:${dummyPassword}@${rehearsalNetworkAlias}:5432/cyberconnect_migration_test`,
    "CYBERCONNECT_PG_MIGRATION_DATABASE_URL",
    rehearsalNetworkAlias,
  );
  const rehearsalProof: DisposablePostgresContainerProof = {
    ...containerProof,
    containerId: otherContainerId,
    runId: rehearsalRunId,
    volumeName: disposablePostgresVolumeName(rehearsalRunId),
    networkId: "rehearsal-network-id",
    networkName: "cyberconnect-rehearsal",
    networkAlias: rehearsalNetworkAlias,
    clusterIdentity: "72623859790382857",
  };
  let databasePreflightCalls = 0;
  let migrationCalls = 0;
  await assert.rejects(
    () => runOnlyAfterSafetyPreflight(
      async () => {
        await preflightDisposablePostgresTargets(
          {
            target,
            containerId,
            runId,
            expectedClusterIdentity: "72623859790382858",
          },
          {
            target: rehearsalTarget,
            containerId: otherContainerId,
            runId: rehearsalRunId,
            expectedClusterIdentity: rehearsalProof.clusterIdentity,
          },
          async () => {
            databasePreflightCalls += 1;
            throw new Error("database preflight must not run");
          },
          {},
          (_target, _id, id) => id === runId ? containerProof : rehearsalProof,
        );
      },
      async () => {
        migrationCalls += 1;
        return 0;
      },
    ),
    /cluster identity does not match provisioned bootstrap state/,
  );
  assert.equal(databasePreflightCalls, 0);
  assert.equal(migrationCalls, 0);
});

test("database boundary permits only the verified target and exact PostgreSQL built-ins", () => {
  assert.doesNotThrow(() =>
    assertPostgresDatabaseAccessBoundary(target, "16384", safeDatabaseAccess()),
  );
  const unexpectedBuiltin = safeDatabaseAccess();
  unexpectedBuiltin[2]!.database_oid = "16385";
  assert.throws(
    () => assertPostgresDatabaseAccessBoundary(target, "16384", unexpectedBuiltin),
    /unexpected application databases|unexpected database identity|cross-database CONNECT access/,
  );
  for (const databaseOid of ["1", "5"]) {
    const crossDatabaseGrant = safeDatabaseAccess();
    crossDatabaseGrant.find((database) => database.database_oid === databaseOid)!.can_connect = true;
    assert.throws(
      () => assertPostgresDatabaseAccessBoundary(target, "16384", crossDatabaseGrant),
      /cross-database CONNECT access/,
    );
  }
});

test("database boundary rejects direct, PUBLIC, and role-inherited access to application databases", () => {
  for (const grantSource of ["direct", "PUBLIC", "role membership"]) {
    const applicationDatabase = {
      database_oid: "16385",
      database_name: "cyberconnect_shared",
      is_template: false,
      allows_connections: true,
      can_connect: true,
    };
    assert.throws(
      () => assertPostgresDatabaseAccessBoundary(
        target,
        "16384",
        [...safeDatabaseAccess(), applicationDatabase],
      ),
      /unexpected application databases/,
      `${grantSource} CONNECT must not permit an application database`,
    );
  }
});

test("database boundary rejects unexpected application databases even without CONNECT", () => {
  const applicationDatabase = {
    database_oid: "16385",
    database_name: "unreachable_application",
    is_template: false,
    allows_connections: true,
    can_connect: false,
  };
  assert.throws(
    () => assertPostgresDatabaseAccessBoundary(
      target,
      "16384",
      [...safeDatabaseAccess(), applicationDatabase],
    ),
    /unexpected application databases/,
  );
});

test("migration rehearsal rejects user objects in non-public schemas and other catalog categories", () => {
  assert.doesNotThrow(() => assertEmptyPostgresCatalog(emptyInventory()));
  assert.throws(
    () => assertEmptyPostgresCatalog({ ...emptyInventory(), publicSchemaPresent: false }),
    /publicSchemaMissing/,
  );
  assert.throws(
    () => assertEmptyPostgresCatalog({
      ...emptyInventory(),
      unexpectedSchemas: ["private_stage"],
      routines: ["private_stage.untrusted_function"],
    }),
    /unexpected catalog objects: unexpectedSchemas, routines/,
  );
  assert.throws(
    () => assertEmptyPostgresCatalog({
      ...emptyInventory(),
      unexpectedSchemas: ["pg_temp_staging"],
    }),
    /unexpected catalog objects: unexpectedSchemas/,
  );
  assert.throws(
    () => assertEmptyPostgresCatalog({
      ...emptyInventory(),
      relations: ["private_stage.hidden_table"],
    }),
    /unexpected catalog objects: relations/,
  );
  assert.throws(
    () => assertEmptyPostgresCatalog({
      ...emptyInventory(),
      migrationJournal: ["drizzle.__drizzle_migrations"],
    }),
    /unexpected catalog objects: migrationJournal/,
  );
});

test("global, database-specific, and role-specific PostgreSQL settings prevent empty-catalog approval", () => {
  const applicableSettings = [
    { setdatabase: "0", setrole: "0" },
    { setdatabase: "16384", setrole: "0" },
    { setdatabase: "0", setrole: "16385" },
    { setdatabase: "16384", setrole: "16385" },
  ];
  const settings = [
    ...applicableSettings,
    { setdatabase: "16386", setrole: "16385" },
    { setdatabase: "16384", setrole: "16386" },
  ];
  assert.deepEqual(
    collectApplicablePostgresRoleDatabaseSettings(settings, "16384", "16385"),
    applicableSettings.map((setting) => `database=${setting.setdatabase},role=${setting.setrole}`),
  );
  assert.deepEqual(
    collectApplicablePostgresRoleDatabaseSettings(
      [{ setdatabase: "0", setrole: "0" }],
      "16384",
      "16385",
    ),
    ["database=0,role=0"],
  );
  for (const setting of applicableSettings) {
    const applicable = collectApplicablePostgresRoleDatabaseSettings(
      [setting],
      "16384",
      "16385",
    );
    assert.throws(
      () => assertEmptyPostgresCatalog({
        ...emptyInventory(),
        roleDatabaseSettings: applicable,
      }),
      /unexpected catalog objects: roleDatabaseSettings/,
    );
  }
  assert.deepEqual(
    collectApplicablePostgresRoleDatabaseSettings(
      [{ setdatabase: "16386", setrole: "16386" }],
      "16384",
      "16385",
    ),
    [],
  );
  assert.throws(
    () => collectApplicablePostgresRoleDatabaseSettings(
      [{ setdatabase: "malformed", setrole: "0" }],
      "16384",
      "16385",
    ),
    /inventory is incomplete/,
  );
});

test("integration migration is never invoked when database preflight finds unexpected objects", async () => {
  let migrationInvoked = false;
  await assert.rejects(runOnlyAfterSafetyPreflight(
    async () => assertEmptyPostgresCatalog({
      ...emptyInventory(),
      unexpectedSchemas: ["shared_schema"],
    }),
    async () => {
      migrationInvoked = true;
      return 0;
    },
  ));
  assert.equal(migrationInvoked, false);
});

test("failure of either independent target preflight prevents every migration", async () => {
  for (const failedTarget of ["integration", "rehearsal"] as const) {
    let migrationInvocations = 0;
    const preflightTargets: string[] = [];
    await assert.rejects(runOnlyAfterSafetyPreflight(
      async () => {
        preflightTargets.push("integration");
        if (failedTarget === "integration") throw new Error("integration preflight failed");
        preflightTargets.push("rehearsal");
        throw new Error("rehearsal preflight failed");
      },
      async () => {
        migrationInvocations += 1;
        return 0;
      },
    ));
    assert.deepEqual(
      preflightTargets,
      failedTarget === "integration" ? ["integration"] : ["integration", "rehearsal"],
    );
    assert.equal(migrationInvocations, 0);
  }
});

test("both independent preflights finish before migration invocation", async () => {
  const sequence: string[] = [];
  const exitCode = await runOnlyAfterSafetyPreflight(
    async () => {
      sequence.push("integration-preflight");
      sequence.push("rehearsal-preflight");
    },
    async () => {
      sequence.push("migration");
      return 0;
    },
  );
  assert.equal(exitCode, 0);
  assert.deepEqual(sequence, [
    "integration-preflight",
    "rehearsal-preflight",
    "migration",
  ]);
});

test("runner and secret cleanup execute after operation failures", async () => {
  const environment: Record<string, string | undefined> = {
    CYBERCONNECT_POSTGRES_RUNNER_DATABASE_URL: safeUrl,
    DATABASE_URL: safeUrl,
  };
  let cleanupCalls = 0;
  let secretCleanupCalls = 0;
  await assert.rejects(withPostgresRunnerCleanup(
    async () => {
      throw new Error("runner operation failed");
    },
    async () => {
      cleanupCalls += 1;
    },
    () => {
      secretCleanupCalls += 1;
      delete environment.CYBERCONNECT_POSTGRES_RUNNER_DATABASE_URL;
      delete environment.DATABASE_URL;
    },
  ), /runner operation failed/);
  assert.equal(cleanupCalls, 1);
  assert.equal(secretCleanupCalls, 1);
  assert.equal(environment.CYBERCONNECT_POSTGRES_RUNNER_DATABASE_URL, undefined);
  assert.equal(environment.DATABASE_URL, undefined);

  await assert.rejects(withPostgresRunnerCleanup(
    async () => 1,
    async () => {
      cleanupCalls += 1;
      throw new Error("runner removal failed");
    },
    () => {
      secretCleanupCalls += 1;
    },
  ), /runner removal failed/);
  assert.equal(cleanupCalls, 2);
  assert.equal(secretCleanupCalls, 2);
});

test("cluster system identifier parsing rejects missing, malformed, and ambiguous output", () => {
  assert.equal(
    parsePostgresClusterIdentity(
      "pg_control version number: 1800\nDatabase system identifier: 72623859790382856\n",
    ),
    "72623859790382856",
  );
  for (const output of [
    "pg_control version number: 1800",
    "Database system identifier: not-a-number",
    "Database system identifier: 1\nDatabase system identifier: 2",
    "Database system identifier: 0",
    `Database system identifier: ${"9".repeat(21)}`,
  ]) {
    assert.throws(() => parsePostgresClusterIdentity(output), /cluster identity could not be verified/);
  }
});

test("verified targets allow equal database OIDs only across different PostgreSQL clusters", () => {
  const first = {
    containerId,
    runId,
    volumeName,
    networkId: "network-one",
    clusterIdentity: "72623859790382856",
    targetHostname: "127.0.0.1",
    targetPort: 5432,
    databaseName: "cyberconnect_test",
    databaseOid: "16384",
    serverAddress: "172.30.0.2",
    serverPort: 5432,
  };
  const second = {
    ...first,
    containerId: otherContainerId,
    runId: "1b4a1f2c-7d3e-4a56-8b90-123456789abc",
    volumeName: "cyberconnect-postgres-1b4a1f2c-7d3e-4a56-8b90-123456789abc",
    networkId: "network-two",
    clusterIdentity: "72623859790382857",
    targetPort: 5433,
    databaseName: "cyberconnect_migration_test",
    databaseOid: first.databaseOid,
  };
  assert.doesNotThrow(() => assertDifferentVerifiedDatabases(first, second));

  assert.throws(
    () => assertDifferentVerifiedDatabases(first, {
      ...second,
      clusterIdentity: first.clusterIdentity,
      databaseOid: first.databaseOid,
    }),
    /same PostgreSQL cluster must have distinct database OIDs/,
  );
  assert.doesNotThrow(() => assertDifferentVerifiedDatabases(first, {
    ...second,
    clusterIdentity: first.clusterIdentity,
    databaseOid: "16385",
  }));
  const missingClusterIdentity = { ...second };
  Reflect.deleteProperty(missingClusterIdentity, "clusterIdentity");
  assert.throws(
    () => assertDifferentVerifiedDatabases(first, missingClusterIdentity),
    /cluster identity is missing or ambiguous/,
  );
  assert.throws(
    () => assertDifferentVerifiedDatabases(first, {
      ...second,
      clusterIdentity: "ambiguous",
    }),
    /cluster identity is missing or ambiguous/,
  );

  for (const reusedIdentity of [
    { ...second, containerId: first.containerId },
    { ...second, runId: first.runId },
    { ...second, volumeName: first.volumeName },
    { ...second, networkId: first.networkId },
    { ...second, targetHostname: first.targetHostname, targetPort: first.targetPort },
    { ...second, databaseName: first.databaseName },
  ]) {
    assert.throws(
      () => assertDifferentVerifiedDatabases(first, reusedIdentity),
      /distinct containers, networks, volumes, endpoints, and database identities/,
    );
  }
});

test("child output redaction removes URL and password material", () => {
  const output = `failed ${safeUrl} password=${dummyPassword}`;
  const redacted = redactPostgresSecrets(output, [target]);
  assert.doesNotMatch(redacted, /only-for-unit-tests-not-a-valid-secret|cyber_test_role:/);
});
