import fs from "node:fs";
import path from "node:path";
import { REPO_AGENT, REPO_ROOT } from "../paths.mjs";
import { commandOnPath, run, runTool } from "./run.mjs";

function hasXurl() {
  return commandOnPath("xurl") || runTool("xurl", ["version"]).status === 0;
}

function hasGo() {
  return runTool("go", ["version"]).status === 0;
}

function ensureGo() {
  if (hasGo()) return true;
  if (commandOnPath("brew")) {
    console.log("  go missing; running brew install go");
    const res = run("brew", ["install", "go"], REPO_ROOT, {
      stdio: "inherit",
      label: "brew install go",
    });
    if (res.status === 0 && hasGo()) return true;
    console.log(`  WARNING: brew install go failed (status ${res.status ?? "unknown"}).`);
  } else if (process.platform === "win32" && commandOnPath("winget")) {
    console.log("  go missing; running winget install -e --id GoLang.Go");
    const res = run("winget", ["install", "-e", "--id", "GoLang.Go", "--accept-package-agreements", "--accept-source-agreements"], REPO_ROOT, {
      stdio: "inherit",
      label: "winget install GoLang.Go",
    });
    if (res.status === 0 && hasGo()) return true;
    console.log(`  WARNING: winget install GoLang.Go failed (status ${res.status ?? "unknown"}).`);
  }
  return false;
}

export function ensureXurl() {
  console.log("[xurl]");
  if (hasXurl()) {
    console.log("  xurl already on PATH\n");
    return;
  }

  if (ensureGo()) {
    console.log("  xurl missing; running go install github.com/xdevplatform/xurl@latest");
    const result = run("go", ["install", "github.com/xdevplatform/xurl@latest"], REPO_ROOT, {
      stdio: "inherit",
      label: "go install github.com/xdevplatform/xurl@latest",
    });
    if (result.status === 0) {
      const gopath = runTool("go", ["env", "GOPATH"]).stdout.trim();
      const gobin = gopath ? path.join(gopath, "bin") : "";
      if (gobin && !(process.env.PATH || "").split(path.delimiter).includes(gobin)) {
        console.log(`  NOTE: ${gobin} is not on PATH; add it to your shell profile to invoke xurl directly.`);
      }
      console.log("");
      return;
    }
    console.log(`  WARNING: go install failed (status ${result.status ?? "unknown"}).`);
  }

  const pm = commandOnPath("bun") ? "bun" : commandOnPath("npm") ? "npm" : null;
  if (pm) {
    console.log(`  falling back to ${pm} install -g @xdevplatform/xurl`);
    const result = run(pm, ["install", "-g", "@xdevplatform/xurl"], REPO_ROOT, {
      stdio: "inherit",
      label: `${pm} install -g @xdevplatform/xurl`,
    });
    if (result.status === 0) {
      console.log("");
      return;
    }
    console.log(`  WARNING: ${pm} install -g @xdevplatform/xurl failed (status ${result.status ?? "unknown"}).`);
  }

  const installScript = path.join(REPO_AGENT, "skills", "xurl", "install.sh");
  if ((process.platform === "darwin" || process.platform === "linux") && fs.existsSync(installScript)) {
    console.log("  falling back to xurl/install.sh");
    const result = run("bash", [installScript], REPO_ROOT, {
      stdio: "inherit",
      label: "install xurl (install.sh)",
    });
    if (result.status === 0) {
      console.log("");
      return;
    }
    console.log(`  WARNING: xurl install.sh failed (status ${result.status ?? "unknown"}).`);
  }

  console.log(
    "  WARNING: xurl could not be installed; xurl and xurl-posts skills will stay unusable until xurl is installed (`go install github.com/xdevplatform/xurl@latest`).\n",
  );
}
