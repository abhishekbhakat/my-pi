import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

const EXTENSION_ID = "atlassian-cache";
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

type CacheConfig = { enabled: boolean; updatedAt?: string };
const DEFAULT: CacheConfig = { enabled: true };

function cacheDir(): string {
	const explicit = process.env.ATLASSIAN_CACHE_DIR?.trim();
	return explicit ? resolve(explicit) : join(getAgentDir(), EXTENSION_ID);
}

function configPath(): string {
	return join(cacheDir(), "config.json");
}

function readConfig(): CacheConfig {
	const file = configPath();
	if (!existsSync(file)) return { ...DEFAULT };
	try {
		const parsed = JSON.parse(readFileSync(file, "utf-8")) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid config");
		const record = parsed as Record<string, unknown>;
		if (typeof record.enabled !== "boolean") throw new Error("enabled must be boolean");
		return {
			enabled: record.enabled,
			...(typeof record.updatedAt === "string" ? { updatedAt: record.updatedAt } : {}),
		};
	} catch (error) {
		console.error(`Warning: Could not parse ${file}: ${error}`);
		return { ...DEFAULT };
	}
}

function writeConfig(enabled: boolean): CacheConfig {
	const dir = cacheDir();
	mkdirSync(dir, { recursive: true, mode: DIR_MODE });
	chmodSync(dir, DIR_MODE);
	const config: CacheConfig = { enabled, updatedAt: new Date().toISOString() };
	const target = join(dir, "config.json");
	const tmp = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
	try {
		writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: FILE_MODE, flag: "wx" });
		chmodSync(tmp, FILE_MODE);
		renameSync(tmp, target);
	} catch (error) {
		try { unlinkSync(tmp); } catch {}
		throw error;
	}
	return config;
}

export default function atlassianCacheExtension(pi: ExtensionAPI) {
	function updateStatus(ctx: ExtensionContext, config: CacheConfig): void {
		if (!ctx.hasUI) return;
		ctx.ui.setStatus(EXTENSION_ID, config.enabled ? undefined : "\x1b[2matlassian-cache:off\x1b[22m");
	}

	function statusMessage(config: CacheConfig): string {
		return config.enabled
			? "Atlassian cache is ON (default). Jira and Confluence CLIs read and update local metadata cache."
			: "Atlassian cache is OFF. Jira and Confluence CLIs skip cache reads/writes and hit live MCP.";
	}

	pi.on("session_start", (_event, ctx) => {
		updateStatus(ctx, readConfig());
	});

	const command = {
		description: "Toggle Atlassian (Jira/Confluence) local metadata cache",
		getArgumentCompletions: (prefix: string) =>
			["on", "off", "status"].filter((item) => item.startsWith(prefix.toLowerCase())).map((item) => ({ value: item, label: item })),
		handler: async (args: string, ctx: ExtensionContext) => {
			const action = args.trim().toLowerCase();
			if (action && action !== "status" && action !== "on" && action !== "off") {
				ctx.ui.notify("Usage: /atlassian-cache [on|off|status]", "warning");
				return;
			}
			const current = readConfig();
			const config = action === "status"
				? current
				: writeConfig(action === "on" || (action === "" && !current.enabled));
			updateStatus(ctx, config);
			ctx.ui.notify(statusMessage(config), "info");
		},
	};

	pi.registerCommand("atlassian-cache", command);
	pi.registerCommand("atlasian-cache", { ...command, description: "Alias for /atlassian-cache" });
}
