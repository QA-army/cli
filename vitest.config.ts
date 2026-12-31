// SPDX-License-Identifier: MIT
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      reporter: ["text"],
      // Floors sit just below the measured baseline so a new uncovered
      // error path fails the build instead of quietly lowering coverage.
      thresholds: {
        statements: 84,
        branches: 79,
        functions: 86,
        lines: 89,
      },
    },
  },
});
