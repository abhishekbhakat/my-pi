import { createHash } from "node:crypto";

export type CopyFormat = "csv" | "tsv" | "html" | "md" | "native";
export type Alignment = "left" | "center" | "right" | null;

export interface ParsedTable {
	id: string;
	headers: string[];
	alignments: Alignment[];
	rows: string[][];
	rawMarkdown: string;
}

export interface TableMatch {
	startLine: number;
	endLine: number; // exclusive
	table: ParsedTable;
}

const DELIMITER_ROW_RE = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;

/** Split a GFM table row into cells, respecting escaped pipes and inline code spans. */
export function splitTableRow(line: string): string[] {
	let trimmed = line.trim();
	if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
	if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) trimmed = trimmed.slice(0, -1);

	const cells: string[] = [];
	let current = "";
	let inCode = false;
	let codeFenceLen = 0;

	for (let i = 0; i < trimmed.length; i++) {
		const ch = trimmed[i];
		if (ch === "\\" && !inCode && i + 1 < trimmed.length && trimmed[i + 1] === "|") {
			current += "|";
			i++;
			continue;
		}
		if (ch === "`") {
			let run = 1;
			while (i + run < trimmed.length && trimmed[i + run] === "`") run++;
			if (!inCode) {
				inCode = true;
				codeFenceLen = run;
			} else if (run === codeFenceLen) {
				inCode = false;
				codeFenceLen = 0;
			}
			current += trimmed.slice(i, i + run);
			i += run - 1;
			continue;
		}
		if (ch === "|" && !inCode) {
			cells.push(current.trim());
			current = "";
			continue;
		}
		current += ch;
	}
	cells.push(current.trim());
	return cells;
}

function parseAlignments(delimiterLine: string): Alignment[] {
	return splitTableRow(delimiterLine).map((cell) => {
		const c = cell.trim();
		const left = c.startsWith(":");
		const right = c.endsWith(":");
		if (left && right) return "center";
		if (right) return "right";
		if (left) return "left";
		return null;
	});
}

/** Find all GFM Markdown tables outside fenced code blocks. */
export function findMarkdownTables(markdown: string): TableMatch[] {
	const lines = markdown.split(/\r?\n/);
	const matches: TableMatch[] = [];
	let inFence: { char: string; len: number } | null = null;

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const fenceMatch = FENCE_RE.exec(line);
		if (fenceMatch) {
			const marker = fenceMatch[1];
			if (!inFence) {
				inFence = { char: marker[0], len: marker.length };
			} else if (marker[0] === inFence.char && marker.length >= inFence.len && line.trim() === marker) {
				inFence = null;
			}
			continue;
		}
		if (inFence) continue;

		if (i + 1 >= lines.length) continue;
		const nextLine = lines[i + 1];
		if (!DELIMITER_ROW_RE.test(nextLine)) continue;
		if (!line.includes("|") && !nextLine.includes("|")) continue;

		const headers = splitTableRow(line);
		const alignments = parseAlignments(nextLine);
		if (headers.length === 0 || headers.length !== alignments.length) continue;

		const rows: string[][] = [];
		let end = i + 2;
		while (end < lines.length) {
			const rowLine = lines[end];
			if (!rowLine.trim() || !rowLine.includes("|")) break;
			if (FENCE_RE.test(rowLine)) break;
			const cells = splitTableRow(rowLine);
			while (cells.length < headers.length) cells.push("");
			rows.push(cells.slice(0, headers.length));
			end++;
		}

		const rawMarkdown = lines.slice(i, end).join("\n");
		const id = createHash("sha1").update(rawMarkdown).digest("hex").slice(0, 10);
		matches.push({
			startLine: i,
			endLine: end,
			table: { id, headers, alignments, rows, rawMarkdown },
		});
		i = end - 1;
	}

	return matches;
}

/** Strip ANSI escapes and common inline Markdown syntax for plain-text cell values. */
export function cellToPlainText(cell: string): string {
	return cell
		.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
		.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "")
		.replace(/<br\s*\/?>/gi, " ")
		.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
		.replace(/`([^`]+)`/g, "$1")
		.replace(/\*\*([^*]+)\*\*/g, "$1")
		.replace(/__([^_]+)__/g, "$1")
		.replace(/~~([^~]+)~~/g, "$1")
		.replace(/\*([^*]+)\*/g, "$1")
		.replace(/(^|\s)_([^_]+)_(?=\s|$)/g, "$1$2")
		.trim();
}

function escapeHtml(text: string): string {
	return text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

function cellToHtml(cell: string): string {
	const clean = cell
		.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
		.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "")
		.trim();
	let html = escapeHtml(clean);
	html = html.replace(/&lt;br\s*\/?&gt;/gi, "<br>");
	html = html.replace(/`([^`]+)`/g, "<code>$1</code>");
	html = html.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
	html = html.replace(/__([^_]+)__/g, "<strong>$1</strong>");
	html = html.replace(/~~([^~]+)~~/g, "<del>$1</del>");
	html = html.replace(/\*([^*]+)\*/g, "<em>$1</em>");
	html = html.replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '<a href="$2">$1</a>');
	return html;
}

function escapeCsvCell(value: string): string {
	if (/[",\r\n]/.test(value)) {
		return `"${value.replace(/"/g, '""')}"`;
	}
	return value;
}

export function formatAsCsv(table: ParsedTable): string {
	const allRows = [table.headers, ...table.rows];
	return allRows.map((row) => row.map((c) => escapeCsvCell(cellToPlainText(c))).join(",")).join("\n");
}

export function formatAsTsv(table: ParsedTable): string {
	const allRows = [table.headers, ...table.rows];
	return allRows
		.map((row) => row.map((c) => cellToPlainText(c).replace(/[\t\r\n]+/g, " ")).join("\t"))
		.join("\n");
}

export function formatAsHtml(table: ParsedTable): string {
	const alignAttr = (idx: number) => {
		const a = table.alignments[idx];
		return a ? ` style="text-align:${a}"` : "";
	};
	const thead = `  <thead>\n    <tr>${table.headers.map((h, i) => `<th${alignAttr(i)}>${cellToHtml(h)}</th>`).join("")}</tr>\n  </thead>`;
	const tbodyRows = table.rows
		.map((row) => `    <tr>${row.map((c, i) => `<td${alignAttr(i)}>${cellToHtml(c)}</td>`).join("")}</tr>`)
		.join("\n");
	const tbody = `  <tbody>\n${tbodyRows}\n  </tbody>`;
	return `<table>\n${thead}\n${tbody}\n</table>`;
}

export function formatAsMarkdown(table: ParsedTable): string {
	return table.rawMarkdown;
}
