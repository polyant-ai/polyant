// SPDX-License-Identifier: AGPL-3.0-or-later

// Decides which CI jobs a pull request needs from the paths it changes.
//
// Reads changed paths, one per line, on stdin and prints GitHub Actions
// outputs:
//   code=true    anything outside documentation changed: run the build and
//                test jobs;
//   docker=true  an input of the Docker builds changed: build the images.
// `--all` prints both as true without reading stdin (pushes, where every job
// runs).
//
// Both lists err towards running: a path that is not clearly documentation
// counts as code, and an unknown change set (empty, or at the API's 3000-file
// cap) runs everything.

import path from "node:path";
import { fileURLToPath } from "node:url";

// The pull request files API stops listing at this many files.
export const API_FILE_LIMIT = 3000;

/**
 * Documentation no build, test or image reads. Markdown that something does
 * read is excluded on purpose:
 *   CHANGELOG.md        parsed by the web build (generate-changelog.ts);
 *   CLAUDE.md, AGENTS.md, .claude/rules/
 *                       held to a size budget by an engine unit test;
 *   packages/, examples/
 *                       markdown there can be loaded by code or tests.
 * README.md and docs/releases/ are read by the release metadata check, which
 * runs on every change in the Repository checks job.
 */
export function isDocumentation(file) {
  if (file.startsWith("docs/")) return true;
  if (file.startsWith(".claude/")) return !file.startsWith(".claude/rules/");
  if (!file.endsWith(".md")) return false;
  if (file === "CHANGELOG.md" || file === "CLAUDE.md" || file === "AGENTS.md") return false;
  if (file.startsWith("packages/") || file.startsWith("examples/")) return false;
  return true;
}

const dockerInputs = [
  /^Dockerfile\.[^/]+$/,
  /^\.dockerignore$/,
  /^docker-entrypoint\.sh$/,
  /^(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml)$/,
  /^packages\/[^/]+\/package\.json$/,
  /^packages\/engine\/tsconfig(\.[^/]+)?\.json$/,
  /^packages\/engine\/scripts\/copy-migrations\.mjs$/,
  /^packages\/web\/(next\.config\.ts|tsconfig\.json|postcss\.config\.mjs)$/,
  /^packages\/web\/scripts\//,
  /^scripts\/collect-plugin-system-requirements\.mjs$/,
  /^scripts\/ci\/smoke-images\.sh$/,
  // The Docker job itself.
  /^\.github\/workflows\/ci\.yml$/,
];

/**
 * What the image builds depend on beyond the source that the Build job
 * already compiles: the Dockerfiles and their context rules, the manifests
 * and lockfile they install from, and the build configuration.
 */
export function isDockerInput(file) {
  return dockerInputs.some((pattern) => pattern.test(file));
}

const panelInputs = [
  /^packages\/web\//,
  /^packages\/engine\//,
  /^(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml)$/,
  /^\.github\/workflows\/ci\.yml$/,
];

/**
 * What the panel suites (every page in a browser, against the engine) can see
 * change: the panel, the engine that answers it, the dependencies of both,
 * and the job itself. A voice-only or tooling-only change cannot alter a page.
 */
export function isPanelInput(file) {
  return !isDocumentation(file) && panelInputs.some((pattern) => pattern.test(file));
}

const schemaInputs = [
  /^packages\/engine\/src\/database\//,
  // Every file drizzle.config.ts lists: `schema.ts` and `*.schema.ts`, at any depth.
  /^packages\/engine\/src\/(?:.+\/)?(?:[^/]+\.)?schema\.ts$/,
  /^packages\/engine\/drizzle\.config\.ts$/,
  /^scripts\/ci\/upgrade-from-release\.mts$/,
  /^\.github\/workflows\/ci\.yml$/,
];

/**
 * What can change how a database of the previous release upgrades: the
 * migrations and the schema files they are generated from, the upgrade check
 * itself and the job that runs it.
 */
export function isSchemaInput(file) {
  return schemaInputs.some((pattern) => pattern.test(file));
}

export function classify(files) {
  const changed = files.map((file) => file.trim()).filter(Boolean);
  if (changed.length === 0 || changed.length >= API_FILE_LIMIT) {
    return { code: true, docker: true, panel: true, schema: true };
  }
  return {
    code: changed.some((file) => !isDocumentation(file)),
    docker: changed.some(isDockerInput),
    panel: changed.some(isPanelInput),
    schema: changed.some(isSchemaInput),
  };
}

function print({ code, docker, panel, schema }) {
  process.stdout.write(`code=${code}\ndocker=${docker}\npanel=${panel}\nschema=${schema}\n`);
}

async function readStdin() {
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--all")) {
    print({ code: true, docker: true, panel: true, schema: true });
  } else {
    const files = (await readStdin()).split("\n");
    const result = classify(files);
    console.error(`${files.filter(Boolean).length} changed paths: code=${result.code} docker=${result.docker} panel=${result.panel} schema=${result.schema}`);
    print(result);
  }
}
