import { type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { formatHygieneViolations } from "./code-hygiene.ts";
import { readHygieneLimits } from "./hygiene-config.ts";
import { createDelivery, deliverSlice, deliveryAdvice, mergeCommand, removeDelivery, writeDelivery, type DeliveryRun } from "./delivery.ts";
import { analyzeTestFile, formatTestFindings, isTestFile } from "./test-quality.ts";
import { costCeilingKeysPresent } from "./goal-run.ts";
import { type LaunchSubagent, type HarnessContext } from "./kit.ts";
import { buildCodeWorkerPrompt, detectTestCommand, mergeReport, parseWorkerFiles, parseWorkerTests, planMerge, planSlices, sliceViolations, type SliceOutcome, type SlicePlan } from "./swarm-code.ts";
import { attemptDeadlineMs, metricsLine, runSwarm, swarmMetrics, type SwarmSlot, type SwarmTask } from "./swarm.ts";
import { subagentTimeout } from "./subagent-config.ts";
import { type State } from "./types.ts";
import { excludeFromGitStatus, gitOk, linkDeps } from "./worktree.ts";
import { finisherDir } from "./types.ts";
import { stateLabel } from "./project-dir.ts";
import { mkdirSync } from "node:fs";

export const createCodeSwarm = (ctx: HarnessContext) => {
	const state = ctx.state;
	const pi = ctx.pi;
	const launchSubagent = ctx.launchSubagent;

	const gitIn = (repo: string, args: string[]): { ok: boolean; out: string } => {
		const r = gitOk(args, repo);
		return { ok: r.ok, out: r.out.trim() };
	};

	const workerWorktree = (repo: string, dir: string, branch: string): boolean => {
		mkdirSync(dirname(dir), { recursive: true });
		const have = gitIn(repo, ["rev-parse", "--verify", "-q", branch]).ok;
		const add = have ? gitIn(repo, ["worktree", "add", dir, branch]) : gitIn(repo, ["worktree", "add", dir, "-b", branch]);
		if (add.ok) excludeFromGitStatus(repo, join(finisherDir(repo), "worktree"));
		if (add.ok) linkDeps(repo, dir);
		return add.ok;
	};

	const dropWorkerWorktree = (repo: string, dir: string, branch: string): void => {
		gitIn(repo, ["worktree", "remove", "--force", dir]);
		gitIn(repo, ["branch", "-D", branch]);
	};

	const sliceDiff = (dir: string): { diff: string; paths: string[] } => {
		const added = gitIn(dir, ["add", "-A", "--", "."]);
		if (!added.ok) return { diff: "", paths: [] };
		const names = gitIn(dir, ["diff", "--cached", "--name-only", "HEAD"]);
		const tracked = gitIn(dir, ["diff", "--cached", "HEAD"]);
		return {
			diff: tracked.ok ? tracked.out : "",
			paths: names.ok ? names.out.split("\n").map((path) => path.trim()).filter(Boolean) : [],
		};
	};

	const armGoalRound = (text: string): void => {
		const kick = `GOAL-STILL-OPEN — the driver handed this round back to you (no human will approve anything):\n${text}`;
		try {
			pi.sendUserMessage(kick, { deliverAs: "followUp" });
		} catch {
		}
	};

	const runCodeSwarm = async (
		ctx: ExtensionContext,
		slices: { id: string; instruction: string; scope?: string[]; acceptance?: string[]; dependsOn?: string[]; sharedContract?: string }[],
		opts: { slots: SwarmSlot[]; concurrency: number; maxAttempts: number; goal?: string; sig?: AbortSignal; ladder: string[]; source: string; notes: string; budget?: string | null },
	): Promise<{ content: { type: "text"; text: string }[]; details: Record<string, unknown>; isError?: boolean }> => {
		const runId = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
		const hygiene = readHygieneLimits(ctx.cwd);
		let plans: SlicePlan[];
		try {
			plans = planSlices(slices, join(finisherDir(ctx.cwd), "worktree", "swarm"), runId);
		} catch (e) {
			return { content: [{ type: "text", text: `code refused: ${(e as Error).message}` }], details: { refused: true }, isError: true };
		}
		const built = createDelivery(ctx.cwd, runId);
		if (!built.ok)
			return {
				content: [{ type: "text", text: `code delivered nothing: ${built.msg} — no coder was spawned and ${ctx.cwd} was not touched` }],
				details: { deliveryFailed: true },
				isError: true,
			};
		const delivery = built.delivery;
		const outcomes: SliceOutcome[] = [];
		const byPlan = new Map(plans.map((pl) => [pl.id, pl]));
		const swarmStart = Date.now();
		const tasks = slices.map((sl) => ({ id: sl.id, payload: sl, ...(sl.dependsOn?.length ? { dependsOn: sl.dependsOn } : {}) }));
		const results = await runSwarm(tasks, {
			slots: opts.slots,
			concurrency: opts.concurrency,
			attemptMs: attemptDeadlineMs(subagentTimeout("coder", ctx.cwd)),
			maxAttempts: opts.maxAttempts,
			run: async (task, slot, attempt) => {
				const plan = byPlan.get(task.id)!;
				if (opts.sig?.aborted) return { ok: false, output: "cancelled by user (Esc)" };
				if (!workerWorktree(ctx.cwd, plan.worktreeDir, plan.branch)) return { ok: false, output: `could not create the worker worktree ${plan.worktreeDir} (branch ${plan.branch})` };
				const testCommand = detectTestCommand((p) => {
					try {
						return existsSync(join(ctx.cwd, p)) ? readFileSync(join(ctx.cwd, p), "utf8") : undefined;
					} catch {
						return undefined;
					}
				});
				const slice = task.payload!;
				const prompt = buildCodeWorkerPrompt(slice, {
					hygiene,
					worktreeDir: plan.worktreeDir,
					scopes: plan.scopes,
					deadlineMs: subagentTimeout("coder", ctx.cwd),
					...(opts.goal ? { goal: opts.goal } : {}),
					...(testCommand ? { testCommand } : {}),
					...(slice.sharedContract ? { sharedContract: slice.sharedContract } : {}),
					...(slice.acceptance?.length ? { acceptance: slice.acceptance } : {}),
				});
				const before = state.subagentRuns.length;
				const pending = launchSubagent(ctx, "coder", prompt, undefined, opts.sig, slot.model);
				const started = state.subagentRuns[before];
				if (started) started.slotId = `${slot.id}·${plan.id}`;
				const r = await pending;
				try {
					if (!r.ok) return { ok: false, output: `${r.output}\n(log: ${r.logPath})` };
					const reported = parseWorkerFiles(r.output);
					const sliced = sliceDiff(plan.worktreeDir);
					const changed = sliced.paths;
					if (!changed.length)
						return { ok: false, output: `your slice changed no files — make the change in your worktree, run it, then report FILES: and TESTS: again${reported.length ? ` (you reported ${reported.join(", ")}, but the worktree has no change)` : ""}` };
					const outside = changed.filter((rel) => plan.scopes.length > 0 && !plan.scopes.some((scope) => rel === scope || rel.startsWith(`${scope}/`)));
					if (outside.length)
						return { ok: false, output: `your slice wrote outside the files it owns: ${outside.join(", ")} — only ${plan.scopes.join(", ")} belong to slice ${plan.id}. Move the change, or ask the main agent for a wider slice.` };
					const violations = sliceViolations(changed, (rel) => {
						const abs = join(plan.worktreeDir, rel);
						try {
							return existsSync(abs) ? readFileSync(abs, "utf8") : undefined;
						} catch {
							return undefined;
						}
					}, hygiene);
					if (violations.length) {
						return { ok: false, output: `your slice broke the code rules — fix these in your checkout, then report FILES: again\n${formatHygieneViolations(violations, 20, 12, hygiene)}` };
					}
					const weakTests = changed.filter(isTestFile).flatMap((rel) => {
						const abs = join(plan.worktreeDir, rel);
						try {
							return existsSync(abs) ? analyzeTestFile(readFileSync(abs, "utf8"), rel) : [];
						} catch {
							return [];
						}
					});
					if (weakTests.length) {
						return { ok: false, output: `your slice added tests that can never fail — delete them or assert a real law, then report FILES: again\n${formatTestFindings(weakTests)}` };
					}
					const tests = parseWorkerTests(r.output);
					if (tests?.result === "FAIL")
						return { ok: false, output: `your slice reports ${tests.result}: ${tests.detail || "(no reason given)"} — fix the failure in your checkout, re-run the tests, then report TESTS: and FILES: again` };
					outcomes.push({ id: plan.id, ok: true, paths: changed, diff: sliced.diff, output: r.output, ...(tests ? { tests: tests.result } : {}), ...(task.payload?.dependsOn?.length ? { dependsOn: task.payload.dependsOn } : {}) });
					return { ok: true, output: r.output };
				} finally {
					dropWorkerWorktree(ctx.cwd, plan.worktreeDir, plan.branch);
				}
			},
		});
		const mergePlan = planMerge(outcomes);
		const applied: string[] = [];
		const failedApplies: string[] = [];
		for (const step of mergePlan.steps) {
			if (!step.apply) continue;
			const o = outcomes.find((x) => x.id === step.id)!;
			const res = deliverSlice(delivery, o.id, o.diff ?? "");
			if (res.ok) {
				applied.push(o.id);
				state.lastModifiedAt = Date.now();
			} else failedApplies.push(`${o.id}: ${res.msg}`);
		}
		const delivered: DeliveryRun = { ...delivery, applied, at: Date.now() };
		if (applied.length) writeDelivery(ctx.cwd, delivered);
		else removeDelivery(ctx.cwd, delivery);
		const failed = results.filter((r) => !r.ok);
		const metrics = swarmMetrics(results, Date.now() - swarmStart);
		const lines = [
			`${failed.length || mergePlan.blocked.length || failedApplies.length ? "⚠ CODERS finished with issues" : "✅ CODERS delivered"}: ${applied.length}/${results.length} slice(s) committed to ${delivery.branch}`,
			mergeReport(mergePlan, outcomes),
		];
		if (failed.length) lines.push(`failed coder(s): ${failed.map((f) => f.id).join(", ")}`);
		if (failedApplies.length) lines.push(`commit into the delivery worktree failed (resolve by hand): ${failedApplies.join(" · ")}`);
		if (mergePlan.overlaps.length) lines.push("overlapping slices were NOT merged — split the work so each file has one owner, or merge those by hand");
		lines.push(metricsLine(metrics));
		lines.push(...(applied.length ? deliveryAdvice(ctx.cwd, delivered) : [`nothing was delivered, so the workspace ${ctx.cwd} and its branch are exactly as they were`]));
		lines.push(`leftovers: the slice checkouts were removed; the delivery checkout lives under ${stateLabel(ctx.cwd, "worktree", "delivery")}/ until it is merged`);
		lines.push("keep working: the coders are done, so the next lap is yours — do not sit idle waiting for them");
		return {
			content: [{ type: "text", text: lines.join("\n") }],
			details: { mode: "code", applied, blocked: mergePlan.blocked, overlaps: mergePlan.overlaps, failedApplies, metrics, results, delivery: applied.length ? delivered : undefined, mergeCommand: applied.length ? mergeCommand(delivered) : undefined },
			...(failed.length || mergePlan.blocked.length || failedApplies.length ? { isError: true } : {}),
		};
	};

	return { runCodeSwarm, armGoalRound };
};
