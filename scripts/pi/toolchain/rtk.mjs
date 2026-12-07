import { REPO_ROOT } from "../paths.mjs";
import { commandOnPath, run } from "./run.mjs";

const LINUX_INSTALL_CMD =
  "curl -fsSL https://raw.githubusercontent.com/rtk-ai/rtk/refs/heads/master/install.sh | sh";

function rtkInstallSpec(platform = process.platform) {
  if (platform === "darwin") {
    if (!commandOnPath("brew")) {
      return { error: "brew not found; install manually with `brew install rtk`" };
    }
    return { cmd: "brew", args: ["install", "rtk"], label: "brew install rtk" };
  }
  if (platform === "win32") {
    if (!commandOnPath("winget")) {
      return { error: "winget not found; install manually with `winget install rtk-ai.rtk`" };
    }
    return { cmd: "winget", args: ["install", "rtk-ai.rtk"], label: "winget install rtk-ai.rtk" };
  }
  if (platform === "linux") {
    return { cmd: "sh", args: ["-c", LINUX_INSTALL_CMD], label: "install rtk" };
  }
  return { error: `unsupported platform ${platform}` };
}

export function ensureRtk() {
  console.log("[rtk]");
  if (commandOnPath("rtk")) {
    console.log("  rtk already on PATH\n");
    return;
  }
  const spec = rtkInstallSpec();
  if (spec.error) {
    console.log(`  WARNING: ${spec.error}; skipping rtk install.\n`);
    return;
  }
  console.log(`  rtk missing; running ${spec.label}`);
  const result = run(spec.cmd, spec.args, REPO_ROOT, {
    stdio: "inherit",
    label: spec.label,
  });
  if (result.status !== 0) {
    console.log(
      `  WARNING: rtk install failed (status ${result.status ?? "unknown"}); rtk extension will stay disabled until rtk is installed.\n`,
    );
    return;
  }
  console.log("");
}
