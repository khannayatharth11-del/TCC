import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { getTableColumns } from "drizzle-orm";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  isExpectedActorIntegrityExpression,
  migrationRehearsalLegacyAction,
  requiredMigratedSchemaColumns,
  verifyMigratedSchema,
} from "./postgres-test-runner";
import * as schema from "@shared/schema";
import type { DisposablePostgresContainerProof, DisposablePostgresTarget } from "./postgres-test-safety";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const migrationsDirectory = join(projectRoot, "migrations");
const target: DisposablePostgresTarget = {
  connectionString: "postgresql://cyberconnect_app_test:DummyOnly0123456789abcdefGHIJKLMN@cyberconnect-postgres-12345678-1234-4123-8123-123456789abc:5432/cyberconnect_test_12345678123441238123123456789abc",
  hostname: "cyberconnect-postgres-12345678-1234-4123-8123-123456789abc",
  port: 5432,
  databaseName: "cyberconnect_test_12345678123441238123123456789abc",
  username: "cyberconnect_app_12345678123441238123123456789abc",
  credentialExpiry: new Date(Date.now() + 60_000).toISOString(),
};
const proof: DisposablePostgresContainerProof = {
  containerId: "a".repeat(64),
  runId: "12345678-1234-4123-8123-123456789abc",
  volumeName: "cyberconnect-postgres-12345678-1234-4123-8123-123456789abc",
  networkId: "n".repeat(64),
  networkName: "cyberconnect-test",
  networkAlias: "cyberconnect-postgres-12345678-1234-4123-8123-123456789abc",
  clusterIdentity: "123456789012345678",
  dataDirectory: "/var/lib/postgresql/18/docker",
  imageDigest: `sha256:${"b".repeat(64)}`,
  containerAddresses: ["172.30.0.2"],
  databasePort: 5432,
};

test("migration rehearsal legacy action fits the migration-defined varchar(48)", () => {
  const action = migrationRehearsalLegacyAction(
    "12345678-1234-4123-8123-123456789abc",
  );
  assert.equal(action, "stage3_legacy_12345678123441238123123456789abc");
  assert.equal(action.length, 46);
  assert.ok(action.length <= 48);
  assert.equal(action.includes("-"), false);
});

async function expectedJournalRows(): Promise<Array<{ id: string; hash: string; created_at: string }>> {
  const journal = JSON.parse(await readFile(join(migrationsDirectory, "meta", "_journal.json"), "utf8")) as {
    entries: Array<{ idx: number; tag: string; when: number }>;
  };
  return Promise.all(journal.entries.map(async (entry, index) => ({
    id: String(index + 1),
    hash: createHash("sha256").update(await readFile(join(migrationsDirectory, `${entry.tag}.sql`), "utf8")).digest("hex"),
    created_at: String(entry.when),
  })));
}

function schemaRows(): Array<{ relkind: string; table_name: string; column_name: string }> {
  const required: Record<string, string[]> = {
    users: ["id", "email", "username", "password", "first_name", "last_name", "profile_image_url", "role", "created_at", "updated_at"],
    organizations: ["id", "name", "website", "description", "industry", "organization_type", "headquarters_country", "headquarters_city", "logo_url", "public_profile_enabled", "evidence_status", "evidence_expires_at", "created_by", "created_at", "updated_at"],
    organization_memberships: ["id", "organization_id", "user_id", "role", "status", "created_at"],
    organization_invitations: ["id", "organization_id", "email", "role", "token_hash", "status", "invited_by", "expires_at", "responded_at", "created_at", "updated_at"],
    organization_evidence_submissions: ["id", "organization_id", "submitted_by", "evidence_type", "issuer", "reference_code", "reference_url", "expires_at", "status", "reviewer_user_id", "review_notes", "submitted_at", "reviewed_at", "created_at", "updated_at"],
    opportunity_audit_events: ["id", "actor_type", "actor_user_id", "organization_id", "job_id", "application_id", "action", "details", "created_at"],
    content: ["id", "organization_id", "title", "description", "author_id", "type", "promotion_url", "category", "content", "image_url", "video_url", "views", "likes", "status", "rejection_reason", "moderated_by", "moderated_at", "external_link", "is_published", "created_at", "updated_at"],
    jobs: ["id", "title", "company", "location", "salary", "type", "work_type", "level", "description", "requirements", "responsibilities", "required_skills", "preferred_skills", "experience_requirements", "specialization", "application_deadline", "application_instructions", "publication_status", "published_at", "organization_id", "created_at", "updated_at"],
    opportunity_applications: ["id", "job_id", "organization_id", "candidate_user_id", "status", "shared_sections", "shared_profile", "consent_at", "consent_version", "retention_expires_at", "recipient_organization_name", "opportunity_title", "candidate_message", "submitted_at", "status_updated_at", "withdrawn_at"],
    opportunity_application_notes: ["id", "application_id", "author_user_id", "body", "created_at"],
  };
  return Object.entries(required).flatMap(([table_name, columns]) =>
    columns.map((column_name) => ({ relkind: "r", table_name, column_name }))
  );
}

function fakePool(journalRows: unknown[], schemaRowsOverride: unknown[] = schemaRows(), constraintRows: unknown[] = [{
  schema_name: "public",
  table_name: "opportunity_audit_events",
  constraint_name: "opportunity_audit_events_actor_integrity_chk",
  constraint_type: "c",
  validated: true,
  check_clause: "((opportunity_audit_events.actor_type)::text = 'user'::text AND opportunity_audit_events.actor_user_id IS NOT NULL) OR ((opportunity_audit_events.actor_type)::text = 'system'::text AND opportunity_audit_events.actor_user_id IS NULL)",
}]) {
  const queries: string[] = [];
  return {
    queries,
    pool: {
      async query(queryText: string) {
        queries.push(queryText);
        if (queryText.includes("current_database()")) {
          return { rows: [{ database_name: target.databaseName, role_name: target.username }] };
        }
        if (queryText.includes("__drizzle_migrations")) return { rows: journalRows };
        if (queryText.includes("information_schema.columns")) return { rows: schemaRowsOverride };
        if (queryText.includes("pg_catalog.pg_constraint")) return { rows: constraintRows };
        throw new Error("unexpected query");
      },
      async end() {},
    },
  };
}

test("actor integrity expression equivalence rejects weakened and reversed expressions", () => {
  assert.equal(isExpectedActorIntegrityExpression(
    "((opportunity_audit_events.actor_type)::text = 'user'::text AND opportunity_audit_events.actor_user_id IS NOT NULL) OR ((opportunity_audit_events.actor_type)::text = 'system'::text AND opportunity_audit_events.actor_user_id IS NULL)",
  ), true);
  assert.equal(isExpectedActorIntegrityExpression(
    "((actor_type = 'user' AND actor_user_id IS NOT NULL) OR (actor_type = 'system' AND actor_user_id IS NULL))",
  ), true);
  assert.equal(isExpectedActorIntegrityExpression(
    "(actor_type = 'user' AND actor_user_id IS NULL) OR (actor_type = 'system' AND actor_user_id IS NOT NULL)",
  ), false);
  assert.equal(isExpectedActorIntegrityExpression(
    "actor_type = 'user' AND actor_user_id IS NOT NULL OR actor_type = 'system' AND actor_user_id IS NULL OR actor_type = 'other'",
  ), false);
  assert.equal(isExpectedActorIntegrityExpression(
    "((actor_type)::text = 'sys tem'::text AND actor_user_id IS NOT NULL) OR ((actor_type)::text = 'system'::text AND actor_user_id IS NULL)",
  ), false);
  assert.equal(isExpectedActorIntegrityExpression(
    "((actor_type)::integer = 'user'::text AND actor_user_id IS NOT NULL) OR ((actor_type)::text = 'system'::text AND actor_user_id IS NULL)",
  ), false);
  assert.equal(isExpectedActorIntegrityExpression(
    "(((actor_type)::text = 'user'::text) AND (actor_user_id IS NOT NULL)) OR (((actor_type)::text = 'system'::text) AND (actor_user_id IS NULL))",
  ), true);
  assert.equal(isExpectedActorIntegrityExpression(123), false);
});

test("required schema inventory matches shared Drizzle schema and migration SQL", async () => {
  const tableMap = {
    users: schema.users,
    organizations: schema.organizations,
    organization_memberships: schema.organizationMemberships,
    organization_invitations: schema.organizationInvitations,
    organization_evidence_submissions: schema.organizationEvidenceSubmissions,
    opportunity_audit_events: schema.opportunityAuditEvents,
    content: schema.content,
    jobs: schema.jobs,
    opportunity_applications: schema.opportunityApplications,
    opportunity_application_notes: schema.opportunityApplicationNotes,
  };
  const migrationSql = await Promise.all(
    ["0000_m0_initial_baseline", "0001_m1_4_professional_profiles", "0002_m1_5_opportunities_and_talent", "0003_m1_5_application_retention", "0004_m1_5_active_application_index", "0005_m1_6_2_organization_profile", "0006_m1_6_3_membership_and_invitations", "0007_m1_6_4_public_organization_pages", "0008_m1_6_6_organization_evidence", "0009_m1_6_7_organization_integrations", "0010_m1_6_3_system_invitation_expiry_audit"]
      .map((tag) => readFile(join(migrationsDirectory, `${tag}.sql`), "utf8")),
  );
  const allSql = migrationSql.join("\n");
  for (const [tableName, columns] of Object.entries(requiredMigratedSchemaColumns)) {
    const tableColumns = getTableColumns(tableMap[tableName as keyof typeof tableMap]);
    const columnNames = Object.values(tableColumns).map((columnDefinition) => columnDefinition.name);
    for (const column of columns) {
      assert.ok(columnNames.includes(column), `${tableName}.${column} missing shared schema`);
      assert.ok(allSql.includes(`"${column}"`), `${tableName}.${column} missing migration SQL`);
    }
  }
});

test("migrated schema verifier accepts authoritative journal hashes and required structures", async () => {
  const rows = await expectedJournalRows();
  const fake = fakePool(rows);
  await verifyMigratedSchema(target, proof, () => fake.pool);
  assert.equal(fake.queries.some((query) => /\b(INSERT|UPDATE|DELETE|ALTER|CREATE|DROP|TRUNCATE)\b/i.test(query)), false);
});

test("mocked journal query contract orders by qualified numeric source id and distinguishes lexical order", async () => {
  // This is mocked query-contract coverage; it does not execute PostgreSQL.
  const rows = await expectedJournalRows();
  const fake = fakePool(rows);
  await verifyMigratedSchema(target, proof, () => fake.pool);
  const journalQuery = fake.queries.find((query) => query.includes("__drizzle_migrations"));
  const expectedQuery =
    "SELECT m.id::text AS id, m.hash, m.created_at::text AS created_at FROM drizzle.__drizzle_migrations AS m ORDER BY m.id";
  const originalQuery =
    "SELECT id::text AS id, hash, created_at::text AS created_at FROM drizzle.__drizzle_migrations ORDER BY id";
  assert.equal(journalQuery, expectedQuery);
  assert.notEqual(journalQuery, originalQuery);

  const lexicalRows = [...rows].sort((left, right) => left.id.localeCompare(right.id));
  assert.deepEqual(
    lexicalRows.map((row) => row.id),
    ["1", "10", "11", "2", "3", "4", "5", "6", "7", "8", "9"],
  );
  assert.notDeepEqual(
    lexicalRows.map((row) => row.id),
    rows.map((row) => row.id),
  );
  await assert.rejects(
    verifyMigratedSchema(target, proof, () => fakePool(lexicalRows).pool),
    /journal rows are missing, extra, duplicate or inconsistent/,
  );
});

test("migrated schema verifier rejects missing, extra, duplicate, hash and timestamp drift", async () => {
  const rows = await expectedJournalRows();
  await assert.rejects(verifyMigratedSchema(target, proof, () => fakePool([]).pool), /journal rows are missing/);
  const hashMismatch = rows.map((row, index) => index === 0 ? { ...row, hash: "f".repeat(64) } : row);
  await assert.rejects(verifyMigratedSchema(target, proof, () => fakePool(hashMismatch).pool), /journal rows are missing, extra, duplicate or inconsistent/);
  const duplicate = [...rows.slice(0, 10), rows[9]!];
  await assert.rejects(verifyMigratedSchema(target, proof, () => fakePool(duplicate).pool), /journal rows are missing, extra, duplicate or inconsistent/);
  const timestampMismatch = rows.map((row, index) => index === 0 ? { ...row, created_at: String(Number(row.created_at) + 1) } : row);
  await assert.rejects(verifyMigratedSchema(target, proof, () => fakePool(timestampMismatch).pool), /journal rows are missing, extra, duplicate or inconsistent/);
  const extra = [...rows, { id: String(rows.length + 1), hash: "0".repeat(64), created_at: "0" }];
  await assert.rejects(verifyMigratedSchema(target, proof, () => fakePool(extra).pool), /journal rows are missing, extra, duplicate or inconsistent/);
});

test("migrated schema verifier rejects missing required structures and malformed results", async () => {
  const rows = await expectedJournalRows();
  const missingColumn = schemaRows().filter((row) => !(row.table_name === "users" && row.column_name === "username"));
  await assert.rejects(verifyMigratedSchema(target, proof, () => fakePool(rows, missingColumn).pool), /missing required structures/);
  await assert.rejects(verifyMigratedSchema(target, proof, () => fakePool(rows, [{ relkind: "r", table_name: "users" }]).pool), /schema result is malformed/);
  const malformedJournal = rows.map((row, index) => index === 0 ? { id: row.id, hash: row.hash } : row);
  await assert.rejects(verifyMigratedSchema(target, proof, () => fakePool(malformedJournal).pool), /journal rows are missing, extra, duplicate or inconsistent/);
});

test("migrated schema verifier rejects wrong table, type, validation, missing and malformed constraint catalog", async () => {
  const rows = await expectedJournalRows();
  const valid = [{
    schema_name: "public",
    table_name: "opportunity_audit_events",
    constraint_name: "opportunity_audit_events_actor_integrity_chk",
    constraint_type: "c",
    validated: true,
    check_clause: "((actor_type)::text = 'user'::text AND actor_user_id IS NOT NULL) OR ((actor_type)::text = 'system'::text AND actor_user_id IS NULL)",
  }];
  await assert.rejects(verifyMigratedSchema(target, proof, () => fakePool(rows, schemaRows(), [{ ...valid[0], table_name: "users" }]).pool), /actor integrity constraint/);
  await assert.rejects(verifyMigratedSchema(target, proof, () => fakePool(rows, schemaRows(), [{ ...valid[0], constraint_type: "f" }]).pool), /actor integrity constraint/);
  await assert.rejects(verifyMigratedSchema(target, proof, () => fakePool(rows, schemaRows(), [{ ...valid[0], validated: false }]).pool), /actor integrity constraint/);
  await assert.rejects(verifyMigratedSchema(target, proof, () => fakePool(rows, schemaRows(), []).pool), /actor integrity constraint/);
  await assert.rejects(verifyMigratedSchema(target, proof, () => fakePool(rows, schemaRows(), [{ constraint_name: "opportunity_audit_events_actor_integrity_chk" }]).pool), /actor integrity constraint/);
  await assert.rejects(verifyMigratedSchema(target, proof, () => fakePool(rows, schemaRows(), [{ ...valid[0], check_clause: "actor_type = 'user' AND actor_user_id IS NOT NULL OR actor_type = 'system' AND actor_user_id IS NULL OR actor_type = 'other'" }]).pool), /actor integrity constraint/);
});

test("migrated schema verifier disposes pool on success and failure", async () => {
  const rows = await expectedJournalRows();
  let successEnd = 0;
  const success = fakePool(rows);
  const successPool = {
    query: success.pool.query,
    async end() { successEnd += 1; },
  };
  await verifyMigratedSchema(target, proof, () => successPool);
  assert.equal(successEnd, 1);

  let failureEnd = 0;
  const failurePool = {
    async query() { throw new Error("password=do-not-print"); },
    async end() { failureEnd += 1; },
  };
  await assert.rejects(verifyMigratedSchema(target, proof, () => failurePool), /query error/);
  assert.equal(failureEnd, 1);
});

test("migrated schema verifier produces bounded diagnostics for query failure", async () => {
  const fake = {
    async query() { throw new Error("password=do-not-print"); },
    async end() {},
  };
  await assert.rejects(verifyMigratedSchema(target, proof, () => fake), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, "PostgreSQL migrated schema verification failed (query error)");
    assert.equal(error.message.includes("do-not-print"), false);
    return true;
  });
});
