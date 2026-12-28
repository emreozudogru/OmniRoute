import assert from "node:assert/strict";
import test from "node:test";

import { getUsageForProvider } from "../../open-sse/services/usage.ts";
import {
  formatTokenHarborAllowance,
  getTokenHarborUsage,
} from "../../open-sse/services/usage/tokenharbor.ts";
import { omitDisplayOnlyQuotas } from "../../open-sse/services/usage/quota.ts";
import { USAGE_FETCHER_PROVIDERS } from "../../open-sse/services/usage/fetcherProviders.ts";
import { USAGE_SUPPORTED_PROVIDERS } from "../../open-sse/services/usage/supportedProviders.ts";
import {
  convertUsageToQuotaInfo,
  registerGenericQuotaFetchers,
} from "../../open-sse/services/genericQuotaFetcher.ts";
import { getQuotaFetcher } from "../../open-sse/services/quotaPreflight.ts";
import {
  isSupportedUsageConnection,
  maybeClearRecoveredQuotaState,
  quotaPathShouldMarkExpired,
} from "../../src/lib/usage/providerLimits.ts";
import { parseQuotaData } from "../../src/app/(dashboard)/dashboard/usage/components/ProviderLimits/quotaParsing.ts";

const provider = "tokenharbor";
const reset = "2099-11-12T09:12:44.512Z";
const active = {
  on_plan: true,
  plan_name: "Agent Pass",
  plan_used_pct: 37,
  plan_exhausted: false,
  used_pct: 12,
  exhausted: false,
  activated: true,
  reset_at: reset,
  models: ["model-a:free"],
  models_enabled: true,
};
const fixtureKey = "test-only-not-a-real-key";
const defaultFetch = globalThis.fetch;
test.afterEach(() => {
  globalThis.fetch = defaultFetch;
});

test("native Token Harbor accepts current and legacy key connections for Provider Limits", () => {
  assert.ok(USAGE_FETCHER_PROVIDERS.includes(provider));
  assert.ok(USAGE_SUPPORTED_PROVIDERS.includes(provider));
  for (const authType of ["apikey", "api_key"]) {
    assert.ok(isSupportedUsageConnection({ id: "c1", provider, authType }));
  }
});

test("dashboard dispatcher uses one non-inference read at the documented origin", async () => {
  const requests: Request[] = [];
  globalThis.fetch = async (input, init) => {
    requests.push(new Request(input, init));
    return Response.json(active);
  };
  const result = await getUsageForProvider({
    id: "c1",
    provider,
    apiKey: fixtureKey,
    providerSpecificData: { baseUrl: "https://example.invalid" },
  });
  const [req] = requests;
  assert.equal(requests.length, 1);
  assert.equal(req.url, "https://tokenharbor.ai/api/cli/free-tier");
  assert.equal(req.method, "GET");
  assert.equal(req.headers.get("authorization"), "Bearer " + fixtureKey);
  assert.equal(req.redirect, "error");
  const rows = parseQuotaData(provider, result);
  assert.deepEqual(
    rows.map((q) => [q.name, q.used, q.remainingPercentage, q.resetAt, q.isPercentageOnly]),
    [
      ["free_weekly", 12, 88, reset, true],
      ["pass_weekly", 37, 63, reset, true],
    ]
  );
  assert.ok(rows.every((q) => q.currency === undefined));
});

test("weekly percentages are independently spent, never a combined wallet", () => {
  const free = formatTokenHarborAllowance({ ...active, used_pct: 100, exhausted: true });
  assert.match(free.quotas!.free_weekly.displayName!, /exhausted/);
  assert.doesNotMatch(free.quotas!.pass_weekly.displayName!, /exhausted/);
  const pass = formatTokenHarborAllowance({ ...active, plan_used_pct: 100, plan_exhausted: true });
  assert.match(pass.quotas!.pass_weekly.displayName!, /exhausted/);
  assert.equal(pass.quotas!.free_weekly.remainingPercentage, 88);
  assert.equal(pass.quotas!.pass_weekly.currency, undefined);
});

test("a rounded 100 is not a confirmed exhaustion for either meter", () => {
  const result = formatTokenHarborAllowance({ ...active, plan_used_pct: 100, used_pct: 100 });
  for (const row of Object.values(result.quotas!))
    assert.match(row.displayName!, /rounded, not exhausted/);
});

test("no Pass account has no Pass row; a never-used window has no promised reset", () => {
  const res = formatTokenHarborAllowance({
    ...active,
    on_plan: false,
    plan_name: null,
    activated: false,
    used_pct: 0,
  });
  assert.equal(res.plan, "Token Harbor (no active Pass)");
  assert.deepEqual(Object.keys(res.quotas!), ["free_weekly"]);
  assert.equal(res.quotas!.free_weekly.used, 0);
  assert.equal(res.quotas!.free_weekly.resetAt, null);
});

test("unavailable or disabled free routes do not affect Pass or promise a free reset", () => {
  for (const input of [
    { free_unavailable: true, used_pct: 100, exhausted: true },
    { models_enabled: false },
  ]) {
    const result = formatTokenHarborAllowance({ ...active, ...input });
    assert.match(result.quotas!.free_weekly.displayName!, /unavailable|disabled/);
    assert.equal(result.quotas!.free_weekly.resetAt, null);
    assert.equal(result.quotas!.pass_weekly.resetAt, reset);
  }
});

test("reset fallback, unknown display name and extras do not invent new allowances", () => {
  const res = formatTokenHarborAllowance({
    ...active,
    plan_name: "UNTRUSTED",
    reset_at: null,
    period_ends_at: reset,
    wallet: 1000,
  });
  assert.equal(res.plan, "Token Harbor Pass");
  assert.equal(res.quotas!.pass_weekly.resetAt, reset);
  assert.equal(
    formatTokenHarborAllowance({ ...active, reset_at: "garbage" }).quotas!.free_weekly.resetAt,
    null
  );
  assert.equal(Object.keys(res.quotas!).length, 2);
});

test("bad or missing signals are unknown, not zero or unlimited", () => {
  for (const body of [
    null,
    [],
    {},
    { ...active, used_pct: null },
    { ...active, plan_used_pct: "0" },
    { ...active, plan_used_pct: 99.4 },
    { ...active, used_pct: 101 },
    { ...active, used_pct: -1 },
    { ...active, plan_exhausted: undefined },
    { ...active, activated: "no" },
    { ...active, free_unavailable: "false" },
  ]) {
    const result = formatTokenHarborAllowance(body);
    assert.ok(result.message);
    assert.equal(result.quotas, undefined);
  }
});

test("dashboard retains last confirmed reading after reset until next successful refresh", () => {
  const result = formatTokenHarborAllowance({ ...active, reset_at: "2001-01-01T00:00:00Z" });
  const [free, pass] = parseQuotaData(provider, result);
  assert.deepEqual([free.used, pass.remainingPercentage, free.staleAfterReset], [12, 63, true]);
});

test("both dashboard meters are excluded from preflight, snapshots and cooldown recovery", async () => {
  registerGenericQuotaFetchers();
  assert.ok(!getQuotaFetcher(provider));
  const usage = formatTokenHarborAllowance({ ...active, used_pct: 100, exhausted: true });
  assert.deepEqual(omitDisplayOnlyQuotas(usage.quotas!), {});
  for (const requestedModel of ["model-a:free", "model-b", null]) {
    assert.equal(convertUsageToQuotaInfo(usage, { provider, requestedModel }), null);
  }
  const conn = { id: "c1", provider, testStatus: "unavailable", lastError: "previous 429" };
  assert.strictEqual(await maybeClearRecoveredQuotaState(conn, usage), conn);
});

test("no key makes no HTTP request", async () => {
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    throw Error("unexpected");
  };
  const result = await getTokenHarborUsage(" ");
  assert.equal(calls, 0);
  assert.equal(result.quotas, undefined);
});

test("HTTP errors, malformed JSON and network failures expose no key or response body", async () => {
  for (const status of [401, 403, 429, 500, 200, 0]) {
    globalThis.fetch = async () => {
      if (!status) throw Error("secret " + fixtureKey);
      return new Response("secret " + fixtureKey, { status });
    };
    const result = await getTokenHarborUsage(fixtureKey);
    assert.ok(result.message);
    assert.equal(result.quotas, undefined);
    assert.doesNotMatch(JSON.stringify(result), /secret|test-only/);
    if (status && status !== 200) assert.match(result.message!, new RegExp(String(status)));
    if (status === 403)
      assert.equal(quotaPathShouldMarkExpired(provider, result.message, null), false);
  }
});
