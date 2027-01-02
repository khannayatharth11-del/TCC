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
  jobs,
  opportunityApplications,
  opportunityApplicationNotes,
  professionalProfiles,
  users,
} from "@shared/schema";
import {
  createOrganizationSchema,
  opportunityInputSchema,
} from "@shared/schema";
import type { OpportunityInput } from "@shared/schema";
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
import { toPublicProfessionalProfile } from "./professional-profile-policy";

const { target } = parseIntegrationTestEntryTarget(process.env);
Object.assign(process.env, disposableDatabaseEnvironment(target));

type TestFixture = Awaited<ReturnType<typeof createFixture>>;

let database: any;
let pool: import("pg").Pool;
let organizationStorage: typeof import("./opportunity-storage").opportunityStorage;
let membershipStorage: typeof import("./organization-membership-storage").organizationMembershipStorage;
let professionalStorage: import("./storage").DatabaseStorage;
let resolveOrganizationPermission: typeof import("./organization-permissions").resolveOrganizationPermission;
let expireInvitation: typeof import("./organization-invitation-expiry").expireInvitation;
let purgeExpiredOpportunityApplications: typeof import("./opportunity-storage").purgeExpiredOpportunityApplications;

before(async () => {
  const [
    { db, pool: databasePool },
    opportunityModule,
    membershipModule,
    permissionsModule,
    expiryModule,
    storageModule,
  ] = await Promise.all([
      import("./db"),
      import("./opportunity-storage"),
      import("./organization-membership-storage"),
      import("./organization-permissions"),
      import("./organization-invitation-expiry"),
      import("./storage"),
    ]);
  if (!db || !databasePool) throw new Error("PostgreSQL application storage did not initialize");
  database = db;
  pool = databasePool;
  organizationStorage = opportunityModule.opportunityStorage;
  purgeExpiredOpportunityApplications = opportunityModule.purgeExpiredOpportunityApplications;
  membershipStorage = membershipModule.organizationMembershipStorage;
  professionalStorage = new storageModule.DatabaseStorage();
  resolveOrganizationPermission = permissionsModule.resolveOrganizationPermission;
  expireInvitation = expiryModule.expireInvitation;

  const targetResult = await pool.query(
    "SELECT current_database() AS database_name, current_user AS role_name",
  );
  assert.equal(targetResult.rows[0]?.database_name, target.databaseName);
  assert.equal(targetResult.rows[0]?.role_name, target.username);

  const activityTracking = await pool.query(
    "SELECT setting::integer AS bytes FROM pg_settings WHERE name = 'track_activity_query_size'",
  );
  const activityQueryBytes = Number(activityTracking.rows[0]?.bytes);
  assert.ok(Number.isSafeInteger(activityQueryBytes) && activityQueryBytes > 0);
  console.log(`POSTGRES_ACTIVITY_QUERY_BYTES=${activityQueryBytes}`);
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

  const additionalOrganizationIds = new Set<string>();
  const fixture = {
    userIds,
    emails,
    organizationIds,
    async cleanup() {
      const organizationsToClean = Array.from(
        new Set([
          ...Object.values(organizationIds),
          ...Array.from(additionalOrganizationIds),
        ]),
      );
      const usersToClean = Object.values(userIds);
      await database.delete(opportunityAuditEvents).where(or(
        inArray(opportunityAuditEvents.organizationId, organizationsToClean),
        inArray(opportunityAuditEvents.actorUserId, usersToClean),
      ));
      await database.delete(opportunityApplications).where(or(
        inArray(opportunityApplications.organizationId, organizationsToClean),
        inArray(opportunityApplications.candidateUserId, usersToClean),
      ));
      await database.delete(jobs).where(inArray(jobs.organizationId, organizationsToClean));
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
    trackOrganization(id: string) {
      additionalOrganizationIds.add(id);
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
    | "organization_evidence_submitted"
    | "application_status_changed",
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

function hasSqlState(error: unknown, sqlState: string): boolean {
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
        current.code === sqlState
      ) {
        return true;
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
  return false;
}

function opportunityInput(
  title: string,
  overrides: Partial<OpportunityInput> = {},
): OpportunityInput {
  return opportunityInputSchema.parse({
    title,
    description: "Synthetic defensive engineering opportunity for PostgreSQL integration verification.",
    responsibilities: "Investigate, document and improve defensive engineering workflows.",
    requiredSkills: ["Incident Response"],
    preferredSkills: ["Threat Hunting"],
    experienceRequirements: "Practical defensive engineering experience.",
    type: "full-time",
    workType: "remote",
    level: "mid",
    location: "Delhi",
    salary: null,
    applicationDeadline: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
    applicationInstructions: "Submit through the application workflow.",
    specialization: "Cloud Security",
    ...overrides,
  });
}

function assertId(value: unknown): asserts value is { id: string | number } {
  assert.ok(value && typeof value === "object" && "id" in value);
  assert.ok(typeof value.id === "string" || typeof value.id === "number");
}

function assertOrganization(value: unknown): asserts value is {
  id: string;
  name: string;
  createdBy: string;
} {
  assert.ok(value && typeof value === "object" && "id" in value && "name" in value && "createdBy" in value);
  assert.equal(typeof value.id, "string");
  assert.equal(typeof value.name, "string");
  assert.equal(typeof value.createdBy, "string");
}

function assertEmployerOrganizationSummary(value: unknown): asserts value is {
  id: string;
  name: string;
  website: string | null;
  evidenceStatus: string;
  permissions: Record<string, unknown>;
} {
  assert.ok(
    value &&
    typeof value === "object" &&
    "id" in value &&
    "name" in value &&
    "website" in value &&
    "evidenceStatus" in value &&
    "permissions" in value,
  );
  assert.equal(typeof value.id, "string");
  assert.equal(typeof value.name, "string");
  assert.ok(value.website === null || typeof value.website === "string");
  assert.equal(typeof value.evidenceStatus, "string");
  assert.ok(value.permissions && typeof value.permissions === "object");
}

function assertPublicOrganizationSearch(value: unknown): asserts value is {
  organizations: Array<{ id: string; name: string }>;
  hasMore: boolean;
} {
  assert.ok(value && typeof value === "object" && "organizations" in value && "hasMore" in value);
  assert.ok(Array.isArray(value.organizations));
  assert.equal(typeof value.hasMore, "boolean");
  for (const organization of value.organizations) {
    assert.ok(organization && typeof organization === "object" && "id" in organization && "name" in organization);
    assert.equal(typeof organization.id, "string");
    assert.equal(typeof organization.name, "string");
  }
}

async function getInvitation(id: string) {
  const [invitation] = await database.select().from(organizationInvitations)
    .where(eq(organizationInvitations.id, id)).limit(1);
  return invitation;
}

type BarrierTable = "organizations" | "organization_invitations" | "organization_evidence_submissions" | "jobs";

interface DatabaseBarrierTarget {
  table: BarrierTable;
  id: string | number;
}

const databaseBarrierTimeoutMs = 5000;
const databaseBarrierDiagnosticOverheadMs = 1000;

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
          const candidatePids = Array.from(
            new Set(candidates.map((candidate) => Number(candidate.pid))),
          );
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
      return Array.from(observedPids);
    },
    diagnosticSnapshot() {
      return diagnostic;
    },
    async cancelOperations(backendPids) {
      const uniquePids = Array.from(new Set(backendPids))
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
    outerTimeoutMs?: number;
  },
) {
  return runConcurrentOperationsAtPostgresBarrier(
    createDatabaseBarrierController(lockTargets, expectedQueries),
    expectedQueries.length,
    startOperations,
    {
      timeoutMs: options?.outerTimeoutMs ?? databaseBarrierTimeoutMs,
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

test("M1.6 denied organization access persists safe audit", async (t) => {
  const fixture = await fixtureFor(t);
  const organizationId = fixture.organizationIds.primary;
  const denied = await organizationStorage.createOrganizationEvent(
    fixture.userIds.recruiter,
    organizationId,
    eventInput(),
  );
  assert.equal(denied, undefined);

  const eventCount = await database.select({ id: events.id })
    .from(events)
    .where(and(
      eq(events.organizationId, organizationId),
      eq(events.organizerId, fixture.userIds.recruiter),
    ));
  assert.equal(eventCount.length, 0);

  const auditResult = await pool.query<{
    actor_type: string;
    actor_user_id: string | null;
    organization_id: string | null;
    action: string;
    details: Record<string, unknown>;
  }>(
    `SELECT actor_type, actor_user_id, organization_id, action, details
       FROM opportunity_audit_events
      WHERE organization_id = $1
        AND actor_user_id = $2
        AND action = 'organization_access_denied'
        AND details->>'permission' = 'organization.events.manage'`,
    [organizationId, fixture.userIds.recruiter],
  );
  assert.equal(auditResult.rows.length, 1);
  assert.deepEqual(auditResult.rows[0], {
    actor_type: "user",
    actor_user_id: fixture.userIds.recruiter,
    organization_id: organizationId,
    action: "organization_access_denied",
    details: { permission: "organization.events.manage" },
  });
  assert.equal(JSON.stringify(auditResult.rows[0]?.details).includes("token"), false);
  assert.equal(JSON.stringify(auditResult.rows[0]?.details).includes("password"), false);
});

test("M1.5 opportunities persist, authorize, transition and discover with independent filters", async (t) => {
  const fixture = await fixtureFor(t);
  const owner = fixture.userIds.owner;
  const owner2 = fixture.userIds.owner2;
  const member = fixture.userIds.member;
  const suffix = randomUUID();
  const eligibleOrgName = `M1.5 Eligible ${suffix}`;
  const decoyOrgName = `M1.5 Decoy ${suffix}`;
  const eligibleOrg = await organizationStorage.createOrganization(
    owner,
    createOrganizationSchema.parse({ name: eligibleOrgName }),
  );
  assert.ok(eligibleOrg);
  assertOrganization(eligibleOrg);
  fixture.trackOrganization(eligibleOrg.id);
  const decoyOrg = await organizationStorage.createOrganization(
    owner2,
    createOrganizationSchema.parse({ name: decoyOrgName }),
  );
  assert.ok(decoyOrg);
  assertOrganization(decoyOrg);
  fixture.trackOrganization(decoyOrg.id);
  const employerOrganizations = await organizationStorage.listEmployerOrganizations(owner);
  assert.ok(employerOrganizations.some((organization: unknown) => {
    assertEmployerOrganizationSummary(organization);
    return organization.id === eligibleOrg.id &&
      organization.name === eligibleOrgName &&
      organization.permissions.canManageOpportunities === true;
  }));
  assert.equal(employerOrganizations.some((organization: unknown) => {
    assertEmployerOrganizationSummary(organization);
    return organization.id === decoyOrg.id;
  }), false);
  const decoyEmployerOrganizations = await organizationStorage.listEmployerOrganizations(owner2);
  assert.ok(decoyEmployerOrganizations.some((organization: unknown) => {
    assertEmployerOrganizationSummary(organization);
    return organization.id === decoyOrg.id &&
      organization.name === decoyOrgName &&
      organization.permissions.canManageOpportunities === true;
  }));
  assert.equal(decoyEmployerOrganizations.some((organization: unknown) => {
    assertEmployerOrganizationSummary(organization);
    return organization.id === eligibleOrg.id;
  }), false);

  const createEligible = await organizationStorage.createOpportunity(
    owner,
    eligibleOrg.id,
    opportunityInput(`M1.5 Eligible ${suffix}`, {
      requiredSkills: ["Incident Response"],
      specialization: "Cloud Security",
      level: "mid",
      type: "full-time",
      workType: "remote",
      location: "Delhi",
    }),
  );
  assert.ok(createEligible);
  assertId(createEligible);
  assert.equal(createEligible.publicationStatus, "draft");
  assert.equal(createEligible.moderationStatus, "pending");
  assert.equal(createEligible.isActive, false);
  assert.equal(
    await organizationStorage.transitionOpportunity(owner, createEligible.id, "closed"),
    undefined,
  );
  assert.ok(
    await organizationStorage.transitionOpportunity(owner, createEligible.id, "published"),
  );
  await database.update(jobs).set({
    status: "approved",
    isActive: true,
    publicationStatus: "published",
    publishedAt: new Date(),
  }).where(eq(jobs.id, createEligible.id));
  const eligiblePublic = await organizationStorage.getPublicOpportunity(createEligible.id);
  assert.ok(eligiblePublic);
  assert.equal(eligiblePublic.title, `M1.5 Eligible ${suffix}`);
  assert.equal(eligiblePublic.organizationId, eligibleOrg.id);
  assert.equal(eligiblePublic.company, eligibleOrgName);

  const updated = await organizationStorage.updateOpportunity(owner, createEligible.id, {
    title: `M1.5 Updated ${suffix}`,
    location: "Bangalore",
  });
  assert.ok(updated);
  assert.equal(updated.title, `M1.5 Updated ${suffix}`);
  assert.equal(updated.location, "Bangalore");
  assert.equal(updated.description, "Synthetic defensive engineering opportunity for PostgreSQL integration verification.");
  assert.equal(updated.moderationStatus, "pending");
  const restored = await organizationStorage.updateOpportunity(owner, createEligible.id, {
    location: "Delhi",
  });
  assert.ok(restored);
  assert.equal(restored.location, "Delhi");
  assert.equal(restored.moderationStatus, "pending");
  await database.update(jobs).set({
    status: "approved",
    isActive: true,
    publicationStatus: "published",
  }).where(eq(jobs.id, createEligible.id));
  assert.equal(
    await organizationStorage.updateOpportunity(member, createEligible.id, { title: "Forbidden" }),
    undefined,
  );
  assert.equal(
    await organizationStorage.createOpportunity(
      owner,
      fixture.organizationIds.other,
      opportunityInput(`M1.5 Cross Org ${suffix}`),
    ),
    undefined,
  );

  const createDecoy = async (
    title: string,
    overrides: Record<string, unknown>,
  ) => {
    const opportunity = await organizationStorage.createOpportunity(
      owner2,
      decoyOrg.id,
      opportunityInput(title, overrides),
    );
    assert.ok(opportunity);
    assertId(opportunity);
    assert.ok(
      await organizationStorage.transitionOpportunity(owner2, opportunity.id, "published"),
    );
    await database.update(jobs).set({
      status: "approved",
      isActive: true,
      publicationStatus: "published",
      publishedAt: new Date(),
    }).where(eq(jobs.id, opportunity.id));
    return opportunity;
  };
  const decoySpec = await createDecoy(`M1.5 Decoy Spec ${suffix}`, {
    requiredSkills: ["Incident Response"],
    specialization: "Network Security",
    level: "mid",
    workType: "remote",
    location: "Delhi",
  });
  const decoyLevel = await createDecoy(`M1.5 Decoy Level ${suffix}`, {
    requiredSkills: ["Incident Response"],
    specialization: "Cloud Security",
    level: "senior",
    workType: "remote",
    location: "Delhi",
  });
  const decoyWork = await createDecoy(`M1.5 Decoy Work ${suffix}`, {
    requiredSkills: ["Incident Response"],
    specialization: "Cloud Security",
    level: "mid",
    workType: "onsite",
    location: "Delhi",
  });
  const decoyLocation = await createDecoy(`M1.5 Decoy Location ${suffix}`, {
    requiredSkills: ["Incident Response"],
    specialization: "Cloud Security",
    level: "mid",
    workType: "remote",
    location: "Mumbai",
  });
  const decoyOrgOpportunity = await createDecoy(`M1.5 Decoy Org ${suffix}`, {
    requiredSkills: ["Incident Response"],
    specialization: "Cloud Security",
    level: "mid",
    workType: "remote",
    location: "Delhi",
  });
  const decoySkill = await organizationStorage.createOpportunity(
    owner,
    eligibleOrg.id,
    opportunityInput(`M1.5 Decoy Skill ${suffix}`, {
    requiredSkills: ["Other Skill"],
    specialization: "Cloud Security",
    level: "mid",
    workType: "remote",
    location: "Delhi",
    }),
  );
  assert.ok(decoySkill);
  assert.ok(
    await organizationStorage.transitionOpportunity(owner, decoySkill.id, "published"),
  );
  await database.update(jobs).set({
    status: "approved",
    isActive: true,
    publicationStatus: "published",
    publishedAt: new Date(),
  }).where(eq(jobs.id, decoySkill.id));

  const combined = await organizationStorage.searchPublicOpportunities({
    skill: "Incident Response",
    specialization: "Cloud",
    level: "mid",
    type: "full-time",
    workType: "remote",
    location: "Delhi",
    organization: eligibleOrgName,
    sort: "newest",
    limit: 20,
    offset: 0,
  });
  assert.deepEqual(combined.map((opportunity) => opportunity.id), [createEligible.id]);

  const specializationCloud = await organizationStorage.searchPublicOpportunities({
    specialization: "Cloud",
    sort: "newest",
    limit: 20,
    offset: 0,
  });
  assert.ok(specializationCloud.some((opportunity) => opportunity.id === createEligible.id));
  assert.ok(specializationCloud.some((opportunity) => opportunity.id === decoyLevel.id));
  assert.ok(specializationCloud.some((opportunity) => opportunity.id === decoyWork.id));
  assert.ok(specializationCloud.some((opportunity) => opportunity.id === decoyLocation.id));
  assert.ok(specializationCloud.some((opportunity) => opportunity.id === decoyOrgOpportunity.id));
  assert.ok(specializationCloud.some((opportunity) => opportunity.id === decoySkill.id));
  assert.equal(specializationCloud.some((opportunity) => opportunity.id === decoySpec.id), false);
  const specializationNetwork = await organizationStorage.searchPublicOpportunities({
    specialization: "Network",
    sort: "newest",
    limit: 20,
    offset: 0,
  });
  assert.deepEqual(specializationNetwork.map((opportunity) => opportunity.id), [decoySpec.id]);

  const levelMid = await organizationStorage.searchPublicOpportunities({
    level: "mid",
    sort: "newest",
    limit: 20,
    offset: 0,
  });
  assert.ok(levelMid.some((opportunity) => opportunity.id === createEligible.id));
  assert.ok(levelMid.some((opportunity) => opportunity.id === decoySpec.id));
  assert.ok(levelMid.some((opportunity) => opportunity.id === decoyWork.id));
  assert.ok(levelMid.some((opportunity) => opportunity.id === decoyLocation.id));
  assert.ok(levelMid.some((opportunity) => opportunity.id === decoyOrgOpportunity.id));
  assert.ok(levelMid.some((opportunity) => opportunity.id === decoySkill.id));
  assert.equal(levelMid.some((opportunity) => opportunity.id === decoyLevel.id), false);
  const levelSenior = await organizationStorage.searchPublicOpportunities({
    level: "senior",
    sort: "newest",
    limit: 20,
    offset: 0,
  });
  assert.deepEqual(levelSenior.map((opportunity) => opportunity.id), [decoyLevel.id]);

  const workRemote = await organizationStorage.searchPublicOpportunities({
    workType: "remote",
    sort: "newest",
    limit: 20,
    offset: 0,
  });
  assert.ok(workRemote.some((opportunity) => opportunity.id === createEligible.id));
  assert.ok(workRemote.some((opportunity) => opportunity.id === decoySpec.id));
  assert.ok(workRemote.some((opportunity) => opportunity.id === decoyLevel.id));
  assert.ok(workRemote.some((opportunity) => opportunity.id === decoyLocation.id));
  assert.ok(workRemote.some((opportunity) => opportunity.id === decoyOrgOpportunity.id));
  assert.ok(workRemote.some((opportunity) => opportunity.id === decoySkill.id));
  assert.equal(workRemote.some((opportunity) => opportunity.id === decoyWork.id), false);
  const workOnsite = await organizationStorage.searchPublicOpportunities({
    workType: "onsite",
    sort: "newest",
    limit: 20,
    offset: 0,
  });
  assert.deepEqual(workOnsite.map((opportunity) => opportunity.id), [decoyWork.id]);

  const locationDelhi = await organizationStorage.searchPublicOpportunities({
    location: "Delhi",
    sort: "newest",
    limit: 20,
    offset: 0,
  });
  assert.ok(locationDelhi.some((opportunity) => opportunity.id === createEligible.id));
  assert.ok(locationDelhi.some((opportunity) => opportunity.id === decoySpec.id));
  assert.ok(locationDelhi.some((opportunity) => opportunity.id === decoyLevel.id));
  assert.ok(locationDelhi.some((opportunity) => opportunity.id === decoyWork.id));
  assert.ok(locationDelhi.some((opportunity) => opportunity.id === decoyOrgOpportunity.id));
  assert.ok(locationDelhi.some((opportunity) => opportunity.id === decoySkill.id));
  assert.equal(locationDelhi.some((opportunity) => opportunity.id === decoyLocation.id), false);
  const locationMumbai = await organizationStorage.searchPublicOpportunities({
    location: "Mumbai",
    sort: "newest",
    limit: 20,
    offset: 0,
  });
  assert.deepEqual(locationMumbai.map((opportunity) => opportunity.id), [decoyLocation.id]);

  const skillIncident = await organizationStorage.searchPublicOpportunities({
    skill: "Incident Response",
    sort: "newest",
    limit: 20,
    offset: 0,
  });
  assert.ok(skillIncident.some((opportunity) => opportunity.id === createEligible.id));
  assert.ok(skillIncident.some((opportunity) => opportunity.id === decoySpec.id));
  assert.ok(skillIncident.some((opportunity) => opportunity.id === decoyLevel.id));
  assert.ok(skillIncident.some((opportunity) => opportunity.id === decoyWork.id));
  assert.ok(skillIncident.some((opportunity) => opportunity.id === decoyLocation.id));
  assert.ok(skillIncident.some((opportunity) => opportunity.id === decoyOrgOpportunity.id));
  assert.equal(skillIncident.some((opportunity) => opportunity.id === decoySkill.id), false);

  const organizationEligible = await organizationStorage.searchPublicOpportunities({
    organization: eligibleOrgName,
    sort: "newest",
    limit: 20,
    offset: 0,
  });
  assert.ok(organizationEligible.some((opportunity) => opportunity.id === createEligible.id));
  assert.ok(organizationEligible.some((opportunity) => opportunity.id === decoySkill.id));
  assert.equal(organizationEligible.some((opportunity) => opportunity.id === decoyOrgOpportunity.id), false);
  const organizationDecoy = await organizationStorage.searchPublicOpportunities({
    organization: decoyOrgName,
    sort: "newest",
    limit: 20,
    offset: 0,
  });
  assert.ok(organizationDecoy.some((opportunity) => opportunity.id === decoyOrgOpportunity.id));
  assert.equal(organizationDecoy.some((opportunity) => opportunity.id === createEligible.id), false);

  const unapproved = await organizationStorage.createOpportunity(
    owner,
    eligibleOrg.id,
    opportunityInput(`M1.5 Unapproved ${suffix}`),
  );
  assert.ok(unapproved);
  assertId(unapproved);
  assert.ok(
    await organizationStorage.transitionOpportunity(owner, unapproved.id, "published"),
  );
  const expired = await organizationStorage.createOpportunity(
    owner,
    eligibleOrg.id,
    opportunityInput(`M1.5 Expired ${suffix}`),
  );
  assert.ok(expired);
  assertId(expired);
  assert.ok(
    await organizationStorage.transitionOpportunity(owner, expired.id, "published"),
  );
  await database.update(jobs).set({
    status: "approved",
    applicationDeadline: new Date(Date.now() - 24 * 60 * 60 * 1000),
  }).where(eq(jobs.id, expired.id));
  const inactive = await organizationStorage.createOpportunity(
    owner,
    eligibleOrg.id,
    opportunityInput(`M1.5 Inactive ${suffix}`),
  );
  assert.ok(inactive);
  assertId(inactive);
  assert.ok(
    await organizationStorage.transitionOpportunity(owner, inactive.id, "published"),
  );
  await database.update(jobs).set({
    status: "approved",
    isActive: false,
    publicationStatus: "published",
    publishedAt: new Date(),
  }).where(eq(jobs.id, inactive.id));
  const closed = await organizationStorage.createOpportunity(
    owner,
    eligibleOrg.id,
    opportunityInput(`M1.5 Closed ${suffix}`),
  );
  assert.ok(closed);
  assertId(closed);
  assert.ok(
    await organizationStorage.transitionOpportunity(owner, closed.id, "published"),
  );
  await database.update(jobs).set({ status: "approved" }).where(eq(jobs.id, closed.id));
  assert.ok(
    await organizationStorage.transitionOpportunity(owner, closed.id, "paused"),
  );
  assert.ok(
    await organizationStorage.transitionOpportunity(owner, closed.id, "published"),
  );
  assert.ok(
    await organizationStorage.transitionOpportunity(owner, closed.id, "closed"),
  );
  assert.ok(
    await organizationStorage.transitionOpportunity(owner, closed.id, "archived"),
  );
  assert.equal(await organizationStorage.getPublicOpportunity(unapproved.id), undefined);
  assert.equal(await organizationStorage.getPublicOpportunity(expired.id), undefined);
  assert.equal(await organizationStorage.getPublicOpportunity(inactive.id), undefined);
  assert.equal(await organizationStorage.getPublicOpportunity(closed.id), undefined);
  for (const hidden of [unapproved, expired, inactive, closed]) {
    const hiddenSearch = await organizationStorage.searchPublicOpportunities({
      q: hidden.title,
      sort: "newest",
      limit: 20,
      offset: 0,
    });
    assert.equal(hiddenSearch.some((opportunity) => opportunity.id === hidden.id), false);
  }

  const pageA = await organizationStorage.createOpportunity(
    owner,
    eligibleOrg.id,
    opportunityInput(`M1.5 Page ${suffix} A`),
  );
  assertId(pageA);
  const pageB = await organizationStorage.createOpportunity(
    owner,
    eligibleOrg.id,
    opportunityInput(`M1.5 Page ${suffix} B`),
  );
  assertId(pageB);
  const pageC = await organizationStorage.createOpportunity(
    owner,
    eligibleOrg.id,
    opportunityInput(`M1.5 Page ${suffix} C`),
  );
  assertId(pageC);
  assert.ok(pageA && pageB && pageC);
  for (const page of [pageA, pageB, pageC]) {
    assert.ok(
      await organizationStorage.transitionOpportunity(owner, page.id, "published"),
    );
    await database.update(jobs).set({
      status: "approved",
      isActive: true,
      publicationStatus: "published",
      publishedAt: new Date(),
    }).where(eq(jobs.id, page.id));
  }
  const pageOne = await organizationStorage.searchPublicOpportunities({
    q: `M1.5 Page ${suffix}`,
    sort: "title",
    limit: 1,
    offset: 0,
  });
  const pageTwo = await organizationStorage.searchPublicOpportunities({
    q: `M1.5 Page ${suffix}`,
    sort: "title",
    limit: 1,
    offset: 1,
  });
  assert.equal(pageOne[0]?.title, `M1.5 Page ${suffix} A`);
  assert.equal(pageTwo[0]?.title, `M1.5 Page ${suffix} B`);

  const [createdAudit] = await database.select({ id: opportunityAuditEvents.id })
    .from(opportunityAuditEvents)
    .where(and(
      eq(opportunityAuditEvents.jobId, createEligible.id),
      eq(opportunityAuditEvents.action, "opportunity_created"),
    ));
  assert.ok(createdAudit);
  const [updatedAudit] = await database.select({ id: opportunityAuditEvents.id })
    .from(opportunityAuditEvents)
    .where(and(
      eq(opportunityAuditEvents.jobId, createEligible.id),
      eq(opportunityAuditEvents.action, "opportunity_updated"),
    ));
  assert.ok(updatedAudit);
  const [lifecycleAudit] = await database.select({ id: opportunityAuditEvents.id })
    .from(opportunityAuditEvents)
    .where(and(
      eq(opportunityAuditEvents.jobId, createEligible.id),
      eq(opportunityAuditEvents.action, "opportunity_lifecycle_changed"),
    ));
  assert.ok(lifecycleAudit);
});
test("M1.6 public organization and evidence projection semantics", async (t) => {
  const fixture = await fixtureFor(t);
  const owner = fixture.userIds.owner;
  const reviewer = fixture.userIds.reviewer;
  const organizationId = fixture.organizationIds.primary;
  const privateOrganizationId = fixture.organizationIds.other;

  assert.equal(
    await organizationStorage.setPublicOrganizationProfile(owner, organizationId, true),
    true,
  );
  const publicProfile = await organizationStorage.getPublicOrganizationProfile(organizationId);
  assert.ok(publicProfile);
  assert.deepEqual(
    Object.keys(publicProfile.organization).sort(),
    [
      "description",
      "evidenceStatus",
      "headquartersCity",
      "headquartersCountry",
      "id",
      "industry",
      "name",
      "organizationType",
      "website",
    ].sort(),
  );
  assert.equal("createdBy" in publicProfile.organization, false);
  assert.equal("publicProfileEnabled" in publicProfile.organization, false);
  assert.equal("membership" in publicProfile.organization, false);
  assert.equal("referenceCode" in publicProfile.organization, false);
  assert.equal("referenceUrl" in publicProfile.organization, false);
  assert.equal("reviewerUserId" in publicProfile.organization, false);

  assert.equal(
    await organizationStorage.getPublicOrganizationProfile(privateOrganizationId),
    undefined,
  );
  const publicDirectory = await organizationStorage.searchPublicOrganizations({
    q: "Synthetic primary",
    limit: 20,
    offset: 0,
  });
  assertPublicOrganizationSearch(publicDirectory);
  assert.ok(publicDirectory.organizations.some((organization) =>
    organization.id === organizationId,
  ));
  const privateDirectory = await organizationStorage.searchPublicOrganizations({
    q: "Synthetic other",
    limit: 20,
    offset: 0,
  });
  assertPublicOrganizationSearch(privateDirectory);
  assert.equal(
    privateDirectory.organizations.some((organization) =>
      organization.id === privateOrganizationId,
    ),
    false,
  );

  const opportunity = await organizationStorage.createOpportunity(
    owner,
    organizationId,
    opportunityInput(`M1.6 Public Opportunity ${randomUUID()}`),
  );
  assert.ok(opportunity);
  assert.ok(
    await organizationStorage.transitionOpportunity(owner, opportunity.id, "published"),
  );
  await database.update(jobs).set({
    status: "approved",
    isActive: true,
    publicationStatus: "published",
    publishedAt: new Date(),
  }).where(eq(jobs.id, opportunity.id));
  const profileWithOpportunity = await organizationStorage.getPublicOrganizationProfile(organizationId);
  assert.ok(profileWithOpportunity);
  assert.ok(profileWithOpportunity.opportunities.some((record) =>
    record.id === opportunity.id && record.company === publicProfile.organization.name,
  ));
  const attributions = await organizationStorage.getPublicOrganizationAttributions([
    organizationId,
    privateOrganizationId,
  ]);
  assert.equal(attributions[organizationId], publicProfile.organization.name);
  assert.equal(attributions[privateOrganizationId], undefined);

  const pendingEvidence = await organizationStorage.submitOrganizationEvidence(
    owner,
    organizationId,
    evidenceInput(),
  );
  assert.equal(pendingEvidence.kind, "ok");
  if (pendingEvidence.kind !== "ok") return;
  const pendingProfile = await organizationStorage.getPublicOrganizationProfile(organizationId);
  assert.ok(pendingProfile);
  assert.equal(pendingProfile.organization.evidenceStatus, "submitted");

  const rejectedEvidence = await organizationStorage.reviewOrganizationEvidence(
    reviewer,
    pendingEvidence.evidence.id,
    evidenceReviewInput("rejected", "Synthetic rejected evidence"),
  );
  assert.equal(rejectedEvidence.kind, "ok");
  const rejectedProfile = await organizationStorage.getPublicOrganizationProfile(organizationId);
  assert.ok(rejectedProfile);
  assert.equal(rejectedProfile.organization.evidenceStatus, "rejected");

  const verifiedEvidence = await organizationStorage.submitOrganizationEvidence(
    owner,
    organizationId,
    evidenceInput(),
  );
  assert.equal(verifiedEvidence.kind, "ok");
  if (verifiedEvidence.kind !== "ok") return;
  assert.equal(
    (await organizationStorage.reviewOrganizationEvidence(
      reviewer,
      verifiedEvidence.evidence.id,
      evidenceReviewInput("verified"),
    )).kind,
    "ok",
  );
  const verifiedProfile = await organizationStorage.getPublicOrganizationProfile(organizationId);
  assert.ok(verifiedProfile);
  assert.equal(verifiedProfile.organization.evidenceStatus, "verified");
  await database.update(organizations).set({
    evidenceExpiresAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
  }).where(eq(organizations.id, organizationId));
  const expiredProfile = await organizationStorage.getPublicOrganizationProfile(organizationId);
  assert.ok(expiredProfile);
  assert.equal(expiredProfile.organization.evidenceStatus, "expired");

  assert.equal(
    await organizationStorage.setPublicOrganizationProfile(owner, organizationId, false),
    false,
  );
  assert.equal(
    await organizationStorage.getPublicOrganizationProfile(organizationId),
    undefined,
  );
});

test("M1.6 organization directory public-only filters and pagination", async (t) => {
  const fixture = await fixtureFor(t);
  const owner = fixture.userIds.owner;
  const owner2 = fixture.userIds.owner2;
  const suffix = randomUUID();
  const createOrg = async (
    actor: string,
    name: string,
  ) => {
    const organization = await organizationStorage.createOrganization(
      actor,
      createOrganizationSchema.parse({ name }),
    );
    assert.ok(organization);
    assertOrganization(organization);
    fixture.trackOrganization(organization.id);
    return organization;
  };
  const eligible = await createOrg(owner, `M1.6 Directory Eligible ${suffix}`);
  const decoyIndustry = await createOrg(owner2, `M1.6 Directory Industry ${suffix}`);
  const decoyType = await createOrg(owner2, `M1.6 Directory Type ${suffix}`);
  const decoyCountry = await createOrg(owner2, `M1.6 Directory Country ${suffix}`);
  const decoyCity = await createOrg(owner2, `M1.6 Directory City ${suffix}`);
  const privateOrg = await createOrg(owner, `M1.6 Directory Private ${suffix}`);
  const pageA = await createOrg(owner, `M1.6 Directory Page ${suffix} A`);
  const pageB = await createOrg(owner, `M1.6 Directory Page ${suffix} B`);
  const pageC = await createOrg(owner, `M1.6 Directory Page ${suffix} C`);

  const publicOrganizations = [
    eligible,
    decoyIndustry,
    decoyType,
    decoyCountry,
    decoyCity,
    pageA,
    pageB,
    pageC,
  ];
  for (const organization of publicOrganizations) {
    assert.equal(
      await organizationStorage.setPublicOrganizationProfile(
        organization.createdBy,
        organization.id,
        true,
      ),
      true,
    );
  }
  await database.update(organizations).set({
    industry: "cloud-security",
    organizationType: "company",
    headquartersCountry: "India",
    headquartersCity: "Delhi",
  }).where(eq(organizations.id, eligible.id));
  await database.update(organizations).set({
    industry: "government-defense",
    organizationType: "company",
    headquartersCountry: "India",
    headquartersCity: "Delhi",
  }).where(eq(organizations.id, decoyIndustry.id));
  await database.update(organizations).set({
    industry: "cloud-security",
    organizationType: "nonprofit",
    headquartersCountry: "India",
    headquartersCity: "Delhi",
  }).where(eq(organizations.id, decoyType.id));
  await database.update(organizations).set({
    industry: "cloud-security",
    organizationType: "company",
    headquartersCountry: "US",
    headquartersCity: "Delhi",
  }).where(eq(organizations.id, decoyCountry.id));
  await database.update(organizations).set({
    industry: "cloud-security",
    organizationType: "company",
    headquartersCountry: "India",
    headquartersCity: "Mumbai",
  }).where(eq(organizations.id, decoyCity.id));
  for (const organization of [pageA, pageB, pageC]) {
    await database.update(organizations).set({
      industry: "cloud-security",
      organizationType: "company",
      headquartersCountry: "India",
      headquartersCity: "Delhi",
    }).where(eq(organizations.id, organization.id));
  }

  const industryCloud = await organizationStorage.searchPublicOrganizations({
    industry: "cloud-security",
    limit: 50,
    offset: 0,
  });
  assertPublicOrganizationSearch(industryCloud);
  assert.ok(industryCloud.organizations.some((organization) => organization.id === eligible.id));
  assert.ok(industryCloud.organizations.some((organization) => organization.id === decoyType.id));
  assert.ok(industryCloud.organizations.some((organization) => organization.id === decoyCountry.id));
  assert.ok(industryCloud.organizations.some((organization) => organization.id === decoyCity.id));
  assert.equal(industryCloud.organizations.some((organization) =>
    organization.id === decoyIndustry.id,
  ), false);
  const industryGovernment = await organizationStorage.searchPublicOrganizations({
    industry: "government-defense",
    limit: 20,
    offset: 0,
  });
  assertPublicOrganizationSearch(industryGovernment);
  assert.deepEqual(industryGovernment.organizations.map((organization) => organization.id), [decoyIndustry.id]);

  const typeCompany = await organizationStorage.searchPublicOrganizations({
    organizationType: "company",
    limit: 50,
    offset: 0,
  });
  assertPublicOrganizationSearch(typeCompany);
  assert.ok(typeCompany.organizations.some((organization) => organization.id === eligible.id));
  assert.ok(typeCompany.organizations.some((organization) => organization.id === decoyIndustry.id));
  assert.ok(typeCompany.organizations.some((organization) => organization.id === decoyCountry.id));
  assert.ok(typeCompany.organizations.some((organization) => organization.id === decoyCity.id));
  assert.equal(typeCompany.organizations.some((organization) =>
    organization.id === decoyType.id,
  ), false);
  const typeNonprofit = await organizationStorage.searchPublicOrganizations({
    organizationType: "nonprofit",
    limit: 20,
    offset: 0,
  });
  assertPublicOrganizationSearch(typeNonprofit);
  assert.deepEqual(typeNonprofit.organizations.map((organization) => organization.id), [decoyType.id]);

  const countryIndia = await organizationStorage.searchPublicOrganizations({
    country: "India",
    limit: 50,
    offset: 0,
  });
  assertPublicOrganizationSearch(countryIndia);
  assert.ok(countryIndia.organizations.some((organization) => organization.id === eligible.id));
  assert.ok(countryIndia.organizations.some((organization) => organization.id === decoyIndustry.id));
  assert.ok(countryIndia.organizations.some((organization) => organization.id === decoyType.id));
  assert.ok(countryIndia.organizations.some((organization) => organization.id === decoyCity.id));
  assert.equal(countryIndia.organizations.some((organization) =>
    organization.id === decoyCountry.id,
  ), false);
  const countryUS = await organizationStorage.searchPublicOrganizations({
    country: "US",
    limit: 20,
    offset: 0,
  });
  assertPublicOrganizationSearch(countryUS);
  assert.deepEqual(countryUS.organizations.map((organization) => organization.id), [decoyCountry.id]);

  const cityDelhi = await organizationStorage.searchPublicOrganizations({
    city: "Delhi",
    limit: 50,
    offset: 0,
  });
  assertPublicOrganizationSearch(cityDelhi);
  assert.ok(cityDelhi.organizations.some((organization) => organization.id === eligible.id));
  assert.ok(cityDelhi.organizations.some((organization) => organization.id === decoyIndustry.id));
  assert.ok(cityDelhi.organizations.some((organization) => organization.id === decoyType.id));
  assert.ok(cityDelhi.organizations.some((organization) => organization.id === decoyCountry.id));
  assert.equal(cityDelhi.organizations.some((organization) =>
    organization.id === decoyCity.id,
  ), false);
  const cityMumbai = await organizationStorage.searchPublicOrganizations({
    city: "Mumbai",
    limit: 20,
    offset: 0,
  });
  assertPublicOrganizationSearch(cityMumbai);
  assert.deepEqual(cityMumbai.organizations.map((organization) => organization.id), [decoyCity.id]);

  const combined = await organizationStorage.searchPublicOrganizations({
    q: eligible.name.toUpperCase(),
    industry: "cloud-security",
    organizationType: "company",
    country: "India",
    city: "Delhi",
    limit: 20,
    offset: 0,
  });
  assertPublicOrganizationSearch(combined);
  assert.deepEqual(combined.organizations.map((organization) => organization.id), [eligible.id]);

  const privateSearch = await organizationStorage.searchPublicOrganizations({
    q: privateOrg.name,
    limit: 20,
    offset: 0,
  });
  assertPublicOrganizationSearch(privateSearch);
  assert.equal(privateSearch.organizations.length, 0);

  const pageTerm = `M1.6 Directory Page ${suffix}`;
  const pageOne = await organizationStorage.searchPublicOrganizations({
    q: pageTerm,
    limit: 1,
    offset: 0,
  });
  assertPublicOrganizationSearch(pageOne);
  const pageTwo = await organizationStorage.searchPublicOrganizations({
    q: pageTerm,
    limit: 1,
    offset: 1,
  });
  assertPublicOrganizationSearch(pageTwo);
  assert.equal(pageOne.organizations[0]?.name, `${pageTerm} A`);
  assert.equal(pageTwo.organizations[0]?.name, `${pageTerm} B`);
  assert.equal(pageOne.hasMore, true);
  assert.equal(pageTwo.hasMore, true);
  const publicProjection = await organizationStorage.searchPublicOrganizations({
    q: eligible.name,
    limit: 20,
    offset: 0,
  });
  assertPublicOrganizationSearch(publicProjection);
  assert.ok(publicProjection.organizations[0]);
  assert.deepEqual(
    Object.keys(publicProjection.organizations[0]).sort(),
    [
      "description",
      "evidenceStatus",
      "headquartersCity",
      "headquartersCountry",
      "id",
      "industry",
      "name",
      "organizationType",
      "website",
    ].sort(),
  );
});

test("professional profiles persist owner-scoped create, read and partial update", async (t) => {
  const fixture = await fixtureFor(t);
  const owner = fixture.userIds.owner;
  const owner2 = fixture.userIds.owner2;

  const created = await professionalStorage.updateProfessionalProfile(owner, {
    headline: "Security analyst",
  });
  assert.equal(created.userId, owner);
  assert.equal(created.headline, "Security analyst");
  assert.equal(created.isDiscoverable, false);
  assert.equal(created.showSkills, false);
  assert.equal(created.showExperience, false);
  assert.equal(created.showEducation, false);
  assert.equal(created.showCertifications, false);
  assert.equal(created.showProjects, false);
  assert.equal(created.showContactInfo, false);
  assert.deepEqual(created.skills, []);
  assert.deepEqual(created.skillSearch, []);
  assert.deepEqual(created.experience, []);
  assert.deepEqual(created.education, []);
  assert.deepEqual(created.certifications, []);
  assert.deepEqual(created.projects, []);

  const ownerRead = await professionalStorage.getProfessionalProfile(owner);
  assert.equal(ownerRead?.headline, "Security analyst");
  const updated = await professionalStorage.updateProfessionalProfile(owner, {
    location: "Delhi",
  });
  assert.equal(updated.headline, "Security analyst");
  assert.equal(updated.location, "Delhi");

  const owner2Created = await professionalStorage.updateProfessionalProfile(owner2, {
    headline: "Second owner",
  });
  assert.equal(owner2Created.userId, owner2);
  assert.equal(owner2Created.headline, "Second owner");
  assert.equal((await professionalStorage.getProfessionalProfile(owner))?.headline, "Security analyst");
  assert.equal((await professionalStorage.getProfessionalProfile(owner2))?.headline, "Second owner");

  await assert.rejects(
    database.insert(professionalProfiles).values({
      userId: owner,
      headline: "Duplicate ownership",
    }),
    (error) => hasSqlState(error, "23505"),
  );
});

test("M1.5 candidate applications persist consent, ownership, duplicate and withdrawal semantics", async (t) => {
  const fixture = await fixtureFor(t);
  const owner = fixture.userIds.owner;
  const candidate = fixture.userIds.recipient;
  const otherCandidate = fixture.userIds.reviewer;
  const organizationId = fixture.organizationIds.primary;

  const opportunity = await organizationStorage.createOpportunity(
    owner,
    organizationId,
    opportunityInput(`M1.5 Candidate Opportunity ${randomUUID()}`),
  );
  assert.ok(opportunity);
  assert.ok(
    await organizationStorage.transitionOpportunity(owner, opportunity.id, "published"),
  );
  await database.update(jobs).set({
    status: "approved",
    isActive: true,
    publicationStatus: "published",
    publishedAt: new Date(),
  }).where(eq(jobs.id, opportunity.id));

  await professionalStorage.updateProfessionalProfile(candidate, {
    headline: "Security candidate",
    bio: "Candidate biography",
    location: "Delhi",
    specialization: "Cloud Security",
    experienceLevel: "mid",
    contactEmail: "candidate-contact@example.test",
    showContactInfo: true,
    skills: [{ name: "Threat Hunting", category: "Detection", description: null }],
    certifications: [{
      name: "Candidate certification",
      issuer: "Example issuer",
      issueDate: null,
      expiryDate: null,
      credentialId: "private-candidate-credential",
      credentialUrl: "https://credentials.example.test/candidate",
      evidenceUrl: "https://evidence.example.test/candidate",
    }],
  });
  const candidateProfile = await organizationStorage.getCandidateApplicationProfile(candidate);
  assert.ok(candidateProfile);
  assert.equal(candidateProfile.headline, "Security candidate");

  const sharedProfile = {
    identity: "Candidate User",
    skills: [{ name: "Threat Hunting", claimStatus: "Self-reported" }],
    certifications: [{ name: "Candidate certification", claimStatus: "Evidence submitted · not reviewed" }],
    contactEmail: "candidate-contact@example.test",
  };
  const applicationInput = {
    jobId: opportunity.id,
    candidateUserId: candidate,
    sharedSections: ["identity", "skills", "certifications", "contactEmail"] as const,
    sharedProfile,
    consentVersion: "m1.5-v1",
  };
  const application = await organizationStorage.createApplication({
    ...applicationInput,
    sharedSections: [...applicationInput.sharedSections],
  });
  assert.ok(application);
  assert.equal(application.candidateUserId, candidate);
  assert.equal(application.organizationId, organizationId);
  assert.equal(application.jobId, opportunity.id);
  assert.equal(application.status, "submitted");
  assert.equal(application.consentVersion, "m1.5-v1");
  assert.deepEqual(application.sharedSections, ["identity", "skills", "certifications", "contactEmail"]);
  assert.deepEqual(application.sharedProfile, sharedProfile);
  assert.equal(
    Math.abs(
      application.retentionExpiresAt.getTime() -
      application.consentAt.getTime() -
      365 * 24 * 60 * 60 * 1000,
    ) < 1000,
    true,
  );

  const candidateList = await organizationStorage.getCandidateApplications(candidate);
  assert.ok(candidateList.some((record) => record.id === application.id));
  assert.equal(
    (await organizationStorage.getCandidateApplication(candidate, application.id))?.id,
    application.id,
  );
  assert.equal(
    await organizationStorage.getCandidateApplication(otherCandidate, application.id),
    undefined,
  );
  assert.equal(
    await organizationStorage.withdrawApplication(otherCandidate, application.id),
    undefined,
  );

  await assert.rejects(
    organizationStorage.createApplication({
      ...applicationInput,
      sharedSections: [...applicationInput.sharedSections],
    }),
    (error) => hasSqlState(error, "23505"),
  );

  const beforeWithdrawal = Date.now();
  const withdrawn = await organizationStorage.withdrawApplication(candidate, application.id);
  assert.ok(withdrawn);
  assert.equal(withdrawn.status, "withdrawn");
  assert.ok(withdrawn.withdrawnAt);
  assert.ok(withdrawn.retentionExpiresAt.getTime() <= Date.now() + 30 * 24 * 60 * 60 * 1000 + 1000);
  assert.ok(withdrawn.retentionExpiresAt.getTime() >= beforeWithdrawal + 29 * 24 * 60 * 60 * 1000);
  assert.equal(
    await organizationStorage.withdrawApplication(candidate, application.id),
    undefined,
  );

  const reapplied = await organizationStorage.createApplication({
    ...applicationInput,
    sharedSections: ["identity"],
    sharedProfile: { identity: "Candidate User" },
  });
  assert.ok(reapplied);
  assert.equal(reapplied.status, "submitted");
  assert.ok(
    await organizationStorage.updateEmployerApplication(owner, reapplied.id, {
      status: "under_review",
      candidateMessage: "Reviewing",
    }),
  );
  assert.ok(
    await organizationStorage.updateEmployerApplication(owner, reapplied.id, {
      status: "shortlisted",
    }),
  );
  assert.ok(
    await organizationStorage.updateEmployerApplication(owner, reapplied.id, {
      status: "interview",
    }),
  );
  assert.ok(
    await organizationStorage.updateEmployerApplication(owner, reapplied.id, {
      status: "selected",
    }),
  );
  assert.equal(
    await organizationStorage.withdrawApplication(candidate, reapplied.id),
    undefined,
  );

  const closedOpportunity = await organizationStorage.createOpportunity(
    owner,
    organizationId,
    opportunityInput(`M1.5 Closed Application ${randomUUID()}`),
  );
  assert.ok(closedOpportunity);
  assert.ok(
    await organizationStorage.transitionOpportunity(owner, closedOpportunity.id, "published"),
  );
  await database.update(jobs).set({ status: "approved" }).where(eq(jobs.id, closedOpportunity.id));
  assert.ok(
    await organizationStorage.transitionOpportunity(owner, closedOpportunity.id, "closed"),
  );
  assert.equal(
    await organizationStorage.createApplication({
      jobId: closedOpportunity.id,
      candidateUserId: candidate,
      sharedSections: ["identity"],
      sharedProfile: { identity: "Candidate User" },
      consentVersion: "m1.5-v1",
    }),
    undefined,
  );
  const draftOpportunity = await organizationStorage.createOpportunity(
    owner,
    organizationId,
    opportunityInput(`M1.5 Draft Application ${randomUUID()}`),
  );
  assert.ok(draftOpportunity);
  assert.equal(
    await organizationStorage.createApplication({
      jobId: draftOpportunity.id,
      candidateUserId: candidate,
      sharedSections: ["identity"],
      sharedProfile: { identity: "Candidate User" },
      consentVersion: "m1.5-v1",
    }),
    undefined,
  );

  const submittedAudit = await database.select({ id: opportunityAuditEvents.id })
    .from(opportunityAuditEvents)
    .where(and(
      eq(opportunityAuditEvents.applicationId, application.id),
      eq(opportunityAuditEvents.action, "application_submitted"),
    ));
  assert.equal(submittedAudit.length, 1);
  const withdrawnAudit = await database.select({ id: opportunityAuditEvents.id })
    .from(opportunityAuditEvents)
    .where(and(
      eq(opportunityAuditEvents.applicationId, application.id),
      eq(opportunityAuditEvents.action, "application_withdrawn"),
    ));
  assert.equal(withdrawnAudit.length, 1);
});

test("M1.5 employer review, status transitions, notes and audit atomicity", async (t) => {
  const fixture = await fixtureFor(t);
  const owner = fixture.userIds.owner;
  const candidate = fixture.userIds.recipient;
  const outsider = fixture.userIds.outsider;
  const organizationId = fixture.organizationIds.primary;

  const opportunity = await organizationStorage.createOpportunity(
    owner,
    organizationId,
    opportunityInput(`M1.5 Employer Review ${randomUUID()}`),
  );
  assert.ok(opportunity);
  assert.ok(
    await organizationStorage.transitionOpportunity(owner, opportunity.id, "published"),
  );
  await database.update(jobs).set({
    status: "approved",
    isActive: true,
    publicationStatus: "published",
    publishedAt: new Date(),
  }).where(eq(jobs.id, opportunity.id));
  const application = await organizationStorage.createApplication({
    jobId: opportunity.id,
    candidateUserId: candidate,
    sharedSections: ["identity"],
    sharedProfile: { identity: "Candidate User" },
    consentVersion: "m1.5-v1",
  });
  assert.ok(application);

  const employerList = await organizationStorage.getEmployerApplications(owner, opportunity.id);
  assert.ok(employerList);
  assert.ok(employerList.some((record) => record.id === application.id));
  const employerDetail = await organizationStorage.getEmployerApplication(owner, application.id);
  assert.ok(employerDetail);
  assert.equal(employerDetail.status, "submitted");
  assert.equal(
    await organizationStorage.getEmployerApplications(outsider, opportunity.id),
    undefined,
  );
  assert.equal(
    await organizationStorage.getEmployerApplication(outsider, application.id),
    undefined,
  );
  assert.equal(
    await organizationStorage.updateEmployerApplication(outsider, application.id, {
      status: "under_review",
    }),
    undefined,
  );

  const removeTrigger = await installAuditFailureTrigger("application_status_changed");
  try {
    await assert.rejects(
      organizationStorage.updateEmployerApplication(owner, application.id, {
        status: "under_review",
      }),
      (error) => causedByMessage(error, "synthetic audit failure"),
    );
    const [afterFailure] = await database.select({ status: opportunityApplications.status })
      .from(opportunityApplications)
      .where(eq(opportunityApplications.id, application.id));
    assert.equal(afterFailure.status, "submitted");
  } finally {
    await removeTrigger();
  }

  const underReview = await organizationStorage.updateEmployerApplication(owner, application.id, {
    status: "under_review",
    candidateMessage: "Reviewing your application.",
  });
  assert.ok(underReview);
  assert.equal(underReview.status, "under_review");
  assert.equal(underReview.candidateMessage, "Reviewing your application.");
  assert.equal(
    await organizationStorage.updateEmployerApplication(owner, application.id, {
      status: "selected",
    }),
    undefined,
  );
  assert.ok(
    await organizationStorage.updateEmployerApplication(owner, application.id, {
      status: "shortlisted",
    }),
  );
  assert.ok(
    await organizationStorage.updateEmployerApplication(owner, application.id, {
      status: "interview",
    }),
  );
  assert.ok(
    await organizationStorage.updateEmployerApplication(owner, application.id, {
      status: "selected",
    }),
  );
  const selected = await organizationStorage.getEmployerApplication(owner, application.id);
  assert.ok(selected);
  assert.equal(selected.status, "selected");
  assert.equal(selected.candidateMessage, null);

  assert.equal(
    await organizationStorage.addEmployerApplicationNote(owner, application.id, "Internal evaluation"),
    true,
  );
  const withNote = await organizationStorage.getEmployerApplication(owner, application.id);
  assert.ok(withNote);
  assert.deepEqual(withNote.notes?.map((note) => note.body), ["Internal evaluation"]);
  const candidateView = await organizationStorage.getCandidateApplication(candidate, application.id);
  assert.ok(candidateView);
  assert.equal("notes" in candidateView, false);

  const statusAudit = await database.select({ id: opportunityAuditEvents.id })
    .from(opportunityAuditEvents)
    .where(and(
      eq(opportunityAuditEvents.applicationId, application.id),
      eq(opportunityAuditEvents.action, "application_status_changed"),
    ));
  assert.ok(statusAudit.length >= 4);
  const noteAudit = await database.select({ id: opportunityAuditEvents.id })
    .from(opportunityAuditEvents)
    .where(and(
      eq(opportunityAuditEvents.applicationId, application.id),
      eq(opportunityAuditEvents.action, "employer_note_added"),
    ));
  assert.equal(noteAudit.length, 1);
});

test("M1.5 retention, constraints and concurrent duplicate applications", async (t) => {
  const fixture = await fixtureFor(t);
  const owner = fixture.userIds.owner;
  const candidate = fixture.userIds.recipient;
  const unexpiredCandidate = fixture.userIds.reviewer;
  const fkCandidate = fixture.userIds.outsider;
  const organizationId = fixture.organizationIds.primary;

  const opportunity = await organizationStorage.createOpportunity(
    owner,
    organizationId,
    opportunityInput(`M1.5 Retention Opportunity ${randomUUID()}`),
  );
  assert.ok(opportunity);
  assert.ok(
    await organizationStorage.transitionOpportunity(owner, opportunity.id, "published"),
  );
  await database.update(jobs).set({
    status: "approved",
    isActive: true,
    publicationStatus: "published",
    publishedAt: new Date(),
  }).where(eq(jobs.id, opportunity.id));

  const expiredApplication = await organizationStorage.createApplication({
    jobId: opportunity.id,
    candidateUserId: candidate,
    sharedSections: ["identity"],
    sharedProfile: { identity: "Expired Candidate" },
    consentVersion: "m1.5-v1",
  });
  assert.ok(expiredApplication);
  const unexpiredApplication = await organizationStorage.createApplication({
    jobId: opportunity.id,
    candidateUserId: unexpiredCandidate,
    sharedSections: ["identity"],
    sharedProfile: { identity: "Unexpired Candidate" },
    consentVersion: "m1.5-v1",
  });
  assert.ok(unexpiredApplication);
  assert.equal(
    await organizationStorage.addEmployerApplicationNote(
      owner,
      expiredApplication.id,
      "Expired application note",
    ),
    true,
  );
  await database.update(opportunityApplications).set({
    retentionExpiresAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
  }).where(eq(opportunityApplications.id, expiredApplication.id));
  await purgeExpiredOpportunityApplications();
  assert.equal(
    await organizationStorage.getCandidateApplication(candidate, expiredApplication.id),
    undefined,
  );
  assert.equal(
    (await database.select({ id: opportunityApplicationNotes.id })
      .from(opportunityApplicationNotes)
      .where(eq(opportunityApplicationNotes.applicationId, expiredApplication.id))).length,
    0,
  );
  assert.ok(
    await organizationStorage.getCandidateApplication(unexpiredCandidate, unexpiredApplication.id),
  );
  assert.equal(
    (await database.select({ id: opportunityAuditEvents.id })
      .from(opportunityAuditEvents)
      .where(and(
        eq(opportunityAuditEvents.applicationId, expiredApplication.id),
        eq(opportunityAuditEvents.action, "application_submitted"),
      ))).length,
    0,
  );

  const fkApplication = await organizationStorage.createApplication({
    jobId: opportunity.id,
    candidateUserId: fkCandidate,
    sharedSections: ["identity"],
    sharedProfile: { identity: "FK Candidate" },
    consentVersion: "m1.5-v1",
  });
  assert.ok(fkApplication);
  const [fkAudit] = await database.select({
    id: opportunityAuditEvents.id,
    applicationId: opportunityAuditEvents.applicationId,
  }).from(opportunityAuditEvents)
    .where(and(
      eq(opportunityAuditEvents.applicationId, fkApplication.id),
      eq(opportunityAuditEvents.action, "application_submitted"),
    ));
  assert.ok(fkAudit);
  await database.delete(opportunityApplications)
    .where(eq(opportunityApplications.id, fkApplication.id));
  const [fkAuditAfterDelete] = await database.select({
    id: opportunityAuditEvents.id,
    applicationId: opportunityAuditEvents.applicationId,
  }).from(opportunityAuditEvents)
    .where(eq(opportunityAuditEvents.id, fkAudit.id));
  assert.equal(fkAuditAfterDelete.applicationId, null);

  type DuplicateResult =
    | { kind: "ok"; application: Awaited<ReturnType<typeof organizationStorage.createApplication>> }
    | { kind: "duplicate"; sqlState: "23505" };
  const duplicateRaceOuterTimeoutMs =
    databaseBarrierTimeoutMs * 2 + databaseBarrierDiagnosticOverheadMs;
  // PostgreSQL activity tracking may truncate the trailing FOR SHARE clause.
  // Identify the application query by its visible join signature while
  // retaining distinct backend and coordinator blocking-chain verification.
  const applicationQuerySignature =
    'from "jobs" inner join "organizations" on "jobs"."organization_id" = "organizations"."id"';
  const duplicateRace = await runConcurrentAtDatabaseBarrier(
    [{ table: "jobs", id: opportunity.id }],
    [applicationQuerySignature, applicationQuerySignature],
    () => [
      organizationStorage.createApplication({
        jobId: opportunity.id,
        candidateUserId: fkCandidate,
        sharedSections: ["identity"],
        sharedProfile: { identity: "Concurrent Candidate" },
        consentVersion: "m1.5-v1",
      }).then(
        (application): DuplicateResult => ({ kind: "ok", application }),
        (error): DuplicateResult => {
          if (hasSqlState(error, "23505")) return { kind: "duplicate", sqlState: "23505" };
          throw error;
        },
      ),
      organizationStorage.createApplication({
        jobId: opportunity.id,
        candidateUserId: fkCandidate,
        sharedSections: ["identity"],
        sharedProfile: { identity: "Concurrent Candidate" },
        consentVersion: "m1.5-v1",
      }).then(
        (application): DuplicateResult => ({ kind: "ok", application }),
        (error): DuplicateResult => {
          if (hasSqlState(error, "23505")) return { kind: "duplicate", sqlState: "23505" };
          throw error;
        },
      ),
    ],
    { outerTimeoutMs: duplicateRaceOuterTimeoutMs },
  );
  const outcomes = duplicateRace.results;
  assert.equal(outcomes.filter((result) => result.kind === "ok").length, 1);
  assert.equal(outcomes.filter((result) => result.kind === "duplicate").length, 1);

  await assert.rejects(
    organizationStorage.createApplication({
      jobId: opportunity.id,
      candidateUserId: fkCandidate,
      sharedSections: ["identity"],
      sharedProfile: { identity: "Concurrent Candidate" },
      consentVersion: "m1.5-v1",
    }),
    (error) => hasSqlState(error, "23505"),
  );

  await assert.rejects(
    pool.query(
      `INSERT INTO opportunity_applications
         (job_id, organization_id, candidate_user_id, status, shared_sections,
          shared_profile, consent_at, consent_version, recipient_organization_name,
          opportunity_title)
       VALUES ($1, $2, $3, 'bad', ARRAY['identity'], '{}'::jsonb, now(),
               'm1.5-v1', 'Org', 'Title')`,
      [opportunity.id, organizationId, candidate],
    ),
    (error) => hasSqlState(error, "23514"),
  );
  await assert.rejects(
    pool.query(
      `INSERT INTO opportunity_applications
         (job_id, organization_id, candidate_user_id, status, shared_sections,
          shared_profile, consent_at, consent_version, recipient_organization_name,
          opportunity_title)
       VALUES ($1, $2, $3, 'submitted', ARRAY[]::text[], '{}'::jsonb, now(),
               'm1.5-v1', 'Org', 'Title')`,
      [opportunity.id, organizationId, candidate],
    ),
    (error) => hasSqlState(error, "23514"),
  );
  await assert.rejects(
    pool.query(
      `INSERT INTO opportunity_applications
         (job_id, organization_id, candidate_user_id, status, shared_sections,
          shared_profile, consent_at, consent_version, recipient_organization_name,
          opportunity_title)
       VALUES ($1, $2, $3, 'submitted', ARRAY['identity'], '{}'::jsonb, now(),
               'm1.5-v1', 'Org', 'Title')`,
      [2147483647, organizationId, candidate],
    ),
    (error) => hasSqlState(error, "23503"),
  );
  await assert.rejects(
    pool.query(
      `INSERT INTO opportunity_applications
         (job_id, organization_id, candidate_user_id, status, shared_sections,
          shared_profile, consent_at, consent_version, recipient_organization_name,
          opportunity_title)
       VALUES ($1, $2, $3, 'submitted', ARRAY['identity'], '{}'::jsonb, now(),
               'm1.5-v1', 'Org', 'Title')`,
      [opportunity.id, randomUUID(), candidate],
    ),
    (error) => hasSqlState(error, "23503"),
  );
  await assert.rejects(
    pool.query(
      `INSERT INTO opportunity_applications
         (job_id, organization_id, candidate_user_id, status, shared_sections,
          shared_profile, consent_at, consent_version, recipient_organization_name,
          opportunity_title)
       VALUES ($1, $2, $3, 'submitted', ARRAY['identity'], '{}'::jsonb, now(),
               'm1.5-v1', 'Org', 'Title')`,
      [opportunity.id, organizationId, randomUUID()],
    ),
    (error) => hasSqlState(error, "23503"),
  );
});

test("professional profiles enforce publication, privacy and production allowlisting", async (t) => {
  const fixture = await fixtureFor(t);
  const owner = fixture.userIds.owner;
  const privateOwner = fixture.userIds.owner2;
  const ownerEmail = fixture.emails.owner;

  await database.update(users).set({
    firstName: "Asha",
    lastName: "Shah",
  }).where(eq(users.id, owner));
  await professionalStorage.updateProfessionalProfile(owner, {
    headline: "Security analyst",
    bio: "Public biography",
    location: "Delhi",
    specialization: "Cloud Security",
    experienceLevel: "mid",
    contactEmail: "professional-contact@example.test",
    showContactInfo: false,
    skills: [{ name: "Threat Hunting", category: "Detection", description: "Private skill notes" }],
    showSkills: false,
    certifications: [{
      name: "Security certification",
      issuer: "Example issuer",
      issueDate: null,
      expiryDate: null,
      credentialId: "private-credential-id",
      credentialUrl: "https://credentials.example.test/private",
      evidenceUrl: "https://evidence.example.test/private",
    }],
    showCertifications: true,
    projects: [{
      name: "Detection project",
      description: "Public project description",
      role: "Lead",
      technologies: ["Sigma"],
      projectUrl: "https://projects.example.test/public",
      evidenceUrl: "https://evidence.example.test/project-private",
    }],
    showProjects: true,
  });
  await professionalStorage.updateProfessionalProfile(privateOwner, {
    headline: "Private owner",
    isDiscoverable: false,
  });

  assert.equal(await professionalStorage.getPublicProfessionalProfile(owner), undefined);
  await professionalStorage.updateProfessionalProfile(owner, { isDiscoverable: true });
  const publicRow = await professionalStorage.getPublicProfessionalProfile(owner);
  assert.ok(publicRow);
  const publicProfile = toPublicProfessionalProfile(publicRow);
  assert.ok(publicProfile);
  assert.equal(publicProfile.displayName, "Asha Shah");
  assert.equal(publicProfile.skills, undefined);
  assert.equal(publicProfile.contactEmail, undefined);
  assert.equal(publicProfile.certifications?.[0]?.claimStatus, "Evidence submitted · not reviewed");
  assert.equal(publicProfile.projects?.[0]?.projectUrl, "https://projects.example.test/public");
  assert.equal("email" in publicProfile, false);
  assert.equal("password" in publicProfile, false);
  assert.equal("role" in publicProfile, false);
  assert.equal("skillSearch" in publicProfile, false);
  assert.equal(JSON.stringify(publicProfile).includes(ownerEmail), false);
  assert.equal(JSON.stringify(publicProfile).includes("private-credential-id"), false);
  assert.equal(JSON.stringify(publicProfile).includes("credentials.example.test/private"), false);
  assert.equal(JSON.stringify(publicProfile).includes("evidence.example.test/private"), false);
  assert.equal(JSON.stringify(publicProfile).includes("evidence.example.test/project-private"), false);

  await professionalStorage.updateProfessionalProfile(owner, { showContactInfo: true });
  const contactRow = await professionalStorage.getPublicProfessionalProfile(owner);
  assert.ok(contactRow);
  assert.equal(
    toPublicProfessionalProfile(contactRow)?.contactEmail,
    "professional-contact@example.test",
  );

  assert.equal(
    await professionalStorage.getPublicProfessionalProfile(privateOwner),
    undefined,
  );
  const directory = await professionalStorage.searchPublicProfessionalProfiles({
    query: "Asha",
    limit: 20,
  });
  assert.deepEqual(directory.map((profile) => profile.userId), [owner]);

  await professionalStorage.updateProfessionalProfile(owner, { isDiscoverable: false });
  assert.equal(await professionalStorage.getPublicProfessionalProfile(owner), undefined);
  assert.deepEqual(
    (await professionalStorage.searchPublicProfessionalProfiles({
      query: "Asha",
      limit: 20,
    })).map((profile) => profile.userId),
    [],
  );
});

test("professional profile discovery applies exact skills, combined filters and result bounds", async (t) => {
  const fixture = await fixtureFor(t);
  const owner = fixture.userIds.owner;
  const owner2 = fixture.userIds.owner2;
  const privateOwner = fixture.userIds.reviewer;
  const hiddenSkillOwner = fixture.userIds.outsider;
  const suffix = randomUUID();
  const boundTerm = `m1-4-bound-${suffix}`;
  const hiddenTerm = `m1-4-hidden-${suffix}`;
  const decoyTerm = `m1-4-decoy-${suffix}`;

  await database.update(users).set({
    firstName: "Asha",
    lastName: "Shah",
  }).where(eq(users.id, owner));
  await professionalStorage.updateProfessionalProfile(owner, {
    headline: "Security analyst",
    specialization: "Cloud Security",
    experienceLevel: "mid",
    location: "Delhi",
    isDiscoverable: true,
    showSkills: true,
    skills: [
      { name: "Threat Hunting", category: "Detection", description: null },
      { name: decoyTerm, category: "Detection", description: null },
    ],
  });
  await professionalStorage.updateProfessionalProfile(owner2, {
    headline: "Second public profile",
    specialization: "Network Security",
    experienceLevel: "senior",
    location: "Mumbai",
    isDiscoverable: true,
    showSkills: true,
    skills: [{ name: "Threat Hunting", category: "Detection", description: null }],
  });
  await professionalStorage.updateProfessionalProfile(fixture.userIds.administrator, {
    headline: "Decoy specialization",
    specialization: "Network Security",
    experienceLevel: "mid",
    location: "Delhi",
    isDiscoverable: true,
    showSkills: true,
    skills: [{ name: decoyTerm, category: "Detection", description: null }],
  });
  await professionalStorage.updateProfessionalProfile(fixture.userIds.recruiter, {
    headline: "Decoy experience",
    specialization: "Cloud Security",
    experienceLevel: "senior",
    location: "Delhi",
    isDiscoverable: true,
    showSkills: true,
    skills: [{ name: decoyTerm, category: "Detection", description: null }],
  });
  await professionalStorage.updateProfessionalProfile(fixture.userIds.eventManager, {
    headline: "Decoy location",
    specialization: "Cloud Security",
    experienceLevel: "mid",
    location: "Mumbai",
    isDiscoverable: true,
    showSkills: true,
    skills: [{ name: decoyTerm, category: "Detection", description: null }],
  });
  await professionalStorage.updateProfessionalProfile(privateOwner, {
    headline: "Private profile",
    specialization: "Cloud Security",
    experienceLevel: "mid",
    location: "Delhi",
    isDiscoverable: false,
    showSkills: true,
    skills: [{ name: "Threat Hunting", category: "Detection", description: null }],
  });
  await professionalStorage.updateProfessionalProfile(hiddenSkillOwner, {
    headline: "Hidden skill profile",
    specialization: "Cloud Security",
    experienceLevel: "mid",
    location: "Delhi",
    isDiscoverable: true,
    showSkills: false,
    skills: [{ name: hiddenTerm, category: "Detection", description: null }],
  });

  const exactSkill = await professionalStorage.searchPublicProfessionalProfiles({
    skill: "THREAT HUNTING",
    limit: 20,
  });
  assert.deepEqual(
    exactSkill.map((profile) => profile.userId).sort(),
    [owner, owner2].sort(),
  );
  assert.deepEqual(
    (await professionalStorage.searchPublicProfessionalProfiles({
      skill: "hunt",
      limit: 20,
    })).map((profile) => profile.userId),
    [],
  );
  assert.deepEqual(
    (await professionalStorage.searchPublicProfessionalProfiles({
      skill: hiddenTerm.toUpperCase(),
      limit: 20,
    })).map((profile) => profile.userId),
    [],
  );
  assert.deepEqual(
    (await professionalStorage.searchPublicProfessionalProfiles({
      query: "Asha",
      limit: 20,
    })).map((profile) => profile.userId),
    [owner],
  );
  assert.deepEqual(
    (await professionalStorage.searchPublicProfessionalProfiles({
      skill: decoyTerm,
      specialization: "Cloud",
      experienceLevel: "mid",
      location: "Delhi",
      limit: 20,
    })).map((profile) => profile.userId),
    [owner],
  );
  assert.deepEqual(
    (await professionalStorage.searchPublicProfessionalProfiles({
      query: "Private",
      limit: 20,
    })).map((profile) => profile.userId),
    [],
  );
  assert.deepEqual(
    (await professionalStorage.searchPublicProfessionalProfiles({
      query: hiddenTerm,
      limit: 20,
    })).map((profile) => profile.userId),
    [],
  );
  await professionalStorage.updateProfessionalProfile(hiddenSkillOwner, { showSkills: true });
  assert.deepEqual(
    (await professionalStorage.searchPublicProfessionalProfiles({
      skill: hiddenTerm.toUpperCase(),
      limit: 20,
    })).map((profile) => profile.userId),
    [hiddenSkillOwner],
  );
  assert.deepEqual(
    (await professionalStorage.searchPublicProfessionalProfiles({
      query: hiddenTerm,
      limit: 20,
    })).map((profile) => profile.userId),
    [hiddenSkillOwner],
  );
  await professionalStorage.updateProfessionalProfile(hiddenSkillOwner, { showSkills: false });
  assert.deepEqual(
    (await professionalStorage.searchPublicProfessionalProfiles({
      skill: hiddenTerm.toUpperCase(),
      limit: 20,
    })).map((profile) => profile.userId),
    [],
  );
  assert.deepEqual(
    (await professionalStorage.searchPublicProfessionalProfiles({
      query: hiddenTerm,
      limit: 20,
    })).map((profile) => profile.userId),
    [],
  );

  assert.deepEqual(
    (await professionalStorage.searchPublicProfessionalProfiles({
      specialization: "Cloud",
      limit: 20,
    })).map((profile) => profile.userId).sort(),
    [owner, hiddenSkillOwner, fixture.userIds.recruiter, fixture.userIds.eventManager].sort(),
  );
  assert.deepEqual(
    (await professionalStorage.searchPublicProfessionalProfiles({
      specialization: "Network",
      limit: 20,
    })).map((profile) => profile.userId).sort(),
    [owner2, fixture.userIds.administrator].sort(),
  );
  assert.deepEqual(
    (await professionalStorage.searchPublicProfessionalProfiles({
      experienceLevel: "mid",
      limit: 20,
    })).map((profile) => profile.userId).sort(),
    [owner, hiddenSkillOwner, fixture.userIds.administrator, fixture.userIds.eventManager].sort(),
  );
  assert.deepEqual(
    (await professionalStorage.searchPublicProfessionalProfiles({
      experienceLevel: "senior",
      limit: 20,
    })).map((profile) => profile.userId).sort(),
    [owner2, fixture.userIds.recruiter].sort(),
  );
  assert.deepEqual(
    (await professionalStorage.searchPublicProfessionalProfiles({
      location: "Delhi",
      limit: 20,
    })).map((profile) => profile.userId).sort(),
    [owner, hiddenSkillOwner, fixture.userIds.administrator, fixture.userIds.recruiter].sort(),
  );
  assert.deepEqual(
    (await professionalStorage.searchPublicProfessionalProfiles({
      location: "Mumbai",
      limit: 20,
    })).map((profile) => profile.userId).sort(),
    [owner2, fixture.userIds.eventManager].sort(),
  );

  const extraUserIds: string[] = [];
  t.after(async () => {
    if (extraUserIds.length === 0) return;
    await database.delete(professionalProfiles)
      .where(inArray(professionalProfiles.userId, extraUserIds));
    await database.delete(users).where(inArray(users.id, extraUserIds));
  });
  const extraUsers = Array.from({ length: 55 }, () => {
    const id = randomUUID();
    extraUserIds.push(id);
    return {
      id,
      email: `bound.${id}@example.test`,
      username: `bound-${id}`,
      firstName: "Bound",
      lastName: suffix,
      role: "user",
    };
  });
  await database.insert(users).values(extraUsers);
  for (let index = 0; index < extraUserIds.length; index += 1) {
    await professionalStorage.updateProfessionalProfile(extraUserIds[index]!, {
      headline: `${boundTerm}-${index}`,
      isDiscoverable: true,
    });
  }
  const bounded = await professionalStorage.searchPublicProfessionalProfiles({
    query: boundTerm,
    limit: 500,
  });
  assert.equal(bounded.length, 50);
  assert.ok(bounded.every((profile) => profile.headline?.includes(boundTerm)));
});

test("professional profile database constraints and cascading deletion", async (t) => {
  const fixture = await fixtureFor(t);
  const owner = fixture.userIds.owner;
  const arrayUsers = [
    fixture.userIds.owner2,
    fixture.userIds.reviewer,
    fixture.userIds.outsider,
    fixture.userIds.recipient,
    fixture.userIds.member,
  ];
  const arrayColumns = ["skills", "experience", "education", "certifications", "projects"];

  await professionalStorage.updateProfessionalProfile(owner, {
    headline: "Owner profile",
  });
  await assert.rejects(
    database.insert(professionalProfiles).values({
      userId: owner,
      headline: "Duplicate ownership",
    }),
    (error) => hasSqlState(error, "23505"),
  );

  for (let index = 0; index < arrayColumns.length; index += 1) {
    const column = arrayColumns[index]!;
    const userId = arrayUsers[index]!;
    await assert.rejects(
      pool.query(
        `INSERT INTO professional_profiles (user_id, "${column}")
         VALUES ($1, '{"bad":true}'::jsonb)`,
        [userId],
      ),
      (error) => hasSqlState(error, "23514"),
    );
  }

  const cascadeUserId = randomUUID();
  t.after(async () => {
    await database.delete(professionalProfiles)
      .where(eq(professionalProfiles.userId, cascadeUserId));
    await database.delete(users).where(eq(users.id, cascadeUserId));
  });
  await database.insert(users).values({
    id: cascadeUserId,
    email: `cascade.${cascadeUserId}@example.test`,
    username: `cascade-${cascadeUserId}`,
    firstName: "Standalone",
    lastName: "Cascade",
    role: "user",
  });
  await professionalStorage.updateProfessionalProfile(cascadeUserId, {
    headline: "Cascade profile",
  });
  assert.equal((await professionalStorage.getProfessionalProfile(cascadeUserId))?.headline, "Cascade profile");
  await database.delete(users).where(eq(users.id, cascadeUserId));
  assert.equal(await professionalStorage.getProfessionalProfile(cascadeUserId), undefined);
  assert.equal((await professionalStorage.getProfessionalProfile(owner))?.headline, "Owner profile");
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
