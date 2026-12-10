// Syntax-checks every file in src/, so a new module can't be forgotten.
import { readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";

const files = readdirSync(new URL("../src/", import.meta.url))
  .filter((name) => name.endsWith(".js"))
  .sort();
for (const name of files) {
  execFileSync(process.execPath, ["--check", `src/${name}`], { stdio: "inherit" });
}
console.log(`Syntax OK: ${files.length} files in src/`);
