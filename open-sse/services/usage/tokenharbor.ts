// Public contract: https://tokenharbor.ai/docs/api/allowance
import { parseResetTime, type UsageQuota } from "./quota.ts";
import { toRecord } from "./scalars.ts";

const PLAN = "Token Harbor";
const ALLOWANCE_URL = "https://tokenharbor.ai/api/cli/free-tier";
const UNKNOWN = "Token Harbor did not report a valid allowance.";
const PASS_NAMES = new Set(["Agent Pass", "Office Pass", "Frontier Pass"]);

type Report = { plan: string; quotas?: Record<string, UsageQuota>; message?: string };

function validPercent(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 100;
}

function meter(percent: number, resetAt: string | null, displayName: string): UsageQuota {
  // The two account-wide allowances apply to different routes. Neither is a
  // wallet balance or a connection-wide cutoff. Percentages are rounded.
  return {
    used: percent,
    total: 100,
    remainingPercentage: 100 - percent,
    resetAt,
    displayName,
    unlimited: false,
    isPercentageOnly: true,
    displayOnly: true,
  };
}

function allowanceLabel(label: string, percent: number, exhausted: boolean): string {
  if (exhausted) return label + " (exhausted)";
  // The upstream flag, not a percentage rounded up to 100, signals exhaustion.
  return percent === 100 ? label + " (rounded, not exhausted)" : label;
}

export function formatTokenHarborAllowance(body: unknown): Report {
  const a = toRecord(body);
  if (
    typeof a.on_plan !== "boolean" ||
    (a.models_enabled !== undefined && typeof a.models_enabled !== "boolean") ||
    typeof a.activated !== "boolean" ||
    typeof a.exhausted !== "boolean" ||
    (a.free_unavailable !== undefined && typeof a.free_unavailable !== "boolean") ||
    !validPercent(a.used_pct)
  ) {
    return { plan: PLAN, message: UNKNOWN };
  }
  const resetValue = a.reset_at ?? a.period_ends_at;
  const resetAt =
    a.activated === false || typeof resetValue !== "string" ? null : parseResetTime(resetValue);
  const unavailable = a.free_unavailable === true;
  const disabled = a.models_enabled === false;
  const freeLabel = unavailable
    ? "Weekly free allowance (unavailable)"
    : disabled
      ? "Weekly free allowance (models disabled)"
      : allowanceLabel("Weekly free allowance", a.used_pct, a.exhausted);
  const quotas: Record<string, UsageQuota> = {
    free_weekly: meter(a.used_pct, unavailable || disabled ? null : resetAt, freeLabel),
  };
  if (!a.on_plan) return { plan: PLAN + " (no active Pass)", quotas };
  if (!validPercent(a.plan_used_pct) || typeof a.plan_exhausted !== "boolean") {
    return { plan: PLAN, message: UNKNOWN };
  }
  const pass =
    typeof a.plan_name === "string" && PASS_NAMES.has(a.plan_name) ? a.plan_name : "Pass";
  quotas.pass_weekly = meter(
    a.plan_used_pct,
    resetAt,
    allowanceLabel("Weekly " + pass + " allowance", a.plan_used_pct, a.plan_exhausted)
  );
  return { plan: PLAN + " " + pass, quotas };
}

/** Read-only account meter. Never run inference, follow redirects, or echo provider bodies. */
export async function getTokenHarborUsage(apiKey: string): Promise<Report> {
  const key = apiKey.trim();
  if (!key) return { plan: PLAN, message: "Token Harbor API key not available." };
  try {
    const response = await fetch(ALLOWANCE_URL, {
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      const message =
        response.status === 403
          ? "Token Harbor requires account email verification for quota access (403)."
          : `Token Harbor allowance lookup failed (HTTP ${response.status}).`;
      return { plan: PLAN, message };
    }
    return formatTokenHarborAllowance(await response.json());
  } catch {
    return { plan: PLAN, message: "Token Harbor allowance is unavailable." };
  }
}
