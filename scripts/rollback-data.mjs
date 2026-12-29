import { configuredStore } from "../src/lib/server/storage.mjs";
import { rollbackRelease } from "../src/lib/server/publisher.mjs";
import { loadDotEnv } from "./load-env.mjs";
try {
  loadDotEnv();
  if (process.argv.length !== 3) throw Error("Expected release ID");
  const m = await rollbackRelease(
    configuredStore(process.env),
    process.argv[2],
  );
  console.log(JSON.stringify({ revision: m.revision }));
} catch (error) {
  console.error(
    "Rollback failed" + (error?.message ? " (" + error.message + ")" : ""),
  );
  process.exitCode = 1;
}
