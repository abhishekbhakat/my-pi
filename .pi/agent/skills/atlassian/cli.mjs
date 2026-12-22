#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  SITES_TTL_MS, TOOLS_TTL_MS, cacheClear, cacheDelete, cacheGet, cacheList,
  cacheRoot, cacheSet, cacheStatus, formatAge, readConfig, readThroughGet, readThroughSet, writeConfig,
} from "./cache.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const converter = path.resolve(here, "..", "mcp-to-skill", "cli.mjs");
const defaultConfig = path.join(here, "mcp-config.json");
const products = {
  jira: { get: "getJiraIssue", search: "searchJiraIssuesUsingJql", other: /confluence/i },
  confluence: { get: "getConfluenceContent", search: "searchConfluence", other: /jira/i },
};
const readTools = new Set([
  "getAccessibleAtlassianResources", "atlassianUserInfo", "discover", "executeRead",
  "getJiraIssue", "searchJiraIssuesUsingJql", "getConfluenceContent", "searchConfluence", "search", "fetch",
]);
const CACHE_SUBS = new Set(["status", "on", "off", "list", "get", "set", "delete", "clear", "refresh"]);
const LIVE_ACTIONS = new Set(["sites", "tools", "list", "describe", "get", "search", "discover", "call"]);

function usage(product) {
  return `${product}: Atlassian MCP CLI\n\nUsage:\n` +
    `  ${product} sites [--no-cache]            List accessible Atlassian sites\n` +
    `  ${product} tools [--all] [--no-cache]    List live tools\n` +
    `  ${product} describe <tool>               Show tool input schema\n` +
    `  ${product} get|search|discover --args '<json>'\n` +
    `  ${product} call <tool> [--args '<json>'] [--write | --destructive]\n` +
    `  ${product} cache status|on|off|refresh | list [--cloud <id>]\n` +
    `  ${product} cache get|delete (--global|--shared|--project <KEY>|--space <KEY>) [--cloud <id>] [--key <dot.path>]\n` +
    `  ${product} cache set <scope> [--cloud <id>] (--args '<json>'|--args-file <path>) [--key <dot.path>] [--merge]\n` +
    `  ${product} cache clear (--all|--global|--cloud <id>|--project <KEY>|--space <KEY>)\n\n` +
    `Use --args-file <path> for large/sensitive JSON. Pass --config <path> to bypass cache.\n`;
}

function parseFlags(args, boolMap, valMap, out) {
  while (args.length) {
    const flag = args.shift();
    if (boolMap[flag]) {
      const k = boolMap[flag];
      if (out[k]) throw new Error(`Duplicate option: ${flag}`);
      out[k] = true;
    } else if (valMap[flag]) {
      const k = valMap[flag];
      if (!args.length || args[0].startsWith("--")) throw new Error(`Missing value for ${flag}`);
      if (out[k] !== undefined) throw new Error(`Duplicate option: ${flag}`);
      out[k] = args.shift();
    } else throw new Error(`Unknown option: ${flag}`);
  }
  if (out.args !== undefined && out.argsFile) throw new Error("Use either --args or --args-file");
  return out;
}

function parseCache(args) {
  if (!args.length || args.includes("--help") || args.includes("-h")) return { help: true };
  const sub = args.shift();
  if (!CACHE_SUBS.has(sub)) throw new Error(`Unknown cache command: ${sub}`);
  const opts = parseFlags(args,
    { "--global": "global", "--shared": "shared", "--merge": "merge", "--all": "all" },
    { "--cloud": "cloud", "--project": "project", "--space": "space", "--key": "key", "--args": "args", "--arguments": "args", "--args-file": "argsFile", "--arguments-file": "argsFile" },
    { action: "cache", sub });
  const scopes = [opts.global && "global", opts.shared && "shared", opts.project !== undefined && "jira", opts.space !== undefined && "confluence"].filter(Boolean);
  const allowed = sub === "list" ? ["cloud"] : sub === "clear" ? ["all", "global", "cloud", "project", "space"] :
    sub === "set" ? ["global", "shared", "project", "space", "cloud", "key", "args", "argsFile", "merge"] :
    sub === "get" || sub === "delete" ? ["global", "shared", "project", "space", "cloud", "key"] : [];
  for (const k of ["global", "shared", "project", "space", "cloud", "key", "args", "argsFile", "merge", "all"]) {
    if (opts[k] !== undefined && !allowed.includes(k)) throw new Error(`Option --${k === "argsFile" ? "args-file" : k} is not valid for cache ${sub}`);
  }
  if (["status", "on", "off", "refresh", "list"].includes(sub)) return opts;
  if (sub === "clear") {
    const count = (opts.all ? 1 : 0) + scopes.length;
    if (count > 1) throw new Error("Pass only one scope for cache clear");
    if (count === 0 && opts.cloud === undefined) throw new Error("cache clear requires --all, --global, --cloud <id>, --project <KEY>, or --space <KEY>");
    if ((opts.all || opts.global) && opts.cloud !== undefined) throw new Error("--cloud cannot be combined with --all or --global");
    opts.target = opts.all ? { kind: "all" } : opts.global ? { kind: "global" } : scopes.length ? { kind: scopes[0], cloudId: opts.cloud, key: opts.project ?? opts.space } : { kind: "cloud", cloudId: opts.cloud };
    return opts;
  }
  if (scopes.length !== 1) throw new Error(`cache ${sub} requires exactly one of --global, --shared, --project, or --space`);
  if (opts.global && opts.cloud !== undefined) throw new Error("--cloud cannot be combined with --global");
  if (sub === "set" && opts.args === undefined && !opts.argsFile) throw new Error("cache set requires --args or --args-file");
  opts.target = { kind: scopes[0], cloudId: opts.cloud, key: opts.project ?? opts.space };
  return opts;
}

function parse(product, args) {
  if (!products[product]) throw new Error("Expected jira or confluence");
  if (!args.length || args.includes("--help") || args.includes("-h")) return { help: true };
  const action = args.shift();
  if (action === "cache") return parseCache(args);
  if (!LIVE_ACTIONS.has(action)) throw new Error(`Unknown command: ${action}`);
  const options = { action };
  if (["describe", "call"].includes(action)) {
    if (!args.length || args[0].startsWith("--")) throw new Error(`${action} needs a tool name`);
    options.tool = args.shift();
  }
  parseFlags(args,
    { "--all": "all", "--write": "write", "--destructive": "destructive", "--no-cache": "noCache" },
    { "--config": "config", "--args": "args", "--arguments": "args", "--args-file": "argsFile", "--arguments-file": "argsFile" },
    options);
  if (options.all && !["tools", "list"].includes(action)) throw new Error("--all is only valid for tools");
  if (options.noCache && !["sites", "tools", "list"].includes(action)) throw new Error("--no-cache is only valid for sites or tools");
  if ((options.write || options.destructive) && action !== "call") throw new Error("Write flags are only valid for call");
  if ((options.args !== undefined || options.argsFile) && !["call", "get", "search", "discover"].includes(action)) {
    throw new Error("Arguments are only valid for call, get, search, or discover");
  }
  return options;
}

function requireWritePermission(tool, options) {
  const destructive = tool === "executeDestructive" || /^(delete|destroy|purge|remove|revoke|archive)/i.test(tool);
  if (destructive && !options.destructive) throw new Error("Destructive tools require --destructive");
  if (!destructive && !readTools.has(tool) && !options.write && !options.destructive) {
    throw new Error("Write or unknown tools require --write; destructive tools require --destructive");
  }
}

function invoke(args) {
  if (!fs.existsSync(converter)) throw new Error("MCP CLI missing. Run make install in the my-pi repository.");
  const result = spawnSync(process.execPath, [converter, ...args], { encoding: "utf8" });
  if (result.error) throw new Error(`Cannot start MCP CLI: ${result.error.code || "unknown error"}`);
  return result;
}

function emitTools(product, tools, showAll) {
  const visible = showAll ? tools : tools.filter((t) => typeof t.name === "string" && !products[product].other.test(t.name));
  console.log(JSON.stringify(visible, null, 2));
  if (!showAll && visible.length !== tools.length) console.error("Other product tools hidden. Use --all to see every tool.");
}

function runCache(options) {
  const root = cacheRoot(), print = (obj) => console.log(JSON.stringify(obj, null, 2));
  if (options.sub === "status") return print(cacheStatus(root));
  if (options.sub === "on" || options.sub === "off") return print(writeConfig(options.sub === "on", root));
  if (options.sub === "list") return print(cacheList(root, { cloudId: options.cloud }));
  if (options.sub === "get") return print(cacheGet(root, options.target, options.key));
  if (options.sub === "delete") return print(cacheDelete(root, options.target, options.key));
  if (options.sub === "clear") return print(cacheClear(root, options.target));
  if (options.sub === "set") {
    const raw = options.argsFile ? fs.readFileSync(path.resolve(options.argsFile), "utf8") : options.args;
    let value;
    try { value = JSON.parse(raw); } catch { throw new Error(`Invalid JSON for ${options.argsFile ? "--args-file" : "--args"}`); }
    return print(cacheSet(root, options.target, value, { keyPath: options.key, merge: Boolean(options.merge) }));
  }
  if (!readConfig(root).enabled) { console.error("atlassian-cache: cache is off; skipping refresh"); return print({ enabled: false, skipped: true }); }
  const common = ["--config", defaultConfig];
  const sitesRes = invoke(["call", ...common, "--tool", "getAccessibleAtlassianResources"]);
  const toolsRes = invoke(["list", ...common]);
  const failInfo = (r) => ({ ok: false, status: r.status ?? 1, error: (r.stderr || "").trim() || "failed" });
  let sites = failInfo(sitesRes);
  if (sitesRes.status === 0) {
    try { sites = { ok: true, cached: readThroughSet(root, "sites", JSON.parse(sitesRes.stdout)) }; }
    catch { sites = { ok: true, cached: false, reason: "non-JSON stdout" }; }
  }
  let tools = failInfo(toolsRes);
  if (toolsRes.status === 0) {
    try {
      const parsed = JSON.parse(toolsRes.stdout);
      if (!Array.isArray(parsed)) throw new Error("not an array");
      tools = { ok: true, cached: readThroughSet(root, "tools", parsed), count: parsed.length };
    } catch { tools = { ok: false, error: "invalid tool-list JSON" }; }
  }
  print({ enabled: true, sites, tools, stale: cacheList(root).entries.filter((e) => e.stale || e.corrupt) });
  if (!sites.ok || !tools.ok) process.exitCode = 1;
}

function main() {
  const product = process.argv[2], options = parse(product, process.argv.slice(3));
  if (options.help) { console.log(usage(product)); return; }
  if (options.action === "cache") { runCache(options); return; }
  const root = cacheRoot(), isTools = options.action === "tools" || options.action === "list";
  const useCache = !options.config && !options.noCache && readConfig(root).enabled;
  if (useCache && (isTools || options.action === "sites")) {
    const section = isTools ? "tools" : "sites";
    const hit = readThroughGet(root, section, isTools ? TOOLS_TTL_MS : SITES_TTL_MS);
    if (hit.hit && (!isTools || Array.isArray(hit.data))) {
      console.error(`[cache hit: global.${section}, age ${formatAge(hit.ageMs)}]`);
      if (isTools) emitTools(product, hit.data, options.all);
      else console.log(JSON.stringify(hit.data, null, 2));
      return;
    }
  }
  const common = ["--config", path.resolve(options.config || defaultConfig)];
  let args;
  if (isTools) args = ["list", ...common];
  else if (options.action === "describe") args = ["describe", ...common, "--tool", options.tool];
  else {
    const tool = options.action === "sites" ? "getAccessibleAtlassianResources" :
      options.action === "discover" ? "discover" : options.action === "call" ? options.tool : products[product][options.action];
    if (options.action === "call") requireWritePermission(tool, options);
    args = ["call", ...common, "--tool", tool];
    if (options.args !== undefined) args.push("--arguments", options.args);
    if (options.argsFile) args.push("--arguments-file", options.argsFile);
  }
  const result = invoke(args);
  if (result.status !== 0) {
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    process.exitCode = result.status ?? 1;
    return;
  }
  if (isTools) {
    let tools;
    try { tools = JSON.parse(result.stdout); } catch { throw new Error("MCP CLI returned invalid tool-list JSON"); }
    if (!Array.isArray(tools)) throw new Error("MCP CLI returned an invalid tool list");
    if (useCache) readThroughSet(root, "tools", tools);
    emitTools(product, tools, options.all);
  } else {
    if (useCache && options.action === "sites") {
      try { readThroughSet(root, "sites", JSON.parse(result.stdout)); }
      catch { console.error("atlassian-cache: skipped caching non-JSON sites output"); }
    }
    if (result.stdout) process.stdout.write(result.stdout);
  }
  if (result.stderr) process.stderr.write(result.stderr);
}

try { main(); }
catch (error) { console.error(`${process.argv[2] || "atlassian"}: ${error.message || "Unknown error"}`); process.exitCode = 2; }
