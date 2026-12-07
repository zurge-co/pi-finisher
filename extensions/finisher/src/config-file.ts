import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { HYGIENE_MAX_BYTES, HYGIENE_MAX_LINES } from "./code-hygiene.ts";
import { CONSULT_MODES, DEFAULT_CONSULT_MODE, readConsultMode } from "./consult.ts";
import { FRESH_DEFAULT, readFreshContextConfig } from "./fresh-context.ts";
import { DEFAULT_CONFIRM_TIMEOUT_MS, readConfirmTimeout } from "./goal-run.ts";
import { readHygieneLimits } from "./hygiene-config.ts";
import { PEER_REVIEW_KEY, peerReviewEnabled } from "./peer-review.ts";
import { finisherDir, stateLabel } from "./project-dir.ts";
import { DEFAULT_TOOL_TIMEOUT_MS, readToolTimeout } from "./timeout.ts";

export type ConfigKind = "lines" | "count" | "kilobytes" | "seconds" | "switch" | "mode";

export type ConfigValue = number | boolean | string;

export interface ConfigKey {
	id: string;
	path: readonly string[];
	kind: ConfigKind;
	fallback: ConfigValue;
	min?: number;
	choices?: readonly string[];
	hint: string;
	read: (cwd: string) => ConfigValue;
}

export type ConfigSource = "set" | "default" | "ignored";

export interface ConfigEntry {
	key: ConfigKey;
	value: ConfigValue;
	display: string;
	source: ConfigSource;
}

export const SWITCH_ON = ["on", "true", "yes", "1"] as const;
export const SWITCH_OFF = ["off", "false", "no", "0"] as const;

export const CONFIG_KEYS: readonly ConfigKey[] = [
	{
		id: "hygiene.maxLines",
		path: ["hygiene", "maxLines"],
		kind: "lines",
		fallback: HYGIENE_MAX_LINES,
		hint: `${HYGIENE_MAX_LINES} lines per file by default — raise it for this project`,
		read: (cwd) => readHygieneLimits(cwd).maxLines,
	},
	{
		id: "hygiene.maxBytes",
		path: ["hygiene", "maxBytes"],
		kind: "kilobytes",
		fallback: HYGIENE_MAX_BYTES,
		hint: `${HYGIENE_MAX_BYTES / 1024}KB per file by default — type the size in KB`,
		read: (cwd) => readHygieneLimits(cwd).maxBytes,
	},
	{
		id: "consultMode",
		path: ["consultMode"],
		kind: "mode",
		fallback: DEFAULT_CONSULT_MODE,
		choices: CONSULT_MODES,
		hint: "auto = the model decides, always = answer only, off = a message is work",
		read: (cwd) => readConsultMode(cwd),
	},
	{
		id: PEER_REVIEW_KEY,
		path: [PEER_REVIEW_KEY],
		kind: "switch",
		fallback: true,
		hint: "a second ladder model audits the goal cases and the lap plan before they become state",
		read: (cwd) => peerReviewEnabled(cwd),
	},
	{
		id: "freshContext",
		path: ["freshContext"],
		kind: "switch",
		fallback: FRESH_DEFAULT,
		hint: "compact the context at a closed lap once it is mostly full",
		read: (cwd) => readFreshContextConfig(cwd).enabled,
	},
	{
		id: "confirmTimeoutMs",
		path: ["confirmTimeoutMs"],
		kind: "seconds",
		fallback: DEFAULT_CONFIRM_TIMEOUT_MS,
		min: 0,
		hint: "0 waits forever — type the seconds the confirm dialog stays open",
		read: (cwd) => readConfirmTimeout(cwd),
	},
	{
		id: "toolTimeoutMs",
		path: ["toolTimeoutMs"],
		kind: "seconds",
		fallback: DEFAULT_TOOL_TIMEOUT_MS,
		hint: "type the seconds a tool call may run before the harness stops it",
		read: (cwd) => readToolTimeout(cwd),
	},
];

export const configSettingsPath = (cwd: string): string => join(finisherDir(cwd), "config.json");

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
	Boolean(value) && typeof value === "object" && !Array.isArray(value);

export const readConfigObject = (cwd: string): Record<string, unknown> => {
	const file = configSettingsPath(cwd);
	if (!existsSync(file)) return {};
	try {
		const raw = JSON.parse(readFileSync(file, "utf8"));
		return isPlainObject(raw) ? raw : {};
	} catch {
		return {};
	}
};

export const configValueAt = (raw: Record<string, unknown>, path: readonly string[]): unknown => {
	let node: unknown = raw;
	for (const step of path) {
		if (!isPlainObject(node)) return undefined;
		node = node[step];
	}
	return node;
};

const positiveInt = (value: unknown, floor = 1): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= floor;

const positiveNumber = (value: unknown, floor: number): value is number =>
	typeof value === "number" && Number.isFinite(value) && value >= floor;

const floorOf = (key: ConfigKey): number => (key.min === 0 ? 0 : 1);

const storedValid = (key: ConfigKey, raw: unknown): boolean => {
	switch (key.kind) {
		case "lines":
		case "count":
			return positiveInt(raw);
		case "kilobytes":
			return positiveInt(raw, 1024);
		case "seconds":
			return positiveNumber(raw, floorOf(key) * 1000);
		case "switch":
			return typeof raw === "boolean";
		case "mode":
			return typeof raw === "string" && (key.choices ?? []).includes(raw);
	}
};

export const configDisplay = (key: ConfigKey, value: ConfigValue): string => {
	switch (key.kind) {
		case "lines":
			return `${value} lines`;
		case "count":
			return `${value}`;
		case "kilobytes":
			return `${Number(value) / 1024}KB`;
		case "seconds":
			return `${Number(value) / 1000}s`;
		case "switch":
			return value ? "on" : "off";
		case "mode":
			return `${value}`;
	}
};

export const configEntry = (cwd: string, key: ConfigKey): ConfigEntry => {
	const raw = configValueAt(readConfigObject(cwd), key.path);
	const value = key.read(cwd);
	const source: ConfigSource = raw === undefined ? "default" : storedValid(key, raw) ? "set" : "ignored";
	return { key, value, display: configDisplay(key, value), source };
};

export const configEntries = (cwd: string): ConfigEntry[] => CONFIG_KEYS.map((key) => configEntry(cwd, key));

export const findConfigKey = (id: string): ConfigKey | undefined => CONFIG_KEYS.find((key) => key.id === id);

export type ConfigParse = { value: ConfigValue } | { error: string };

export const parseConfigText = (key: ConfigKey, text: string): ConfigParse => {
	const raw = String(text ?? "").trim();
	const lower = raw.toLowerCase();
	if (key.kind === "switch") {
		if ((SWITCH_ON as readonly string[]).includes(lower)) return { value: true };
		if ((SWITCH_OFF as readonly string[]).includes(lower)) return { value: false };
		return { error: `${key.id}: type on or off` };
	}
	if (key.kind === "mode") {
		const choices = key.choices ?? [];
		if (choices.includes(lower)) return { value: lower };
		return { error: `${key.id}: pick one of ${choices.join(" | ")}` };
	}
	const digits = /^(\d+)$/.exec(raw);
	if (!digits) return { error: `${key.id}: type a whole number in ${configDisplay(key, key.fallback)} units` };
	const n = Number(digits[1]);
	if (key.kind === "lines" || key.kind === "count") return n >= 1 ? { value: n } : { error: `${key.id}: at least 1` };
	if (key.kind === "kilobytes") return n >= 1 ? { value: n * 1024 } : { error: `${key.id}: at least 1KB` };
	const floor = floorOf(key);
	if (n < floor) return { error: `${key.id}: at least ${floor}s` };
	return { value: n * 1000 };
};

const withoutAt = (node: Record<string, unknown>, path: readonly string[]): Record<string, unknown> => {
	const [head, ...rest] = path;
	if (!head) return node;
	if (!rest.length) {
		const { [head]: _dropped, ...kept } = node;
		return kept;
	}
	const child = node[head];
	if (!isPlainObject(child)) return node;
	const pruned = withoutAt(child, rest);
	const { [head]: _replaced, ...kept } = node;
	return Object.keys(pruned).length ? { ...kept, [head]: pruned } : kept;
};

const withAt = (node: Record<string, unknown>, path: readonly string[], value: ConfigValue): Record<string, unknown> => {
	const [head, ...rest] = path;
	if (!head) return node;
	if (!rest.length) return { ...node, [head]: value };
	const child = isPlainObject(node[head]) ? (node[head] as Record<string, unknown>) : {};
	return { ...node, [head]: withAt(child, rest, value) };
};

export const writeConfigValue = (cwd: string, path: readonly string[], value: ConfigValue | null): boolean => {
	const file = configSettingsPath(cwd);
	try {
		const current = readConfigObject(cwd);
		const next = value === null ? withoutAt(current, path) : withAt(current, path, value);
		mkdirSync(dirname(file), { recursive: true });
		const tmp = `${file}.${process.pid}.tmp`;
		writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
		renameSync(tmp, file);
		return true;
	} catch {
		return false;
	}
};

export const setConfigEntry = (cwd: string, id: string, text: string): { ok: true; entry: ConfigEntry } | { ok: false; error: string } => {
	const key = findConfigKey(id);
	if (!key) return { ok: false, error: `unknown config key: ${id}` };
	const parsed = parseConfigText(key, text);
	if ("error" in parsed) return { ok: false, error: parsed.error };
	if (!writeConfigValue(cwd, key.path, parsed.value)) return { ok: false, error: `could not write ${stateLabel(cwd, "config.json")}` };
	return { ok: true, entry: configEntry(cwd, key) };
};

export const clearConfigEntry = (cwd: string, id: string): boolean => {
	const key = findConfigKey(id);
	if (!key) return false;
	return writeConfigValue(cwd, key.path, null);
};

export const configSourceLabel = (source: ConfigSource): string =>
	source === "set" ? "set here" : source === "ignored" ? "ignored (invalid value — the default applies)" : "default";

export const configSummaryLines = (cwd: string): string[] => [
	`▚ finisher config — ${stateLabel(cwd, "config.json")}`,
	...configEntries(cwd).map((entry) => `  ${entry.key.id.padEnd(16)} ${entry.display.padEnd(9)} ${configSourceLabel(entry.source)}`),
	"hygiene limits are the code-hygiene gate and the rule text every agent is handed; the rest is read at the next run.",
	"open the TUI and use /finisher config to change one, or type the value here — an empty answer restores the default.",
];
