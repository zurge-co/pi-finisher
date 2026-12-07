import { readFileSync } from "node:fs";
import { join } from "node:path";
import { HYGIENE_MAX_BYTES, HYGIENE_MAX_LINES, type HygieneOptions } from "./code-hygiene.ts";
import { finisherDir } from "./project-dir.ts";

export type HygieneLimits = Required<Pick<HygieneOptions, "maxLines" | "maxBytes">>;

const positiveInteger = (value: unknown, fallback: number): number =>
	typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : fallback;

export const hygieneConfigPath = (cwd: string): string => join(finisherDir(cwd), "config.json");

export const readHygieneLimits = (cwd: string): HygieneLimits => {
	try {
		const parsed = JSON.parse(readFileSync(hygieneConfigPath(cwd), "utf8")) as { hygiene?: Record<string, unknown> };
		const hygiene = parsed.hygiene && typeof parsed.hygiene === "object" && !Array.isArray(parsed.hygiene) ? parsed.hygiene : {};
		return {
			maxLines: positiveInteger(hygiene.maxLines, HYGIENE_MAX_LINES),
			maxBytes: positiveInteger(hygiene.maxBytes, HYGIENE_MAX_BYTES),
		};
	} catch {
		return { maxLines: HYGIENE_MAX_LINES, maxBytes: HYGIENE_MAX_BYTES };
	}
};
