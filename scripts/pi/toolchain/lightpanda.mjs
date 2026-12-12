import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { REPO_AGENT, REPO_ROOT } from "../paths.mjs";
import { commandOnPath, run } from "./run.mjs";

function cleanBrokenSymlink(targetPath) {
  try {
    const stat = fs.lstatSync(targetPath);
    if (stat.isSymbolicLink() && !fs.existsSync(targetPath)) {
      fs.unlinkSync(targetPath);
    }
  } catch {
    // Path does not exist; nothing to clean.
  }
}

export function ensureLightpanda() {
  console.log("[lightpanda]");
  if (commandOnPath("lightpanda")) {
    console.log("  lightpanda already on PATH\n");
    return;
  }
  if (process.platform !== "darwin" && process.platform !== "linux") {
    console.log(`  WARNING: unsupported platform ${process.platform}; Lightpanda supports Linux and macOS (WSL2 on Windows).\n`);
    return;
  }
  const installScript = path.join(REPO_AGENT, "skills", "lightpanda-agent-skill", "scripts", "install.sh");
  if (!fs.existsSync(installScript)) {
    console.log(`  WARNING: ${installScript} not found; skipping lightpanda install.\n`);
    return;
  }
  const installDir = process.env.LIGHTPANDA_DIR || path.join(os.homedir(), ".local", "bin");
  cleanBrokenSymlink(path.join(installDir, "lightpanda"));

  console.log("  lightpanda missing; running lightpanda-agent-skill/scripts/install.sh (latest)");
  const result = run("bash", [installScript], REPO_ROOT, {
    stdio: "inherit",
    label: "install lightpanda (latest)",
  });
  if (result.status !== 0) {
    console.log(
      `  WARNING: lightpanda install failed (status ${result.status ?? "unknown"}); lightpanda and browser-use skills will stay unusable until lightpanda is installed.\n`,
    );
    return;
  }
  console.log("");
}
