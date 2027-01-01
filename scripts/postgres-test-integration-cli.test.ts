import assert from "node:assert/strict";
import test from "node:test";
import { parseIntegrationCliArguments } from "./postgres-test-integration-cli";

test("integration CLI accepts only default or explicit tests-only mode", () => {
  assert.equal(parseIntegrationCliArguments([]), "default");
  assert.equal(parseIntegrationCliArguments(["--integration-tests-only"]), "integration-tests-only");
  for (const args of [
    ["--unknown"],
    ["--integration-tests-only", "--integration-tests-only"],
    ["--integration-tests-only", "--integration-migrate"],
    ["--integration-tests-only", "unexpected"],
  ]) {
    assert.throws(() => parseIntegrationCliArguments(args), /duplicate, conflicting or unexpected|unexpected/);
  }
});
