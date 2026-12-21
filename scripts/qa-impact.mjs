#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPORT_DIR = resolve(ROOT, ".ai-output/qa-impact");
const SHA_PATTERN = /^[a-f0-9]{40}$/i;

function globMatches(pattern, filePath) {
  const escaped = pattern.split("/").map((segment) => {
    if (segment === "**") return ".*";
    return segment.replace(/[|\\{}()[\]^$+?.]/g, "\\$&").replace(/\*/g, "[^/]*");
  }).join("/");
  return new RegExp("^" + escaped + "$", "u").test(filePath);
}

function normalizePath(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const normalized = value.replace(/\\/g, "/").replace(/^\.\//, "");
  if (normalized.startsWith("/") || normalized.split("/").some((part) => part === "..")) return null;
  return normalized;
}

function fullPlan(changedFiles, reason) {
  return Object.freeze({
    profile: "FULL",
    integralCertification: true,
    changedFiles: Object.freeze([...changedFiles]),
    selectedComponents: Object.freeze([]),
    unitTests: Object.freeze([]),
    reason
  });
}

export function decidePlan(changedFiles, map, { fileExists = (path) => existsSync(resolve(ROOT, path)) } = {}) {
  const normalized = Array.isArray(changedFiles)
    ? changedFiles.map(normalizePath)
    : [];
  if (!Array.isArray(changedFiles) || !normalized.length || normalized.some((item) => !item)) {
    return fullPlan([], "missing-or-invalid-changed-paths");
  }
  if (normalized.some((item) => item === null)) {
    return fullPlan([], "unsafe-changed-path");
  }
  const paths = [...new Set(normalized)].sort();
  if (!map || map.schemaVersion !== 1 || !Array.isArray(map.components) ||
      !Array.isArray(map.alwaysFullPatterns)) {
    return fullPlan(paths, "impact-map-invalid");
  }
  if (paths.some((path) => map.alwaysFullPatterns.some((pattern) => globMatches(pattern, path)))) {
    return fullPlan(paths, "shared-or-high-risk-path");
  }

  const byId = new Map();
  for (const component of map.components) {
    if (!component || typeof component.id !== "string" || !component.id ||
        byId.has(component.id) || !Array.isArray(component.paths) ||
        !Array.isArray(component.dependsOn) || !Array.isArray(component.unitTests) ||
        component.unitTests.length === 0) {
      return fullPlan(paths, "impact-map-component-invalid");
    }
    byId.set(component.id, component);
  }
  for (const component of map.components) {
    if (component.dependsOn.some((id) => !byId.has(id))) {
      return fullPlan(paths, "impact-map-dependency-missing");
    }
  }

  // Validate the dependency graph before using it. Cycles are never treated as safe.
  const visiting = new Set();
  const visited = new Set();
  const visit = (id) => {
    if (visiting.has(id)) return false;
    if (visited.has(id)) return true;
    visiting.add(id);
    for (const dependency of byId.get(id).dependsOn) {
      if (!visit(dependency)) return false;
    }
    visiting.delete(id);
    visited.add(id);
    return true;
  };
  for (const id of byId.keys()) {
    if (!visit(id)) return fullPlan(paths, "impact-map-cycle");
  }

  const changedComponents = new Set();
  for (const path of paths) {
    const owners = map.components.filter((component) => component.paths.includes(path));
    if (owners.length !== 1) return fullPlan(paths, "unmapped-or-ambiguous-path");
    changedComponents.add(owners[0].id);
  }

  // Include every component that transitively depends on a changed component.
  const selected = new Set(changedComponents);
  let changed = true;
  while (changed) {
    changed = false;
    for (const component of map.components) {
      if (!selected.has(component.id) && component.dependsOn.some((id) => selected.has(id))) {
        selected.add(component.id);
        changed = true;
      }
    }
  }

  const selectedComponents = [...selected].sort();
  const unitTests = [...new Set(selectedComponents.flatMap((id) => byId.get(id).unitTests))].sort();
  if (!unitTests.length || unitTests.some((path) => !fileExists(path))) {
    return fullPlan(paths, "mapped-test-missing");
  }
  return Object.freeze({
    profile: "SELECTIVE",
    integralCertification: false,
    changedFiles: Object.freeze(paths),
    selectedComponents: Object.freeze(selectedComponents),
    unitTests: Object.freeze(unitTests),
    reason: "all-changed-paths-covered-by-reviewed-map"
  });
}

function changedPathsFromGit(baseSha, headSha) {
  if (!SHA_PATTERN.test(baseSha ?? "") || !SHA_PATTERN.test(headSha ?? "")) {
    return { paths: [], reason: "base-or-head-sha-unavailable" };
  }
  try {
    const output = execFileSync("git", ["diff", "--name-only", "--diff-filter=ACMR", baseSha + "..." + headSha], {
      cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 5 * 1024 * 1024
    });
    const paths = output.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
    if (!paths.length) return { paths: [], reason: "empty-or-unavailable-diff" };
    return { paths, reason: null };
  } catch {
    return { paths: [], reason: "git-diff-failed" };
  }
}

function runCommand(label, command, args) {
  console.log("\n=== " + label + " ===");
  console.log([command, ...args].join(" "));
  const result = spawnSync(command, args, { cwd: ROOT, stdio: "inherit", env: process.env });
  const exitCode = Number.isInteger(result.status) ? result.status : 1;
  return {
    label,
    command: [command, ...args],
    status: exitCode === 0 ? "PASS" : "FAIL",
    exitCode,
    error: result.error ? String(result.error.message ?? result.error) : null
  };
}

function renderMarkdown(report) {
  return [
    "# ERP QA impact certification",
    "",
    "- **Result:** " + report.result,
    "- **Profile:** " + report.profile,
    "- **Integral certification:** " + (report.integralCertification ? "YES" : "NO"),
    "- **Commit:** " + (report.headSha ?? "unknown"),
    "- **Planner reason:** " + report.reason,
    "",
    "## Changed paths",
    "",
    ...(report.changedFiles.length ? report.changedFiles.map((path) => "- " + path) : ["- Not available; full profile selected."]),
    "",
    "## Selected component tests",
    "",
    ...(report.unitTests.length ? report.unitTests.map((path) => "- " + path) : ["- Full regression suite"]),
    "",
    "## Executed gates",
    "",
    "| Gate | Status | Exit code |",
    "| --- | --- | ---: |",
    ...report.commands.map((item) => "| " + item.label + " | **" + item.status + "** | " + item.exitCode + " |"),
    "",
    "A SELECTIVE PASS certifies only the listed low-risk test scope plus the always-run database, build and static checks. It is not integral certification. Main-branch pushes, manual runs, and any unmapped/shared/high-risk change run the complete ERP validation suite.",
    "No prior test evidence is reused."
  ].join("\n");
}

async function main() {
  const forceFull = process.env.QA_FORCE_FULL === "true";
  const diff = forceFull
    ? { paths: [], reason: "event-requires-full-certification" }
    : changedPathsFromGit(process.env.QA_BASE_SHA, process.env.QA_DIFF_HEAD_SHA);
  let impactMap = null;
  try {
    impactMap = JSON.parse(readFileSync(resolve(ROOT, "config/qa-impact-map.json"), "utf8"));
  } catch {
    // An unreadable or malformed map is a hard fallback to the full suite.
  }
  const plan = forceFull
    ? fullPlan([], diff.reason)
    : decidePlan(diff.paths, impactMap);
  const report = {
    schemaVersion: 1,
    engine: "ERP QA Impact Runner",
    result: "NOT_RUN",
    profile: plan.profile,
    integralCertification: plan.integralCertification,
    headSha: process.env.GITHUB_SHA ?? process.env.QA_DIFF_HEAD_SHA ?? null,
    reason: diff.reason ?? plan.reason,
    changedFiles: [...plan.changedFiles],
    selectedComponents: [...plan.selectedComponents],
    unitTests: [...plan.unitTests],
    commands: [],
    startedAt: new Date().toISOString(),
    completedAt: null
  };

  const steps = plan.profile === "FULL"
    ? [{ label: "Full ERP validation", command: "bash", args: ["scripts/run-validation.sh"] }]
    : [
        { label: "Database migration integrity", command: "npm", args: ["run", "check:db"] },
        { label: "Database migration readiness", command: "npm", args: ["run", "check:db:ready"] },
        { label: "Production bundle build", command: "npm", args: ["run", "build"] },
        { label: "Static UI and asset checks", command: "python3", args: ["scripts/check-ui.py"] },
        { label: "Mapped unit tests", command: process.execPath, args: ["--test", ...plan.unitTests] }
      ];

  let failed = false;
  for (const step of steps) {
    const outcome = runCommand(step.label, step.command, step.args);
    report.commands.push(outcome);
    if (outcome.status !== "PASS") {
      failed = true;
      break;
    }
  }
  report.result = failed ? "FAILED" : "PASSED";
  report.completedAt = new Date().toISOString();
  mkdirSync(REPORT_DIR, { recursive: true });
  writeFileSync(resolve(REPORT_DIR, "qa-impact-report.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
  writeFileSync(resolve(REPORT_DIR, "qa-impact-report.md"), renderMarkdown(report) + "\n", "utf8");
  console.log("\n[ERP QA] " + report.result + " — " + report.profile +
    (report.integralCertification ? " — integral profile" : " — selective / non-integral"));
  console.log("Report: .ai-output/qa-impact/qa-impact-report.md");
  if (failed) process.exitCode = 1;
}

const isDirect = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isDirect) {
  main().catch((error) => {
    console.error("[ERP QA] Runner failed closed: " + (error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  });
}
