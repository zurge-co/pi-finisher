import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HARNESS_GUIDELINES, HYGIENE_MAX_BYTES, HYGIENE_MAX_LINES, buildCodeRulesPrompt, buildCodeWorkerPrompt, countLines, finisherDir, formatHygieneViolations, readHygieneLimits, reviewWrittenFile, scanComments, scanLength, textBytes } from "../extensions/finisher/index.ts";
import { createHygieneHook } from "../extensions/finisher/src/hygiene-hook.ts";

const atLimit = Array.from({ length: HYGIENE_MAX_LINES }, (_, i) => `const v${i} = ${i};`).join("\n");

test("the line counter counts what a reader would count: no phantom line for a trailing newline", () => {
	assert.equal(countLines(""), 0);
	assert.equal(countLines("\n"), 1);
	assert.equal(countLines("a\nb"), 2);
	assert.equal(countLines("a\nb\n"), 2);
	assert.equal(countLines("a\n\n"), 2);
	assert.equal(countLines("a\n\nb"), 3);
});

test("the length rule is exact at the boundary and needs a reason to be waived", () => {
	assert.deepEqual(scanLength(atLimit, "a.ts"), []);
	assert.equal(scanLength(`${atLimit}\nconst one = 1;`, "a.ts").length, 1);
	assert.deepEqual(scanLength(`${atLimit}\nconst one = 1;\n// finisher-hygiene-allow: generated table`, "a.ts"), []);
	assert.equal(scanLength(`${atLimit}\nconst one = 1;\n// finisher-hygiene-allow`, "a.ts")[0].kind, "exempt-without-reason");
});

test("the byte rule is exact at the same boundary: a file the reader returns whole is not over budget", () => {
	const exact = "x".repeat(HYGIENE_MAX_BYTES);
	const oneMore = `${exact}x`;
	assert.equal(textBytes(exact), HYGIENE_MAX_BYTES);
	assert.equal(countLines(exact), 1, "the boundary case is one line, so this bound is not the line count in disguise");
	assert.deepEqual(scanLength(exact, "a.ts"), [], "exactly at the ceiling still comes back in one read");
	assert.equal(scanLength(oneMore, "a.ts").length, 1, "one byte past it does not");
	assert.match(scanLength(oneMore, "a.ts")[0].detail, new RegExp(`${HYGIENE_MAX_BYTES + 1} bytes > ${HYGIENE_MAX_BYTES}`));
	assert.deepEqual(scanLength(`${oneMore}\n// finisher-hygiene-allow: generated table`, "a.ts"), [], "one waiver covers the size, not one waiver per bound");
});

test("the two size bounds are independent: few long lines are over on bytes, many short lines over on count", () => {
	const longLines = Array.from({ length: 3 }, () => "x".repeat(Math.ceil(HYGIENE_MAX_BYTES / 3))).join("\n");
	assert.ok(countLines(longLines) < HYGIENE_MAX_LINES, "the byte case carries almost no lines");
	assert.ok(textBytes(longLines) > HYGIENE_MAX_BYTES);
	const bytes = scanLength(longLines, "a.ts");
	assert.equal(bytes.length, 1);
	assert.match(bytes[0].detail, /bytes >/, "the report names the bound that was actually broken");
	assert.doesNotMatch(bytes[0].detail, /lines >/);

	const shortLines = Array.from({ length: HYGIENE_MAX_LINES + 1 }, () => "a").join("\n");
	assert.ok(textBytes(shortLines) < HYGIENE_MAX_BYTES, "and the line case carries almost no bytes");
	const lines = scanLength(shortLines, "a.ts");
	assert.equal(lines.length, 1);
	assert.match(lines[0].detail, /lines >/);
	assert.doesNotMatch(lines[0].detail, /bytes >/);
});

test("project hygiene overrides change every enforcement surface without changing other projects", () => {
	const cwd = mkdtempSync(join(tmpdir(), "finisher-hygiene-custom-"));
	const fallbackCwd = mkdtempSync(join(tmpdir(), "finisher-hygiene-default-"));
	const stateDir = finisherDir(cwd);
	const fallbackStateDir = finisherDir(fallbackCwd);
	const manyLines = Array.from({ length: 600 }, () => "const value = 1;").join("\n");
	const dense = "x".repeat(HYGIENE_MAX_BYTES + 1024);
	try {
		assert.deepEqual(readHygieneLimits(cwd), { maxLines: 500, maxBytes: 48 * 1024 });
		mkdirSync(stateDir, { recursive: true });
		writeFileSync(join(stateDir, "config.json"), JSON.stringify({ hygiene: { maxLines: 1000, maxBytes: 128 * 1024 } }));
		const limits = readHygieneLimits(cwd);
		assert.deepEqual(limits, { maxLines: 1000, maxBytes: 131072 });
		assert.equal(reviewWrittenFile("many.ts", manyLines, limits).ok, true);
		const rejected = reviewWrittenFile("too-many.ts", `${manyLines}\nconst last = 1;\n${"const extra = 1;\n".repeat(400)}`, limits);
		assert.equal(rejected.ok, false);
		assert.match(rejected.message, /1000 lines or 128KB/);

		const prompt = HARNESS_GUIDELINES("en", undefined, false, limits).join("\n");
		assert.match(prompt, /1000 lines and 128KB/);
		const worker = buildCodeWorkerPrompt({ id: "s1", instruction: "test" }, { worktreeDir: "/tmp/worker", scopes: [], hygiene: limits });
		assert.match(worker, /1000 lines and 128KB/);

		writeFileSync(join(cwd, "many.ts"), manyLines);
		writeFileSync(join(cwd, "dense.ts"), dense);
		writeFileSync(join(fallbackCwd, "many.ts"), manyLines);
		writeFileSync(join(fallbackCwd, "dense.ts"), dense);
		const hook = createHygieneHook({ state: {}, persist: () => {}, updateWidget: () => {}, pi: { on: () => {} } });
		assert.equal(hook.applyHygieneCheck({ toolName: "bash", input: { command: "printf x > many.ts" } }, { cwd }), undefined);
		assert.equal(hook.applyHygieneCheck({ toolName: "bash", input: { command: "printf x > dense.ts" } }, { cwd }), undefined);
		assert.equal(hook.applyHygieneCheck({ toolName: "bash", input: { command: "printf x > many.ts" } }, { cwd: fallbackCwd })?.isError, true);
		assert.equal(hook.applyHygieneCheck({ toolName: "bash", input: { command: "printf x > dense.ts" } }, { cwd: fallbackCwd })?.isError, true);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
		rmSync(fallbackCwd, { recursive: true, force: true });
		rmSync(stateDir, { recursive: true, force: true });
		rmSync(fallbackStateDir, { recursive: true, force: true });
	}
});

test("comment detection is a string-aware scan: what looks inside a literal is not a comment", () => {
	const literals = [
		`const a = "https://example.com//x";`,
		"const b = 'a // b';",
		"const c = `/* ${x} */`;",
		"const d = /a\\/\\/b/g;",
		"const e = 'it\\'s // not a comment';",
		'const f = "\\"//still a string\\"";',
	].join("\n");
	assert.deepEqual(scanComments(literals, "a.ts").violations, []);
});

test("every real comment form is found, and a block counts once per line it covers", () => {
	const cases = [
		["const a = 1;\n// tail comment\n", 1],
		["const a = 1; // inline comment\n", 1],
		["/* one line block */\nconst a = 1;\n", 1],
		["const a = 1;\n/*\n three\n lines\n*/\n", 4],
		["/* outer */ const a = 1; /* second */\n", 1],
	];
	for (const [text, expected] of cases) assert.equal(scanComments(text, "a.ts").violations.length, expected, text);
});

test("hash and dash languages only treat a line-leading marker as a comment", () => {
	assert.equal(scanComments("# note\nx = 1\n", "a.py").violations.length, 1);
	assert.equal(scanComments("x = '#1'\n", "a.py").violations.length, 0);
	assert.equal(scanComments("#!/bin/sh\necho hi\n", "a.sh").violations.length, 0);
	assert.equal(scanComments("-- note\nselect 1;\n", "a.sql").violations.length, 1);
	assert.equal(scanComments("; note\n(print 1)\n", "a.clj").violations.length, 1);
	assert.equal(scanComments("a // b\n", "a.rs").violations.length, 1);
});

test("non-code files are outside the rule", () => {
	assert.deepEqual(scanComments("// quoted in docs\n", "README.md").violations, []);
	assert.deepEqual(scanLength(Array.from({ length: 900 }, () => "x").join("\n"), "README.md"), []);
});

test("a violation report names the file, the line and the rule it broke", () => {
	const text = formatHygieneViolations([
		{ path: "a.ts", kind: "comment", line: 7, detail: "comment in .ts source" },
		{ path: "b.py", kind: "length", detail: "600 lines > 500 — split this file" },
	]);
	assert.match(text, /2 code-hygiene violation\(s\) in 2 file\(s\)/);
	assert.match(text, /a\.ts — 1 violation\(s\)\n\s+line 7: comment in \.ts/);
	assert.match(text, /b\.py — 1 violation\(s\)\n\s+600 lines > 500/);
	assert.equal(formatHygieneViolations([]), "");
});

test("the rule text the agent is given states both bounds and the waiver form", () => {
	const p = buildCodeRulesPrompt();
	assert.match(p, /No comments in code/);
	assert.match(p, new RegExp(String(HYGIENE_MAX_LINES)));
	assert.match(p, new RegExp(`${HYGIENE_MAX_BYTES / 1024}KB`), "the size the prompt promises is the size the scanner enforces");
	assert.match(p, /finisher-hygiene-allow: <why>/);
});

test("the hygiene hook judges an oversized file from its size, and never scans a target that is not source", () => {
	const root = mkdtempSync(join(tmpdir(), "finisher-hygiene-hook-"));
	try {
		writeFileSync(join(root, "big.ts"), "x".repeat(HYGIENE_MAX_BYTES + 10));
		writeFileSync(join(root, "run.log"), "x".repeat(HYGIENE_MAX_BYTES * 4));
		const hook = createHygieneHook({ state: {}, persist: () => {}, updateWidget: () => {}, pi: { on: () => {} } });
		const ctx = { cwd: root };
		const big = hook.applyHygieneCheck({ toolName: "bash", input: { command: "printf x > big.ts" } }, ctx);
		assert.equal(big?.isError, true, "an oversized source file is still rejected");
		assert.match(big.content.at(-1).text, /bytes >/);
		assert.equal(hook.applyHygieneCheck({ toolName: "bash", input: { command: "printf x > run.log" } }, ctx), undefined, "a log is not source and is never read for a review");
		assert.equal(hook.applyHygieneCheck({ toolName: "read", input: { path: "big.ts" } }, ctx), undefined, "a read writes nothing");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
