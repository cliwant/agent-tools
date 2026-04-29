/**
 * Priority computation — ported from the production approval queue used
 * inside practiq.dev. The blend is:
 *
 *   priority = clamp(0..100,
 *       deadline_proximity * 0.4
 *     + severity            * 0.35
 *     + caller_weight       * 0.25
 *   )
 *
 * Inputs:
 *
 *   - `deadline_proximity` — derived from `deadline` if present.
 *     Linear scale: same-day or past-due = 100, two weeks out = 0.
 *     Items with no deadline get 0 here so they fall under callers that
 *     do supply one.
 *
 *   - `severity` — from metadata. Accepts the string variants
 *     "high"/"medium"/"low" (mapped to 80/40/20) or a raw 0..100
 *     number. Default 20.
 *
 *   - `caller_weight` — from metadata. Raw 0..100. Default 50.
 *
 * The caller can short-circuit the whole computation by passing an
 * explicit `priority` to `queue`. When they do, the value is clamped
 * and used as-is; metadata-derived inputs are ignored.
 *
 * The function is pure and exported separately so hosts that embed
 * `ApprovalQueueServer` can reuse the scoring in their UI / dashboards
 * without duplicating the formula.
 */

const SEVERITY_MAP: Record<string, number> = {
  high: 80,
  medium: 40,
  low: 20,
};

const DEFAULT_SEVERITY = 20;
const DEFAULT_CALLER_WEIGHT = 50;

const DEADLINE_HORIZON_DAYS = 14;
const MS_PER_DAY = 1000 * 60 * 60 * 24;

export interface PriorityInputs {
  metadata?: Record<string, unknown>;
  deadline?: string | null;
  /** Optional override clock for deterministic tests. Defaults to
   *  `Date.now()` evaluated at call time. */
  now?: number;
}

export function computePriority(inputs: PriorityInputs): number {
  const deadlineProximity = scoreDeadline(inputs.deadline ?? null, inputs.now);
  const severity = scoreSeverity(inputs.metadata);
  const callerWeight = scoreCallerWeight(inputs.metadata);

  const blended =
    deadlineProximity * 0.4 + severity * 0.35 + callerWeight * 0.25;
  return clamp(Math.round(blended), 0, 100);
}

export function clampPriority(p: number): number {
  return clamp(Math.round(p), 0, 100);
}

function scoreDeadline(deadline: string | null, now?: number): number {
  if (!deadline) return 0;
  const ts = Date.parse(deadline);
  if (Number.isNaN(ts)) return 0;
  const reference = now ?? Date.now();
  const daysOut = (ts - reference) / MS_PER_DAY;
  if (daysOut <= 0) return 100;
  if (daysOut >= DEADLINE_HORIZON_DAYS) return 0;
  // Linear interpolation: 0 days = 100, 14 days = 0.
  return Math.round(100 - (daysOut / DEADLINE_HORIZON_DAYS) * 100);
}

function scoreSeverity(metadata: Record<string, unknown> | undefined): number {
  if (!metadata) return DEFAULT_SEVERITY;
  const raw = metadata.severity;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return clamp(raw, 0, 100);
  }
  if (typeof raw === "string") {
    const mapped = SEVERITY_MAP[raw.toLowerCase()];
    if (mapped !== undefined) return mapped;
  }
  return DEFAULT_SEVERITY;
}

function scoreCallerWeight(
  metadata: Record<string, unknown> | undefined,
): number {
  if (!metadata) return DEFAULT_CALLER_WEIGHT;
  const raw = metadata.caller_weight ?? metadata.callerWeight;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return clamp(raw, 0, 100);
  }
  return DEFAULT_CALLER_WEIGHT;
}

function clamp(n: number, min: number, max: number): number {
  if (n < min) return min;
  if (n > max) return max;
  return n;
}
