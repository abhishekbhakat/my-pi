import { REPO_ROOT } from "../paths.mjs";
import { commandOnPath, run } from "./run.mjs";

const INSTALL_COMMAND = "curl -fsSL https://raw.githubusercontent.com/context-dot-dev/blood-browser/main/install.sh | sh";

function supportedPlatform() {
  if (process.platform === "darwin") return process.arch === "arm64";
  if (process.platform === "linux") return process.arch === "arm64" || process.arch === "x64";
  return false;
}

export function ensureBloodBrowser() {
  console.log("[blood-browser]");
  if (commandOnPath("blood-browser")) {
    console.log("  blood-browser already on PATH\n");
    return;
  }
  if (!supportedPlatform()) {
    console.log(`  WARNING: unsupported platform/arch ${process.platform}/${process.arch}; see https://github.com/context-dot-dev/blood-browser for Windows and Intel Mac options.\n`);
    return;
  }
  if (!commandOnPath("curl")) {
    console.log("  WARNING: curl is required; skipping blood-browser install.\n");
    return;
  }

  console.log("  blood-browser missing; running the official installer");
  const result = run("sh", ["-c", INSTALL_COMMAND], REPO_ROOT, {
    stdio: "inherit",
    label: "install blood-browser",
  });
  if (result.status !== 0 || !commandOnPath("blood-browser")) {
    console.log(
      `  WARNING: blood-browser install failed (status ${result.status ?? "unknown"}); blood-browser and browser-use skills will stay unusable until blood-browser is installed and ~/.local/bin is on PATH.\n`,
    );
    return;
  }
  console.log("");
}
