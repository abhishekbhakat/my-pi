#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const NAME = "pangram";
const SERVER = "pangram";
const HELP = `pangram list
pangram describe <tool>
pangram call <tool> '<arguments-json>'
pangram models
pangram check (<text> | --file <path>) [--model <name>] [--segments]
pangram poll <task_id>
pangram similarity (<text> | --file <path>)

Outputs compact JSON. OAuth registers as app "Pi" via mcp-remote (~/.mcp-auth/).
check and similarity are metered and charge the Pangram API credit balance.`;

function jsonObject(text) {
  let value;
  try { value = JSON.parse(text); }
  catch { throw new Error("Arguments must be valid JSON"); }
  if (!object(value)) throw new Error("Arguments must be a JSON object");
  return value;
}

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exact(args, count, usage) {
  if (args.length !== count || args.some((value) => !value.trim())) throw new Error(usage);
}

function textArgs(args, label, extraFlags = false) {
  const out = {};
  const rest = [];
  while (args.length) {
    const flag = args.shift();
    if (extraFlags && flag === "--segments") out.include_segments = true;
    else if (extraFlags && flag === "--model") {
      if (!args.length || args[0].startsWith("--")) throw new Error("Missing value for --model");
      out.model = args.shift();
    } else if (flag === "--file") {
      if (!args.length) throw new Error("Missing path for --file");
      const file = args.shift();
      out.text = readFileSync(file, "utf8");
    } else rest.push(flag);
  }
  if (out.text !== undefined && rest.length) throw new Error("Pass text or --file, not both");
  if (out.text === undefined) out.text = rest.join(" ");
  if (!out.text.trim()) throw new Error(`${label} needs text or --file <path>`);
  return out;
}

function shortcut(command, args) {
  if (command === "models") {
    exact(args, 0, "models takes no arguments");
    return { action: "call", tool: "list_models", arguments: {} };
  }
  if (command === "check") {
    return { action: "call", tool: "check_for_ai", arguments: textArgs(args, "check", true) };
  }
  if (command === "poll") {
    exact(args, 1, "poll needs one task_id");
    return { action: "call", tool: "check_for_ai", arguments: { task_id: args[0] } };
  }
  if (command === "similarity") {
    return { action: "call", tool: "check_for_similarity", arguments: textArgs(args, "similarity") };
  }
  throw new Error("Unknown command. Use --help.");
}

function parse(args) {
  const command = args.shift();
  if (command === "list" || command === "--list") {
    exact(args, 0, "list takes no arguments");
    return { action: "list" };
  }
  if (command === "describe" || command === "--describe") {
    exact(args, 1, "describe needs one tool name");
    return { action: "describe", tool: args[0] };
  }
  if (command === "call") {
    if (args.length === 1) args.push("{}");
    exact(args, 2, "call needs a tool name and JSON object");
    return { action: "call", tool: args[0], arguments: jsonObject(args[1]) };
  }
  return shortcut(command, args);
}

function unpack(response) {
  if (response.structuredContent !== undefined) return response.structuredContent;
  if (!Array.isArray(response.content) || !response.content.length ||
      response.content.some((item) => item.type !== "text")) return response;
  const values = response.content.map(({ text }) => {
    try { return JSON.parse(text); }
    catch { return text; }
  });
  return values.length === 1 ? values[0] : values;
}

function run(request, env) {
  const cli = fileURLToPath(new URL("../mcp-to-skill/cli.mjs", import.meta.url));
  const config = fileURLToPath(new URL("./mcp.json", import.meta.url));
  if (!existsSync(cli)) throw new Error("mcp-to-skill is missing. Run make install in my-pi.");
  const args = [cli, request.action, "--config", config, "--server", SERVER];
  if (request.tool) args.push("--tool", request.tool);
  if (request.action === "call") args.push("--arguments", JSON.stringify(request.arguments));
  const child = spawnSync(process.execPath, args, {
    env, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 300_000,
  });
  if (child.error) throw new Error(`MCP command failed: ${child.error.code || "cannot start"}`);
  if (child.stderr) process.stderr.write(child.stderr);
  if (!child.stdout?.trim()) {
    if (child.status !== 0) { process.exitCode = 1; return; }
    throw new Error("mcp-to-skill returned no output");
  }
  let response;
  try { response = JSON.parse(child.stdout); }
  catch { throw new Error("mcp-to-skill returned invalid JSON"); }
  const failed = child.status !== 0 || response?.isError === true;
  (failed ? process.stderr : process.stdout).write(JSON.stringify(unpack(response)) + "\n");
  if (failed) process.exitCode = 1;
}

function main() {
  const args = process.argv.slice(2);
  if (!args.length || args[0] === "--help" || args[0] === "-h") {
    console.log(HELP);
    return;
  }
  run(parse(args), { ...process.env });
}

try { main(); }
catch (error) {
  console.error(`${NAME}: ${error.message}`);
  process.exitCode = 1;
}
