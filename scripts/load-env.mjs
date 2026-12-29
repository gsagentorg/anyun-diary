// Load the repository-root .env for CLI scripts. process.loadEnvFile never
// overrides keys already present in process.env, so exported values win.
// A missing .env is allowed; any other read/parse failure is not.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const defaultPath = join(dirname(fileURLToPath(import.meta.url)), "..", ".env");

export function loadDotEnv(path = defaultPath) {
  try {
    process.loadEnvFile(path);
  } catch (error) {
    // Pass if the file is missing
    if (error?.code !== "ENOENT") throw error;
  }
}
