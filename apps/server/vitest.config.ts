import { defineConfig } from "vitest/config";
import { resolve } from "path";

export default defineConfig({
  test: {
    globals: true,
    root: ".",
    include: ["src/**/*.spec.ts"],
    testTimeout: 30000,
    hookTimeout: 30000,
    fileParallelism: false,
    env: {
      DATABASE_URL: process.env.DATABASE_URL?.match("/gfa_test(?:[?]|$)") ? process.env.DATABASE_URL : "postgresql://localhost:1/gfa_test",
      BCAI_ACCOUNT_SHARE_CAPACITY: "4"
    }
  },
  resolve: {
    alias: {
      "@gfa/shared": resolve(__dirname, "../../packages/shared/src")
    }
  }
});
