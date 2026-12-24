// SPDX-License-Identifier: AGPL-3.0-or-later

import { defineConfig } from "vitest/config";
import { resolve } from "path";
import react from "@vitejs/plugin-react";

// One time zone on every machine, and not UTC, where reading a UTC time as local
// goes unnoticed. Set here because a worker thread cannot change its own.
process.env.TZ = "Europe/Rome";

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      "@": resolve(__dirname, "src"),
    },
  },
  test: {
    globals: true,
    environment: "jsdom",
    // A test that asserts nothing passes whatever the code does.
    expect: { requireAssertions: true },
    /*
      Each test file still gets a fresh jsdom, but inside a VM context on a
      reused worker thread instead of a new process. Building jsdom per file
      was about half of the suite's wall time under the default `forks` pool.
      The trade-off is that a test cannot redefine non-configurable globals
      such as `window.location`: navigate with `history.pushState` and replace
      globals with `vi.stubGlobal`, which `unstubGlobals` undoes after each test.
    */
    pool: "vmThreads",
    unstubGlobals: true,
    include: ["**/*.test.ts", "**/*.test.tsx"],
    setupFiles: ["./src/test-setup.ts"],
    css: false,
    /*
      A RATCHET, not a target.

      These floors sit about two points under what the suite actually covered
      across every file in `src` when they were set on 2026-11-04 (statements
      75.76, branches 70.90, functions 72.69, lines 77.36). They are not an aspiration:
      their only job is to stop a PR from LOWERING coverage. The buffer exists so
      a refactor that legitimately deletes covered code does not fail the build.

      Raising these floors is a deliberate act taken with a measurement in hand,
      not something inherited from prose.

      Enforced only when coverage is requested (CI passes --coverage), so a local
      `pnpm run test:unit` stays fast.
    */
    coverage: {
      // Measure every source file, not only the ones a test happens to import:
      // an untested module must count against the total instead of vanishing
      // from it.
      include: ["src/**/*.{ts,tsx}"],
      exclude: ["src/**/*.test.{ts,tsx}", "src/**/*.d.ts", "src/test-setup.ts", "src/test-utils.tsx", "src/test-fixtures/**"],
      thresholds: { statements: 73, branches: 68, functions: 70, lines: 75 },
      // The totals are what the ratchet reads; the per-file table and the HTML
      // report filled the CI log and nobody opened them.
      reporter: ["text-summary"],
    },
  },
});
