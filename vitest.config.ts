import path from "path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      obsidian: path.resolve(__dirname, "tests/mocks/obsidian.ts"),
      electron: path.resolve(__dirname, "tests/mocks/empty.ts"),
      "@electron/remote": path.resolve(__dirname, "tests/mocks/empty.ts"),
    },
  },
  test: {
    environment: "happy-dom",
    include: ["tests/**/*.test.ts"],
    globals: true,
  },
});
