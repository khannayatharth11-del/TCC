# PostgreSQL Test Resource Provisioning

The PostgreSQL test harness does not provision resources as part of test or
migration execution. Resource creation is a separate operator-authorized
operation. Use only a trusted local Docker daemon and prevent any other Docker
client from changing resources for the duration of provisioning and subsequent
authorized use.

## Read-only inspection

The read-only commands are:

```sh
npm run test:postgres:provision -- plan
npm run test:postgres:provision -- images verify
```

`plan` inspects the active Docker context, daemon, exact local images, and
proposed resource-name collisions. It does not create Docker resources or
credentials. `images verify` inspects the two digest-pinned images and reports
missing or invalid images without pulling. The `plan` command is informational
and does not authorize creation.

## Wave 2 resource creation

The explicitly authorized creation command is:

```sh
npm run test:postgres:provision -- create \
  --state-dir /absolute/path/to/private-state
```

The state path must be absolute and free of symlink components. The command
creates or secures the directory to mode `0700` and writes its non-secret
`manifest.json` atomically with mode `0600`. It refuses an existing manifest,
resource-name collisions, unavailable or mismatched images, an unsuitable
daemon, or a daemon ID that differs from the observed identity.

The command observes the daemon ID internally and requires an interactive operator
confirmation by typing `EXCLUSIVE CONTROL`. This phrase and the daemon ID are
operator attestations, not technical proof that a local socket is exclusively
controlled. Proceed only when the operator has independently established
trusted exclusive control; do not allow any other Docker client to manipulate
the daemon during the operation.

The provisioner generates two distinct UUIDv4 run IDs and creates, for each
target, a fresh internal bridge network, a fresh local volume, and a final
PostgreSQL container. It uses only the exact pinned PostgreSQL digest, creates
the container promptly after its volume, attests labels and configuration, and
leaves the container in Docker's `created` (stopped) state. Container creation
uses Docker's `--pull never` option in addition to pre-verifying both images,
so a missing image cannot trigger an implicit pull. The two targets do not
share networks or volumes. Docker exposes a volume's name rather than a
separate opaque volume ID; the manifest records that exact unique name and the
inspected creation timestamp. Network and container IDs are recorded in full
immediately after creation.

The manifest contains resource ownership identifiers, labels, timestamps, the
observed daemon ID, and the operator confirmation state; it contains no
credentials. On any failure after creation begins, the command records the
failure stage and known resources, reports their IDs/names, and does not delete
anything. Preserve the manifest. The explicit `recover-bootstrap` command
described below is limited to one bootstrap-created pre-start checkpoint; other
partial states remain fail-closed and require separate investigation. No
automatic cleanup or broad name-based deletion is implemented.

This wave does not pull images, start containers, create passwords, inject
secrets, initialize databases or roles, run PostgreSQL, execute tests or
migrations, or clean up resources. The commands shown here are for later
operator use; this implementation task does not execute them.

## Wave 3 bootstrap lifecycle

After a complete Wave 2 manifest exists in the state directory, run:

```sh
npm run test:postgres:provision -- bootstrap \
  --state-dir /absolute/path/to/private-state
```

If that bootstrap attempt stopped at the exact supported pre-start checkpoint,
the separate recovery command is:

```sh
npm run test:postgres:provision -- recover-bootstrap \
  --state-dir /absolute/path/to/private-state
```

Recovery requires a fresh exclusive-daemon confirmation and accepts only a
partial `bootstrap-created` checkpoint with a persisted integration bootstrap
container ID. It validates all state, resources, and existing secret-file
metadata before starting that recorded ID. It never adopts or replaces the
integration bootstrap container. It starts no rehearsal bootstrap container
until integration has passed the read-only initialization probe and completed
reconciliation. During this recovery preflight only, the integration volume
must be attached to exactly the recorded main container and the independently
attested, never-started bootstrap helper. All ordinary provisioning and
rehearsal attestations retain the single-container attachment requirement.
Ordinary `bootstrap` never resumes a partial state.

The separate recovery path for the recorded helper that is already running is:

```sh
npm run test:postgres:provision -- check-running-bootstrap-recovery \
  --state-dir /absolute/path/to/private-state

npm run test:postgres:provision -- recover-running-bootstrap \
  --state-dir /absolute/path/to/private-state
```

Both commands require an interactive, fresh exclusive-daemon confirmation.
The check performs read-only Docker and SQL attestations. Recovery repeats the
attestations, verifies the empty bootstrap database state and cluster identity,
persists that proof and an uncertain SQL-intent checkpoint before initializing,
then verifies database creation and retires the bootstrap login. It stops at a
durable `bootstrap-retired` checkpoint so the follow-on destructive lifecycle
is a separate, explicit operator action.

To preflight and continue from that exact retired checkpoint:

```sh
npm run test:postgres:provision -- check-running-bootstrap-continuation \
  --state-dir /absolute/path/to/private-state

npm run test:postgres:provision -- continue-running-bootstrap-recovery \
  --state-dir /absolute/path/to/private-state
```

Both commands require fresh interactive exclusive-daemon authorization. The
preflight verifies persisted ownership, protected secret metadata, pinned
images, the exact recorded helper and final target, database verification,
retirement state, and exclusive volume attachment. Continuation does not
reinitialize either database or rerun retirement SQL. It persists stop/remove,
bootstrap-secret deletion, and final-start intent checkpoints; it stops and
removes only the attested helper ID, preserves the existing database volume and
application credential sources, re-attests the final target, then resumes the
existing rehearsal workflow. Interrupted stop, remove, secret deletion, and
final start operations are reconciled only against their exact intent
checkpoint and recorded IDs. Unexpected replacements, attachments, missing
database/retirement evidence, or ambiguous state fail closed without adopting
or cleaning up other resources.

If the recorded helper is already stopped or removed, continuation relies on
the durable database-verification and retirement checkpoints written only
after their SQL checks succeeded, then verifies them again through the final
target once it is running. An interrupted or uncertain SQL-initialization or
retirement stage is not eligible for continuation and must not be retried
automatically. Continuation never removes or recreates the database volume.

To run the same recovery preflight without starting or changing anything:

```sh
npm run test:postgres:provision -- check-bootstrap-recovery \
  --state-dir /absolute/path/to/private-state
```

This command requires fresh exclusive-daemon authorization and reports only
whether the preflight is ready. It does not enter the bootstrap workflow.

Bootstrap password and SQL files use mode `0440` inside a `0710` bootstrap
directory, with their group set to the provisioner's verified primary GID.
Bootstrap helpers drop all capabilities and add only `CHOWN`, `SETGID`, and
`SETUID`: `CHOWN` is required by the pinned entrypoint's observed PGDATA and
socket-directory ownership pass, while `SETGID` and `SETUID` are required for
its root-to-`postgres` `gosu` transition. The exact ordered allowlist, exact
`CapDrop=["ALL"]`, and `no-new-privileges:true` are attested. Final database
containers use a different, existing contract: creation does not add or drop
capabilities, does not enable a read-only root filesystem, and does not set
`no-new-privileges`. Attestation rejects privileged mode and added
capabilities, but it does not require `CapDrop=["ALL"]`; Docker's default
capabilities therefore remain available to the final database container.
This remediation does not change that contract.

The helper's root-only startup wrapper copies the password and SQL files from
the read-only supplementary-group mount into `/run/postgresql` tmpfs before
invoking the pinned entrypoint. The password copy is owned by `postgres`, has
mode `0440`, and uses the verified host primary GID so the initial root
entrypoint can read it before `gosu`; the SQL copy is owned by `postgres` and
has mode `0400`. The pinned entrypoint then creates/chowns PGDATA and the
socket directory and transitions through `gosu`. This avoids depending on the
host supplementary GID surviving `gosu`; subsequent SQL execution uses
`docker exec --user postgres` and reads only the private tmpfs copy. The
host-mounted source files remain read-only and protected. No secret value is
passed in Docker's create arguments or configuration environment; the pinned
entrypoint retains its image-defined `POSTGRES_PASSWORD_FILE` handling.

For the narrowly supported legacy bootstrap-password permission failure, the
separate repair command is:

```sh
npm run test:postgres:provision -- repair-bootstrap-start-failure \
  --state-dir /absolute/path/to/private-state
```

This command requires fresh exclusive-daemon authorization and accepts only
the recorded integration helper with exit code 1, no OOM kill or restart, the
exact legacy helper configuration, and the exact bootstrap-password
permission-denied diagnostic. It re-attests ownership, image, security, mount,
main-container, network, volume, and secret metadata before persisting a
repair-intent checkpoint. It removes only that helper ID, corrects the
protected bootstrap-file metadata, and creates and attests a replacement
helper. The replacement remains unstarted; the command does not execute SQL
or modify the main container, network, or volume. An interrupted
repair-intent checkpoint is fail-closed and is not automatically retried.

The previously observed `chown: changing ownership of
'/var/lib/postgresql/18/docker': Operation not permitted` failure is a
different condition and is deliberately not accepted by that repair command.
The one-line diagnostic, Docker volume metadata, and the persisted bootstrap
checkpoint cannot establish that the volume is empty or that initialization
never began. The command therefore rejects this signature before writing an
intent, changing secret metadata, or mutating Docker resources. Do not reuse
or remove that target automatically. A separately authorized fresh-target
approach must use a new private state directory and fresh run IDs, with newly
created isolated volumes; preserve the failed target and its manifests for
independent investigation. Do not treat a fresh-target run as recovery or
evidence that the old volume was empty.

The mocked compatibility and rejection coverage is in
`scripts/postgres-test-provisioner.test.ts`. The opt-in isolated SQL probe
executes the production-generated initialization and verification SQL with
dummy credentials against a disposable PostgreSQL container. Initialization
rejects databases outside `postgres`, `template0`, `template1`, and the target
before mutation, rechecks that exact set before system-database ACL changes,
and does not change `datallowconn`. Verification rejects unexpected databases
even when they deny `CONNECT`. The probe sends verification SQL through
`docker exec -i`/psql stdin; the dummy application-password source and
verification SQL remain in private temporary storage outside the bootstrap
bind mount. It is intentionally not part of the standard test commands and
was not run during this task.

To exercise the exported SQL builders and assert host-side file metadata
without Docker or PostgreSQL:

```sh
./scripts/postgres-bootstrap-compatibility-smoke.sh --self-test
```

On an approved Linux host with the exact pinned image already present and
Docker use separately authorized, run either:

```sh
./scripts/postgres-bootstrap-compatibility-smoke.sh --storage tmpfs
```

or:

```sh
./scripts/postgres-bootstrap-compatibility-smoke.sh --storage volume
```

Before any separately authorized full provisioning, inspect the resulting
helper's exact capability configuration and verify final-container
configuration against the current non-privileged/no-added-capabilities
contract.

The bootstrap command performs fresh daemon inspection and the same internal
interactive `EXCLUSIVE CONTROL` authorization gate. It does not accept a
caller-supplied daemon ID or authorization callback. It verifies the exact
PostgreSQL image and its `POSTGRES_PASSWORD_FILE` entrypoint handling, creates
independent protected secret directories on verified tmpfs, initializes each
database/role independently, retires the bootstrap login and verifies its
catalog state in the same authenticated PostgreSQL session, durably records
the `bootstrap-retired` checkpoint, removes only the exact bootstrap container,
retains only the application credential reference, and starts each final
target independently.

There is an unavoidable ambiguity window after PostgreSQL commits the
retirement transaction but before the `bootstrap-retired` checkpoint is
persisted. A crash in this interval leaves the durable state at
`bootstrap-retirement-intent`, marked uncertain before the SQL request; do not
infer that retirement completed or automatically replay the operation.
Recovery must treat this state as ambiguous and fail closed.

The command writes two separate atomic state files:

- `bootstrap-state.json` — nonsecret lifecycle and resource ownership state.
- `secret-state.json` — nonsecret references to the protected temporary
  application credential and bootstrap source files.

Neither file contains passwords or database URLs. The application credential
file remains in the protected tmpfs directory and is referenced by
`secret-state.json`. A future authorized operator must read the protected
credential file only through the approved test-runner secret-state mechanism;
do not print or copy its contents into terminal output.

On an invocation that finds complete persistent state, the provisioner
revalidates the state directory and all three manifests, rechecks the approved
tmpfs mount, and verifies both retained application credential files before
reporting completion. It also read-only inspects both final containers by
persisted full ID, checks the current Docker daemon identity, and re-attests
the pinned image, exact resource labels, internal network, exclusive volume
mount, running/healthy state, and absence of published ports or unsafe
configuration. Recovery does not run temporary containers.

The test runner performs the same filesystem validation before it returns
either target for use. Its existing host preflight then inspects both live
targets, reads each cluster identity, compares it with the identity recorded
during bootstrap, and verifies database identity, role privileges, access
boundaries, and (where required) catalog emptiness. Both targets must pass
before migration or tests execute. If any resource or secret is missing or unsafe, or persisted and live
identities disagree, test preflight fails closed. It does not recreate
credentials or bootstrap sources, adopt resources, or mutate Docker or
PostgreSQL. Preserve the state and do not treat a failed validation as a new
provisioning run.

The current Codespaces host cannot establish the exact-image runtime
compatibility or trusted exclusive daemon control required for execution.
The lifecycle is implemented and tested with deterministic mock adapters.
Runtime verification remains blocked until a dedicated approved Linux host has
the exact image and trusted exclusive daemon control.

## Database targets

Use the approved `linux/amd64` PostgreSQL image:

`docker.io/library/postgres@sha256:e7213419f07ddec4185ba84d357ab644cf19c52e7ef95ac59ff37cb6c8e1c763`

The container must use that exact canonical image reference. For Docker's
`RepoDigests`, the guard accepts exactly one of the equivalent official
references `docker.io/library/postgres@sha256:<digest>` or
`postgres@sha256:<digest>`, with the exact digest above. Extra, missing, or
unexpected repository references are rejected.

Provision two independent targets, each with a fresh UUIDv4 run ID, a distinct
container, a newly created empty local volume, and a distinct Docker internal
bridge network. Do not restore, reuse, or seed either volume. Each database
container must be attached only to its own internal network, and each network
must contain only that target's database container except while its
single-target runner is executing. Do not publish any database port:
`HostConfig.PortBindings` must be empty and `NetworkSettings.Ports` must show
no binding. Host-loopback publishing is not supported.

For each target, use the deterministic alias
`cyberconnect-postgres-<run-id>` and set it as a network alias. Set the
container label `com.cyberconnect.disposable-postgres.network-alias` to the
same value. Configure the database URL with that exact alias and PostgreSQL's
internal port `5432`; loopback, arbitrary remote hostnames, host-address
overrides, and URL connection overrides are rejected.

Create a new local volume named `cyberconnect-postgres-<run-id>` with the
following labels:

- `com.cyberconnect.disposable-postgres=true`
- `com.cyberconnect.disposable-postgres.run-id=<run-id>`
- `com.cyberconnect.disposable-postgres.purpose=postgres-data`
- `com.cyberconnect.disposable-postgres.managed-by=cyberconnect-test-provisioner`

Use the local volume driver and scope, no driver options, and create the
volume no more than 60 seconds before its container. The volume must be
attached only to its matching container with Docker's `volume-nocopy` option.
The single writable named-volume mount must cover the image's configured
`PGDATA` (`/var/lib/postgresql/18/docker`) at the declared parent volume path
(`/var/lib/postgresql`). Bind mounts, anonymous volumes, extra mounts, and
other mount destinations are rejected.

Required container labels:

- `com.cyberconnect.disposable-postgres=true`
- `com.cyberconnect.disposable-postgres.run-id=<run-id>`
- `com.cyberconnect.disposable-postgres.volume-name=cyberconnect-postgres-<run-id>`
- `com.cyberconnect.disposable-postgres.network-alias=cyberconnect-postgres-<run-id>`
- `com.cyberconnect.disposable-postgres.managed-by=cyberconnect-test-provisioner`

Provide the corresponding URL, full container ID, and run ID through
`CYBERCONNECT_PG_TEST_DATABASE_URL`, `CYBERCONNECT_PG_TEST_CONTAINER_ID`,
`CYBERCONNECT_PG_TEST_RUN_ID` and
`CYBERCONNECT_PG_MIGRATION_DATABASE_URL`,
`CYBERCONNECT_PG_MIGRATION_CONTAINER_ID`,
`CYBERCONNECT_PG_MIGRATION_RUN_ID`. Keep the credentials temporary, distinct,
least-privilege, and limited to their own database. The harness writes only
the current target's runner environment to a mode-0400 temporary file outside
the repository; it mounts that file read-only into one runner and removes it
on success or failure. Do not print URLs or credentials.

## Runner topology and execution

The harness host process performs Docker image, container, volume, and network
attestation. It verifies the local Docker endpoint, pinned image, exact target
network/alias/address, exclusive volume attachment, cluster system identifier,
and unchanged container proof before each runner. Database queries and all
application database work run inside a separate, short-lived test runner
attached to exactly one target's internal network. A runner never joins both
networks, and the runner is removed before the next operation. Before startup,
the host validates the full created-state configuration while the network has
only the attested database as an active endpoint. It starts the pinned runner
with a fixed, bounded Node.js wait process that does not read the mounted secret,
load application code, or connect to PostgreSQL. The host then verifies the
running process, exact two-member network, and matching runner endpoint identity
before issuing a fixed `docker exec` command for the authorized operation. The
network must contain only the attested database and that one runner while the
runner is active.

The required runner is the official Node 24 image pinned to this
`linux/amd64` digest:

`docker.io/library/node@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8`

The runner is never pulled by the harness. Provisioning must make this exact
image available locally before execution. The runner has no host networking,
published ports, Docker socket, Docker daemon environment, privileged mode,
or added capabilities. It drops all capabilities, enables no-new-privileges,
runs as UID/GID `1000:1000`, uses a read-only root filesystem, mounts staged
source and dependencies read-only, and has only a bounded no-exec `/tmp`
tmpfs plus explicitly limited 64 MiB shared memory. CPU, memory, process count,
and operation time are bounded. Source
staging excludes `.git`, dependencies, build output, `.env*` files, common
key/certificate formats, files ending in `credential(s)`, and ZIP archives.

Run the dedicated no-mutation two-target check:

```sh
npm run test:postgres:preflight
```

It starts two separate runners sequentially, one on each database network. Each
independently verifies database/server identity, empty catalog state,
least-privilege role properties, and effective CONNECT boundaries. Only after
both runner results have been collected does the host compare the identities.
Different clusters may have equal database OIDs; targets on the same cluster
must have different database OIDs and names. Missing or ambiguous cluster
identity fails closed. The preflight performs no SQL writes, fixtures, schema
changes, or migrations.

`npm run test:postgres` repeats both preflights immediately before its first
migration, then launches separate integration-migration and integration-test
runners on the integration network. The first migration is unreachable unless
both target preflights and the separation checks succeed.
`npm run test:postgres:migrations` independently preflights both targets,
requiring the rehearsal target to be empty, then runs the populated rehearsal
only in a separate runner on the rehearsal network. It applies migrations
0000-0009, inserts synthetic legacy rows, then applies and verifies migration
0010 and the application system-audit writer. The two-target preflight in that
workflow allows the already-migrated integration target but still verifies its
identity and privileges.

### Identity and least-privilege verification

The two verification layers establish different facts and are bound together
without granting the application role additional PostgreSQL privileges:

- The trusted host inspects the exact container ID and approved image digest,
  image/container entrypoint and command, user and working-directory defaults,
  allowed environment, and `PGDATA`. It verifies that the matching fresh named
  volume is the only data mount, is exclusively attached, and covers the pinned
  image's data directory. It
  obtains the cluster system identifier by running `pg_controldata` for that
  directory inside the attested container as `postgres`; it does not call
  `pg_control_system()` as the application role.
- The runner connects only to the UUID-derived network alias. Before and
  after the workload, the host re-attests the same container proof and the
  single-runner network membership. Inside the isolated runner, DNS must
  resolve the alias only to the attested container addresses; the authenticated
  SQL connection must report one of those exact server addresses and port
  5432. The UUID/run ID, alias, container ID, network/volume identity, and
  cluster identifier are carried in the host-generated proof mounted through
  the runner's protected secret file. The runner has no Docker socket or
  daemon access, so it cannot replace that host-side evidence.
- The integration test entry point reuses the runner-attested target helper.
  It requires the exact run ID, network alias, container ID, runner proof JSON,
  canonical credential expiry and authorized database URL from the runner
  handoff. It validates the generated database/role pair with that run ID and
  cross-checks the proof container/run/network identity. Direct invocation
  without the runner proof handoff fails closed.
- SQL verifies the database and authenticated role names, OIDs, server
  version, owner status, role attributes/memberships, expiration, and
  effective database CONNECT boundary. Docker remains authoritative for
  `PGDATA`, volume attachment, image/command, and cluster identity. In
  particular, the identity SQL does not read `current_setting('data_directory')`:
  PostgreSQL 18 restricts that setting from this least-privilege role, while
  the host-side `PGDATA`/volume/cluster checks establish the equivalent
  container identity independently.

The preflight queries continue to inspect the catalogs needed for the empty
database and role boundary checks. They read only subscription names from
`pg_subscription` (never the restricted `subconninfo`), membership rows from
`pg_auth_members`, public role metadata through `pg_roles`, database metadata
and effective CONNECT rights through `pg_database`, large-object identifiers
from `pg_largeobject_metadata`, and applicable database/role OIDs from
`pg_db_role_setting`. Catalog inspection errors or incomplete results fail
closed; no inaccessible catalog is treated as empty. SQLSTATEs and a small
fixed category may be reported, but PostgreSQL messages, connection details,
and secrets are not emitted. No `pg_monitor`, `pg_read_all_settings`,
superuser, or other added database privileges are required.

This binding assumes trusted exclusive control of the local Docker daemon for
the operation; Docker CLI inspection cannot prevent an independent daemon
client from changing resources after an inspection. If exclusive control,
host attestations, address binding, or catalog visibility is unavailable, do
not proceed. This workflow does not claim live acceptance based on unit tests
or Docker metadata alone.

To rerun the no-mutation preflight against accepted V5 protected state,
from the repository root use:

```sh
npm run test:postgres:preflight
```

This command reads the existing protected V5 state/credential references and
performs the live Docker attestations and read-only SQL checks described
above. It does not provision, bootstrap, recover, migrate, or create a new
environment. Run it only with the approved exclusive Docker-daemon control;
do not print or copy the credential contents.

### Explicit integration-tests-only continuation

The accepted V5 integration database may already contain application migrations.
The explicit continuation command is:

```sh
npm run test:postgres -- --integration-tests-only
```

This command is for review and live execution only after independent approval.
It does not run application migrations. It requires protected-state credential
paths for both targets, loads and independently attests both targets, requires
two-target preflight, permits an already-migrated integration target only in
this explicit mode, and continues requiring an empty rehearsal target.

Before the integration test child starts, the runner verifies the exact
attested database/role, authoritative migration journal entries and SHA256
SQL hashes, the expected migration count/order/timestamps, required application
schema structures, and the opportunity-audit actor-integrity constraint. This
is a bounded migrated-schema contract, not comprehensive schema equivalence.
The verifier is read-only and emits only bounded sanitized diagnostics.

The continuation starts only the existing `integration-tests` runner workload.
It never invokes `integration-migrate`, never mutates rehearsal, and never
falls back automatically from failed default integration execution. Unknown,
duplicate, conflicting or unexpected CLI arguments are rejected.

The default `npm run test:postgres` behavior remains unchanged: both target
preflights, integration migration, then the separate integration test runner.
Infrastructure acceptance does not imply application integration-test or
migration-rehearsal acceptance.

## Abort and cleanup conditions

Abort before any migration on any unexpected image, container, volume, network,
mount, database identity, alias/address, cluster identity, existing application
object, migration journal, role privilege, CONNECT boundary, or runner
configuration. Also abort if the Docker daemon cannot be exclusively
controlled, the volumes cannot be established as newly created and empty, or
the Node runner image is unavailable at the exact digest.

The host runner orchestrator removes only the runner container it created and
always removes that runner's temporary secret file. After the authorized
execution, clean up only the exact disposable database containers, networks,
and named volumes created for these run IDs; verify their labels and IDs before
removal. Preserve all unrelated Docker resources.

Docker metadata cannot prove that a newly named volume has no restored data,
and CLI inspection alone cannot prevent an independent Docker client from
attaching or changing resources after a check. Those controls require a trusted
provisioner and exclusive daemon access; if either guarantee is unavailable,
do not execute the PostgreSQL workflow.

## Step 1.7A consolidated correction status

The Step 1.7A work is code-level correction only. It does not mark Step 1 or M1
complete and it does not constitute live infrastructure acceptance.

### Docker metadata behavior

The provisioner image parser now reconstructs `Config.User` and
`Config.WorkingDir` in addition to entrypoint, command, environment and volumes.
Absent fields remain `undefined`; explicitly empty strings remain `""`; null
and malformed types are rejected. The direct two-target preflight path now
uses raw `docker inspect` JSON for the exact container and image instead of a
formatted `{{json .}}` projection. It validates `User` and `WorkingDir` at the
trust boundary. Missing, null or malformed metadata fails closed. Both missing
fields cannot constitute successful attestation because the container-user and
container-working-directory checks require present values on both image and
container and require exact equality.

The PostgreSQL image, bootstrap helper and Node runner remain distinct
contracts. PostgreSQL container user/working-directory defaults must match the
pinned PostgreSQL image. The runner contract separately requires
`1000:1000` and `/workspace`. The existing digest, identity, network, mount,
volume, environment, entrypoint, command, namespace, device and capability
controls remain unchanged.

The direct raw-inspection change is not live-verified in this iteration. A
future V5 live preflight must establish that raw Docker JSON preserves explicit
empty strings for the exact pinned PostgreSQL image and container.

### PostgreSQL 18 compatibility

The identity query now uses `host(inet_server_addr())` instead of
`inet_server_addr()::text`. PostgreSQL `inet` output can include a CIDR suffix;
`host(inet)` returns the mask-free address text required to match the Docker
container address. Server port remains `inet_server_port()`, version remains
`current_setting('server_version_num')::integer`, and the existing PostgreSQL
18 major-version check remains unchanged.

The existing role attributes, credential expiry, exact database/role identity,
all-database effective CONNECT boundary, strict result-shape/type validation,
empty-catalog verification, bounded SQLSTATE diagnostics and pool disposal
remain intact. The restricted `data_directory` SQL was already removed in the
accepted checkpoint; host-side `PGDATA`, volume, mount and cluster identity
attestation remains authoritative.

Catalog visibility for `pg_subscription`, `pg_largeobject_metadata` and
`pg_db_role_setting` is fail-closed in code. Mocked tests cannot prove live
catalog privilege behavior. In particular, live PostgreSQL 18 verification is
required to establish that the restricted application role can read only the
required `pg_subscription.subname` projection without broad catalog access.
Permission errors remain failures and are never silently treated as empty.

### Container lifetime policy

The approved normal policy is two hours from original container creation. The
separate recovery policy remains 24 hours only for eligible never-started
containers. Restart timestamps do not reset age. A previously running container
cannot qualify for recovery, and recovery eligibility does not bypass freshness
checks. The two-hour limit is an acceptance boundary, not automatic resource
termination.

The original security rationale is to prevent stale disposable resources from
being reused and to keep recovery narrowly bounded. The two-hour normal window
provides a practical bounded operator/debugging window while preserving the
24-hour never-started recovery boundary. V4 exceeded the normal limit and
therefore cannot qualify for the 24-hour never-started recovery policy.

Application credential expiry is finite and bounded to 24 hours from the
authoritative credential lifecycle origin. New state persists both origin and
expiry. Existing historical state without these fields fails closed. Recovery
must not extend or renew an existing credential. Repeated plan reconstruction
uses the persisted expiry and does not generate a later expiry. PostgreSQL
password expiration does not automatically terminate an existing authenticated
session.

### Outstanding dependency findings

The new Codespace audit findings remain outstanding security acceptance
findings and are not changed during this correction: full npm audit reported
15 vulnerabilities (one critical, seven high, seven moderate); production-only
reported eight (seven high, one moderate). Affected chains include Axios, ws,
Zod, Resend, domutils, esbuild, Vite, Drizzle Kit and Tailwind Typography.
Six package installation scripts are not covered by allowScripts. No package,
lockfile, dependency version or installation-script approval was changed.
A dependency finding blocks safe infrastructure execution only if the specific
evidence demonstrates that the affected dependency is reachable in the
execution path and cannot be safely isolated.

### Accepted V5 execution and continuation contract

The accepted V5 live preflight has already passed both disposable targets.
The current application integration-test continuation is a separate explicit
workflow and remains pending independent review/approval.

1. Verify repository branch, HEAD, clean working tree, Node/npm/Docker versions,
   and the exact accepted checkpoint. Stop if any differs.
2. Verify Docker daemon availability, active context, daemon identity and trusted
   exclusive control. Confirm no other Docker client can change resources.
3. Verify the accepted V5 protected state paths for both targets. Both paths
   must be present, complete and cross-manifest consistent.
4. Run two-target live preflight. Both targets must pass the same Docker and SQL
   attestations. Stop on any failed requirement code or SQLSTATE category.
5. For the explicit integration-tests-only continuation, require both protected
   state paths, both preflights, integrationRequireEmpty=false, and
   rehearsalRequireEmpty=true.
6. Before the integration test child starts, require migrated-schema verification
   for the exact attested integration database/role and authoritative journal.
7. Run only the existing integration test workload. Never invoke application
   migrations or mutate rehearsal.
8. Expected success: both target proofs remain distinct and isolated; integration
   database journal/schema contract passes; rehearsal remains empty; only the
   integration test runner executes; cleanup completes.
9. Stop immediately on age-limit, expiry, container, digest, daemon-control,
   resource-attachment, catalog, malformed-result, cluster, cross-manifest,
   migrated-schema or bounded requirement-code failure.
10. Preserve resource ownership and cleanup requirements. Remove only exact
    runner containers and temporary secret files created by the run. Database
    containers, networks and volumes require separately authorized cleanup.

Step 1 infrastructure acceptance is complete. Application integration-test and
migration-rehearsal acceptance remain separate pending decisions.
