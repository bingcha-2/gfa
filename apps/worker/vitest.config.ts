import { defineConfig } from "vitest/config";
// Worker fixtures reset tables. Refuse to attach to a non-test database.
export default defineConfig({test:{fileParallelism:false,env:{
 DATABASE_URL:process.env.DATABASE_URL?.match("/gfa_test(?:[?]|$)")?process.env.DATABASE_URL:"postgresql://localhost:1/gfa_test"
}}});
