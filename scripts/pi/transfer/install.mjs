import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { die, SetupAbort } from "../errors.mjs";
import { exists } from "../fs/read-write.mjs";
import { copyDirReplace, rmTree } from "../fs/tree.mjs";
import { HOME_AGENT, INSTALL_ROOT, REPO_AGENT, REPO_ROOT } from "../paths.mjs";
import { stageAgentTree } from "../setup/user-profile.mjs";
import {
  ensureBunPiCli,
  ensureRepoExtensionsDeps,
  extensionInstallSpec,
  removePiPackage,
  updatePiAndExtensions,
} from "../toolchain/bun-cli.mjs";
import { ensureRtk } from "../toolchain/rtk.mjs";
import { ensureMonid } from "../toolchain/monid.mjs";
import { ensureBloodBrowser } from "../toolchain/blood-browser.mjs";
import { ensureXurl } from "../toolchain/xurl.mjs";
import { resolveAllowedSkills } from "../skill-groups.mjs";
import { run } from "../toolchain/run.mjs";
import { mergeAuth } from "./merge-auth.mjs";
import { ensureBinInPath } from "./bin-path.mjs";
import { applySparseCheckouts, normalizeProxyOrigin, patchModelsProxy } from "./proxy.mjs";

export function install(flags) {
  if (!exists(REPO_AGENT)) die(`Source directory not found: ${REPO_AGENT}`);
  if (!flags.configOnly) {
    ensureBunPiCli();
    ensureRtk();
    ensureRepoExtensionsDeps();
  }

  // Sparse needs real skill submodule .git; staging copies skip .git, so run first.
  applySparseCheckouts(path.join(REPO_AGENT, "skills"));

  let staged;
  try {
    staged = stageAgentTree({
      repoAgent: REPO_AGENT,
      noProfile: Boolean(flags.noProfile),
      skillGroups: flags.skillGroups,
    });
  } catch (error) {
    if (error instanceof SetupAbort) die(error.message);
    throw error;
  }
  const sourceAgent = staged.agentDir;

  if (!flags.configOnly) {
    const effectiveGroups = flags.skillGroups ?? staged.skillGroups ?? ["coder"];
    const allowed = resolveAllowedSkills(effectiveGroups, staged.customSkillGroups ?? {});
    if (allowed.has("monid-sft")) ensureMonid();
    if (allowed.has("blood-browser") || allowed.has("browser-use")) ensureBloodBrowser();
    if (allowed.has("xurl") || allowed.has("xurl-posts")) ensureXurl();
  }

  try {
    console.log(`Copying .pi/agent -> ${HOME_AGENT}\n`);
    console.log("  Overwriting protected files.\n");
    fs.mkdirSync(HOME_AGENT, { recursive: true });
    let copied = 0;
    let skipped = 0;
    for (const [label, name] of [["extensions", "extensions"], ["skills", "skills"], ["themes", "themes"]]) {
      if (label === "extensions") {
        console.log("[extensions]");
        const extStats = copyDirReplace(path.join(sourceAgent, name), path.join(HOME_AGENT, name));
        if (extStats) {
          console.log(`  Mirrored ${extStats.files} files (${extStats.unchanged} unchanged), removed ${extStats.removed} orphans in ${extStats.ms}ms`);
          console.log("  Skipped: node_modules, .git (preserved on live if present)");
          copied += 1;
        }
        console.log("");
        const extDir = path.join(HOME_AGENT, "extensions");
        if (exists(path.join(extDir, "package.json"))) {
          const spec = extensionInstallSpec();
          console.log(`[extensions ${spec.cmd}]`);
          const lock = path.join(extDir, "package-lock.json");
          const nm = path.join(extDir, "node_modules");
          console.log(`  package-lock.json: ${exists(lock) ? "yes" : "missing (full resolve)"}`);
          console.log(`  node_modules: ${exists(nm) ? "preserved" : "absent (cold install)"}`);
          console.log(`  starting ${spec.cmd} install (output below)...`);
          const result = run(spec.cmd, spec.args, extDir, {
            stdio: "inherit",
            label: `${spec.cmd} install`,
          });
          if (result.status === 0) console.log(`  ${spec.cmd} install complete.\n`);
          else console.log(`  WARNING: ${spec.cmd} install failed (status ${result.status ?? "unknown"}).\n`);
        }
        continue;
      }
      console.log(`[${label}]`);
      const stats = copyDirReplace(path.join(sourceAgent, name), path.join(HOME_AGENT, name));
      if (stats) {
        console.log(`  Mirrored ${stats.files} files (${stats.unchanged} unchanged), removed ${stats.removed} orphans in ${stats.ms}ms`);
        console.log("  Skipped: node_modules, .git");
        copied += 1;
      }
      console.log("");
    }
    console.log("[root files]");
    for (const file of INSTALL_ROOT) {
      const src = path.join(sourceAgent, file);
      if (!exists(src)) continue;
      fs.copyFileSync(src, path.join(HOME_AGENT, file));
      console.log(`  Copied ${file}`);
      copied += 1;
    }
    const claritySrc = path.join(sourceAgent, "clarity.json");
    if (exists(claritySrc)) {
      fs.copyFileSync(claritySrc, path.join(HOME_AGENT, "clarity.json"));
      console.log("  Copied clarity.json");
      copied += 1;
    }
    const packageActions = Array.isArray(staged.packageActions) ? staged.packageActions : [];
    if (!flags.configOnly && packageActions.length) {
      console.log("\n[model-gated packages]");
      for (const entry of packageActions) {
        if (entry?.action !== "remove" || typeof entry.source !== "string") continue;
        removePiPackage(entry.source);
      }
      console.log("");
    } else if (flags.configOnly && packageActions.length) {
      console.log("\n[model-gated packages] skipped (--config-only).\n");
    }
    console.log("\n[bin]");
    const binDir = path.join(HOME_AGENT, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    for (const name of ["tf", "ssm-server", "mcp-to-skill", "alphaxiv", "jira", "confluence", "tblt", "notion", "slack", "youtrack", "zoho", "pangram"]) {
      const src = path.join(REPO_ROOT, "scripts", name === "ssm-server" ? "ssm-server.mjs" : name);
      if (!exists(src)) continue;
      const dst = path.join(binDir, name);
      fs.copyFileSync(src, dst);
      fs.chmodSync(dst, 0o755);
      console.log(`  Copied ${name} -> ${dst}`);
      copied += 1;
    }
    ensureBinInPath(binDir);
    console.log("\n[auth.json]");
    // Staging copy holds working-tree auth plus userprofile.json auth; fall back to working tree.
    const authSrc = exists(path.join(sourceAgent, "auth.json"))
      ? path.join(sourceAgent, "auth.json")
      : path.join(REPO_AGENT, "auth.json");
    mergeAuth(path.join(HOME_AGENT, "auth.json"), authSrc, { skipOauth: true });
    if (flags.host) {
      console.log("\n[models proxy]");
      patchModelsProxy(path.join(HOME_AGENT, "models.json"), normalizeProxyOrigin(flags.host));
    }
    const agentsSrc = path.join(REPO_ROOT, ".pi", "agents");
    if (exists(agentsSrc)) {
      const agentsDst = path.join(os.homedir(), ".pi", "agents");
      console.log("\n[agents]");
      rmTree(agentsDst);
      fs.mkdirSync(agentsDst, { recursive: true });
      for (const file of fs.readdirSync(agentsSrc).filter((name) => name.endsWith(".md"))) {
        fs.copyFileSync(path.join(agentsSrc, file), path.join(agentsDst, file));
      }
      console.log("  Done.");
    }
    console.log(`\n=============================\n Copy complete.\n Copied: ${copied}\n Skipped: ${skipped}\n=============================\n`);
    if (!flags.configOnly) updatePiAndExtensions();
    console.log("Run /reload in pi to pick up changes.");
  } finally {
    staged.cleanup();
  }
}
