import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadCompactionSummaryConfig, parseCompactionModelRef } from "./config.ts";

describe("compaction summary config", () => {
	test("parses provider/model references", () => {
		expect(parseCompactionModelRef("muse/muse-ember-1.1")).toEqual({
			provider: "muse",
			modelId: "muse-ember-1.1",
		});
		expect(parseCompactionModelRef("missing-model/")).toBeUndefined();
		expect(parseCompactionModelRef("not-a-ref")).toBeUndefined();
	});

	test("loads valid values and ignores invalid values", () => {
		const dir = mkdtempSync(join(tmpdir(), "compaction-config-"));
		const path = join(dir, "compaction.json");
		try {
			writeFileSync(path, JSON.stringify({ model: "muse/muse-ember-1.1", reasoningEffort: "low" }));
			expect(loadCompactionSummaryConfig(path)).toEqual({
				model: "muse/muse-ember-1.1",
				reasoningEffort: "low",
			});
			writeFileSync(path, JSON.stringify({ model: "bad", reasoningEffort: "extreme" }));
			expect(loadCompactionSummaryConfig(path)).toEqual({});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("missing config keeps current-model behavior", () => {
		expect(loadCompactionSummaryConfig("/tmp/definitely-missing-compaction-config.json")).toEqual({});
	});
});
