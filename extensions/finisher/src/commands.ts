import { Key } from "@earendil-works/pi-tui";
import { existsSync } from "node:fs";
import { stateLabel } from "./project-dir.ts";
import { type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SURFACE_COMMANDS } from "./goal-run.ts";
import { clearConfigEntry, configDisplay, configEntries, configSourceLabel, configSummaryLines, setConfigEntry, type ConfigEntry } from "./config-file.ts";
import { HYGIENE_MAX_BYTES, HYGIENE_MAX_LINES } from "./code-hygiene.ts";
import { availableModelChoices, ignoredModelKeys, modelsPath, readLadderSlots, writeLadderSlot } from "./models.ts";
import { ladderLabel } from "./ladder-model.ts";
import { readModelLadder } from "./swarm.ts";
import { type HarnessContext } from "./kit.ts";
import { journalPath, readJournal, summarizeGaps, summaryLines } from "./lap-journal.ts";

export const ladderRows = (cwd: string): { key: string; pattern?: string }[] => readLadderSlots(cwd);

export const ladderSummaryLine = (cwd: string): string => {
	const ladder = readModelLadder(cwd);
	return ladder.length ? `priority ladder: ${ladder.join(" > ")}` : "priority ladder: empty — sub-agents fall back to the main session model";
};

export const clearSlotLabel = (key: string): string => `🗑 clear ${key}`;

export const CONFIG_TYPE = "__type__";
export const CONFIG_RESET = "__reset__";

export const configResetLabel = (entry: ConfigEntry): string => `↺ use the default (${configDisplay(entry.key, entry.key.fallback)})`;

export const registerCommands = (ctx: HarnessContext) => {
	const pi = ctx.pi;
	const finisherPick = ctx.finisherPick;
	const openAgentsViewer = ctx.openAgentsViewer;

	const setSlot = async (ctx: ExtensionContext, key: string): Promise<void> => {
		const choices = availableModelChoices(ctx);
		const current = readLadderSlots(ctx.cwd).find((s) => s.key === key)?.pattern;
		const sel = await finisherPick(
			ctx,
			`▚ ${key} — which model does this priority run on?`,
			[
				...(current ? [{ value: "__clear__", label: clearSlotLabel(key), description: `currently ${current} — leave this rung empty` }] : []),
				{ value: "__custom__", label: "✏️ type a pattern yourself", description: "e.g. openai/gpt-4o-mini or sonnet:high" },
				...choices.map((c) => ({ value: c.pattern, label: c.label, description: c.description })),
			],
			choices.length ? `${choices.length} models from the catalogue · lower rungs only run when a higher one fails` : "catalogue empty — pick 'type a pattern yourself'",
		);
		if (!sel) return;
		if (sel === "__clear__") {
			writeLadderSlot(ctx.cwd, key, null);
			ctx.ui.notify(`✅ ${key} cleared — sub-agents keep this rung unused`, "info");
			return;
		}
		let pattern = sel;
		if (sel === "__custom__") {
			const typed = (await ctx.ui.input(`model pattern for ${key}:`, "provider/model-id"))?.trim();
			if (!typed) return ctx.ui.notify("cancelled — ladder unchanged", "info");
			pattern = typed;
		}
		writeLadderSlot(ctx.cwd, key, pattern);
		ctx.ui.notify(`✅ ${key}: ${pattern} — wrote ${stateLabel(ctx.cwd, "models.json")} (sub-agents pick it up on their next run)`, "info");
	};

	const askConfigValue = async (ctx: ExtensionContext, entry: ConfigEntry): Promise<string | undefined> => {
		const now = `${entry.key.id}: ${entry.display} now · ${configSourceLabel(entry.source)}`;
		const reset = { value: CONFIG_RESET, label: configResetLabel(entry), description: entry.source === "default" ? "already the default" : "delete the key from config.json" };
		if (entry.key.kind === "switch" || entry.key.kind === "mode") {
			const choices = entry.key.kind === "mode" ? (entry.key.choices ?? []) : ["on", "off"];
			const picked = await finisherPick(ctx, `▚ ${entry.key.id} — ${entry.key.hint}`, [...choices.map((c) => ({ value: c, label: c })), reset], now);
			if (!picked) return undefined;
			return picked === CONFIG_RESET ? "" : picked;
		}
		const picked = await finisherPick(
			ctx,
			`▚ ${entry.key.id} — what now?`,
			[
				{ value: CONFIG_TYPE, label: "✏️ type a value", description: now },
				reset,
			],
			entry.key.hint,
		);
		if (!picked) return undefined;
		if (picked === CONFIG_RESET) return "";
		const typed = (await ctx.ui.input(`▚ ${entry.key.id} — ${entry.key.hint}`, entry.display))?.trim();
		return typed ? typed : undefined;
	};

	const editConfigEntry = async (ctx: ExtensionContext, entry: ConfigEntry): Promise<string | undefined> => {
		const answer = await askConfigValue(ctx, entry);
		if (answer === undefined) return undefined;
		if (!answer) {
			if (!clearConfigEntry(ctx.cwd, entry.key.id)) return `⚠ could not write ${stateLabel(ctx.cwd, "config.json")}`;
			return `↺ ${entry.key.id}: back to the default (${configDisplay(entry.key, entry.key.fallback)})`;
		}
		const applied = setConfigEntry(ctx.cwd, entry.key.id, answer);
		if (!applied.ok) return `⚠ ${applied.error}`;
		return `✅ ${applied.entry.key.id}: ${applied.entry.display} — wrote ${stateLabel(ctx.cwd, "config.json")} (the next run reads it)`;
	};

	pi.registerCommand("finisher", {
		description: `finisher: ${SURFACE_COMMANDS.map((c) => `/finisher ${c}`).join(" | ")} — set the model priority ladder, the per-project settings (code-hygiene limits included) and read the extra-lap journal`,
		getArgumentCompletions: (prefix) =>
			[...SURFACE_COMMANDS]
				.filter((s) => s.startsWith(prefix))
				.map((value) => ({ value, label: value })),
		handler: async (args, ctx) => {
			const [sub] = args.trim().split(/\s+/);
			if (sub === "gaps") {
				const records = readJournal();
				const summary = summarizeGaps(records);
				const path = journalPath();
				ctx.ui.notify([`▚ extra-lap journal — ${path}`, ...summaryLines(summary), summary.lastAt ? `last recorded: ${new Date(summary.lastAt).toISOString()}` : "", "every replan is appended as one JSON line there: goal, round, lap n/n, the added fix laps, and each case result with its reason."].filter(Boolean).join("\n"), "info");
				return;
			}
			if (sub === "config") {
				if (ctx.mode !== "tui") {
					ctx.ui.notify(configSummaryLines(ctx.cwd).join("\n"), "info");
					return;
				}
				const entries = configEntries(ctx.cwd);
				const picked = await finisherPick(
					ctx,
					"▚ finisher config — which setting?",
					entries.map((entry) => ({ value: entry.key.id, label: `${entry.key.id} — ${entry.display}`, description: `${configSourceLabel(entry.source)} · ${entry.key.hint}` })),
					`hygiene default: ${HYGIENE_MAX_LINES} lines / ${HYGIENE_MAX_BYTES / 1024}KB · ${stateLabel(ctx.cwd, "config.json")}`,
				);
				if (!picked) return;
				const entry = entries.find((e) => e.key.id === picked);
				if (!entry) return;
				const result = await editConfigEntry(ctx, entry);
				if (result) ctx.ui.notify(result, result.startsWith("⚠") ? "warning" : "info");
				return;
			}
			if (sub !== "models") return ctx.ui.notify(`usage: ${SURFACE_COMMANDS.map((c) => `/finisher ${c}`).join(" | ")}`, "info");
			if (sub === "models") {
				const rows = ladderRows(ctx.cwd);
				const ladder = readModelLadder(ctx.cwd);
				const mainModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "(no active model)";
				const ignored = ignoredModelKeys(ctx.cwd);
				const cfgPath = modelsPath(ctx.cwd);
				if (ctx.mode !== "tui") {
					const lines = [
						`▚ priority ladder — config: ${existsSync(cfgPath) ? stateLabel(ctx.cwd, "models.json") : "(no models.json in the state dir — every sub-agent uses the main model)"}`,
						`main agent: ${mainModel}`,
						...rows.map((r, i) => `  ${r.key}: ${r.pattern ?? "— (unused)"}${i === 0 && r.pattern ? "  ← first pick" : ""}`),
						`effective order: ${ladder.length ? ladder.join(" > ") : "(none — main model)"}`,
						"a sub-agent runs the highest-priority rung that is set; the next rung runs only when that one fails.",
						`edit by creating ${stateLabel(ctx.cwd, "models.json")}, e.g. { \"priority1\": \"anthropic/claude-sonnet\", \"priority2\": \"openai/gpt-5\" } — or open the TUI and use /finisher models`,
						...(ignored.length ? [`⚠ keys with no meaning here (ignored, delete when you like): ${ignored.join(", ")}`] : []),
					];
					ctx.ui.notify(lines.join("\n"), "info");
					return;
				}
				const key = await finisherPick(
					ctx,
					"▚ pick the priority rung to set",
					rows.map((r, i) => ({
						value: r.key,
						label: `${i + 1}. ${r.key}`,
						description: r.pattern ?? "(unused)",
					})),
					`${ladderSummaryLine(ctx.cwd)} · main agent: ${mainModel} · sub-agents auto-pick from the ladder`,
				);
				if (!key) return;
				await setSlot(ctx, key);
				const after = readModelLadder(ctx.cwd);
				ctx.ui.notify(`▚ ${ladderLabel(after)}${ignored.length ? `\n⚠ ignored keys: ${ignored.join(", ")}` : ""}`, "info");
			}
		},
	});

	pi.registerShortcut(Key.ctrl("_"), {
		description: "finisher: open a sub-agent's live session — ←/→ switches between the running agents",
		handler: (ctx) => openAgentsViewer(ctx),
	});
};
