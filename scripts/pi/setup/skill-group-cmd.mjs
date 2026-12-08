import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { die } from "../errors.mjs";
import { exists, parseJsonObjectFile } from "../fs/read-write.mjs";
import { REPO_AGENT, USER_PROFILE } from "../paths.mjs";
import { VALID_SKILL_GROUPS } from "../skill-groups.mjs";
import { USER_PROFILE_VERSION, writeUserProfile } from "./user-profile.mjs";

function listRepoSkills() {
  const skillsDir = path.join(REPO_AGENT, "skills");
  if (!exists(skillsDir)) return [];
  return fs
    .readdirSync(skillsDir)
    .filter((name) => name !== ".DS_Store" && !name.endsWith(".sparse-checkout"))
    .sort();
}

function parseSkillGroupArgs(argv) {
  const flags = { name: null, skills: null, activate: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--name") {
      flags.name = argv[i + 1] ?? null;
      i += 1;
    } else if (arg === "--skills") {
      flags.skills = argv[i + 1] ?? null;
      i += 1;
    } else if (arg === "--activate") {
      flags.activate = true;
    } else if (arg === "--no-activate") {
      flags.activate = false;
    } else if (arg === "--help" || arg === "-h") {
      console.log(`Usage:
  make skill-group
  node scripts/pi.mjs skill-group [--name NAME --skills s1,s2 [--activate|--no-activate]]`);
      process.exit(0);
    } else {
      die(`Unknown option ${arg}`);
    }
  }
  return flags;
}

export async function runSkillGroupCommand(argv = [], { profilePath = USER_PROFILE } = {}) {
  const flags = parseSkillGroupArgs(argv);
  const available = listRepoSkills();
  if (!available.length) die("No skills found in .pi/agent/skills.");

  let groupName = flags.name;
  let selectedSkills = flags.skills ? flags.skills.split(",").map((s) => s.trim()).filter(Boolean) : null;
  let activate = flags.activate;

  if (!groupName || !selectedSkills) {
    const rl = readline.createInterface({ input, output });
    try {
      if (!groupName) {
        groupName = (await rl.question("Custom group name: ")).trim();
      }
      if (!selectedSkills) {
        console.log("\nAvailable skills:");
        available.forEach((s, idx) => console.log(`  ${String(idx + 1).padStart(2, " ")}. ${s}`));
        const raw = await rl.question("\nEnter skill names or numbers (comma-separated): ");
        selectedSkills = raw
          .split(",")
          .map((token) => token.trim())
          .filter(Boolean)
          .map((token) => {
            if (/^\d+$/.test(token)) {
              const idx = Number(token) - 1;
              if (idx < 0 || idx >= available.length) die(`Invalid skill number: ${token}`);
              return available[idx];
            }
            return token;
          });
      }
      if (activate === null) {
        const ans = (await rl.question("Activate this group in userprofile.json? [Y/n]: ")).trim().toLowerCase();
        activate = ans === "" || ans === "y" || ans === "yes";
      }
    } finally {
      rl.close();
    }
  }

  const normalizedName = String(groupName ?? "").trim().toLowerCase();
  if (!normalizedName) die("Group name cannot be empty.");
  if (VALID_SKILL_GROUPS.has(normalizedName)) {
    die(`"${normalizedName}" is a built-in group. Choose a different custom group name.`);
  }

  const dedupedSkills = [...new Set(selectedSkills)];
  const unknown = dedupedSkills.filter((s) => !available.includes(s));
  if (unknown.length) die(`Unknown skill(s): ${unknown.join(", ")}`);
  if (!dedupedSkills.length) die("At least one skill must be selected.");

  let profile = { version: USER_PROFILE_VERSION };
  if (exists(profilePath)) {
    const parsed = parseJsonObjectFile(profilePath);
    if (!parsed.ok) die(`Cannot read ${profilePath}: ${parsed.reason}`);
    profile = parsed.data;
  }

  profile.customSkillGroups = {
    ...(profile.customSkillGroups ?? {}),
    [normalizedName]: dedupedSkills,
  };

  if (activate !== false) {
    const current = Array.isArray(profile.skillGroups) ? profile.skillGroups : ["coder"];
    if (!current.includes(normalizedName)) current.push(normalizedName);
    profile.skillGroups = current;
  }

  const written = writeUserProfile({ profile, profilePath });
  console.log(`Saved custom skill group "${normalizedName}" (${dedupedSkills.length} skills) -> ${written.path}`);
  if (activate !== false) {
    console.log(`Active skillGroups: ${profile.skillGroups.join(", ")}`);
  }
}
