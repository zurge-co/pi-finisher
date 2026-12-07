import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	CONFIG_KEYS,
	HARNESS_GUIDELINES,
	HYGIENE_MAX_BYTES,
	HYGIENE_MAX_LINES,
	clearConfigEntry,
	configDisplay,
	configEntries,
	configEntry,
	configSettingsPath,
	finisherDir,
	parseConfigText,
	readConsultMode,
	readHygieneLimits,
	reviewWrittenFile,
	setConfigEntry,
	writeConfigValue,
} from "../extensions/finisher/index.ts";

const cwdFor = (prefix) => mkdtempSync(join(tmpdir(), prefix));

const keyFor = (id) => {
	const key = CONFIG_KEYS.find((k) => k.id === id);
	assert.ok(key, `${id} is a config key`);
	return key;
};

const storedPaths = (cwd) => {
	const file = configSettingsPath(cwd);
	return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
};

const writeRawAt = (cwd, path, value) => {
	const file = configSettingsPath(cwd);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, JSON.stringify(path.reduceRight((inner, step) => ({ [step]: inner }), value)));
};

const wideFile = Array.from({ length: 600 }, (_, i) => `const v${i} = ${i};`).join("\n");

test("every config row starts on the documented default, so a fresh project needs no configuration", () => {
	const cwd = cwdFor("finisher-config-defaults-");
	const entries = configEntries(cwd);
	assert.deepEqual(entries.map((e) => e.key.id), CONFIG_KEYS.map((k) => k.id), "one row per key, in the declared order");
	assert.deepEqual(entries.filter((e) => e.source !== "default"), [], "nothing is 'set' before it is written");
	assert.deepEqual(entries.map((e) => e.display), ["500 lines", "48KB", "auto", "on", "on", "120s", "900s"]);
});

test("a written hygiene limit is the bound the gate really enforces and the prompts really quote", () => {
	const cwd = cwdFor("finisher-config-enforce-");
	const before = readHygieneLimits(cwd);
	assert.equal(reviewWrittenFile("wide.ts", wideFile, before).ok, false, "600 lines is over the default 500");
	assert.equal(writeConfigValue(cwd, ["hygiene", "maxLines"], 1000), true);
	const after = readHygieneLimits(cwd);
	assert.equal(after.maxLines, 1000);
	assert.equal(after.maxBytes, HYGIENE_MAX_BYTES, "raising one ceiling leaves the other alone");
	assert.equal(reviewWrittenFile("wide.ts", wideFile, after).ok, true, "the raised ceiling admits the file the default rejected");
	assert.match(HARNESS_GUIDELINES("en", undefined, false, after).join("\n"), /1000 lines and 48KB/);
});

test("the size ceiling is stored in bytes and read back in the unit the row shows", () => {
	const cwd = cwdFor("finisher-config-bytes-");
	const applied = setConfigEntry(cwd, "hygiene.maxBytes", "64");
	assert.equal(applied.ok, true);
	assert.equal(applied.entry.value, 64 * 1024);
	assert.equal(applied.entry.display, "64KB");
	assert.equal(configDisplay(keyFor("hygiene.maxBytes"), 64 * 1024), "64KB");
	assert.equal(readHygieneLimits(cwd).maxBytes, 65536);
});

test("clearing one entry keeps its sibling and its neighbours, and restores the default for that key alone", () => {
	const cwd = cwdFor("finisher-config-reset-");
	writeConfigValue(cwd, ["hygiene", "maxLines"], 1000);
	writeConfigValue(cwd, ["hygiene", "maxBytes"], 65536);
	writeConfigValue(cwd, ["consultMode"], "always");
	assert.equal(clearConfigEntry(cwd, "hygiene.maxLines"), true);
	assert.deepEqual(readHygieneLimits(cwd), { maxLines: HYGIENE_MAX_LINES, maxBytes: 65536 });
	assert.equal(readConsultMode(cwd), "always", "an unrelated top-level key survives");
	assert.deepEqual(storedPaths(cwd), { hygiene: { maxBytes: 65536 }, consultMode: "always" });
	assert.equal(clearConfigEntry(cwd, "hygiene.maxBytes"), true);
	assert.deepEqual(storedPaths(cwd), { consultMode: "always" }, "an emptied parent object is pruned, not left behind");
});

test("no invalid stored value can outrank the default — for every config key", () => {
	const junk = [null, [], {}, "not-a-value", -1];
	for (const key of CONFIG_KEYS) {
		const bad = key.kind === "lines" || key.kind === "count" || key.kind === "kilobytes" ? [...junk, 0] : junk;
		for (const value of bad) {
			const cwd = cwdFor("finisher-config-junk-");
			writeRawAt(cwd, key.path, value);
			const entry = configEntry(cwd, key);
			assert.equal(entry.source, "ignored", `${key.id} must not report ${JSON.stringify(value)} as set`);
			assert.deepEqual(entry.value, key.fallback, `${key.id} falls back to its default for ${JSON.stringify(value)}`);
		}
	}
});

test("the typed value is read in the row's own unit, and the bounds are exact", () => {
	assert.deepEqual(parseConfigText(keyFor("hygiene.maxLines"), "1000"), { value: 1000 });
	assert.ok("error" in parseConfigText(keyFor("hygiene.maxLines"), "0"), "0 lines is no ceiling at all");
	assert.ok("error" in parseConfigText(keyFor("hygiene.maxLines"), "1.5"));
	assert.deepEqual(parseConfigText(keyFor("hygiene.maxBytes"), "64"), { value: 65536 });
	assert.ok("error" in parseConfigText(keyFor("hygiene.maxBytes"), "0"));
	assert.deepEqual(parseConfigText(keyFor("toolTimeoutMs"), "300"), { value: 300_000 });
	assert.ok("error" in parseConfigText(keyFor("toolTimeoutMs"), "0"), "a tool call may never time out at 0s");
	assert.deepEqual(parseConfigText(keyFor("confirmTimeoutMs"), "0"), { value: 0 }, "0s is the documented 'wait forever'");
	assert.deepEqual(parseConfigText(keyFor("peerReview"), "ON"), { value: true });
	assert.ok("error" in parseConfigText(keyFor("peerReview"), "maybe"));
	assert.deepEqual(parseConfigText(keyFor("consultMode"), "off"), { value: "off" });
	assert.ok("error" in parseConfigText(keyFor("consultMode"), "nope"));
});

test("the settings land in the state dir's config.json, never in the workspace", () => {
	const cwd = cwdFor("finisher-config-home-");
	assert.equal(setConfigEntry(cwd, "hygiene.maxLines", "750").ok, true);
	assert.equal(existsSync(join(cwd, "config.json")), false, "the workspace is never written");
	assert.equal(configSettingsPath(cwd), join(finisherDir(cwd), "config.json"));
	assert.deepEqual(storedPaths(cwd), { hygiene: { maxLines: 750 } });
	assert.equal(setConfigEntry(cwd, "no.such.key", "1").ok, false, "an unknown key writes nothing");
	assert.deepEqual(storedPaths(cwd), { hygiene: { maxLines: 750 } });
});
