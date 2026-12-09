import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

function runNodeScript(path, args = []) {
  const result = spawnSync(process.execPath, [path, ...args], { stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

if (process.env.VERCEL_ENV === "production") {
  runNodeScript(fileURLToPath(new URL("./migrate.mjs", import.meta.url)));
}

runNodeScript(fileURLToPath(new URL("../node_modules/next/dist/bin/next", import.meta.url)), ["build"]);
