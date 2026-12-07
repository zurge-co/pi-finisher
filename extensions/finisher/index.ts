import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { buildReconcileBulletin, freshState, resetCycleState, takeContextBulletin } from "./src/cycle.ts";
import { goalOpenFor, modeSwitchNote, readConsultMode, turnIntent } from "./src/consult.ts";
import { consentLifts, humanResumes, sessionIdFrom } from "./src/goal-confirm.ts";
import { claimGoalStopAbort, clearGoalStop, goalStopGate, stopLanguage } from "./src/goal-stop.ts";
import { DEFAULT_GOAL_LANG, humanLanguage } from "./src/human-language.ts";
import { harnessSystemPrompt } from "./src/system-prompt.ts";
import { readHygieneLimits } from "./src/hygiene-config.ts";
import { intakeDirective, intakeOpen } from "./src/intake.ts";
import { legacyDirective, legacyToolHint } from "./src/legacy-names.ts";
import { writesFiles } from "./src/verify-checks.ts";
import { appendCommand } from "./src/command-record.ts";
import { gitOk } from "./src/worktree.ts";
import { createEscGuard } from "./src/esc-guard.ts";
import { createStateBox } from "./src/state-box.ts";
import { finisherDir, type State } from "./src/types.ts";
import { pruneProjectDirs, writeProjectMarker } from "./src/project-gc.ts";
import { type HarnessContext } from "./src/kit.ts";
import { OVERLAY_EXTRA_LARGE, OVERLAY_LARGE, OVERLAY_MEDIUM, REJECT_WITH_REASON_CODE, createGui } from "./src/gui.ts";
import { createPanelWidget } from "./src/panel-widget.ts";
import { applyFullscreenDefault } from "./src/fullscreen.ts";
import { createViewers } from "./src/viewers.ts";
import { createGoalPicker } from "./src/goal-dialog.ts";
import { createSubagentLaunch } from "./src/subagent-launch.ts";
import { createCodeSwarm } from "./src/code-swarm.ts";
import { createHygieneHook } from "./src/hygiene-hook.ts";
import { freshCompactionEntry, freshLapDecision, lapCompactionSummary, readFreshContextConfig, trackerEntryDraft } from "./src/fresh-context.ts";
import { buildLapTracker, clearLapTracker, renderLapTracker, trackerForSession, writeLapTracker } from "./src/lap-tracker.ts";
import { compactionHold, heldGoalFor, reportUnread } from "./src/compaction-guard.ts";
import { ladderFromConfig, registerLadderModel } from "./src/ladder-model.ts";
import { enforceDeadline, withTimeout, readToolTimeout, timeoutNote, TOOL_TIMEOUT_LABEL } from "./src/timeout.ts";
import { registerTools } from "./src/tools.ts";
import { registerCommands } from "./src/commands.ts";
export * from "./src/commands.ts";
export * from "./src/panel-widget.ts";
export * from "./src/state-box.ts";

export * from "./src/types.ts";
export * from "./src/project-dir.ts";
export * from "./src/project-gc.ts";
export * from "./src/worktree.ts";
export * from "./src/pending-apply.ts";
export * from "./src/cycle.ts";
export * from "./src/subagent-config.ts";
export * from "./src/esc-guard.ts";
export * from "./src/subagent-log.ts";
export * from "./src/models.ts";
export * from "./src/swarm.ts";
export * from "./src/code-hygiene.ts";
export * from "./src/hygiene-config.ts";
export * from "./src/config-file.ts";
export * from "./src/test-quality.ts";
export * from "./src/review-file.ts";
export * from "./src/goal-confirm.ts";
export * from "./src/intake.ts";
export * from "./src/consult.ts";
export * from "./src/legacy-names.ts";
export * from "./src/goal-clarify.ts";
export * from "./src/chrome-text.ts";
export * from "./src/clarify-dialog.ts";
export * from "./src/check-runner.ts";
export * from "./src/check-file.ts";
export * from "./src/suite-budget.ts";
export * from "./src/goal-stop.ts";
export * from "./src/human-language.ts";
export * from "./src/system-prompt.ts";
export * from "./src/goal-dialog.ts";
export * from "./src/agent-panel.ts";
export * from "./src/agent-session.ts";
export * from "./src/viewers.ts";
export * from "./src/hud.ts";
export * from "./src/goal-page.ts";
export * from "./src/scroll-page.ts";
export * from "./src/report-page.ts";
export * from "./src/report-file.ts";
export * from "./src/delivery.ts";
export * from "./src/swarm-code.ts";
export * from "./src/swarm-plan.ts";
export * from "./src/budget.ts";
export * from "./src/evidence.ts";
export * from "./src/verify-loop.ts";
export * from "./src/goal-driver.ts";
export * from "./src/goal-queue.ts";
export * from "./src/goal-phase.ts";
export * from "./src/phase-tool.ts";
export * from "./src/race-state.ts";
export * from "./src/evidence-record.ts";
export * from "./src/lap-journal.ts";
export * from "./src/goal-run.ts";
export * from "./src/handoff-stack.ts";
export * from "./src/handoff-classify.ts";
export * from "./src/fresh-context.ts";
export * from "./src/lap-tracker.ts";
export * from "./src/compaction-guard.ts";
export * from "./src/fullscreen.ts";
export * from "./src/handoff-model.ts";
export * from "./src/decisions.ts";
export * from "./src/subagent-rpc.ts";
export * from "./src/rpc-events.ts";
export * from "./src/command-record.ts";
export * from "./src/verify-tool.ts";
export * from "./src/verify-checks.ts";
export * from "./src/grounding.ts";
export * from "./src/peer-review.ts";
export * from "./src/tool-log.ts";
export * from "./src/handoff-gate.ts";
export * from "./src/ladder-model.ts";
export * from "./src/timeout.ts";

const registerToolTimeoutHook = (pi: ExtensionAPI): void => {
	pi.on("tool_call", async (ev, ctx) => {
		const r = enforceDeadline(ev.toolName, ev.input, ctx.cwd);
		if (!r.blocked) return undefined;
		return { block: true, reason: r.reason ?? "the harness could not bound this command's deadline" };
	});
};

export default function (pi: ExtensionAPI) {
	if (process.env.PI_FINISHER_SUBAGENT === "1") {
		registerToolTimeoutHook(pi);
		return;
	}

	registerToolTimeoutHook(pi);

	const box = createStateBox(freshState());

	const persist = () => pi.appendEntry("finisher-state", box.get());

	const flag = (msg: string, ctx: ExtensionContext): void => {
		box.get().trajectoryFlags.push(msg);
	};

	const escalate = (kind: string, detail: string, ctx: ExtensionContext): void => {
		box.get().escalations.push({ kind, detail, at: Date.now() });
		if (ctx.hasUI) ctx.ui.notify(`🚨 finisher escalation (${kind}): ${detail}`, "warning");
	};

	const kit = {
		pi,
		get state() {
			return box.get();
		},
		persist,
		flag,
		escalate,
	} as unknown as HarnessContext;

	kit.escGuard = createEscGuard();
	kit.OVERLAY_LG = OVERLAY_LARGE;
	kit.OVERLAY_MD = OVERLAY_MEDIUM;
	kit.OVERLAY_XL = OVERLAY_EXTRA_LARGE;
	kit.REJECT_WITH_REASON = REJECT_WITH_REASON_CODE;

	const gui = createGui(kit);
	Object.assign(kit, gui);
	const viewers = createViewers(kit);
	Object.assign(kit, viewers);
	const widget = createPanelWidget(kit);
	Object.assign(kit, widget);
	const subagents = createSubagentLaunch(kit);
	Object.assign(kit, subagents);
	const swarm = createCodeSwarm(kit);
	Object.assign(kit, swarm);
	const goalPicker = createGoalPicker(kit);
	Object.assign(kit, goalPicker);

	createHygieneHook(kit);
	registerTools(kit);
	registerCommands(kit);

	const ensureFullscreenDefault = (ctx: ExtensionContext): void => {
		if (ctx.mode !== "tui") return;
		try {
			const settingsPath = join(homedir(), ".pi", "agent", "settings.json");
			const raw = existsSync(settingsPath) ? readFileSync(settingsPath, "utf8") : undefined;
			const merged = applyFullscreenDefault(raw);
			if (!merged || !merged.changed) return;
			mkdirSync(dirname(settingsPath), { recursive: true });
			writeFileSync(settingsPath, merged.text);
			ctx.ui.notify(
				"🖥 finisher: fullscreen TUI mode is now the default in ~/.pi/agent/settings.json — takes effect on the next pi launch (this session: /settings → TUI mode; to opt out: change tuiMode in that file)",
				"info",
			);
		} catch {
		}
	};

	pi.on("session_start", async (_ev, ctx) => {
		ensureFullscreenDefault(ctx);
		try {
			const registered = registerLadderModel({ register: (m) => pi.registerVirtualModel(m as never), readLadder: () => ladderFromConfig(ctx.cwd) });
		} catch (err) {
		}
		kit.escGuard.reset();
		if (ctx.mode === "tui") {
			kit.escGuardUnsubscribe?.();
			kit.escGuardUnsubscribe = ctx.ui.onTerminalInput(kit.escGuard.handleInput);
		}
		for (const e of ctx.sessionManager.getEntries())
			if (e.type === "custom" && e.customType === "finisher-state")
				box.set({ ...freshState(), ...(e.data as State) });
		box.get().consultMode = readConsultMode(ctx.cwd);
		writeProjectMarker(ctx.cwd);
		pruneProjectDirs(undefined, ctx.cwd);
		consentLifts(box.get());
		box.get().goalStop = undefined;
		widget.resetWidget();
		kit.updateWidget(ctx);
	});

	pi.on("agent_settled", async () => {
		if (!consentLifts(box.get())) return;
		persist();
	});

	pi.on("tool_call", async (ev, ctx) => {
		const target = (ev.input as { path?: string })?.path;
		if (target && box.get().spec?.scope?.length && !box.get().goalDriver) {
			const rel = relative(ctx.cwd, resolve(ctx.cwd, target));
			const inScope = (box.get().spec?.scope ?? []).some((g) => rel.startsWith(g.replace(/\*\*?$/, "")));
			if (!inScope) {
				box.get().trajectoryFlags.push(`out-of-scope write: ${rel}`);
				ctx.ui.notify(`⚠ trajectory: ${rel} outside spec.scope`, "warning");
			}
		}
	});

	pi.on("tool_call", async () => goalStopGate(box.get(), stopLanguage(box.get())));

	pi.on("turn_end", async (_ev, ctx) => {
		if (!claimGoalStopAbort(box.get())) return;
		try {
			ctx.abort();
		} catch {
		}
	});

	pi.on("before_agent_start", async (event, ctx) => {
		if (event.messageType !== "user") return;
		const live = box.get();
		live.humanAt = Date.now();
		humanResumes(live, live.humanAt);
		if (clearGoalStop(live)) persist();
		const lang = humanLanguage(live.humanLang, event.prompt);
		if (lang !== live.humanLang) {
			live.humanLang = lang;
			persist();
		}
		const mode = readConsultMode(ctx?.cwd ?? process.cwd());
		const intent = turnIntent(mode);
		const switched = live.consultMode !== undefined && live.consultMode !== mode;
		if (live.consultMode !== mode || live.turnIntent !== intent) {
			live.consultMode = mode;
			live.turnIntent = intent;
			persist();
		}
		if (switched) ctx.ui?.notify?.(modeSwitchNote(mode, live.humanLang), "info");
	});

	pi.on("session_before_compact", async (event, ctx) => {
		const held = compactionHold({ reason: event.reason, goal: heldGoalFor(box.get()), humanAt: box.get().humanAt });
		if (!held.hold) return;
		if (ctx.hasUI && held.note) ctx.ui.notify(held.note, "info");
		return { cancel: true };
	});

	const liveTrackerText = (ctx: ExtensionContext): string => {
		const goal = box.get().goalDriver;
		if (!goal || goal.doneAt) return "";
		const tracked = trackerForSession(ctx.cwd, sessionIdFrom(ctx.sessionManager as never), goal, box.get().verifyCalls ?? [], Date.now());
		return tracked ? renderLapTracker(tracked) : "";
	};

	pi.on("before_agent_start", async (event, ctx) => {
		const bulletin = takeContextBulletin(box.get());
		if (bulletin) persist();
		const live = box.get();
		const prompt = event.messageType === "user" && typeof event.prompt === "string" ? event.prompt.trim() : "";
		const intake = !intakeOpen(live.goalDriver) && prompt ? intakeDirective(prompt, live.humanLang, live.turnIntent) : "";
		const legacy = prompt ? legacyDirective(prompt, live.humanLang) : "";
		const extra = [intake, legacy, bulletin, liveTrackerText(ctx)].filter(Boolean).join("\n\n");
		const sp = harnessSystemPrompt(event.systemPrompt, live.humanLang ?? DEFAULT_GOAL_LANG, extra, live.turnIntent, goalOpenFor(live.goalDriver), readHygieneLimits(ctx.cwd));
		if (sp === event.systemPrompt) return;
		return { systemPrompt: sp };
	});

	pi.on("tool_result", async (ev) => {
		const live = box.get();
		live.verifyCalls = appendCommand(live.verifyCalls ?? [], { toolName: ev.toolName, input: ev.input as { command?: unknown }, isError: ev.isError });
		if (ev.isError !== true && writesFiles(ev.toolName, ev.input as { command?: unknown; path?: unknown })) live.lastModifiedAt = Date.now();
	});

	pi.on("turn_end", async (ev, ctx) => {
		box.get().turnsUsed++;
		const m = ev.message as { role?: string; usage?: { totalTokens?: number } } | undefined;
		box.get().tokensUsed += m?.role === "assistant" ? (m.usage?.totalTokens ?? 0) : 0;
		kit.updateWidget(ctx);
		persist();
		const goal = box.get().goalDriver;
		const sessionId = sessionIdFrom(ctx.sessionManager as never);
		const tracker = buildLapTracker(goal, box.get().verifyCalls ?? [], Date.now(), sessionId);
		if (!goal || goal.doneAt || !tracker) {
			clearLapTracker(ctx.cwd, sessionId);
			return;
		}
		writeLapTracker(ctx.cwd, sessionId, goal, box.get().verifyCalls ?? [], Date.now());
		const decision = freshLapDecision({
			enabled: readFreshContextConfig(ctx.cwd).enabled,
			hasWork: ev.context.contextEntries.length > 0,
			aborted: ev.outcome !== "completed",
			lastResetAt: box.get().freshResetAt,
			goal,
			consumedLapAt: box.get().freshResetLapAt,
			reportUnread: reportUnread(heldGoalFor(box.get()), box.get().humanAt),
			contextPct: ctx.getContextUsage?.()?.percent ?? 0,
			now: Date.now(),
		});
		if (!decision.reset) return;
		const summary = lapCompactionSummary(tracker);
		box.get().freshResetAt = Date.now();
		box.get().freshResetLapAt = decision.lapAt;
		persist();
		return { entries: [freshCompactionEntry(summary), trackerEntryDraft(summary)] };
	});

	pi.on("agent_end", async (ev, ctx) => {
		const calls = ev.messages.flatMap((m: any) => m.toolCalls ?? []);
		const failed = ev.messages.flatMap((m: any) =>
			m.role === "toolResult" && m.details?.isError ? [m] : [],
		).length;

		for (const c of calls) {
			const p = c.arguments?.path ?? c.arguments?.command ?? "";
			if (/\.(test|spec)\.(ts|js|py)/.test(p) && (c.name === "edit" || c.name === "write"))
				flag("modified/deleted test file: " + p, ctx);
			if (c.name === "bash" && /rm\s+.*test|--delete|-u jest/.test(p))
				flag("suspicious test mutation: " + p, ctx);
		}
		if (calls.length >= 5 && failed / calls.length > 0.5)
			flag(`retry storm: ${failed}/${calls.length} tool calls failed`, ctx);

		persist();
	});
}
