export type IntegrationCliMode = "default" | "integration-tests-only";

export function parseIntegrationCliArguments(args: readonly string[]): IntegrationCliMode {
  if (args.length === 0) return "default";
  if (args.length === 1 && args[0] === "--integration-tests-only") {
    return "integration-tests-only";
  }
  if (args.includes("--integration-tests-only")) {
    throw new Error("PostgreSQL integration CLI arguments are duplicate, conflicting or unexpected");
  }
  throw new Error("PostgreSQL integration CLI arguments are unexpected");
}
