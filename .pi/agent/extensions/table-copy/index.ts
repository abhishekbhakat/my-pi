import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { copyNativeRichTable, copyPlainText } from "./clipboard.ts";
import {
	findMarkdownTables,
	formatAsCsv,
	formatAsHtml,
	formatAsMarkdown,
	formatAsTsv,
	type CopyFormat,
	type ParsedTable,
} from "./parse.ts";

const URL_PREFIX = "pi-table-copy://";
const MAX_TABLES = 200;
const BUTTONS: ReadonlyArray<{ format: CopyFormat; label: string }> = [
	{ format: "csv", label: "CSV" },
	{ format: "tsv", label: "TSV" },
	{ format: "html", label: "HTML" },
	{ format: "md", label: "MD" },
	{ format: "native", label: "Native" },
];

type ThemeLike = {
	fg(color: never, text: string): string;
};

type TuiWithOpenUrl = {
	openUrl?: (url: string) => void;
	flash?: (message: string) => void;
};

function osc8(url: string, text: string): string {
	return `\x1b]8;;${url}\x07${text}\x1b]8;;\x07`;
}

function buildCopyBar(tableId: string, theme: ThemeLike): string {
	const prefix = theme.fg("dim" as never, "Copy:");
	const chips = BUTTONS.map(({ format, label }) => {
		const url = `${URL_PREFIX}${tableId}/${format}`;
		const styled = theme.fg("accent" as never, `[${label}]`);
		return osc8(url, styled);
	}).join(" ");
	return `${prefix} ${chips}`;
}

function formatLabel(format: CopyFormat): string {
	return BUTTONS.find((b) => b.format === format)?.label ?? format.toUpperCase();
}

export default function tableCopyExtension(pi: ExtensionAPI) {
	const tables = new Map<string, ParsedTable>();
	let activeCtx: ExtensionContext | undefined;
	let activeTui: TuiWithOpenUrl | undefined;
	let origOpenUrl: ((url: string) => void) | undefined;

	const storeTable = (table: ParsedTable) => {
		if (tables.has(table.id)) tables.delete(table.id);
		tables.set(table.id, table);
		if (tables.size > MAX_TABLES) {
			const oldest = tables.keys().next().value;
			if (oldest !== undefined) tables.delete(oldest);
		}
	};

	const copyTable = async (table: ParsedTable, format: CopyFormat) => {
		const dims = `${table.rows.length}x${table.headers.length}`;
		try {
			switch (format) {
				case "csv":
					await copyPlainText(formatAsCsv(table));
					break;
				case "tsv":
					await copyPlainText(formatAsTsv(table));
					break;
				case "html":
					await copyPlainText(formatAsHtml(table));
					break;
				case "md":
					await copyPlainText(formatAsMarkdown(table));
					break;
				case "native":
					await copyNativeRichTable(formatAsHtml(table), formatAsTsv(table));
					break;
			}
			const msg = `Copied table as ${formatLabel(format)} (${dims})`;
			activeTui?.flash?.(msg);
			activeCtx?.ui.notify(msg, "info");
		} catch (err) {
			const detail = err instanceof Error ? err.message : String(err);
			activeCtx?.ui.notify(`Table copy failed: ${detail}`, "error");
		}
	};

	const handleUrl = (url: string): boolean => {
		if (!url.startsWith(URL_PREFIX)) return false;
		const rest = url.slice(URL_PREFIX.length);
		const [id, fmt] = rest.split("/");
		if (!id || !fmt) return true;
		const table = tables.get(id);
		if (!table) {
			activeCtx?.ui.notify("Table is no longer in memory; re-render or use /copy-table", "warning");
			return true;
		}
		const format = fmt as CopyFormat;
		if (!BUTTONS.some((b) => b.format === format)) return true;
		void copyTable(table, format);
		return true;
	};

	const restoreOpenUrl = () => {
		if (activeTui && origOpenUrl) {
			activeTui.openUrl = origOpenUrl;
		}
		activeTui = undefined;
		origOpenUrl = undefined;
	};

	pi.on("session_start", (_event, ctx) => {
		activeCtx = ctx;
		if (ctx.mode !== "tui") return;
		ctx.ui.setWidget("table-copy-hook", (tui) => {
			const candidate = tui as unknown as TuiWithOpenUrl;
			if (candidate !== activeTui) {
				restoreOpenUrl();
				activeTui = candidate;
				origOpenUrl = candidate.openUrl;
				candidate.openUrl = (url: string) => {
					if (handleUrl(url)) return;
					origOpenUrl?.(url);
				};
			}
			return {
				render: () => [],
				invalidate: () => {},
				dispose: () => {
					if (activeTui === candidate) restoreOpenUrl();
				},
			};
		});
	});

	pi.on("session_shutdown", () => {
		restoreOpenUrl();
		activeCtx = undefined;
	});

	pi.registerMarkdownTransformer(
		(markdown, context) => {
			if (!activeCtx || activeCtx.mode !== "tui" || context.isStreaming) return markdown;
			const matches = findMarkdownTables(markdown);
			if (matches.length === 0) return markdown;

			const theme = activeCtx.ui.theme as unknown as ThemeLike;
			const lines = markdown.split(/\r?\n/);
			const out: string[] = [];
			let cursor = 0;

			for (const match of matches) {
				storeTable(match.table);
				for (let i = cursor; i < match.endLine; i++) {
					out.push(lines[i]);
				}
				out.push("");
				out.push(buildCopyBar(match.table.id, theme));
				cursor = match.endLine;
			}
			for (let i = cursor; i < lines.length; i++) {
				out.push(lines[i]);
			}
			return out.join("\n");
		},
		{ messageTypes: ["assistant", "custom", "summary"] },
	);

	pi.registerCommand("copy-table", {
		description: "Copy a recent Markdown table as CSV, TSV, HTML, MD, or Native",
		handler: async (_args, ctx) => {
			activeCtx = ctx;
			const list = [...tables.values()].reverse();
			if (list.length === 0) {
				ctx.ui.notify("No tables found in this session yet", "warning");
				return;
			}
			let selectedTable = list[0];
			if (list.length > 1) {
				const items = list.map((t, idx) => {
					const preview = t.headers.join(" | ").slice(0, 60);
					return `${idx + 1}. [${t.rows.length}x${t.headers.length}] ${preview}`;
				});
				const picked = await ctx.ui.select("Select table to copy", items);
				if (!picked) return;
				const idx = items.indexOf(picked);
				if (idx < 0) return;
				selectedTable = list[idx];
			}
			const fmtLabels = BUTTONS.map((b) => b.label);
			const pickedFmt = await ctx.ui.select("Copy format", fmtLabels);
			if (!pickedFmt) return;
			const btn = BUTTONS.find((b) => b.label === pickedFmt);
			if (!btn) return;
			await copyTable(selectedTable, btn.format);
		},
	});
}
