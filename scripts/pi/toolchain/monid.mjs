import { REPO_ROOT } from "../paths.mjs";
import { commandOnPath, run } from "./run.mjs";

export function ensureMonid() {
  console.log("[monid]");
  if (commandOnPath("monid")) {
    console.log("  monid already on PATH\n");
    return;
  }
  const pm = commandOnPath("bun") ? "bun" : commandOnPath("npm") ? "npm" : null;
  if (!pm) {
    console.log("  WARNING: bun/npm not found; skipping monid install. Install manually with `bun install -g @monid-ai/cli`.\n");
    return;
  }
  console.log(`  monid missing; running ${pm} install -g @monid-ai/cli`);
  const result = run(pm, ["install", "-g", "@monid-ai/cli"], REPO_ROOT, {
    stdio: "inherit",
    label: `${pm} install -g @monid-ai/cli`,
  });
  if (result.status !== 0) {
    console.log(
      `  WARNING: monid install failed (status ${result.status ?? "unknown"}); monid-sft skill will stay unusable until monid is installed.\n`,
    );
    return;
  }
  console.log("");
}
