#!/usr/bin/env bun
import fs from "node:fs";
import path from "node:path";
import { homedir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SERVER_URL = "https://api.alphaxiv.org/mcp/v1";
const OAUTH_CONFIG_DIR = path.join(homedir(), ".mcp-auth", "alphaxiv-pi");
const skillDir = path.dirname(fileURLToPath(import.meta.url));
const bridge = path.join(skillDir, "..", "mcp-to-skill", "cli.mjs");
const args = process.argv.slice(2);
const action = args.shift() || "help";

const usage = `alphaxiv: use the alphaXiv MCP server

Usage:
  alphaxiv auth
  alphaxiv list
  alphaxiv describe <tool>
  alphaxiv call <tool> [<json> | --arguments-file <path>]

auth opens OAuth sign-in in your default browser. Set ALPHAXIV_API_KEY for
headless use, or copy alphaxiv-auth.sample.json to alphaxiv-auth.json.`;

function piVersion() {
  try {
    const file = path.join(homedir(), ".bun", "install", "global", "node_modules", "@earendil-works", "pi-coding-agent", "package.json");
    const version = JSON.parse(fs.readFileSync(file, "utf8")).version;
    return typeof version === "string" && version.trim() ? version : "1.5.2";
  } catch {
    return "1.5.2";
  }
}

function run(command, commandArgs, env = process.env) {
  const result = spawnSync(command, commandArgs, { stdio: "inherit", env });
  if (result.error) console.error(`alphaxiv: ${result.error.message}`);
  return result.status ?? 1;
}

function apiKeyAuth() {
  const authPath = path.join(skillDir, "alphaxiv-auth.json");
  if (process.env.ALPHAXIV_API_KEY || !fs.existsSync(authPath)) return process.env;
  try {
    const parsed = JSON.parse(fs.readFileSync(authPath, "utf8"));
    if (typeof parsed.apiKey !== "string" || !parsed.apiKey.trim()) {
      console.error("alphaxiv: alphaxiv-auth.json needs a non-empty apiKey");
      process.exit(1);
    }
    return { ...process.env, ALPHAXIV_API_KEY: parsed.apiKey.trim() };
  } catch (error) {
    console.error(`alphaxiv: cannot read alphaxiv-auth.json: ${error.message}`);
    process.exit(1);
  }
}

if (!fs.existsSync(bridge)) {
  console.error("alphaxiv: mcp-to-skill bridge missing. Run make install in the my-pi repository.");
  process.exit(1);
}

if (action === "help" || action === "--help" || action === "-h") {
  console.log(usage);
  process.exit(0);
}

if (action === "auth") {
  const clientMetadata = JSON.stringify({ client_name: "Pi", software_version: piVersion() });
  process.exit(run("npx", [
    "-y", "-p", "mcp-remote@0.15.2", "mcp-remote-client", SERVER_URL,
    "--transport", "http-only", "--auth-timeout", "300",
    "--static-oauth-client-metadata", clientMetadata,
  ], { ...process.env, MCP_REMOTE_CONFIG_DIR: OAUTH_CONFIG_DIR }));
}

if (!new Set(["list", "describe", "call"]).has(action)) {
  console.error(`alphaxiv: unknown command ${action}\n\n${usage}`);
  process.exit(1);
}
if (action !== "list" && (!args[0] || args[0].startsWith("--"))) {
  console.error(`alphaxiv: ${action} needs a tool name`);
  process.exit(1);
}

const env = { ...apiKeyAuth(), PI_VERSION: piVersion(), MCP_REMOTE_CONFIG_DIR: OAUTH_CONFIG_DIR };
const useApiKey = Boolean(env.ALPHAXIV_API_KEY);
const config = path.join(skillDir, useApiKey ? "mcp-config.json" : "mcp-oauth.json");
const bridgeArgs = [bridge, action, "--config", config, "--server", "alphaxiv"];
if (action !== "list") bridgeArgs.push("--tool", args.shift());
if (action === "call") {
  if (args[0] === "--arguments-file") {
    if (args.length !== 2) {
      console.error("alphaxiv: --arguments-file needs exactly one path");
      process.exit(1);
    }
    bridgeArgs.push("--arguments-file", args[1]);
  } else {
    if (args.length > 1) {
      console.error("alphaxiv: too many call arguments");
      process.exit(1);
    }
    if (args[0]) bridgeArgs.push("--arguments", args[0]);
  }
}
if (action !== "call" && args.length) {
  console.error(`alphaxiv: unexpected arguments: ${args.join(" ")}`);
  process.exit(1);
}

process.exit(run(process.execPath, bridgeArgs, env));
