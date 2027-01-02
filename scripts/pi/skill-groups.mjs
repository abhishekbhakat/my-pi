import fs from "node:fs";
import path from "node:path";
import { exists } from "./fs/read-write.mjs";
import { rmTree } from "./fs/tree.mjs";

export const DEFAULT_SKILL_GROUP = "coder";

export const SKILL_GROUPS = {
  coder: [
    "coding",
    "context7",
    "fsearch",
    "humanizer",
    "markdown-table-justify",
    "pgx",
    "plan",
    "pr-lens",
    "pr-review",
    "ssh",
    "stop-slop",
    "userinterface-wiki",
    "zvec-grep",
  ],
  "super-dev": [
    "android-cli-build",
    "android-reverse-engineering",
    "alphaxiv",
    "anthropic-skills",
    "atlassian",
    "blood",
    "cloudflare",
    "diagram-design",
    "fastino-gliner",
    "frontend-slides",
    "hf-cli",
    "macos-app-skills",
    "mcp-to-skill",
    "notion",
    "obsidian",
    "one",
    "ontology",
    "pangram",
    "pi-durable-decisions",
    "rex",
    "sarvamai-skills",
    "slack",
    "tabletist",
    "tinyjs",
    "typesafe-ai",
    "youtrack",
    "zoho-mcp",
  ],
  browser: [
    "blood-browser",
    "browser-use",
    "browser-use-cloud",
    "jev-ultrafast",
    "monid-sft",
    "surf",
    "tinyfish",
    "xurl",
    "xurl-posts",
  ],
};

export const VALID_SKILL_GROUPS = new Set(Object.keys(SKILL_GROUPS));

export function normalizeCustomSkillGroups(raw) {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("customSkillGroups must be an object mapping group name to skill array");
  }
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    const name = String(key).trim().toLowerCase();
    if (!name) continue;
    if (!Array.isArray(value) || !value.every((s) => typeof s === "string" && s.trim())) {
      throw new Error(`customSkillGroups.${name} must be an array of non-empty skill names`);
    }
    out[name] = value.map((s) => s.trim());
  }
  return out;
}

export function normalizeSkillGroups(input, customGroups = {}) {
  if (!input) return [DEFAULT_SKILL_GROUP];
  const raw = Array.isArray(input) ? input : String(input).split(",");
  const out = [];
  for (const item of raw) {
    const name = String(item).trim().toLowerCase();
    if (!name) continue;
    if (!VALID_SKILL_GROUPS.has(name) && !Object.hasOwn(customGroups, name)) {
      const valid = [...VALID_SKILL_GROUPS, ...Object.keys(customGroups)];
      throw new Error(`Unknown skill group "${name}". Valid groups: ${valid.join(", ")}`);
    }
    if (!out.includes(name)) out.push(name);
  }
  return out.length ? out : [DEFAULT_SKILL_GROUP];
}

export function resolveAllowedSkills(groups, customGroups = {}) {
  const normalized = normalizeSkillGroups(groups, customGroups);
  const allowed = new Set();
  for (const group of normalized) {
    const list = SKILL_GROUPS[group] ?? customGroups[group] ?? [];
    for (const skill of list) allowed.add(skill);
  }
  return allowed;
}

export function filterSkillsDir(skillsDir, groups, { customGroups = {}, log = console.log } = {}) {
  if (!exists(skillsDir)) return { kept: [], removed: [] };
  const normalized = normalizeSkillGroups(groups, customGroups);
  const allowed = resolveAllowedSkills(normalized, customGroups);
  const kept = [];
  const removed = [];
  for (const entry of fs.readdirSync(skillsDir)) {
    if (entry === ".DS_Store" || entry.endsWith(".sparse-checkout")) continue;
    const fullPath = path.join(skillsDir, entry);
    if (allowed.has(entry)) {
      kept.push(entry);
    } else {
      rmTree(fullPath);
      removed.push(entry);
    }
  }
  log(`[skill-groups] active: ${normalized.join(", ")} (${kept.length} skills kept, ${removed.length} filtered out)`);
  return { kept, removed };
}
