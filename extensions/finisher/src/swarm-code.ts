import { HYGIENE_MAX_BYTES, HYGIENE_MAX_LINES, isHygieneChecked, scanSource, type HygieneOptions, type HygieneViolation } from "./code-hygiene.ts";

export interface CodeSlice {
	id: string;
	instruction: string;
	scope?: string[];
	acceptance?: string[];
	dependsOn?: string[];
	sharedContract?: string;
}

export interface SlicePlan {
	id: string;
	worktreeDir: string;
	branch: string;
	scopes: string[];
}

export interface SliceOutcome {
	id: string;
	ok: boolean;
	paths: string[];
	diff?: string;
	output?: string;
	tests?: "PASS" | "FAIL" | "SKIP";
	dependsOn?: string[];
}

export interface OverlapPair {
	a: string;
	b: string;
	paths: string[];
}

const SAFE_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export const isSafeSliceId = (id: string): boolean => SAFE_ID.test(id) && !id.includes("..");

export const normalizeScope = (raw: string): string => raw.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");

export const scopesOverlap = (a: string, b: string): boolean => {
	const x = normalizeScope(a);
	const y = normalizeScope(b);
	if (!x || !y) return true;
	if (x === y) return true;
	return x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
};

export const planSlice = (slice: CodeSlice, runRoot: string, runId: string, branches: string[] = []): SlicePlan => {
	if (!isSafeSliceId(slice.id)) throw new Error(`unsafe slice id "${slice.id}" — use lowercase letters, digits, - or _ (max 32 chars, no path separators)`);
	const branchBase = `finisher/swarm/${runId}/${slice.id}`;
	let branch = branchBase;
	for (let n = 2; branches.includes(branch); n++) branch = `${branchBase}-${n}`;
	const worktreeDir = `${runRoot.replace(/\/+$/, "")}/${slice.id}`;
	if (!worktreeDir.startsWith(runRoot.replace(/\/+$/, ""))) throw new Error(`slice ${slice.id} would escape its run root`);
	return { id: slice.id, worktreeDir, branch, scopes: (slice.scope ?? []).map(normalizeScope).filter(Boolean) };
};

export const planSlices = (slices: CodeSlice[], runRoot: string, runId: string): SlicePlan[] => {
	const seen = new Set<string>();
	const branches: string[] = [];
	const out: SlicePlan[] = [];
	for (const s of slices) {
		if (seen.has(s.id)) throw new Error(`duplicate slice id "${s.id}" — every worker needs its own worktree`);
		seen.add(s.id);
		const plan = planSlice(s, runRoot, runId, branches);
		branches.push(plan.branch);
		out.push(plan);
	}
	return out;
};

export const touchedPaths = (outcomes: SliceOutcome[]): Map<string, string[]> => {
	const byPath = new Map<string, string[]>();
	for (const o of [...outcomes].sort((a, b) => a.id.localeCompare(b.id))) {
		for (const p of new Set(o.paths.map(normalizeScope))) {
			const owners = byPath.get(p) ?? [];
			owners.push(o.id);
			byPath.set(p, owners);
		}
	}
	return byPath;
};

export const findOverlaps = (outcomes: SliceOutcome[]): OverlapPair[] => {
	const pairs = new Map<string, OverlapPair>();
	for (const [path, owners] of touchedPaths(outcomes)) {
		const uniq = [...new Set(owners)].sort((a, b) => a.localeCompare(b));
		for (let i = 0; i < uniq.length; i++)
			for (let j = i + 1; j < uniq.length; j++) {
				const key = `${uniq[i]}\u0000${uniq[j]}`;
				const found = pairs.get(key) ?? { a: uniq[i], b: uniq[j], paths: [] };
				found.paths.push(path);
				pairs.set(key, found);
			}
	}
	return [...pairs.values()].map((p) => ({ ...p, paths: [...p.paths].sort((a, b) => a.localeCompare(b)) })).sort((x, y) => x.a.localeCompare(y.a) || x.b.localeCompare(y.b));
};

export const mergeDepths = (outcomes: SliceOutcome[]): Map<string, number> => {
	const byId = new Map(outcomes.map((o) => [o.id, o]));
	const depth = new Map<string, number>();
	const visiting = new Set<string>();
	const walk = (id: string): number => {
		const known = depth.get(id);
		if (known !== undefined) return known;
		if (visiting.has(id)) return 0;
		visiting.add(id);
		const deps = (byId.get(id)?.dependsOn ?? []).filter((d) => byId.has(d));
		const d = deps.length ? Math.max(...deps.map((x) => walk(x) + 1)) : 0;
		visiting.delete(id);
		depth.set(id, d);
		return d;
	};
	for (const id of [...byId.keys()].sort((a, b) => a.localeCompare(b))) walk(id);
	return depth;
};

export const mergeOrder = (outcomes: SliceOutcome[]): SliceOutcome[] => {
	const depth = mergeDepths(outcomes);
	return [...outcomes].filter((o) => o.ok).sort((a, b) => (depth.get(a.id) ?? 0) - (depth.get(b.id) ?? 0) || a.id.localeCompare(b.id));
};

export interface MergeStep {
	id: string;
	apply: boolean;
	reason?: string;
}

export interface MergePlan {
	order: string[];
	steps: MergeStep[];
	overlaps: OverlapPair[];
	blocked: string[];
}

export const planMerge = (outcomes: SliceOutcome[], opts: { allowOverlap?: boolean } = {}): MergePlan => {
	const overlaps = findOverlaps(outcomes);
	const contested = new Set<string>();
	for (const o of overlaps) {
		contested.add(o.a);
		contested.add(o.b);
	}
	const ordered = mergeOrder(outcomes);
	const steps: MergeStep[] = ordered.map((o) => {
		if (contested.has(o.id) && !opts.allowOverlap)
			return { id: o.id, apply: false, reason: `path overlap with ${overlaps.filter((p) => p.a === o.id || p.b === o.id).map((p) => (p.a === o.id ? p.b : p.a)).join(", ")} — resolve by hand, never merge silently` };
		return { id: o.id, apply: true };
	});
	return { order: ordered.map((o) => o.id), steps, overlaps, blocked: steps.filter((s) => !s.apply).map((s) => s.id) };
};

export const mergeSignature = (plan: MergePlan): string => plan.steps.map((s) => `${s.id}:${s.apply ? "apply" : "block"}`).join("|");

export const TEST_MARKER = "TESTS:";

export const detectTestCommand = (readFile: (p: string) => string | undefined): string | undefined => {
	try {
		const raw = readFile("package.json");
		if (!raw) return undefined;
		const parsed = JSON.parse(raw) as { scripts?: Record<string, unknown> };
		const test = parsed.scripts?.test;
		return typeof test === "string" && test.trim() ? "npm test" : undefined;
	} catch {
		return undefined;
	}
};

export const parseWorkerTests = (out: string): { result: "PASS" | "FAIL" | "SKIP"; detail: string } | undefined => {
	for (const line of out.split("\n")) {
		const t = line.trim();
		const i = t.indexOf(TEST_MARKER);
		if (i < 0) continue;
		const rest = t.slice(i + TEST_MARKER.length).trim();
		const result = rest.toUpperCase().startsWith("PASS") ? "PASS" : rest.toUpperCase().startsWith("FAIL") ? "FAIL" : rest.toUpperCase().startsWith("SKIP") ? "SKIP" : undefined;
		if (result) return { result, detail: rest.slice(result.length).replace(/^[\s—:-]+/, "").trim() };
	}
	return undefined;
};

export const CONTRACT_HEADER = "SHARED CONTRACT (decided before you started — follow it exactly, do not redesign it):";

export const ACCEPTANCE_HEADER = "Your slice is done when these hold:";

export const contractBlock = (sharedContract?: string): string[] => {
	const shared = (sharedContract ?? "").trim();
	return shared ? [CONTRACT_HEADER, shared] : [];
};

export const acceptanceBlock = (acceptance?: string[]): string[] => {
	const lines = (acceptance ?? []).map((a) => String(a ?? "").trim()).filter(Boolean);
	return lines.length ? [ACCEPTANCE_HEADER, ...lines.map((a) => `  - ${a}`)] : [];
};

export const deadlineSecondsOf = (ms: number | undefined): number | undefined =>
	typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? Math.max(1, Math.round(ms / 1000)) : undefined;

export const buildCodeWorkerPrompt = (slice: CodeSlice, opts: { goal?: string; worktreeDir: string; scopes: string[]; testCommand?: string; sharedContract?: string; acceptance?: string[]; deadlineMs?: number; hygiene?: HygieneOptions }): string =>
	[
		`You are CODER ${slice.id}. GOAL: ${opts.goal ?? "(goal supplied by the main agent)"}`,
		`The main agent is working on the same goal right now, in parallel with you and the other coders — stay inside your slice and do not wait for it.`,
		...contractBlock(opts.sharedContract),
		...acceptanceBlock(opts.acceptance),
		...([...contractBlock(opts.sharedContract), ...acceptanceBlock(opts.acceptance)].length ? [""] : []),
		`You work ALONE in your own checkout: ${opts.worktreeDir}. Other coders are editing other checkouts of the same repo at the same time.`,
		opts.scopes.length ? `Stay inside your slice's paths: ${opts.scopes.join(", ")}. Touching a file outside them is a conflict with another coder.` : "No explicit paths were given: keep the change as narrow as the instruction.",
		...(deadlineSecondsOf(opts.deadlineMs)
			? [`You are killed without warning ${deadlineSecondsOf(opts.deadlineMs)} seconds after you start — keep every command well inside that: split long builds and full test runs into smaller pieces instead of launching one command that can outlive the deadline.`]
			: []),
		"Write the code for YOUR slice only, then stop. Do not try to merge, commit, rebase or touch another slice's files.",
		`Code rules: no comments in code (line or block). Names and structure carry the intent. Every file your slice changes must stay at or under ${opts.hygiene?.maxLines ?? HYGIENE_MAX_LINES} lines and ${(opts.hygiene?.maxBytes ?? HYGIENE_MAX_BYTES) / 1024}KB — the harness checks each changed file — so one read of its path returns all of it. A test you add must assert a real law: the harness rejects a test with no assertion, a tautology, or only a shape check.`,
		"Dependencies are already available in your checkout (shared from the main repo) — never run an install, and never write inside node_modules.",
		opts.testCommand
			? `Before you finish, run \`${opts.testCommand}\` in your checkout and read the result.`
			: "Before you finish, run whatever build/test command this project uses and read the result.",
		"End with exactly two lines:",
		`${TEST_MARKER} PASS|FAIL|SKIP <one short reason — FAIL must name the first failing test>`,
		"FILES: <comma-separated repo-relative paths you changed>",
		"",
		`Your slice (${slice.id}): ${slice.instruction}`,
	].join("\n");

export const sliceViolations = (paths: string[], read: (repoRelativePath: string) => string | undefined, hygiene: HygieneOptions = {}): HygieneViolation[] => {
	const out: HygieneViolation[] = [];
	for (const rel of [...new Set(paths.map(normalizeScope))].sort((a, b) => a.localeCompare(b))) {
		if (!rel || !isHygieneChecked(rel)) continue;
		const text = read(rel);
		if (text === undefined) continue;
		out.push(...scanSource(text, rel, hygiene).violations);
	}
	return out;
};

const isRepoRelative = (path: string): boolean => !path.startsWith("/") && !/^[a-zA-Z]:/.test(path) && !path.split("/").includes("..");

export const parseWorkerFiles = (output: string): string[] => {
	const line = output
		.split("\n")
		.map((l) => l.trim())
		.reverse()
		.find((l) => /^FILES:/i.test(l));
	if (!line) return [];
	return line
		.replace(/^FILES:/i, "")
		.split(/[,\s]+/)
		.map(normalizeScope)
		.filter((p) => p && isRepoRelative(p));
};

export const mergeReport = (plan: MergePlan, outcomes: SliceOutcome[]): string => {
	const lines = [`merge plan (deterministic by slice id): ${plan.order.join(" → ") || "(nothing to merge)"}`];
	for (const step of plan.steps) {
		const o = outcomes.find((x) => x.id === step.id);
		lines.push(`  ${step.apply ? "✓ apply" : "⛔ block"} ${step.id}${o && o.paths.length ? ` — ${o.paths.length} file(s)` : ""}${step.reason ? ` (${step.reason})` : ""}`);
	}
	if (plan.overlaps.length) {
		lines.push("overlaps (never merged silently):");
		for (const o of plan.overlaps) lines.push(`  ${o.a} ↔ ${o.b}: ${o.paths.join(", ")}`);
	}
	return lines.join("\n");
};
