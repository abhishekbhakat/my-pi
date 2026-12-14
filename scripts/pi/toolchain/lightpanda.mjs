import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { REPO_AGENT, REPO_ROOT } from "../paths.mjs";
import { commandOnPath, run, runTool } from "./run.mjs";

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

function lightpandaAssetName() {
  const arch = process.arch === "arm64" ? "aarch64" : process.arch === "x64" ? "x86_64" : null;
  if (!arch) return null;
  if (process.platform === "darwin") return `lightpanda-${arch}-macos`;
  if (process.platform === "linux") return `lightpanda-${arch}-linux`;
  return null;
}

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function installWithAria2c(installDir, assetName) {
  const version = process.env.LIGHTPANDA_VERSION || "latest";
  const apiUrl = version === "latest"
    ? "https://api.github.com/repos/lightpanda-io/browser/releases/latest"
    : `https://api.github.com/repos/lightpanda-io/browser/releases/tags/${version}`;

  const meta = runTool("curl", ["-fsSL", apiUrl]);
  if (meta.status !== 0 || !meta.stdout.trim()) {
    console.log("  WARNING: could not fetch Lightpanda release metadata; falling back to install.sh");
    return false;
  }

  let release;
  try {
    release = JSON.parse(meta.stdout);
  } catch {
    console.log("  WARNING: invalid Lightpanda release JSON; falling back to install.sh");
    return false;
  }

  const tag = release?.tag_name;
  const asset = Array.isArray(release?.assets) ? release.assets.find((a) => a?.name === assetName) : null;
  const expectedSha = typeof asset?.digest === "string" ? asset.digest.replace(/^sha256:/, "") : "";
  const url = asset?.browser_download_url || (tag ? `https://github.com/lightpanda-io/browser/releases/download/${tag}/${assetName}` : "");
  if (!tag || !url || !expectedSha) {
    console.log(`  WARNING: release metadata missing tag/checksum for ${assetName}; falling back to install.sh`);
    return false;
  }

  fs.mkdirSync(installDir, { recursive: true });
  const targetPath = path.join(installDir, "lightpanda");
  console.log(`  lightpanda missing; downloading ${tag} (${assetName}) with aria2c`);
  const dl = run(
    "aria2c",
    ["-x", "8", "-s", "8", "-k", "1M", "--allow-overwrite=true", "--auto-file-renaming=false", "-d", installDir, "-o", "lightpanda", url],
    REPO_ROOT,
    { stdio: "inherit", label: `aria2c ${assetName}` },
  );
  if (dl.status !== 0 || !fs.existsSync(targetPath)) {
    console.log(`  WARNING: aria2c download failed (status ${dl.status ?? "unknown"}); falling back to install.sh`);
    return false;
  }

  const actualSha = sha256File(targetPath);
  if (actualSha !== expectedSha) {
    console.log(`  WARNING: Lightpanda checksum mismatch (expected ${expectedSha}, got ${actualSha}); removing file.`);
    fs.rmSync(targetPath, { force: true });
    return false;
  }

  fs.chmodSync(targetPath, 0o755);
  console.log(`  Lightpanda ${tag} verified and installed at ${targetPath}\n`);
  return true;
}

function ensureAria2c() {
  if (commandOnPath("aria2c")) return true;
  if (commandOnPath("brew")) {
    console.log("  aria2c missing; running brew install aria2");
    const res = run("brew", ["install", "aria2"], REPO_ROOT, {
      stdio: "inherit",
      label: "brew install aria2",
    });
    if (res.status === 0 && commandOnPath("aria2c")) return true;
    console.log(`  WARNING: brew install aria2 failed (status ${res.status ?? "unknown"}); falling back to curl.`);
  }
  return false;
}

export function ensureLightpanda() {
  console.log("[lightpanda]");
  if (commandOnPath("lightpanda")) {
    console.log("  lightpanda already on PATH\n");
    return;
  }
  const assetName = lightpandaAssetName();
  if (!assetName) {
    console.log(`  WARNING: unsupported platform/arch ${process.platform}/${process.arch}; Lightpanda supports Linux and macOS (WSL2 on Windows).\n`);
    return;
  }
  const installDir = process.env.LIGHTPANDA_DIR || path.join(os.homedir(), ".local", "bin");
  cleanBrokenSymlink(path.join(installDir, "lightpanda"));

  if (ensureAria2c() && installWithAria2c(installDir, assetName)) {
    return;
  }

  const installScript = path.join(REPO_AGENT, "skills", "lightpanda-agent-skill", "scripts", "install.sh");
  if (!fs.existsSync(installScript)) {
    console.log(`  WARNING: ${installScript} not found; skipping lightpanda install.\n`);
    return;
  }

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
