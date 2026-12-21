import test from "node:test";
import assert from "node:assert/strict";
import { decidePlan } from "../scripts/qa-impact.mjs";

const map = {
  schemaVersion: 1,
  alwaysFullPatterns: [
    "package.json",
    "package-lock.json",
    ".github/**",
    "db/**",
    "worker/**",
    "scripts/**",
    "assets/js/app.js",
    "assets/css/**",
    "tests/e2e/**"
  ],
  components: [
    {
      id: "analytics-charts",
      paths: ["assets/js/analytics-charts.mjs", "tests/analytics-charts.test.mjs"],
      dependsOn: [],
      unitTests: ["tests/analytics-charts.test.mjs"]
    },
    {
      id: "analytics-dashboard",
      paths: ["assets/js/dashboard-summary.mjs", "tests/dashboard-summary.test.mjs"],
      dependsOn: ["analytics-charts"],
      unitTests: ["tests/dashboard-summary.test.mjs"]
    }
  ]
};

const fileExists = () => true;

test("allows a mapped isolated analytics module to run selectively", () => {
  const plan = decidePlan(["assets/js/analytics-charts.mjs"], map, { fileExists });
  assert.equal(plan.profile, "SELECTIVE");
  assert.equal(plan.integralCertification, false);
  assert.deepEqual(plan.unitTests, ["tests/analytics-charts.test.mjs", "tests/dashboard-summary.test.mjs"]);
});

test("includes transitive dependent component tests", () => {
  const plan = decidePlan(["assets/js/analytics-charts.mjs"], map, { fileExists });
  assert.deepEqual(plan.selectedComponents, ["analytics-charts", "analytics-dashboard"]);
  assert.deepEqual(plan.unitTests, ["tests/analytics-charts.test.mjs", "tests/dashboard-summary.test.mjs"]);
});

test("runs the full profile for authentication, Worker, database and shared application paths", () => {
  for (const path of [
    "worker/src/index.js",
    "worker/src/permissions.js",
    "db/migrations/0042.sql",
    "assets/js/app.js",
    "assets/css/styles.css",
    ".github/workflows/ui-checks.yml",
    "package-lock.json"
  ]) {
    assert.equal(decidePlan([path], map, { fileExists }).profile, "FULL", path);
  }
});

test("runs full validation for any unmapped or mixed change", () => {
  assert.equal(decidePlan(["assets/js/analytics-charts.mjs", "assets/js/unknown-module.mjs"], map, { fileExists }).profile, "FULL");
});

test("runs full validation for empty or unsafe paths", () => {
  assert.equal(decidePlan([], map, { fileExists }).profile, "FULL");
  assert.equal(decidePlan(["../outside.js"], map, { fileExists }).profile, "FULL");
});

test("fails closed when a mapped component test is missing", () => {
  const plan = decidePlan(["assets/js/analytics-charts.mjs"], map, { fileExists: () => false });
  assert.equal(plan.profile, "FULL");
  assert.equal(plan.reason, "mapped-test-missing");
});

test("fails closed for an invalid or cyclic dependency map", () => {
  const cyclic = structuredClone(map);
  cyclic.components[0].dependsOn = ["analytics-dashboard"];
  assert.equal(decidePlan(["assets/js/analytics-charts.mjs"], cyclic, { fileExists }).profile, "FULL");
  assert.equal(decidePlan(["assets/js/analytics-charts.mjs"], null, { fileExists }).profile, "FULL");
});
