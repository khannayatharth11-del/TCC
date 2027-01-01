import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import { and, eq, inArray, or } from "drizzle-orm";
import { Pool } from "pg";
import {
  content,
  events,
  opportunityAuditEvents,
  organizationEvidenceSubmissions,
  organizationInvitations,
  organizationMemberships,
  organizations,
  users,
} from "@shared/schema";
import {
  contentInput,
  evidenceInput,
  evidenceReviewInput,
  eventInput,
  invitationStorageInput,
  invitationTokenInput,
  organizationProfileCityInput,
  organizationProfileUpdateInput,
  partialContentUpdateInput,
  partialEventUpdateInput,
  tokenHash,
} from "./postgres-integration-fixtures";
import {
  disposableDatabaseEnvironment,
  parseIntegrationTestEntryTarget,
} from "./postgres-test-safety";
import {
  createPostgresRaceDiagnostic,
  matchPostgresBarrierCandidates,
  runConcurrentOperationsAtPostgresBarrier,
  sanitizePostgresRaceError,
  type PostgresRaceBarrierController,
} from "./postgres-test-barrier";

const { target } = parseIntegrationTestEntryTarget(process.env);
Object.assign(process.env, disposableDatabaseEnvironment(target));

type TestFixture = Awaited<ReturnType<typeof createFixture>>;

let database: any;
let pool: import("pg").Pool;
let organizationStorage: typeof import("./opportunity-storage").opportunityStorage;
let membershipStorage: typeof import("./organization-membership-storage").organizationMembershipStorage;
let resolveOrganizationPermission: typeof import("./organization-permissions").resolveOrganizationPermission;
let expireInvitation: typeof import("./organization-invitation-expiry").expireInvitation;

before(async () => {
  const [
    { db, pool: databasePool },
    opportunityModule,
    membershipModule,
    permissionsModule,
    expiryModule,
  ] = await Promise.all([
      import("./db"),
      import("./opportunity-storage"),
      import("./organization-membership-storage"),
      import("./organization-permissions"),
      import("./organization-invitation-expiry"),
    ]);
  if (!db || !databasePool) throw new Error("PostgreSQL application storage did not initialize");
  database = db;
  pool = databasePool;
  organizationStorage = opportunityModule.opportunityStorage;
  membershipStorage = membershipModule.organizationMembershipStorage;
  resolveOrganizationPermission = permissionsModule.resolveOrganizationPermission;
  expireInvitation = expiryModule.expireInvitation;

  const targetResult = await pool.query(
    "SELECT current_database() AS database_name, current_user AS role_name",
  );
  assert.equal(targetResult.rows[0]?.database_name, target.databaseName);
  assert.equal(targetResult.rows[0]?.role_name, target.username);
});

after(async () => {
  if (pool) await pool.end();
});

async function createFixture() {
  const suffix = randomUUID();
  const userIds = Object.fromEntries([
    "owner",
    "owner2",
    "administrator",
    "recruiter",
    "eventManager",
    "contentManager",
    "member",
    "employer",
    "revoked",
    "recipient",
    "reviewer",
    "outsider",
    "otherEventManager",
    "otherContentManager",
  ].map((key) => [key, randomUUID()])) as Record<string, string>;
  const organizationIds = {
    primary: randomUUID(),
    other: randomUUID(),
  };
  const emails = Object.fromEntries(
    Object.entries(userIds).map(([key, id]) => [key, `${key}.${id}@example.test`]),
  ) as Record<string, string>;
  const usernames = Object.fromEntries(
    Object.entries(userIds).map(([key, id]) => [key, `${key}-${id}`]),
  ) as Record<string, string>;

  await database.transaction(async (tx: any) => {
    await tx.insert(users).values(
      Object.entries(userIds).map(([key, id]) => ({
        id,
        email: emails[key],
        username: usernames[key],
        firstName: "Synthetic",
        lastName: key,
        role: "user",
      })),
    );
    await tx.insert(organizations).values([
      {
        id: organizationIds.primary,
        name: `Synthetic primary ${suffix}`,
        createdBy: userIds.owner,
      },
      {
        id: organizationIds.other,
        name: `Synthetic other ${suffix}`,
        createdBy: userIds.outsider,
      },
    ]);
    await tx.insert(organizationMemberships).values([
      { organizationId: organizationIds.primary, userId: userIds.owner, role: "owner", status: "active" },
      { organizationId: organizationIds.primary, userId: userIds.owner2, role: "owner", status: "active" },
      { organizationId: organizationIds.primary, userId: userIds.administrator, role: "administrator", status: "active" },
      { organizationId: organizationIds.primary, userId: userIds.recruiter, role: "recruiter", status: "active" },
      { organizationId: organizationIds.primary, userId: userIds.eventManager, role: "event_manager", status: "active" },
      { organizationId: organizationIds.primary, userId: userIds.contentManager, role: "content_manager", status: "active" },
      { organizationId: organizationIds.primary, userId: userIds.member, role: "member", status: "active" },
      { organizationId: organizationIds.primary, userId: userIds.employer, role: "employer", status: "active" },
      { organizationId: organizationIds.primary, userId: userIds.revoked, role: "event_manager", status: "revoked" },
      { organizationId: organizationIds.other, userId: userIds.outsider, role: "owner", status: "active" },
      { organizationId: organizationIds.other, userId: userIds.otherEventManager, role: "event_manager", status: "active" },
      { organizationId: organizationIds.other, userId: userIds.otherContentManager, role: "content_manager", status: "active" },
    ]);
  });

  const fixture = {
    userIds,
    emails,
    organizationIds,
    async cleanup() {
      const organizationsToClean = Object.values(organizationIds);
      const usersToClean = Object.values(userIds);
      await database.delete(opportunityAuditEvents).where(or(
        inArray(opportunityAuditEvents.organizationId, organizationsToClean),
        inArray(opportunityAuditEvents.actorUserId, usersToClean),
      ));
      await database.delete(organizationEvidenceSubmissions)
        .where(inArray(organizationEvidenceSubmissions.organizationId, organizationsToClean));
      await database.delete(organizationInvitations)
        .where(inArray(organizationInvitations.organizationId, organizationsToClean));
      await database.delete(organizationMemberships)
        .where(inArray(organizationMemberships.organizationId, organizationsToClean));
      await database.delete(events)
        .where(or(
          inArray(events.organizationId, organizationsToClean),
          inArray(events.organizerId, usersToClean),
        ));
      await database.delete(content)
        .where(or(
          inArray(content.organizationId, organizationsToClean),
          inArray(content.authorId, usersToClean),
        ));
      await database.delete(organizations)
        .where(inArray(organizations.id, organizationsToClean));
      await database.delete(users).where(inArray(users.id, usersToClean));
    },
  };
  return fixture;
}

async function fixtureFor(testContext: TestContext): Promise<TestFixture> {
  const fixture = await createFixture();
  testContext.after(fixture.cleanup);
  return fixture;
}

async function installAuditFailureTrigger(
  action:
    | "organization_profile_updated"
    | "organization_invitation_created"
    | "organization_evidence_submitted",
) {
  const suffix = randomUUID().replaceAll("-", "");
  const triggerName = `pg_test_fail_audit_${suffix}`;
  const functionName = `pg_test_fail_audit_fn_${suffix}`;
  await pool.query(
    `CREATE FUNCTION public."${functionName}"() RETURNS trigger
       LANGUAGE plpgsql AS $$
       BEGIN
         IF NEW.action = '${action}' THEN
           RAISE EXCEPTION 'synthetic audit failure';
         END IF;
         RETURN NEW;
       END $$`,
  );
  try {
    await pool.query(
      `CREATE TRIGGER "${triggerName}" BEFORE INSERT ON opportunity_audit_events
       FOR EACH ROW EXECUTE FUNCTION public."${functionName}"()`,
    );
  } catch (error) {
    await pool.query(`DROP FUNCTION IF EXISTS public."${functionName}"()`);
    throw error;
  }
  return async () => {
    await pool.query(`DROP TRIGGER IF EXISTS "${triggerName}" ON opportunity_audit_events`);
    await pool.query(`DROP FUNCTION IF EXISTS public."${functionName}"()`);
  };
}

function causedByMessage(error: unknown, message: string): boolean {
  return error instanceof Error && (
    error.message.includes(message) ||
    (error.cause instanceof Error && error.cause.message.includes(message))
  );
}

async function getInvitation(id: string) {
  const [invitation] = await database.select().from(organizationInvitations)
    .where(eq(organizationInvitations.id, id)).limit(1);
  return invitation;
}

type BarrierTable = "organizations" | "organization_invitations" | "organization_evidence_submissions";

interface DatabaseBarrierTarget {
  table: BarrierTable;
  id: string | number;
}

const databaseBarrierTimeoutMs = 5000;

function createDatabaseBarrierController(
  lockTargets: DatabaseBarrierTarget[],
  expectedQueries: string[],
): PostgresRaceBarrierController {
  let coordinator: import("pg").PoolClient | undefined;
  let coordinatorPid = 0;
  let transactionOpen = false;
  let pollingPool: import("pg").Pool | undefined;
  const observedPids = new Set<number>();
  let diagnostic = "attempts=0 elapsedMs=0 observedCandidates=0 relevantCandidates=0 distinctBackends=0 backends=none expectedPredicates=none";

  const safeState = (value: unknown): string =>
    typeof value === "string" &&
      ["active", "idle", "idle in transaction", "idle in transaction (aborted)", "fastpath function call", "disabled"].includes(value)
      ? value
      : "other";
  const safeWaitType = (value: unknown): string =>
    typeof value === "string" &&
      ["Lock", "IO", "LWLock", "Client", "Activity", "IPC", "BufferPin", "Timeout", "Extension", "Network"].includes(value)
      ? value
      : "Other";
  const safeWaitCategory = (value: unknown): string =>
    typeof value === "string" &&
      ["transactionid", "tuple", "relation", "extend", "page", "object", "userlock", "speculative token", "advisory", "buffer_content", "buffer_io", "buffer_mapping", "buffer_pin", "lock_manager", "wal_write", "wal_sync", "data_sync", "data_write"].includes(value)
      ? value
      : "Other";

  return {
    async acquire() {
      coordinator = await pool.connect();
      await coordinator.query("BEGIN");
      transactionOpen = true;
      const result = await coordinator.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      coordinatorPid = Number(result.rows[0]?.pid);
      for (const target of lockTargets) {
        await coordinator.query(
          `SELECT id FROM "${target.table}" WHERE id = $1 FOR UPDATE`,
          [target.id],
        );
      }
    },
    async waitForCompetitors(signal) {
      const deadline = Date.now() + databaseBarrierTimeoutMs;
      const observationStart = Date.now();
      let attempts = 0;
      pollingPool ??= new Pool({
        connectionString: target.connectionString,
        connectionTimeoutMillis: databaseBarrierTimeoutMs,
        query_timeout: databaseBarrierTimeoutMs,
        statement_timeout: databaseBarrierTimeoutMs,
      });
      const client = await pollingPool.connect();
      let sessionTimeoutSet = false;
      let sessionTimeoutReset = false;
      let unsafeState = false;
      try {
        try {
          await client.query(`SET statement_timeout = '${databaseBarrierTimeoutMs}ms'`);
          sessionTimeoutSet = true;
        } catch {
          unsafeState = true;
          throw new Error("PostgreSQL barrier polling timeout could not be configured");
        }
        while (Date.now() < deadline && !signal.aborted) {
          attempts += 1;
          const result = await client.query<{
            pid: number;
            state: string;
            wait_event_type: string;
            wait_event: string;
            blocking_pids: number[];
            query: string | null;
          }>({
            text: `SELECT pid, state, wait_event_type, wait_event,
                          pg_blocking_pids(pid) AS blocking_pids, query
                     FROM pg_stat_activity
                    WHERE datname = current_database()
                      AND pid <> pg_backend_pid()
                      AND pid <> $1
                      AND state = 'active'
                      AND wait_event_type = 'Lock'`,
            values: [coordinatorPid],
          });
          if (signal.aborted) throw new Error("PostgreSQL barrier polling aborted");
          const candidates = result.rows.filter((candidate) =>
            expectedQueries.some((needle) =>
              typeof candidate.query === "string" &&
              candidate.query.toLowerCase().includes(needle.toLowerCase()),
            ),
          );
          for (const candidate of candidates) observedPids.add(Number(candidate.pid));
          const candidatePids = [...new Set(candidates.map((candidate) => Number(candidate.pid)))];
          const expectedPredicates = expectedQueries.map((needle, index) =>
            `${index + 1}:${candidates.some((candidate) =>
              typeof candidate.query === "string" &&
              candidate.query.toLowerCase().includes(needle.toLowerCase()),
            )}`,
          ).join(",");
          const backendDetails = candidates.map((candidate) => {
            const blockingPids = Array.isArray(candidate.blocking_pids)
              ? candidate.blocking_pids.map(Number).filter((pid) => Number.isInteger(pid) && pid > 0)
              : [];
            return `${candidate.pid}:${safeState(candidate.state)}:${safeWaitType(candidate.wait_event_type)}:${safeWaitCategory(candidate.wait_event)}:blocking=${blockingPids.join("+") || "none"}:coordinator=${blockingPids.includes(coordinatorPid)}`;
          }).join(",");
          diagnostic =
            `attempts=${attempts} elapsedMs=${Date.now() - observationStart} ` +
            `observedCandidates=${result.rows.length} relevantCandidates=${candidates.length} ` +
            `distinctBackends=${candidatePids.length} backends=${backendDetails || "none"} ` +
            `expectedPredicates=${expectedPredicates || "none"}`;

          const matched = matchPostgresBarrierCandidates(
            result.rows,
            expectedQueries,
            coordinatorPid,
          );
          if (matched) return matched;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        if (signal.aborted) throw new Error("PostgreSQL barrier polling aborted");
        throw createPostgresRaceDiagnostic(
          "barrier-wait",
          "Timed out waiting for independent PostgreSQL lock waiters",
        );
      } finally {
        if (sessionTimeoutSet && !unsafeState) {
          try {
            await client.query("RESET statement_timeout");
            sessionTimeoutReset = true;
          } catch {
            unsafeState = true;
          }
        }
        if (unsafeState || (sessionTimeoutSet && !sessionTimeoutReset)) {
          client.release(true);
        } else {
          client.release();
        }
      }
    },
    async release() {
      if (!coordinator || !transactionOpen) throw new Error("PostgreSQL barrier transaction is not active");
      await coordinator.query("COMMIT");
      transactionOpen = false;
    },
    async rollback() {
      if (coordinator && transactionOpen) {
        await coordinator.query("ROLLBACK");
        transactionOpen = false;
      }
    },
    observedBackendPids() {
      return [...observedPids];
    },
    diagnosticSnapshot() {
      return diagnostic;
    },
    async cancelOperations(backendPids) {
      const uniquePids = [...new Set(backendPids)]
        .filter((pid) => Number.isInteger(pid) && pid > 0);
      if (uniquePids.length === 0) return;
      await pool.query(
        "SELECT pg_cancel_backend(pid) FROM unnest($1::integer[]) AS pid",
        [uniquePids],
      );
      await pool.query(
        "SELECT pg_terminate_backend(pid) FROM unnest($1::integer[]) AS pid",
        [uniquePids],
      );
    },
    async close() {
      try {
        if (coordinator && transactionOpen) await coordinator.query("ROLLBACK");
      } finally {
        transactionOpen = false;
        if (coordinator) {
          coordinator.release();
          coordinator = undefined;
        }
        await pollingPool?.end();
        pollingPool = undefined;
      }
    },
  };
}

function runConcurrentAtDatabaseBarrier<T>(
  lockTargets: DatabaseBarrierTarget[],
  expectedQueries: string[],
  startOperations: () => Promise<T>[],
  options?: {
    beforeRelease?: () => Promise<void>;
    raceLabel?: "acceptance-revocation" | "acceptance-expiry";
  },
) {
  return runConcurrentOperationsAtPostgresBarrier(
    createDatabaseBarrierController(lockTargets, expectedQueries),
    expectedQueries.length,
    startOperations,
    {
      timeoutMs: databaseBarrierTimeoutMs,
      beforeRelease: options?.beforeRelease,
    },
  ).catch((error: unknown) => {
    throw sanitizePostgresRaceError(error, options?.raceLabel);
  });
}

test("PostgreSQL permission resolution and storage enforce roles and organization boundaries", async (t) => {
  const fixture = await fixtureFor(t);
  const organizationId = fixture.organizationIds.primary;
  const roleExpectations = [
    ["owner", true, true, true],
    ["owner2", true, true, true],
    ["administrator", true, true, true],
    ["recruiter", false, false, false],
    ["eventManager", true, false, false],
    ["contentManager", false, true, false],
    ["member", false, false, false],
    ["employer", false, false, false],
    ["revoked", false, false, false],
  ] as const;

  for (const [key, canManageEvents, canManageContent, canManageProfile] of roleExpectations) {
    const userId = fixture.userIds[key];
    assert.deepEqual(
      (await resolveOrganizationPermission(
        database,
        userId,
        organizationId,
        "organization.events.manage",
      )).allowed,
      canManageEvents,
      `${key} event permission`,
    );
    assert.equal(
      (await resolveOrganizationPermission(
        database,
        userId,
        organizationId,
        "organization.content.manage",
      )).allowed,
      canManageContent,
      `${key} content permission`,
    );
    assert.equal(
      (await resolveOrganizationPermission(
        database,
        userId,
        organizationId,
        "organization.profile.manage",
      )).allowed,
      canManageProfile,
      `${key} profile permission`,
    );
  }
  await assert.rejects(
    pool.query(
      `INSERT INTO organization_memberships (organization_id, user_id, role, status)
       VALUES ($1, $2, 'member', 'inactive')`,
      [fixture.organizationIds.other, fixture.userIds.member],
    ),
    (error: { code?: string }) => error.code === "23514",
  );

  const allowedEvents = ["owner", "owner2", "administrator", "eventManager"];
  for (const key of allowedEvents) {
    const created = await organizationStorage.createOrganizationEvent(
      fixture.userIds[key],
      organizationId,
      eventInput(),
    );
    assert.ok(created, `${key} should create an event`);
    assert.equal(created.organizerId, fixture.userIds[key]);
  }

  for (const key of ["recruiter", "contentManager", "member", "employer", "revoked", "outsider", "otherEventManager"]) {
    assert.equal(
      await organizationStorage.createOrganizationEvent(
        fixture.userIds[key],
        organizationId,
        eventInput(),
      ),
      undefined,
      `${key} must not create an event for the primary organization`,
    );
  }

  const allowedContentManagers = ["owner", "administrator", "contentManager"];
  for (const key of allowedContentManagers) {
    const created = await organizationStorage.createOrganizationContent(
      fixture.userIds[key],
      organizationId,
      contentInput(),
    );
    assert.ok(created, `${key} should create content`);
    assert.equal(created.authorId, fixture.userIds[key]);
  }
  for (const key of ["recruiter", "eventManager", "member", "employer", "revoked", "otherContentManager"]) {
    assert.equal(
      await organizationStorage.createOrganizationContent(
        fixture.userIds[key],
        organizationId,
        contentInput(),
      ),
      undefined,
      `${key} must not create content for the primary organization`,
    );
  }

  assert.equal(
    await organizationStorage.createOrganizationEvent(
      fixture.userIds.otherEventManager,
      fixture.organizationIds.primary,
      eventInput(),
    ),
    undefined,
  );
  assert.equal(
    await organizationStorage.listOrganizationEvents(
      fixture.userIds.owner,
      fixture.organizationIds.other,
      20,
    ),
    undefined,
  );
});

test("concurrent owner removals, transfers and revocations retain an active owner", async (t) => {
  const fixture = await fixtureFor(t);
  const organizationId = fixture.organizationIds.primary;
  const transferFixture = await createFixture();
  t.after(transferFixture.cleanup);

  const [ownerOne, ownerTwo] = await database.select({
    id: organizationMemberships.id,
    userId: organizationMemberships.userId,
  }).from(organizationMemberships)
    .where(and(
      eq(organizationMemberships.organizationId, organizationId),
      eq(organizationMemberships.status, "active"),
      eq(organizationMemberships.role, "owner"),
    ))
    .orderBy(organizationMemberships.userId);
  assert.ok(ownerOne);
  assert.ok(ownerTwo);
  const removalRace = await runConcurrentAtDatabaseBarrier(
    [{ table: "organizations", id: organizationId }],
    ["FOR UPDATE", "FOR UPDATE"],
    () => [
      membershipStorage.revokeMember(ownerOne.userId, organizationId, ownerTwo.id),
      membershipStorage.revokeMember(ownerTwo.userId, organizationId, ownerOne.id),
    ],
  );
  const competingRemovals = removalRace.results;
  assert.equal(competingRemovals.filter((result) => result === "ok").length, 1);
  assert.equal(competingRemovals.filter((result) => result === "not_found").length, 1);
  const ownerRemovalAudit = await pool.query<{ count: number }>(
    `SELECT count(*)::int AS count
       FROM opportunity_audit_events
      WHERE organization_id = $1 AND action = 'organization_membership_revoked'
        AND details->>'role' = 'owner'`,
    [organizationId],
  );
  assert.equal(ownerRemovalAudit.rows[0]?.count, 1);

  const [activeOwner] = await database.select({
    id: organizationMemberships.id,
    userId: organizationMemberships.userId,
  }).from(organizationMemberships)
    .where(and(
      eq(organizationMemberships.organizationId, organizationId),
      eq(organizationMemberships.status, "active"),
      eq(organizationMemberships.role, "owner"),
    ));
  assert.ok(activeOwner);
  assert.equal(
    await membershipStorage.revokeMember(activeOwner.userId, organizationId, activeOwner.id),
    "not_found",
  );
  assert.equal(
    await membershipStorage.changeMemberRole(activeOwner.userId, organizationId, activeOwner.id, "member"),
    "not_found",
  );
  assert.equal(
    await membershipStorage.revokeMember(
      fixture.userIds.administrator,
      organizationId,
      activeOwner.id,
    ),
    "not_found",
  );

  const transferRace = await runConcurrentAtDatabaseBarrier(
    [{ table: "organizations", id: transferFixture.organizationIds.primary }],
    ["FOR UPDATE", "FOR UPDATE"],
    () => [
      membershipStorage.transferOwnership(
        transferFixture.userIds.owner,
        transferFixture.organizationIds.primary,
        transferFixture.userIds.owner2,
      ),
      membershipStorage.transferOwnership(
        transferFixture.userIds.owner2,
        transferFixture.organizationIds.primary,
        transferFixture.userIds.owner,
      ),
    ],
  );
  const concurrentTransfers = transferRace.results;
  assert.ok(concurrentTransfers.includes("ok"));

  const transferOwners = await database.select({ userId: organizationMemberships.userId })
    .from(organizationMemberships)
    .where(and(
      eq(organizationMemberships.organizationId, transferFixture.organizationIds.primary),
      eq(organizationMemberships.status, "active"),
      eq(organizationMemberships.role, "owner"),
    ));
  assert.equal(transferOwners.length, 1);
  const transferAudit = await pool.query<{ count: number }>(
    `SELECT count(*)::int AS count
       FROM opportunity_audit_events
      WHERE organization_id = $1 AND action = 'organization_ownership_transferred'`,
    [transferFixture.organizationIds.primary],
  );
  assert.equal(
    transferAudit.rows[0]?.count,
    concurrentTransfers.filter((result) => result === "ok").length,
  );

  const [revocationTarget] = await database.select({ id: organizationMemberships.id })
    .from(organizationMemberships)
    .where(and(
      eq(organizationMemberships.organizationId, organizationId),
      eq(organizationMemberships.userId, fixture.userIds.eventManager),
    ))
    .limit(1);
  type RevocationRaceResult =
    | { kind: "revocation"; status: Awaited<ReturnType<typeof membershipStorage.revokeMember>> }
    | { kind: "event"; event: NonNullable<Awaited<ReturnType<typeof organizationStorage.createOrganizationEvent>>> }
    | { kind: "no-event"; event: undefined };
  const sensitiveOperationRace = await runConcurrentAtDatabaseBarrier(
    [{ table: "organizations", id: organizationId }],
    ["FOR UPDATE", "FOR UPDATE"],
    () => [
      membershipStorage.revokeMember(
        activeOwner.userId,
        organizationId,
        revocationTarget.id,
      ).then((status): RevocationRaceResult => ({ kind: "revocation", status })),
      organizationStorage.createOrganizationEvent(
        fixture.userIds.eventManager,
        organizationId,
        eventInput("Revocation race event"),
      ).then((event): RevocationRaceResult => event
        ? { kind: "event", event }
        : { kind: "no-event", event: undefined }),
    ],
  );
  const [revocationResult, sensitiveOperation] = sensitiveOperationRace.results;
  assert.equal(revocationResult.kind, "revocation");
  assert.equal(revocationResult.status, "ok");

  const revocationAuditResult = await pool.query<{ id: number }>(
    `SELECT id FROM opportunity_audit_events
      WHERE organization_id = $1 AND actor_user_id = $2
        AND action = 'organization_membership_revoked'
        AND details->>'membershipId' = $3`,
    [organizationId, activeOwner.userId, String(revocationTarget.id)],
  );
  const [revocationAudit] = revocationAuditResult.rows;
  assert.ok(revocationAudit);

  assert.ok(sensitiveOperation.kind === "event" || sensitiveOperation.kind === "no-event");
  if (sensitiveOperation.kind === "event") {
    const operationAuditResult = await pool.query<{ id: number }>(
      `SELECT id FROM opportunity_audit_events
        WHERE organization_id = $1 AND actor_user_id = $2
          AND action = 'organization_event_created'
          AND details->>'eventId' = $3`,
      [organizationId, fixture.userIds.eventManager, String(sensitiveOperation.event.id)],
    );
    const [operationAudit] = operationAuditResult.rows;
    assert.ok(operationAudit);
    assert.ok(operationAudit.id < revocationAudit.id);
  } else {
    assert.equal(
      await organizationStorage.createOrganizationEvent(
        fixture.userIds.eventManager,
        organizationId,
        eventInput("Post-revocation event"),
      ),
      undefined,
    );
  }
});

test("invitation lifecycle enforces token identity, replay protection, terminal transitions and audit actors", async (t) => {
  const fixture = await fixtureFor(t);
  const organizationId = fixture.organizationIds.primary;
  const created = await membershipStorage.createInvitation(
    fixture.userIds.owner,
    organizationId,
    invitationStorageInput(
      fixture.emails.recipient,
      new Date(Date.now() + 60_000),
      "recruiter",
    ),
  );
  assert.equal(created.kind, "ok");
  if (created.kind !== "ok") return;

  const firstHash = (await getInvitation(created.invitation.id))!.tokenHash;
  const wrongHashAcceptance = await membershipStorage.acceptInvitation(
    fixture.userIds.recipient,
    tokenHash(),
  );
  assert.equal(wrongHashAcceptance, undefined);
  assert.equal(
    await membershipStorage.acceptInvitation(fixture.userIds.reviewer, firstHash),
    undefined,
    "an authenticated user whose email does not match the invite cannot accept it",
  );
  assert.equal((await getInvitation(created.invitation.id))?.status, "pending");

  const reissued = await membershipStorage.reissueInvitation(
    fixture.userIds.owner,
    organizationId,
    created.invitation.id,
    invitationTokenInput(new Date(Date.now() + 60_000)),
  );
  assert.equal(reissued.kind, "ok");
  if (reissued.kind !== "ok") return;

  const reissuedHash = (await getInvitation(reissued.invitation.id))!.tokenHash;
  assert.equal((await getInvitation(created.invitation.id))?.status, "superseded");
  assert.equal(
    await membershipStorage.acceptInvitation(fixture.userIds.recipient, firstHash),
    undefined,
  );
  assert.deepEqual(
    await membershipStorage.acceptInvitation(fixture.userIds.recipient, reissuedHash),
    { organizationId, role: "recruiter" },
  );
  assert.equal(
    await membershipStorage.acceptInvitation(fixture.userIds.recipient, reissuedHash),
    undefined,
    "replay must not accept a terminal invitation",
  );
  assert.equal((await getInvitation(reissued.invitation.id))?.status, "accepted");

  const [membership] = await database.select()
    .from(organizationMemberships)
    .where(and(
      eq(organizationMemberships.organizationId, organizationId),
      eq(organizationMemberships.userId, fixture.userIds.recipient),
    ));
  assert.equal(membership?.role, "recruiter");
  assert.equal(membership?.status, "active");

  const lifecycleAudits = await database.select({
    actorType: opportunityAuditEvents.actorType,
    actorUserId: opportunityAuditEvents.actorUserId,
    action: opportunityAuditEvents.action,
  }).from(opportunityAuditEvents)
    .where(and(
      eq(opportunityAuditEvents.organizationId, organizationId),
      inArray(opportunityAuditEvents.action, [
        "organization_invitation_created",
        "organization_invitation_superseded",
        "organization_invitation_accepted",
      ]),
    ));
  assert.ok(lifecycleAudits.length >= 3);
  assert.ok(lifecycleAudits.every((audit: { actorType: string; actorUserId: string | null }) =>
    audit.actorType === "user" && audit.actorUserId !== null,
  ));
});

test("invitation decline, revocation, expiry and competing acceptance/revocation persist one terminal result", async (t) => {
  const fixture = await fixtureFor(t);
  const organizationId = fixture.organizationIds.primary;
  const invite = async (email: string, expiresAt = new Date(Date.now() + 60_000)) => {
    const result = await membershipStorage.createInvitation(
      fixture.userIds.owner,
      organizationId,
      invitationStorageInput(email, expiresAt),
    );
    assert.equal(result.kind, "ok");
    if (result.kind !== "ok") throw new Error("Synthetic invitation creation failed");
    return { invitation: await getInvitation(result.invitation.id), hash: (await getInvitation(result.invitation.id))!.tokenHash };
  };

  const declined = await invite(fixture.emails.recipient);
  assert.ok(declined.invitation);
  assert.equal(
    await membershipStorage.declineInvitation(fixture.userIds.recipient, declined.hash),
    true,
  );
  assert.equal((await getInvitation(declined.invitation!.id))?.status, "declined");
  assert.equal(
    await membershipStorage.declineInvitation(fixture.userIds.recipient, declined.hash),
    false,
  );

  const revoked = await invite(fixture.emails.reviewer);
  assert.ok(revoked.invitation);
  assert.equal(
    await membershipStorage.revokeInvitation(
      fixture.userIds.owner,
      organizationId,
      revoked.invitation!.id,
    ),
    "ok",
  );
  assert.equal((await getInvitation(revoked.invitation!.id))?.status, "revoked");
  assert.equal(
    await membershipStorage.revokeInvitation(
      fixture.userIds.owner,
      organizationId,
      revoked.invitation!.id,
    ),
    "not_found",
  );

  const expired = await invite(fixture.emails.outsider, new Date(Date.now() - 1));
  assert.ok(expired.invitation);
  assert.equal(
    await membershipStorage.acceptInvitation(fixture.userIds.outsider, expired.hash),
    undefined,
  );
  assert.equal((await getInvitation(expired.invitation!.id))?.status, "expired");
  const [systemExpiryAudit] = await database.select({
    actorType: opportunityAuditEvents.actorType,
    actorUserId: opportunityAuditEvents.actorUserId,
  }).from(opportunityAuditEvents)
    .where(and(
      eq(opportunityAuditEvents.organizationId, organizationId),
      eq(opportunityAuditEvents.action, "organization_invitation_expired"),
    ));
  assert.deepEqual(systemExpiryAudit, { actorType: "system", actorUserId: null });

  const contested = await invite(fixture.emails.recipient);
  assert.ok(contested.invitation);
  type InvitationRaceResult = {
    kind: "acceptance" | "revocation";
    result: Awaited<ReturnType<typeof membershipStorage.acceptInvitation>> | undefined;
    status: Awaited<ReturnType<typeof membershipStorage.revokeInvitation>> | undefined;
  };
  const invitationRace = await runConcurrentAtDatabaseBarrier(
    [
      { table: "organizations", id: organizationId },
      { table: "organization_invitations", id: contested.invitation!.id },
    ],
    ["FOR UPDATE", "FOR UPDATE"],
    () => [
      membershipStorage.acceptInvitation(fixture.userIds.recipient, contested.hash)
        .then((result): InvitationRaceResult => ({ kind: "acceptance", result, status: undefined })),
      membershipStorage.revokeInvitation(
        fixture.userIds.owner,
        organizationId,
        contested.invitation!.id,
      ).then((status): InvitationRaceResult => ({ kind: "revocation", result: undefined, status })),
    ],
    { raceLabel: "acceptance-revocation" },
  );
  const [acceptance, revocation] = invitationRace.results;
  assert.equal(acceptance.kind, "acceptance");
  assert.equal(revocation.kind, "revocation");
  const finalInvitation = await getInvitation(contested.invitation!.id);
  assert.ok(["accepted", "revoked"].includes(finalInvitation?.status ?? ""));
  assert.equal(
    Number(acceptance.result !== undefined) + Number(revocation.status === "ok"),
    1,
  );

  const contestedAudits = await pool.query<{
    actor_type: string;
    actor_user_id: string | null;
    action: string;
  }>(
    `SELECT actor_type, actor_user_id, action
       FROM opportunity_audit_events
      WHERE organization_id = $1 AND details->>'invitationId' = $2
        AND action IN ('organization_invitation_accepted', 'organization_invitation_revoked')`,
    [organizationId, contested.invitation!.id],
  );
  assert.equal(contestedAudits.rows.length, 1);
  assert.equal(contestedAudits.rows[0]?.action, finalInvitation?.status === "accepted"
    ? "organization_invitation_accepted"
    : "organization_invitation_revoked");
  assert.equal(contestedAudits.rows[0]?.actor_type, "user");
  assert.equal(contestedAudits.rows[0]?.actor_user_id, finalInvitation?.status === "accepted"
    ? fixture.userIds.recipient
    : fixture.userIds.owner);

  const expiryBoundary = new Date(Date.now() + 300);
  const expiring = await invite(fixture.emails.outsider, expiryBoundary);
  assert.ok(expiring.invitation);
  const expiryRace = await runConcurrentAtDatabaseBarrier(
    [
      { table: "organizations", id: organizationId },
      { table: "organization_invitations", id: expiring.invitation!.id },
    ],
    ["FOR UPDATE", "FOR UPDATE"],
    () => [
      membershipStorage.acceptInvitation(fixture.userIds.outsider, expiring.hash),
      database.transaction(async (tx: any) => {
        let remaining = expiryBoundary.getTime() - Date.now();
        while (remaining > 0) {
          await new Promise((resolve) => setTimeout(resolve, remaining));
          remaining = expiryBoundary.getTime() - Date.now();
        }
        return expireInvitation(
          tx,
          organizationId,
          expiring.invitation!.id,
          new Date(),
        );
      }),
    ],
    { raceLabel: "acceptance-expiry" },
  );
  const [lateAcceptance] = expiryRace.results;
  assert.equal(lateAcceptance, undefined);
  assert.equal((await getInvitation(expiring.invitation!.id))?.status, "expired");
  const expiryRaceAudits = await pool.query(
    `SELECT action, actor_type, actor_user_id
       FROM opportunity_audit_events
      WHERE organization_id = $1
        AND details->>'invitationId' = $2
        AND action IN ('organization_invitation_expired', 'organization_invitation_accepted')`,
    [organizationId, expiring.invitation!.id],
  );
  assert.deepEqual(expiryRaceAudits.rows, [{
    action: "organization_invitation_expired",
    actor_type: "system",
    actor_user_id: null,
  }]);
  assert.equal(
    await membershipStorage.acceptInvitation(fixture.userIds.outsider, expiring.hash),
    undefined,
    "replaying the expired invitation must not accept it",
  );
  const [outsiderMembership] = await database.select({
    id: organizationMemberships.id,
    status: organizationMemberships.status,
  }).from(organizationMemberships)
    .where(and(
      eq(organizationMemberships.organizationId, organizationId),
      eq(organizationMemberships.userId, fixture.userIds.outsider),
    ));
  assert.equal(outsiderMembership, undefined);
  const replayAudits = await pool.query(
    `SELECT action, actor_type, actor_user_id
       FROM opportunity_audit_events
      WHERE organization_id = $1
        AND details->>'invitationId' = $2
        AND action IN ('organization_invitation_expired', 'organization_invitation_accepted')`,
    [organizationId, expiring.invitation!.id],
  );
  assert.deepEqual(replayAudits.rows, [{
    action: "organization_invitation_expired",
    actor_type: "system",
    actor_user_id: null,
  }]);
});

test("invitation row and audit are rolled back when the human audit insert fails", async (t) => {
  const fixture = await fixtureFor(t);
  const organizationId = fixture.organizationIds.primary;
  const removeTrigger = await installAuditFailureTrigger("organization_invitation_created");
  try {
    await assert.rejects(
      membershipStorage.createInvitation(
        fixture.userIds.owner,
        organizationId,
        {
          ...invitationStorageInput(
            fixture.emails.recipient,
            new Date(Date.now() + 60_000),
          ),
        },
      ),
      (error) => causedByMessage(error, "synthetic audit failure"),
    );
  } finally {
    await removeTrigger();
  }

  const invitations = await database.select({ id: organizationInvitations.id })
    .from(organizationInvitations)
    .where(and(
      eq(organizationInvitations.organizationId, organizationId),
      eq(organizationInvitations.email, fixture.emails.recipient),
    ));
  assert.equal(invitations.length, 0);
  const auditRows = await database.select({ id: opportunityAuditEvents.id })
    .from(opportunityAuditEvents)
    .where(and(
      eq(opportunityAuditEvents.organizationId, organizationId),
      eq(opportunityAuditEvents.action, "organization_invitation_created"),
    ));
  assert.equal(auditRows.length, 0);
});

test("evidence submission and organization status roll back when its audit insert fails", async (t) => {
  const fixture = await fixtureFor(t);
  const organizationId = fixture.organizationIds.primary;
  const removeTrigger = await installAuditFailureTrigger("organization_evidence_submitted");
  try {
    await assert.rejects(
      organizationStorage.submitOrganizationEvidence(
        fixture.userIds.owner,
        organizationId,
        evidenceInput(),
      ),
      (error) => causedByMessage(error, "synthetic audit failure"),
    );
  } finally {
    await removeTrigger();
  }

  const evidenceRows = await database.select({ id: organizationEvidenceSubmissions.id })
    .from(organizationEvidenceSubmissions)
    .where(eq(organizationEvidenceSubmissions.organizationId, organizationId));
  assert.equal(evidenceRows.length, 0);
  const [organization] = await database.select({ evidenceStatus: organizations.evidenceStatus })
    .from(organizations).where(eq(organizations.id, organizationId));
  assert.equal(organization.evidenceStatus, "unverified");
  const auditRows = await database.select({ id: opportunityAuditEvents.id })
    .from(opportunityAuditEvents)
    .where(and(
      eq(opportunityAuditEvents.organizationId, organizationId),
      eq(opportunityAuditEvents.action, "organization_evidence_submitted"),
    ));
  assert.equal(auditRows.length, 0);
});

test("evidence authorization, expiry, organization scope and concurrent review are transactional", async (t) => {
  const fixture = await fixtureFor(t);
  const organizationId = fixture.organizationIds.primary;
  const otherOrganizationId = fixture.organizationIds.other;
  const submission = await organizationStorage.submitOrganizationEvidence(
    fixture.userIds.owner,
    organizationId,
    evidenceInput(),
  );
  assert.equal(submission.kind, "ok");
  if (submission.kind !== "ok") return;

  assert.deepEqual(
    await organizationStorage.submitOrganizationEvidence(
      fixture.userIds.outsider,
      organizationId,
      evidenceInput(),
    ),
    { kind: "not_found" },
  );
  assert.equal(
    await organizationStorage.listOrganizationEvidence(
      fixture.userIds.owner,
      otherOrganizationId,
      20,
    ),
    undefined,
  );

  const selfReview = await organizationStorage.reviewOrganizationEvidence(
    fixture.userIds.owner,
    submission.evidence.id,
    evidenceReviewInput("verified"),
  );
  assert.deepEqual(selfReview, { kind: "organization_member" });

  const submissionRace = await runConcurrentAtDatabaseBarrier(
    [{ table: "organizations", id: organizationId }],
    ["FOR UPDATE", "FOR UPDATE"],
    () => [
      organizationStorage.submitOrganizationEvidence(
        fixture.userIds.owner,
        organizationId,
        evidenceInput(),
      ),
      organizationStorage.submitOrganizationEvidence(
        fixture.userIds.administrator,
        organizationId,
        evidenceInput(),
      ),
    ],
  );
  const parallelSubmissions = submissionRace.results;
  assert.equal(parallelSubmissions.filter((result) => result.kind === "ok").length, 0);
  assert.ok(parallelSubmissions.every((result) => result.kind === "conflict"));
  const activeEvidence = await database.select({ id: organizationEvidenceSubmissions.id })
    .from(organizationEvidenceSubmissions)
    .where(and(
      eq(organizationEvidenceSubmissions.organizationId, organizationId),
      inArray(organizationEvidenceSubmissions.status, ["submitted", "under_review"]),
    ));
  assert.deepEqual(activeEvidence.map((row: { id: number }) => row.id), [submission.evidence.id]);

  const reviewRace = await runConcurrentAtDatabaseBarrier(
    [{ table: "organization_evidence_submissions", id: submission.evidence.id }],
    ["FOR UPDATE", "FOR UPDATE"],
    () => [
      organizationStorage.reviewOrganizationEvidence(
        fixture.userIds.reviewer,
        submission.evidence.id,
        evidenceReviewInput("verified"),
      ),
      organizationStorage.reviewOrganizationEvidence(
        fixture.userIds.outsider,
        submission.evidence.id,
        evidenceReviewInput("rejected", "Synthetic rejection for authorization isolation"),
      ),
    ],
  );
  const competingReviews = reviewRace.results;
  assert.equal(competingReviews.filter((result) => result.kind === "ok").length, 1);
  assert.equal(competingReviews.filter((result) => result.kind === "conflict").length, 1);

  const [afterReview] = await database.select()
    .from(organizationEvidenceSubmissions)
    .where(eq(organizationEvidenceSubmissions.id, submission.evidence.id));
  assert.ok(["verified", "rejected"].includes(afterReview.status));
  const reviewAudits = await database.select({ id: opportunityAuditEvents.id })
    .from(opportunityAuditEvents)
    .where(and(
      eq(opportunityAuditEvents.organizationId, organizationId),
      eq(opportunityAuditEvents.action, "organization_evidence_reviewed"),
    ));
  assert.equal(reviewAudits.length, 1);

  const expirySubmission = await organizationStorage.submitOrganizationEvidence(
    fixture.userIds.owner,
    organizationId,
    evidenceInput(),
  );
  assert.equal(expirySubmission.kind, "ok");
  if (expirySubmission.kind !== "ok") return;
  assert.equal(
    (await organizationStorage.reviewOrganizationEvidence(
      fixture.userIds.reviewer,
      expirySubmission.evidence.id,
      evidenceReviewInput("verified"),
    )).kind,
    "ok",
  );
  await database.update(organizationEvidenceSubmissions)
    .set({ expiresAt: new Date(Date.now() - 1000) })
    .where(eq(organizationEvidenceSubmissions.id, expirySubmission.evidence.id));
  assert.equal(
    (await organizationStorage.reviewOrganizationEvidence(
      fixture.userIds.reviewer,
      expirySubmission.evidence.id,
      evidenceReviewInput("expired"),
    )).kind,
    "ok",
  );
});

test("event/content storage preserves identity, isolates organizations, and gates moderation/publication", async (t) => {
  const fixture = await fixtureFor(t);
  const organizationId = fixture.organizationIds.primary;
  const otherOrganizationId = fixture.organizationIds.other;

  const event = await organizationStorage.createOrganizationEvent(
    fixture.userIds.eventManager,
    organizationId,
    eventInput(),
  );
  assert.ok(event);
  assert.equal(event.organizerId, fixture.userIds.eventManager);
  assert.equal(event.status, "pending");

  assert.equal(
    await organizationStorage.deleteOrganizationEvent(
      fixture.userIds.otherEventManager,
      otherOrganizationId,
      event.id,
    ),
    undefined,
  );
  const [eventAfterCrossOrganizationDelete] = await database.select({ id: events.id })
    .from(events).where(eq(events.id, event.id));
  assert.ok(eventAfterCrossOrganizationDelete);

  assert.equal(
    await organizationStorage.updateOrganizationEvent(
      fixture.userIds.otherEventManager,
      otherOrganizationId,
      event.id,
      partialEventUpdateInput("Cross-organization modification"),
    ),
    undefined,
  );
  const updatedEvent = await organizationStorage.updateOrganizationEvent(
    fixture.userIds.eventManager,
    organizationId,
    event.id,
    { title: "Updated synthetic event" },
  );
  assert.equal(updatedEvent?.status, "pending");
  assert.equal(updatedEvent?.organizerId, fixture.userIds.eventManager);

  const item = await organizationStorage.createOrganizationContent(
    fixture.userIds.contentManager,
    organizationId,
    contentInput(),
  );
  assert.ok(item);
  assert.equal(item.authorId, fixture.userIds.contentManager);
  assert.equal(item.isPublished, false);

  assert.equal(
    await organizationStorage.updateOrganizationContent(
      fixture.userIds.otherContentManager,
      otherOrganizationId,
      item.id,
      partialContentUpdateInput("Cross-organization content modification"),
    ),
    undefined,
  );
  assert.equal(
    await organizationStorage.deleteOrganizationContent(
      fixture.userIds.otherContentManager,
      otherOrganizationId,
      item.id,
    ),
    undefined,
  );
  const [contentAfterCrossOrganizationDelete] = await database.select({ id: content.id })
    .from(content).where(eq(content.id, item.id));
  assert.ok(contentAfterCrossOrganizationDelete);

  assert.equal(
    await organizationStorage.updateOrganizationContent(
      fixture.userIds.owner,
      organizationId,
      item.id,
      partialContentUpdateInput("Non-author owner edit"),
    ),
    undefined,
  );
  assert.equal(
    await organizationStorage.setOrganizationContentPublished(
      fixture.userIds.owner,
      organizationId,
      item.id,
      true,
    ),
    undefined,
  );
  assert.equal(
    await organizationStorage.setOrganizationContentPublished(
      fixture.userIds.contentManager,
      organizationId,
      item.id,
      true,
    ),
    undefined,
    "pending content cannot be published",
  );

  await database.update(content).set({
    status: "approved",
    moderatedBy: fixture.userIds.reviewer,
    moderatedAt: new Date(),
  }).where(eq(content.id, item.id));
  assert.equal(
    await organizationStorage.setOrganizationContentPublished(
      fixture.userIds.contentManager,
      organizationId,
      item.id,
      true,
    ),
    true,
  );
  assert.equal(
    await organizationStorage.deleteOrganizationContent(
      fixture.userIds.contentManager,
      organizationId,
      item.id,
    ),
    true,
  );
  const [unpublished] = await database.select({ isPublished: content.isPublished })
    .from(content).where(eq(content.id, item.id));
  assert.equal(unpublished.isPublished, false);

  assert.equal(
    await organizationStorage.deleteOrganizationEvent(
      fixture.userIds.eventManager,
      organizationId,
      event.id,
    ),
    true,
  );
  const [archived] = await database.select({ isActive: events.isActive })
    .from(events).where(eq(events.id, event.id));
  assert.equal(archived.isActive, false);

  await database.delete(opportunityAuditEvents)
    .where(eq(opportunityAuditEvents.organizationId, organizationId));
  await database.delete(organizations).where(eq(organizations.id, organizationId));
  const [orphanedEvent] = await database.select({
    organizationId: events.organizationId,
    organizerId: events.organizerId,
  }).from(events).where(eq(events.id, event.id));
  const [orphanedContent] = await database.select({
    organizationId: content.organizationId,
    authorId: content.authorId,
  }).from(content).where(eq(content.id, item.id));
  assert.equal(orphanedEvent.organizationId, null);
  assert.equal(orphanedEvent.organizerId, fixture.userIds.eventManager);
  assert.equal(orphanedContent.organizationId, null);
  assert.equal(orphanedContent.authorId, fixture.userIds.contentManager);
});

test("profile updates are allowlisted, atomic with audit, and concurrent publication changes do not clobber fields", async (t) => {
  const fixture = await fixtureFor(t);
  const organizationId = fixture.organizationIds.primary;
  const updated = await organizationStorage.updateOrganizationProfile(
    fixture.userIds.owner,
    organizationId,
    organizationProfileUpdateInput("Synthetic updated description"),
  );
  assert.equal(updated?.description, "Synthetic updated description");
  const profileAudits = await database.select({ id: opportunityAuditEvents.id })
    .from(opportunityAuditEvents)
    .where(and(
      eq(opportunityAuditEvents.organizationId, organizationId),
      eq(opportunityAuditEvents.action, "organization_profile_updated"),
    ));
  assert.equal(profileAudits.length, 1);

  const invalidMassAssignment = {
    description: "Must not apply",
    createdBy: fixture.userIds.member,
    publicProfileEnabled: true,
  };
  assert.equal(
    await organizationStorage.updateOrganizationProfile(
      fixture.userIds.owner,
      organizationId,
      invalidMassAssignment,
    ),
    undefined,
  );

  const removeTrigger = await installAuditFailureTrigger("organization_profile_updated");
  try {
    await assert.rejects(
      organizationStorage.updateOrganizationProfile(
        fixture.userIds.owner,
        organizationId,
        organizationProfileUpdateInput("Must roll back"),
      ),
      (error) => causedByMessage(error, "synthetic audit failure"),
    );
    const [afterFailure] = await database.select({ description: organizations.description })
      .from(organizations).where(eq(organizations.id, organizationId));
    assert.equal(afterFailure.description, "Synthetic updated description");
  } finally {
    await removeTrigger();
  }

  type ProfileRaceResult = {
    kind: "publication" | "profile";
    status: Awaited<ReturnType<typeof organizationStorage.setPublicOrganizationProfile>> | undefined;
    profile: Awaited<ReturnType<typeof organizationStorage.updateOrganizationProfile>> | undefined;
  };
  const profileRace = await runConcurrentAtDatabaseBarrier(
    [{ table: "organizations", id: organizationId }],
    ["FOR UPDATE", 'UPDATE "organizations"'],
    () => [
      organizationStorage.setPublicOrganizationProfile(
        fixture.userIds.owner,
        organizationId,
        true,
      ).then((status): ProfileRaceResult => ({ kind: "publication", status, profile: undefined })),
      organizationStorage.updateOrganizationProfile(
        fixture.userIds.administrator,
        organizationId,
        organizationProfileCityInput("Synthetic City"),
      ).then((profile): ProfileRaceResult => ({ kind: "profile", status: undefined, profile })),
    ],
  );
  const [publication, profile] = profileRace.results;
  assert.equal(publication.kind, "publication");
  assert.equal(profile.kind, "profile");
  assert.equal(publication.status, true);
  assert.ok(profile.profile);
  assert.equal(profile.profile.headquartersCity, "Synthetic City");
  const [finalOrganization] = await database.select({
    description: organizations.description,
    headquartersCity: organizations.headquartersCity,
    publicProfileEnabled: organizations.publicProfileEnabled,
  }).from(organizations).where(eq(organizations.id, organizationId));
  assert.deepEqual(finalOrganization, {
    description: "Synthetic updated description",
    headquartersCity: "Synthetic City",
    publicProfileEnabled: true,
  });
});
