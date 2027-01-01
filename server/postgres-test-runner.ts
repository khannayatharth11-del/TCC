import { spawnSync } from "node:child_process";
import { lookup } from "node:dns/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import * as schema from "@shared/schema";
import { writeSystemInvitationExpiryAudit } from "./organization-audit";
import {
  assertPostgresDnsResolution,
  assertPostgresRunnerHasNoDockerAccess,
  disposableDatabaseEnvironment,
  disposablePostgresNetworkAlias,
  parseRunnerAttestedTarget,
  parseDisposableRunId,
  redactPostgresSecrets,
  verifyDisposablePostgresDatabase,
  type DisposablePostgresContainerProof,
  type DisposablePostgresTarget,
} from "./postgres-test-safety";

type RunnerOperation =
  | "preflight"
  | "integration-migrate"
  | "integration-tests"
  | "migration-rehearsal";

interface MigrationJournal {
  version: string;
  dialect: string;
  entries: Array<{ idx: number; tag: string; [key: string]: unknown }>;
  [key: string]: unknown;
}

export function migrationRehearsalLegacyAction(uuid: string): string {
  return `stage3_legacy_${uuid.replaceAll("-", "")}`;
}

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const migrationsDirectory = join(projectRoot, "migrations");
let reportTarget: DisposablePostgresTarget | undefined;

function assertRunnerProcessIsolation(): void {
  assertPostgresRunnerHasNoDockerAccess(
    process.env,
    [],
    ["/var/run/docker.sock", "/run/docker.sock", "/run/podman/podman.sock"]
      .some((path) => existsSync(path)),
  );
}

function readRunnerTarget(): {
  target: DisposablePostgresTarget;
  proof: DisposablePostgresContainerProof;
} {
  const connectionString = process.env.CYBERCONNECT_POSTGRES_RUNNER_DATABASE_URL;
  const runId = parseDisposableRunId(
    process.env.CYBERCONNECT_POSTGRES_RUNNER_RUN_ID,
    "CYBERCONNECT_POSTGRES_RUNNER_RUN_ID",
  );
  const networkAlias = disposablePostgresNetworkAlias(runId);
  const parsed = parseRunnerAttestedTarget(
    process.env,
    connectionString,
    "CYBERCONNECT_POSTGRES_RUNNER_DATABASE_URL",
    runId,
    networkAlias,
  );
  reportTarget = parsed.target;
  return { target: parsed.target, proof: parsed.proof };
}

async function assertDatabaseDnsIdentity(
  target: DisposablePostgresTarget,
  proof: DisposablePostgresContainerProof,
): Promise<void> {
  let addresses: string[];
  try {
    addresses = (await lookup(target.hostname, { all: true, verbatim: true }))
      .map((entry) => entry.address);
  } catch {
    throw new Error("PostgreSQL network alias could not be resolved from the isolated runner");
  }
  assertPostgresDnsResolution(target.hostname, addresses, proof);
}

function requireEmptyFlag(): boolean {
  const value = process.env.CYBERCONNECT_POSTGRES_RUNNER_REQUIRE_EMPTY;
  if (value !== "true" && value !== "false") {
    throw new Error("PostgreSQL runner requires an explicit empty-catalog policy");
  }
  return value === "true";
}

async function verifyTarget(
  target: DisposablePostgresTarget,
  proof: DisposablePostgresContainerProof,
  requireEmpty: boolean,
) {
  await assertDatabaseDnsIdentity(target, proof);
  return verifyDisposablePostgresDatabase(target, proof, { requireEmpty });
}

export const requiredMigratedSchemaColumns: Readonly<Record<string, readonly string[]>> = {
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

interface MigratedSchemaPool {
  query(queryText: string): Promise<{ rows: unknown[] }>;
  end(): Promise<void>;
}

type MigratedSchemaPoolFactory = (connectionString: string) => MigratedSchemaPool;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStrictString(value: unknown): value is string {
  return typeof value === "string";
}

type ActorIntegrityToken =
  | { kind: "identifier"; value: "actor_type" | "actor_user_id" }
  | { kind: "literal"; value: string }
  | { kind: "operator"; value: "=" | "AND" | "OR" | "IS" | "NOT" | "NULL" }
  | { kind: "paren"; value: "(" | ")" };

function maskSqlLiterals(value: string): { masked: string; literals: string[] } {
  const literals: string[] = [];
  let masked = "";
  let index = 0;
  while (index < value.length) {
    if (value[index] !== "'") {
      masked += value[index];
      index += 1;
      continue;
    }
    const start = index;
    index += 1;
    while (index < value.length) {
      if (value[index] === "'" && value[index + 1] === "'") {
        index += 2;
      } else if (value[index] === "'") {
        index += 1;
        break;
      } else {
        index += 1;
      }
    }
    const placeholder = `__SQL_LITERAL_${literals.length}__`;
    literals.push(value.slice(start, index));
    masked += placeholder;
  }
  return { masked, literals };
}

function tokenizeActorIntegrityExpression(value: string): ActorIntegrityToken[] | undefined {
  const masked = maskSqlLiterals(value);
  let normalized = masked.masked
    .replace(/"opportunity_audit_events"\."(actor_type|actor_user_id)"/g, "$1")
    .replace(/"(actor_type|actor_user_id)"/g, "$1")
    .replace(/opportunity_audit_events\./g, "")
    .replace(/\(\(actor_type\)\)::text/g, "actor_type")
    .replace(/\(actor_type\)::text/g, "actor_type")
    .replace(/actor_type::text/g, "actor_type")
    .replace(/(__SQL_LITERAL_\d+__)::text/g, "$1")
    .replace(/\s+/g, "")
    .replace(/"/g, "")
    .toLowerCase();
  const tokens: ActorIntegrityToken[] = [];
  let index = 0;
  while (index < normalized.length) {
    const char = normalized[index]!;
    if (char === "(" || char === ")") {
      tokens.push({ kind: "paren", value: char });
      index += 1;
    } else if (char === "=") {
      tokens.push({ kind: "operator", value: "=" });
      index += 1;
    } else {
      const match = normalized.slice(index).match(/^(actor_type|actor_user_id|__sql_literal_\d+__|and|or|is|not|null)/);
      if (!match) return undefined;
      const word = match[0];
      if (word === "actor_type" || word === "actor_user_id") {
        tokens.push({ kind: "identifier", value: word });
      } else if (word.startsWith("__sql_literal_")) {
        const literalIndex = Number(word.slice("__sql_literal_".length).replace(/__$/, ""));
        const literal = masked.literals[literalIndex];
        if (literal === undefined) return undefined;
        tokens.push({ kind: "literal", value: literal });
      } else {
        tokens.push({ kind: "operator", value: word.toUpperCase() as "AND" | "OR" | "IS" | "NOT" | "NULL" });
      }
      index += word.length;
    }
  }
  return tokens;
}

function parseActorIntegrityExpression(tokens: ActorIntegrityToken[]): string | undefined {
  let index = 0;
  const parseAtom = (): string | undefined => {
    if (tokens[index]?.kind === "paren" && tokens[index]?.value === "(") {
      index += 1;
      const expression = parseOr();
      if (expression === undefined || tokens[index]?.kind !== "paren" || tokens[index]?.value !== ")") {
        return undefined;
      }
      index += 1;
      return expression;
    }
    const identifier = tokens[index];
    if (identifier?.kind !== "identifier") return undefined;
    index += 1;
    if (identifier.value === "actor_type") {
      if (tokens[index]?.kind !== "operator" || tokens[index]?.value !== "=") return undefined;
      index += 1;
      const literal = tokens[index];
      if (literal?.kind !== "literal") return undefined;
      index += 1;
      if (literal.value !== "'user'" && literal.value !== "'system'") return undefined;
      return `actor_type=${literal.value}`;
    }
    if (tokens[index]?.kind !== "operator" || tokens[index]?.value !== "IS") return undefined;
    index += 1;
    let not = false;
    if (tokens[index]?.kind === "operator" && tokens[index]?.value === "NOT") {
      not = true;
      index += 1;
    }
    if (tokens[index]?.kind !== "operator" || tokens[index]?.value !== "NULL") return undefined;
    index += 1;
    return `actor_user_id IS ${not ? "NOT " : ""}NULL`;
  };
  const parseAnd = (): string | undefined => {
    let left = parseAtom();
    if (left === undefined) return undefined;
    while (tokens[index]?.kind === "operator" && tokens[index]?.value === "AND") {
      index += 1;
      const right = parseAtom();
      if (right === undefined) return undefined;
      left = `(${left} AND ${right})`;
    }
    return left;
  };
  const parseOr = (): string | undefined => {
    let left = parseAnd();
    if (left === undefined) return undefined;
    while (tokens[index]?.kind === "operator" && tokens[index]?.value === "OR") {
      index += 1;
      const right = parseAnd();
      if (right === undefined) return undefined;
      left = `(${left} OR ${right})`;
    }
    return left;
  };
  const parsed = parseOr();
  return parsed !== undefined && index === tokens.length ? parsed : undefined;
}

export function isExpectedActorIntegrityExpression(value: unknown): boolean {
  if (!isStrictString(value)) return false;
  const actual = tokenizeActorIntegrityExpression(value);
  const expected = tokenizeActorIntegrityExpression(
    "((actor_type = 'user' AND actor_user_id IS NOT NULL) OR " +
    "(actor_type = 'system' AND actor_user_id IS NULL))",
  );
  if (!actual || !expected) return false;
  const actualCanonical = parseActorIntegrityExpression(actual);
  const expectedCanonical = parseActorIntegrityExpression(expected);
  return actualCanonical !== undefined && actualCanonical === expectedCanonical;
}

export async function verifyMigratedSchema(
  target: DisposablePostgresTarget,
  proof: DisposablePostgresContainerProof,
  poolFactory: MigratedSchemaPoolFactory = (connectionString) => new Pool({
    connectionString,
    connectionTimeoutMillis: 5000,
    statement_timeout: 5000,
  }),
): Promise<void> {
  const pool = poolFactory(target.connectionString);
  try {
    let identityResult: { rows: unknown[] };
    let journalResult: { rows: unknown[] };
    let schemaResult: { rows: unknown[] };
    let constraintResult: { rows: unknown[] };
    try {
      identityResult = await pool.query(
        "SELECT current_database() AS database_name, current_user AS role_name",
      );
      journalResult = await pool.query(
        "SELECT m.id::text AS id, m.hash, m.created_at::text AS created_at FROM drizzle.__drizzle_migrations AS m ORDER BY m.id",
      );
      schemaResult = await pool.query(
        `SELECT c.relkind::text AS relkind, col.table_name, col.column_name
           FROM information_schema.columns AS col
           JOIN pg_catalog.pg_namespace AS n ON n.nspname=col.table_schema
           JOIN pg_catalog.pg_class AS c ON c.relnamespace=n.oid AND c.relname=col.table_name
          WHERE col.table_schema='public'
            AND col.table_name IN ('users','organizations','organization_memberships','organization_invitations','organization_evidence_submissions','opportunity_audit_events','content','jobs','opportunity_applications','opportunity_application_notes')
          ORDER BY col.table_name,col.column_name`,
      );
      constraintResult = await pool.query(
        `SELECT n.nspname AS schema_name, t.relname AS table_name,
                c.conname AS constraint_name, c.contype::text AS constraint_type,
                c.convalidated AS validated,
                pg_get_expr(c.conbin, c.conrelid, true) AS check_clause
           FROM pg_catalog.pg_constraint AS c
           JOIN pg_catalog.pg_class AS t ON t.oid=c.conrelid
           JOIN pg_catalog.pg_namespace AS n ON n.oid=t.relnamespace
          WHERE n.nspname='public'
            AND t.relname='opportunity_audit_events'
            AND c.conname='opportunity_audit_events_actor_integrity_chk'`,
      );
    } catch {
      throw new Error("PostgreSQL migrated schema verification failed (query error)");
    }

    if (
      identityResult.rows.length !== 1 ||
      !isRecord(identityResult.rows[0]) ||
      identityResult.rows[0].database_name !== target.databaseName ||
      identityResult.rows[0].role_name !== target.username
    ) {
      throw new Error("PostgreSQL migrated schema identity is inconsistent");
    }

    const journalPath = join(migrationsDirectory, "meta", "_journal.json");
    let journal: MigrationJournal;
    try {
      journal = JSON.parse(await readFile(journalPath, "utf8")) as MigrationJournal;
    } catch {
      throw new Error("PostgreSQL migration journal artifact is malformed");
    }
    if (
      journal.version !== "7" ||
      journal.dialect !== "postgresql" ||
      !Array.isArray(journal.entries)
    ) {
      throw new Error("PostgreSQL migration journal artifact is malformed");
    }
    const expectedJournal: Array<{ id: string; hash: string; created_at: string }> = [];
    for (let index = 0; index < journal.entries.length; index += 1) {
      const entry = journal.entries[index]!;
      if (
        !isRecord(entry) ||
        entry.idx !== index ||
        !isStrictString(entry.tag) ||
        entry.tag.length === 0 ||
        !Number.isSafeInteger(entry.when) ||
        (entry.when as number) < 0 ||
        entry.breakpoints !== true
      ) {
        throw new Error("PostgreSQL migration journal artifact is malformed");
      }
      let sql: string;
      try {
        sql = await readFile(join(migrationsDirectory, `${entry.tag}.sql`), "utf8");
      } catch {
        throw new Error("PostgreSQL migration SQL artifact is missing");
      }
      expectedJournal.push({
        id: String(index + 1),
        hash: createHash("sha256").update(sql).digest("hex"),
        created_at: String(entry.when),
      });
    }
    if (
      journalResult.rows.length !== expectedJournal.length ||
      journalResult.rows.some((row, index) => {
        if (!isRecord(row) ||
            !isStrictString(row.id) ||
            !isStrictString(row.hash) ||
            !isStrictString(row.created_at)) return true;
        const expected = expectedJournal[index]!;
        return row.id !== expected.id ||
          row.hash !== expected.hash ||
          row.created_at !== expected.created_at;
      })
    ) {
      throw new Error("PostgreSQL migration journal rows are missing, extra, duplicate or inconsistent");
    }

    const actualColumns = new Map<string, Set<string>>();
    for (const row of schemaResult.rows) {
      if (!isRecord(row) ||
          !isStrictString(row.relkind) ||
          (row.relkind !== "r" && row.relkind !== "p") ||
          !isStrictString(row.table_name) ||
          !isStrictString(row.column_name)) {
        throw new Error("PostgreSQL migrated schema result is malformed");
      }
      const columns = actualColumns.get(row.table_name) ?? new Set<string>();
      columns.add(row.column_name);
      actualColumns.set(row.table_name, columns);
    }
    for (const [tableName, columns] of Object.entries(requiredMigratedSchemaColumns)) {
      const actual = actualColumns.get(tableName);
      if (!actual || columns.some((column) => !actual.has(column))) {
        throw new Error("PostgreSQL migrated schema is missing required structures");
      }
    }

    const constraint = constraintResult.rows[0];
    if (
      constraintResult.rows.length !== 1 ||
      !isRecord(constraint) ||
      constraint.schema_name !== "public" ||
      constraint.table_name !== "opportunity_audit_events" ||
      constraint.constraint_name !== "opportunity_audit_events_actor_integrity_chk" ||
      constraint.constraint_type !== "c" ||
      constraint.validated !== true ||
      !isExpectedActorIntegrityExpression(constraint.check_clause)
    ) {
      throw new Error("PostgreSQL migrated schema actor integrity constraint is missing or inconsistent");
    }

    assert.equal(proof.databasePort, 5432);
  } finally {
    await pool.end();
  }
}

function runChild(command: string, args: string[]): number {
  if (!reportTarget) throw new Error("PostgreSQL target must be verified before child execution");
  const environment = {
    ...process.env,
    ...disposableDatabaseEnvironment(reportTarget),
    HOME: "/tmp",
    TMPDIR: "/tmp",
    npm_config_cache: "/tmp/npm-cache",
  };
  const result = spawnSync(command, args, {
    cwd: projectRoot,
    env: environment,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 20 * 1024 * 1024,
  });
  if (result.error) {
    throw new Error(`Unable to start ${command} in the isolated PostgreSQL runner`);
  }
  const output = redactPostgresSecrets(
    `${result.stdout ?? ""}${result.stderr ?? ""}`,
    [reportTarget],
  );
  if (output) process.stdout.write(output);
  return result.status ?? 1;
}

async function applyFirstTenMigrations(
  database: ReturnType<typeof drizzle>,
  temporaryDirectory: string,
): Promise<void> {
  const journalPath = join(migrationsDirectory, "meta", "_journal.json");
  const journal = JSON.parse(await readFile(journalPath, "utf8")) as MigrationJournal;
  const entries = journal.entries.filter((entry) => entry.idx <= 9);
  assert.equal(entries.length, 10, "Expected migrations 0000 through 0009");

  const partialDirectory = join(temporaryDirectory, "migrations-0000-through-0009");
  const metadataDirectory = join(partialDirectory, "meta");
  await mkdir(metadataDirectory, { recursive: true });
  await writeFile(
    join(metadataDirectory, "_journal.json"),
    `${JSON.stringify({ ...journal, entries }, null, 2)}\n`,
  );
  for (const entry of entries) {
    await copyFile(
      join(migrationsDirectory, `${entry.tag}.sql`),
      join(partialDirectory, `${entry.tag}.sql`),
    );
  }

  await migrate(database, { migrationsFolder: partialDirectory });
}

async function runMigrationRehearsal(
  target: DisposablePostgresTarget,
  proof: DisposablePostgresContainerProof,
): Promise<number> {
  const userId = randomUUID();
  const organizationId = randomUUID();
  const invitationId = randomUUID();
  const legacyAction = migrationRehearsalLegacyAction(randomUUID());
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cyberconnect-pg-rehearsal-"));
  const pool = new Pool({
    connectionString: target.connectionString,
    connectionTimeoutMillis: 5000,
    statement_timeout: 10000,
  });
  const database = drizzle(pool, { schema });
  let fixtureCreated = false;

  async function seedLegacyRows(): Promise<void> {
    fixtureCreated = true;
    await pool.query(
      "INSERT INTO users (id, email, username) VALUES ($1, $2, $3)",
      [userId, `${userId}@example.test`, `test-${userId}`],
    );
    await pool.query(
      "INSERT INTO organizations (id, name, created_by) VALUES ($1, $2, $3)",
      [organizationId, `Synthetic rehearsal ${organizationId}`, userId],
    );
    await pool.query(
      `INSERT INTO opportunity_audit_events
         (actor_user_id, organization_id, action, details)
       VALUES ($1, $2, $3, '{}'::jsonb)`,
      [userId, organizationId, legacyAction],
    );
  }

  async function verifyMigration0010(): Promise<void> {
    await migrate(database, { migrationsFolder: migrationsDirectory });

    const legacyResult = await pool.query(
      `SELECT actor_type, actor_user_id
         FROM opportunity_audit_events
        WHERE organization_id = $1 AND action = $2`,
      [organizationId, legacyAction],
    );
    assert.deepEqual(legacyResult.rows, [{ actor_type: "user", actor_user_id: userId }]);
    console.log("PASS migration 0010 preserves a pre-existing synthetic user audit actor");

    await writeSystemInvitationExpiryAudit(database, { organizationId, invitationId });
    const systemResult = await pool.query(
      `SELECT actor_type, actor_user_id, action
         FROM opportunity_audit_events
        WHERE organization_id = $1 AND action = 'organization_invitation_expired'
          AND details->>'invitationId' = $2`,
      [organizationId, invitationId],
    );
    assert.deepEqual(systemResult.rows, [{
      actor_type: "system",
      actor_user_id: null,
      action: "organization_invitation_expired",
    }]);
    console.log("PASS application system-audit writer persists a valid system actor");
  }

  async function cleanupSyntheticRows(): Promise<void> {
    if (!fixtureCreated) return;
    await pool.query(
      "DELETE FROM opportunity_audit_events WHERE organization_id = $1 OR actor_user_id = $2",
      [organizationId, userId],
    );
    await pool.query("DELETE FROM organizations WHERE id = $1", [organizationId]);
    await pool.query("DELETE FROM users WHERE id = $1", [userId]);
  }

  try {
    const identity = await verifyTarget(target, proof, true);
    assert.equal(identity.databaseName, target.databaseName);
    const targetResult = await pool.query(
      `SELECT current_database() AS database_name, current_user AS role_name,
              to_regclass('public.users') AS users_table,
              to_regclass('drizzle.__drizzle_migrations') AS migration_table,
              (SELECT count(*)::int FROM pg_tables WHERE schemaname = 'public') AS public_table_count`,
    );
    assert.equal(targetResult.rows[0]?.database_name, target.databaseName);
    assert.equal(targetResult.rows[0]?.role_name, target.username);
    assert.equal(targetResult.rows[0]?.users_table, null, "Migration rehearsal database must be empty");
    assert.equal(targetResult.rows[0]?.migration_table, null, "Migration rehearsal database must be unmigrated");
    assert.equal(targetResult.rows[0]?.public_table_count, 0, "Migration rehearsal database must contain no public tables");

    await applyFirstTenMigrations(database, temporaryDirectory);
    const partialJournal = await pool.query(
      "SELECT count(*)::int AS count FROM drizzle.__drizzle_migrations",
    );
    assert.equal(partialJournal.rows[0]?.count, 10);
    console.log("PASS Drizzle migrator applied migrations 0000 through 0009.");
    await seedLegacyRows();
    await verifyMigration0010();
    const finalJournal = await pool.query(
      "SELECT count(*)::int AS count FROM drizzle.__drizzle_migrations",
    );
    assert.equal(finalJournal.rows[0]?.count, 11);
    console.log("PASS migration journal contains exactly migrations 0000 through 0010.");
    return 0;
  } finally {
    try {
      await cleanupSyntheticRows();
    } finally {
      try {
        await pool.end();
      } finally {
        await rm(temporaryDirectory, { recursive: true, force: true });
      }
    }
  }
}

async function main(): Promise<void> {
  loadRunnerSecretEnvironment();
  assertRunnerProcessIsolation();
  const { target, proof } = readRunnerTarget();
  const operation = process.argv[2] as RunnerOperation | undefined;
  if (!operation || ![
    "preflight",
    "integration-migrate",
    "integration-tests",
    "migration-rehearsal",
  ].includes(operation)) {
    throw new Error("PostgreSQL runner operation is invalid");
  }
  const requireEmpty = requireEmptyFlag();

  if (operation === "preflight") {
    const verified = await verifyTarget(target, proof, requireEmpty);
    console.log(`VERIFIED_POSTGRES_DATABASE=${JSON.stringify(verified)}`);
    return;
  }
  if (operation === "integration-migrate") {
    await verifyTarget(target, proof, true);
    const status = runChild("npm", ["run", "db:migrate"]);
    if (status !== 0) process.exitCode = status;
    return;
  }
  if (operation === "integration-tests") {
    await verifyTarget(target, proof, false);
    await verifyMigratedSchema(target, proof);
    const tsx = join(projectRoot, "node_modules", "tsx", "dist", "cli.mjs");
    const status = runChild(process.execPath, [
      tsx,
      "--test",
      "--test-concurrency=1",
      "server/postgres-integration.test.ts",
    ]);
    if (status !== 0) process.exitCode = status;
    return;
  }
  await runMigrationRehearsal(target, proof);
}

function loadRunnerSecretEnvironment(): void {
  const secretPath = process.env.CYBERCONNECT_POSTGRES_RUNNER_SECRET_FILE;
  if (secretPath !== "/run/secrets/postgres-test.json") {
    throw new Error("PostgreSQL runner secret file is not mounted at its approved path");
  }
  let secretEnvironment: unknown;
  try {
    secretEnvironment = JSON.parse(readFileSync(secretPath, "utf8")) as unknown;
  } catch {
    throw new Error("PostgreSQL runner secret file is unavailable or malformed");
  }
  const allowedKeys = new Set([
    "NODE_ENV",
    "HOME",
    "TMPDIR",
    "npm_config_cache",
    "DATABASE_URL",
    "DATABASE_TARGET",
    "DATABASE_EXPECTED_HOST",
    "CYBERCONNECT_POSTGRES_RUNNER_DATABASE_URL",
    "CYBERCONNECT_POSTGRES_RUNNER_CREDENTIAL_EXPIRY",
    "CYBERCONNECT_POSTGRES_RUNNER_RUN_ID",
    "CYBERCONNECT_POSTGRES_RUNNER_PROOF_JSON",
    "CYBERCONNECT_POSTGRES_RUNNER_REQUIRE_EMPTY",
    "CYBERCONNECT_PG_TEST_DATABASE_URL",
    "CYBERCONNECT_PG_TEST_CONTAINER_ID",
    "CYBERCONNECT_PG_TEST_RUN_ID",
    "CYBERCONNECT_PG_TEST_NETWORK_ALIAS",
    "CYBERCONNECT_PG_MIGRATION_DATABASE_URL",
    "CYBERCONNECT_PG_MIGRATION_CONTAINER_ID",
    "CYBERCONNECT_PG_MIGRATION_RUN_ID",
    "CYBERCONNECT_PG_MIGRATION_NETWORK_ALIAS",
  ]);
  if (
    !secretEnvironment ||
    typeof secretEnvironment !== "object" ||
    Array.isArray(secretEnvironment) ||
    Object.entries(secretEnvironment).some(([key, value]) =>
      !allowedKeys.has(key) || typeof value !== "string"
    )
  ) {
    throw new Error("PostgreSQL runner secret file contains unexpected environment data");
  }
  for (const [key, value] of Object.entries(secretEnvironment)) {
    if (typeof value !== "string") {
      throw new Error("PostgreSQL runner secret file contains a non-string value");
    }
    process.env[key] = value;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
  .catch((error: unknown) => {
    const message = error instanceof Error ? error.message : "PostgreSQL runner failed";
    console.error(reportTarget ? redactPostgresSecrets(message, [reportTarget]) : message);
    process.exitCode = 1;
  })
  .finally(() => {
    for (const key of [
      "DATABASE_URL",
      "DATABASE_TARGET",
      "DATABASE_EXPECTED_HOST",
      "CYBERCONNECT_POSTGRES_RUNNER_SECRET_FILE",
      "CYBERCONNECT_POSTGRES_RUNNER_DATABASE_URL",
      "CYBERCONNECT_POSTGRES_RUNNER_CREDENTIAL_EXPIRY",
      "CYBERCONNECT_POSTGRES_RUNNER_RUN_ID",
      "CYBERCONNECT_POSTGRES_RUNNER_PROOF_JSON",
      "CYBERCONNECT_POSTGRES_RUNNER_REQUIRE_EMPTY",
      "CYBERCONNECT_PG_TEST_DATABASE_URL",
      "CYBERCONNECT_PG_TEST_CONTAINER_ID",
      "CYBERCONNECT_PG_TEST_RUN_ID",
      "CYBERCONNECT_PG_TEST_NETWORK_ALIAS",
      "CYBERCONNECT_PG_MIGRATION_DATABASE_URL",
      "CYBERCONNECT_PG_MIGRATION_CONTAINER_ID",
      "CYBERCONNECT_PG_MIGRATION_RUN_ID",
      "CYBERCONNECT_PG_MIGRATION_NETWORK_ALIAS",
    ]) {
      delete process.env[key];
    }
  });
}
