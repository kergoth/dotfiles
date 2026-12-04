import assert from "node:assert/strict";
import test from "node:test";

import {
  classifyFailure,
  parseClaudeRateLimit,
  parseCodexRateLimits,
  parseConfig,
  parseModelRef,
  parseOpenCodeUsage,
  recordFailure,
  recordSuccess,
  mergeUsage,
  selectTarget,
  availableTargets,
  providerHardLimited,
  paceWarning,
  clockTime,
  forfeitBeforeReset,
  windowForfeitAfterMs,
  localDate,
  recordDayStart,
  dayBurn,
  dailyAllowance,
  recoveryAction,
  advanceResume,
  filterResolvedTargets,
  ownsSessionState,
  pendingRecoveryTarget,
  watchdogStillCurrent,
  clearCooldowns,
  configuredTargets,
  formatStatus,
  formatUsage,
  parseClaudeUsage,
  parseCodexUsage,
} from "../../home/dot_pi/private_agent/extensions/model-alias/model-alias-core.js";

const base = { coding: ["claude-bridge/sonnet", "openai-codex/terra"], light: ["opencode-go/mimo"] };

test("parseConfig preserves role and target order", () => {
  const parsed = parseConfig(base);
  assert.deepEqual([...parsed.roles], [["coding", ["claude-bridge/sonnet", "openai-codex/terra"]], ["light", ["opencode-go/mimo"]]]);
  assert.deepEqual(parseModelRef("huggingface/org/model"), { provider: "huggingface", modelId: "org/model" });
});

test("parseConfig applies defaults and compatibility warnings", () => {
  const parsed = parseConfig({ ...base, $settings: { statusRefreshMs: 3 }, $defaults: { timeouts: { commitMs: 9 } } });
  assert.deepEqual(parsed.settings, { confirmSwitchAboveTokens: 131072, confirmTimeoutMs: 60000, unattendedSwitch: "compact", compactionAlias: "light", switchAboveUsedPercent: 95, warnAfterForfeitMs: 86400000, opencodeUsagePollMs: 300000, claudeUsagePollMs: 900000,
    usagePacing: { monthlyTimeZones: {}, warningMinPercent: { fiveHour: 30, sevenDay: 20, monthly: 20 }, staleAfterMs: 1800000 },
  });
  assert.deepEqual(parsed.defaults, { timeouts: { firstEventMs: 60000, stallMs: 90000 }, cooldown: { baseMs: 300000, capMs: 3600000, resetSuccesses: 3 } });
  assert.equal(parsed.warnings.length, 2);
});

test("parseConfig rejects malformed configuration", () => {
  assert.throws(() => parseConfig({ coding: [] }), /usable target/);
  assert.throws(() => parseConfig({ coding: ["broken"], light: ["x/y"] }), /provider\/model/);
  assert.throws(() => parseConfig({ coding: ["x/y"], $settings: { compactionAlias: "missing" } }), /compactionAlias/);
  assert.throws(() => parseConfig({ ...base, $settings: { unattendedSwitch: "explode" } }), /unattendedSwitch/);
});

const failures = [
  ["Claude rate limit (five_hour) — resets 8:00:00 PM", "claude-bridge", "quota"],
  ["Claude rate limit (overage) — resets 5:00:00 PM: You've hit your individual spend limit · ask your admin to raise it at claude.ai/settings/usage?from=cc_cli_limit_message", "claude-bridge", "quota"],
  ["You've hit your individual spend limit · run /usage-credits to ask your admin for a higher limit", "claude-bridge", "quota"],
  ["You've hit your org's monthly spend limit · run /usage-credits to ask your admin for a higher limit", "claude-bridge", "quota"],
  ["You've hit your limit · resets Sep 30 at 5pm (America/Phoenix)", "claude-bridge", "quota"],
  ["Codex error: The usage limit has been reached", "openai-codex", "quota"],
  ['402: {"type":"server_error","message":"Upstream request failed: Insufficient account funds"}', "opencode-go", "quota"],
  ["HTTP 503 server error", "x", "transient"],
  ["bad syntax", "x", "other"],
  ["This operation was aborted", "claude-bridge", "aborted"],
  ["Operation aborted", "claude-bridge", "aborted"],
  ["Request was aborted", "openai-codex", "aborted"],
  ["Connection aborted by peer", "x", "transient"],
];
test("classifyFailure reads the reset time in the zone the message names", () => {
  const nowMs = Date.UTC(2026, 8, 30, 12, 0);
  const resets = (message) => classifyFailure(message, "claude-bridge", nowMs).resetsAt;
  assert.equal(resets("You've hit your limit · resets 5pm (America/Phoenix)"), Date.UTC(2026, 9, 1, 0, 0));
  assert.equal(resets("You've hit your limit · resets Sep 30 at 5pm (America/Phoenix)"), Date.UTC(2026, 9, 1, 0, 0));
  assert.equal(resets("You've hit your limit · resets May 31 at 5pm (America/Phoenix)"), Date.UTC(2027, 5, 1, 0, 0));
  assert.equal(resets("You've hit your limit · resets 5:30pm (Asia/Tokyo)"), Date.UTC(2026, 9, 1, 8, 30));
  assert.equal(resets("You've hit your limit · resets 5pm (Not/AZone)"), undefined);
  assert.equal(resets("rate limit (five_hour): resets in 3 days"), undefined);
});

test("all supported Claude limit types preserve quota resets", () => {
  const nowMs = Date.UTC(2026, 8, 20, 12);
  for (const type of ["five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet", "seven_day_overage_included", "overage"]) {
    assert.deepEqual(classifyFailure(`Claude rate limit (${type}) — resets 5pm (America/Phoenix)`, "claude-bridge", nowMs), {
      kind: "quota", resetsAt: Date.UTC(2026, 8, 21, 0),
    });
  }
});

test("detailed reset phrases outrank the bridge clock-only prefix", () => {
  const nowMs = Date.UTC(2026, 8, 20, 12);
  const prefix = "Claude rate limit (overage) — resets 5:00:00 PM: ";
  const failure = classifyFailure(prefix + "You've hit your limit · resets Sep 30 at 5pm (America/Phoenix)", "claude-bridge", nowMs);
  assert.equal(failure.resetsAt, Date.UTC(2026, 9, 1, 0));
  assert.equal(classifyFailure(prefix + "You've hit your limit · resets 5pm (Asia/Tokyo)", "claude-bridge", nowMs).resetsAt, Date.UTC(2026, 8, 21, 8));
  assert.equal(classifyFailure(prefix + "You've hit your limit · resets Sep 30 at 5pm (Not/AZone)", "claude-bridge", nowMs).resetsAt, classifyFailure(prefix, "claude-bridge", nowMs).resetsAt);
  const structuredReset = Date.UTC(2026, 9, 2, 0);
  assert.equal(recordFailure({ nextRetryAt: structuredReset }, failure, { baseMs: 300000, capMs: 3600000 }, nowMs).nextRetryAt, structuredReset);
});

for (const [message, provider, kind] of failures) test(`classifyFailure ${kind}: ${message.slice(0, 20)}`, () => assert.equal(classifyFailure(message, provider, Date.UTC(2026, 0, 1)).kind, kind));

test("usage parsers normalize provider windows", () => {
  assert.equal(parseCodexRateLimits({ type: "codex.rate_limits", rate_limits: { primary: { used_percent: 95, reset_at: 2000 }, limit_reached: false } }, 1).windows[0].usedPercent, 95);
  assert.equal(parseClaudeRateLimit({ status: "allowed_warning", utilization: .96, rateLimitType: "five_hour", resetsAt: 3 }, 1).windows[0].usedPercent, 96);
  const oc = parseOpenCodeUsage({ usage: { monthly: { status: "rate-limited", percent: 100, resetsAt: "2026-10-18T17:23:10.000Z" } } }, 1);
  assert.equal(oc.windows[0].limited, true);
  assert.equal(oc.windows[0].resetsAt, Date.parse("2026-10-18T17:23:10.000Z"));
});

const selectBase = {
  chain: ["claude/a", "openai/b", "openai/c"], current: "claude/a", previous: "claude/a", failed: null,
  contextTokens: 1000, cooldowns: {}, usage: {}, settings: { confirmSwitchAboveTokens: 131072, switchAboveUsedPercent: 95 }, nowMs: 1000,
};

test("continuation keeps available previous and leaves unavailable previous", () => {
  assert.equal(selectTarget({ ...selectBase, routeReason: "continuation" }).target, "claude/a");
  const selected = selectTarget({ ...selectBase, routeReason: "continuation", cooldowns: { "claude/a": { nextRetryAt: 2000 } } });
  assert.equal(selected.target, "openai/b");
  assert.equal(selected.crossesProvider, true);
});

test("large and direct routes advance from unavailable current without bouncing backward", () => {
  const input = { ...selectBase, chain: ["a/1", "b/2", "c/3"], current: "b/2", previous: "b/2", contextTokens: 200000, cooldowns: { "b/2": { nextRetryAt: 2000 } } };
  assert.equal(selectTarget({ ...input, routeReason: "user" }).target, "c/3");
  assert.equal(selectTarget({ ...input, routeReason: "direct", cooldowns: {} }).target, "b/2");
});

test("user selection is preferred when small and sticky when large", () => {
  assert.equal(selectTarget({ ...selectBase, routeReason: "user", current: "openai/b" }).target, "claude/a");
  assert.equal(selectTarget({ ...selectBase, routeReason: "user", current: "openai/b", contextTokens: 200000 }).target, "openai/b");
  const selected = selectTarget({ ...selectBase, routeReason: "user", contextTokens: 200000, cooldowns: { "claude/a": { nextRetryAt: 2000 } } });
  assert.equal(selected.target, "openai/b");
  assert.equal(selected.needsConfirmation, true);
});

test("retry advances after failed target", () => {
  assert.equal(selectTarget({ ...selectBase, routeReason: "retry", failed: "claude/a" }).target, "openai/b");
});

test("expired usage windows do not exclude recovered providers", () => {
  const usage = { claude: { windows: [{ usedPercent: 100, resetsAt: 999 }] } };
  assert.equal(selectTarget({ ...selectBase, routeReason: "user", usage, nowMs: 1000 }).target, "claude/a");
});

test("usage snapshots merge distinct windows and replace matching windows", () => {
  const previous = { provider: "claude-bridge", capturedAt: 1, windows: [{ id: "seven_day", usedPercent: 99 }, { id: "five_hour", usedPercent: 80 }] };
  const incoming = { provider: "claude-bridge", capturedAt: 2, windows: [{ id: "five_hour", usedPercent: 10 }] };
  assert.deepEqual(mergeUsage(previous, incoming).windows, [{ id: "seven_day", usedPercent: 99 }, { id: "five_hour", usedPercent: 10 }]);
});

test("usage threshold excludes only user-turn candidates at 95 percent", () => {
  for (const [usedPercent, expected] of [[94.9, "claude/a"], [95, "openai/b"], [100, "openai/b"]]) {
    const usage = { claude: { windows: [{ usedPercent }] } };
    assert.equal(selectTarget({ ...selectBase, routeReason: "user", usage }).target, expected);
    assert.equal(selectTarget({ ...selectBase, routeReason: "continuation", usage }).target, "claude/a");
  }
});

test("mixed exclusions prefer a usage-limited target over a cooled target", () => {
  const usage = { openai: { windows: [{ usedPercent: 99 }] } };
  const selected = selectTarget({ ...selectBase, chain: ["claude/a", "openai/b"], routeReason: "user", cooldowns: { "claude/a": { nextRetryAt: 2000 } }, usage });
  assert.equal(selected.target, "openai/b");
});

test("all unavailable selects earliest cooldown or lowest usage", () => {
  assert.equal(selectTarget({ ...selectBase, routeReason: "user", cooldowns: { "claude/a": { nextRetryAt: 4000 }, "openai/b": { nextRetryAt: 3000 }, "openai/c": { nextRetryAt: 5000 } } }).target, "openai/b");
  const usage = { claude: { windows: [{ usedPercent: 99 }] }, openai: { windows: [{ usedPercent: 96 }] } };
  assert.equal(selectTarget({ ...selectBase, routeReason: "user", usage }).target, "openai/b");
});

test("compaction direct routes cannot consume pending recovery target", () => {
  assert.equal(pendingRecoveryTarget("direct", "openai/b", ["openai/b"]), undefined);
  assert.equal(pendingRecoveryTarget("continuation", "openai/b", ["openai/b"]), "openai/b");
  assert.equal(pendingRecoveryTarget("continuation", "openai/b", ["openai/b"], []), undefined);
});

test("a limit without a reset time stops blocking once its reading goes stale", () => {
  const fresh = { provider: "claude", capturedAt: 1000, windows: [{ id: "spend", usedPercent: 100, limited: true, capturedAt: 1000 }] };
  assert.equal(providerHardLimited(fresh, 1000, 30_000), true);
  assert.equal(providerHardLimited(fresh, 1000 + 30_001, 30_000), false);
  const dated = { ...fresh, windows: [{ id: "five_hour", usedPercent: 100, limited: true, capturedAt: 1000, resetsAt: 90_000 }] };
  assert.equal(providerHardLimited(dated, 80_000, 30_000), true);
  assert.equal(providerHardLimited(dated, 90_000, 30_000), false);
});

test("an exhausted target ranks below a cooled one when nothing is available", () => {
  const usage = usageOf("claude", [{ id: "five_hour", usedPercent: 40, limited: true, resetsAt: 5000 }]);
  const selected = selectTarget({ ...selectBase, chain: ["claude/a", "openai/b"], routeReason: "user", cooldowns: { "openai/b": { nextRetryAt: 2000 } }, usage });
  assert.equal(selected.target, "openai/b");
  assert.equal(selected.reason, "least-unavailable");
});

test("direct routes never ask for confirmation", () => {
  const input = { ...selectBase, chain: ["a/1", "b/2"], current: "a/1", previous: "a/1", contextTokens: 200000, routeReason: "direct" };
  const selected = selectTarget({ ...input, cooldowns: { "a/1": { nextRetryAt: 2000 } } });
  assert.equal(selected.target, "b/2");
  assert.equal(selected.crossesProvider, true);
  assert.equal(selected.needsConfirmation, false);
});

test("forfeit is the remaining window time after the projected crossing", () => {
  const pace = { stale: false, expired: false, overPace: true, timeToLimitMs: 50_000, resetsAt: 1_000_000 };
  assert.equal(forfeitBeforeReset(pace, 100_000), 850_000);
  assert.equal(forfeitBeforeReset({ ...pace, overPace: false }, 100_000), undefined);
  assert.equal(forfeitBeforeReset({ ...pace, timeToLimitMs: undefined }, 100_000), undefined);
  assert.equal(forfeitBeforeReset({ ...pace, resetsAt: undefined }, 100_000), undefined);
});

test("forfeit threshold resolves provider:window before provider before global", () => {
  const settings = { warnAfterForfeitMs: 86_400_000, providerForfeitAfterMs: { "claude-bridge:seven_day": 1000, "claude-bridge": 2000 } };
  assert.equal(windowForfeitAfterMs(settings, "claude-bridge", "seven_day"), 1000);
  assert.equal(windowForfeitAfterMs(settings, "claude-bridge", "five_hour"), 2000);
  assert.equal(windowForfeitAfterMs(settings, "opencode-go", "weekly"), 86_400_000);
});

test("clock time is a local MM-DD HH:MM", () => {
  const at = 881_200_000;
  const date = new Date(at);
  const pad = (value) => String(value).padStart(2, "0");
  assert.equal(clockTime(at), `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`);
});

test("pace warnings fire on forfeit for week-long windows only", () => {
  const settings = parseConfig({ ...base, $settings: { providerSwitchAboveUsedPercent: { "claude-bridge:seven_day": 75 } } }).settings;
  const snapshot = (windows) => ({ provider: "claude-bridge", capturedAt: 1_000_000, windows });
  const sevenDay = (usedPercent, capturedAt) => snapshot([{ id: "seven_day", usedPercent, capturedAt, resetsAt: 1_000_000_000 }]);

  const hot = sevenDay(40, 654_400_000);
  const warned = paceWarning({ window: hot.windows[0], snapshot: hot, settings, nowMs: 654_400_000 });
  assert.match(warned.message, /^claude-bridge seven_day passes 75% \d{2}-\d{2} \d{2}:\d{2}, 33h0m before reset \(at 40%\)$/);
  assert.equal(warned.expiresAt, 1_000_800_000);
  const stableReset = 1_000_800_000;
  const before = { ...hot.windows[0], resetsAt: stableReset - 1 };
  const after = { ...before, resetsAt: stableReset + 1 };
  assert.equal(paceWarning({ window: before, snapshot: hot, settings, nowMs: 654_400_000 }).key,
    paceWarning({ window: after, snapshot: hot, settings, nowMs: 654_400_000 }).key);

  const over = sevenDay(80, 654_400_000);
  assert.equal(paceWarning({ window: over.windows[0], snapshot: over, settings, nowMs: 654_400_000 }), undefined);

  const belowFloor = sevenDay(52, 800_000_000);
  assert.equal(paceWarning({ window: belowFloor.windows[0], snapshot: belowFloor, settings, nowMs: 800_000_000 }), undefined);
  const override = { ...settings, providerForfeitAfterMs: { "claude-bridge": 1_000 } };
  assert.ok(paceWarning({ window: belowFloor.windows[0], snapshot: belowFloor, settings: override, nowMs: 800_000_000 }));

  // 2% two hours into a seven-day window projects a 93h forfeit, so the utilization floor is what stays quiet.
  const early = sevenDay(2, 402_400_000);
  assert.equal(paceWarning({ window: early.windows[0], snapshot: early, settings, nowMs: 402_400_000 }), undefined);

  // Short windows cannot outlive a day, so they never warn however low the threshold goes.
  const fiveHour = snapshot([{ id: "five_hour", usedPercent: 60, capturedAt: 992_800_000, resetsAt: 1_000_000_000 }]);
  const eager = { ...settings, warnAfterForfeitMs: 60_000 };
  assert.equal(paceWarning({ window: fiveHour.windows[0], snapshot: fiveHour, settings: eager, nowMs: 992_800_000 }), undefined);

  // A window that already reset cannot project anything.
  const expired = sevenDay(40, 654_400_000);
  assert.equal(paceWarning({ window: expired.windows[0], snapshot: expired, settings, nowMs: 1_000_000_001 }), undefined);

  // Zero utilization must not divide by zero.
  const idle = sevenDay(0, 654_400_000);
  assert.equal(paceWarning({ window: idle.windows[0], snapshot: idle, settings, nowMs: 654_400_000 }), undefined);

  // A limited window belongs to the failure path, not to pacing.
  const limited = snapshot([{ id: "seven_day", usedPercent: 40, limited: true, capturedAt: 654_400_000, resetsAt: 1_000_000_000 }]);
  assert.equal(paceWarning({ window: limited.windows[0], snapshot: limited, settings, nowMs: 654_400_000 }), undefined);
});

test("forfeit settings reject non-integers and warn on unused providers", () => {
  const parsed = parseConfig({ ...base, $settings: { warnAfterForfeitMs: 43_200_000, providerForfeitAfterMs: { "claude-bridge": 1000, "nobody/thing": 1000 } } });
  assert.equal(parsed.settings.warnAfterForfeitMs, 43_200_000);
  assert.equal(parsed.settings.providerForfeitAfterMs["claude-bridge"], 1000);
  assert.match(parsed.warnings.join("\n"), /providerForfeitAfterMs\.nobody\/thing names a provider no role uses/);
  assert.throws(() => parseConfig({ ...base, $settings: { warnAfterForfeitMs: 0 } }), /warnAfterForfeitMs must be a positive integer/);
});

test("the day record rolls over on a new day or a new window", () => {
  const window = { id: "seven_day", usedPercent: 44, resetsAt: 1_000_000_000 };
  assert.deepEqual(recordDayStart(undefined, window, "2026-12-03"), { date: "2026-12-03", usedPercent: 44, resetsAt: 1_000_000_000 });
  assert.deepEqual(recordDayStart({ date: "2026-12-02", usedPercent: 31, resetsAt: 1_000_000_000 }, window, "2026-12-03"), { date: "2026-12-03", usedPercent: 44, resetsAt: 1_000_000_000 });
  assert.deepEqual(recordDayStart({ date: "2026-12-03", usedPercent: 31, resetsAt: 999 }, window, "2026-12-03"), { date: "2026-12-03", usedPercent: 44, resetsAt: 1_000_000_000 });
  const kept = { date: "2026-12-03", usedPercent: 31, resetsAt: 1_000_000_000 };
  assert.equal(recordDayStart(kept, window, "2026-12-03"), kept);
  const boundary = 1_000_800_000;
  const jittered = { date: "2026-12-03", usedPercent: 31, resetsAt: boundary - 1 };
  assert.equal(recordDayStart(jittered, { ...window, resetsAt: boundary + 1 }, "2026-12-03"), jittered);
  assert.equal(recordDayStart({ date: "2026-12-03", usedPercent: 60 }, { ...window, resetsAt: undefined }, "2026-12-03").usedPercent, 44);
});

test("today's burn and the daily allowance are plain subtractions", () => {
  assert.equal(dayBurn({ date: "2026-12-03", usedPercent: 31 }, "2026-12-03", 52), 21);
  assert.equal(dayBurn({ date: "2026-12-02", usedPercent: 31 }, "2026-12-03", 52), undefined);
  assert.equal(dayBurn(undefined, "2026-12-03", 52), undefined);
  assert.equal(dailyAllowance(75, 52, 1_000_000_000, 1_000_000_000 - 2 * 86_400_000), 11.5);
  assert.equal(dailyAllowance(75, 52, 1_000_000_000, 1_000_000_000), undefined);
});

test("local dates are YYYY-MM-DD without locale dependence", () => {
  const at = 1_000_000_000;
  const date = new Date(at);
  const pad = (value) => String(value).padStart(2, "0");
  assert.equal(localDate(at), `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`);
});

test("the usage view prints the same forfeit wording and today's burn", () => {
  const nowMs = 700_000_000;
  const capturedAt = nowMs - 600_000;
  const resetsAt = 916_000_000;
  const state = { usage: { "claude-bridge": { provider: "claude-bridge", capturedAt, windows: [{ id: "seven_day", usedPercent: 52, capturedAt, resetsAt }] } },
    dayStart: { "claude-bridge": { seven_day: { date: localDate(nowMs), usedPercent: 31, resetsAt } } } };
  const settings = parseConfig({ ...base, $settings: { providerSwitchAboveUsedPercent: { "claude-bridge:seven_day": 75 } } }).settings;
  const text = formatUsage({ providers: ["claude-bridge"], state, settings, nowMs });
  assert.match(text, /passes 75% in 47h32m, 12h29m before reset/);
  assert.match(text, /today \+21 pts vs 9\/day/);
});

test("unresolved targets are filtered while preserving order", () => {
  assert.deepEqual(filterResolvedTargets(["missing/a", "valid/b", "valid/c"], (target) => target.startsWith("valid/")), ["valid/b", "valid/c"]);
  assert.throws(() => filterResolvedTargets(["missing/a"], () => false), /resolvable/);
});

test("watchdog expiry is ignored after request generation changes", () => {
  assert.equal(watchdogStillCurrent(1, 1, true), true);
  assert.equal(watchdogStillCurrent(1, 2, true), false);
  assert.equal(watchdogStillCurrent(1, 1, false), false);
});

test("recovery policy degrades compact outside interactive modes", () => {
  assert.equal(recoveryAction("compact", "interactive", false), "compact");
  assert.equal(recoveryAction("compact", "rpc", false), "compact");
  assert.equal(recoveryAction("compact", "print", false), "switch");
  assert.equal(recoveryAction("compact", "json", true), "switch");
  assert.equal(recoveryAction("fail", "interactive", false), "stop");
});

test("automatic resume is capped and resets on a new user route", () => {
  assert.deepEqual(advanceResume({ routeId: 1, count: 2 }, 1, 2), { allowed: false, state: { routeId: 1, count: 2 } });
  assert.deepEqual(advanceResume({ routeId: 1, count: 2 }, 2, 2), { allowed: true, state: { routeId: 2, count: 1 } });
});

test("compact failure resumes by switching", () => {
  assert.equal(recoveryAction("compact", "interactive", true), "switch");
});

test("cooldown uses reset then clears after successes", () => {
  const policy = { baseMs: 300000, capMs: 3600000, resetSuccesses: 3 };
  let entry = recordFailure(undefined, { kind: "quota", resetsAt: 2_000_000 }, policy, 1_000_000);
  assert.equal(entry.nextRetryAt, 2_000_000);
  assert.equal(recordFailure(entry, { kind: "quota" }, policy, 1_100_000).nextRetryAt, 2_000_000);
  entry = recordSuccess(entry, 3);
  assert.equal(entry.successCount, 1);
  entry = recordSuccess(recordSuccess(entry, 3), 3);
  assert.equal(entry, undefined);
});

test("ownsSessionState excludes direct requests", () => {
  assert.equal(ownsSessionState("direct"), false);
  for (const reason of ["user", "continuation", "retry"]) assert.equal(ownsSessionState(reason), true);
});

test("clearCooldowns clears one target or all and reports what it cleared", () => {
  const state = { targets: { "a/x": { nextRetryAt: 5 }, "b/y": { nextRetryAt: 5 } }, usage: {} };
  assert.deepEqual(clearCooldowns(state, "a/x"), ["a/x"]);
  assert.deepEqual(Object.keys(state.targets), ["b/y"]);
  assert.deepEqual(clearCooldowns(state, "missing/z"), []);
  assert.deepEqual(clearCooldowns(state), ["b/y"]);
  assert.deepEqual(state.targets, {});
});

test("configuredTargets dedupes targets across roles in order", () => {
  assert.deepEqual(configuredTargets(new Map([["coding", ["a/x", "b/y"]], ["light", ["b/y", "c/z"]]])), ["a/x", "b/y", "c/z"]);
});

test("formatStatus marks the active target, cooldowns, and exhausted usage", () => {
  const text = formatStatus({
    roles: new Map([["coding", ["a/x", "b/y", "c/z", "d/w"]]]),
    state: { targets: { "a/x": { nextRetryAt: 1000 + 240_000 }, "c/z": { nextRetryAt: 1000 + 3_900_000 }, "d/w": { nextRetryAt: 500 } }, usage: { b: { windows: [{ usedPercent: 97 }] } } },
    activeTarget: "b/y", settings: { switchAboveUsedPercent: 95 }, nowMs: 1000,
  });
  assert.equal(text, "model-alias: this session is on b/y\n\ncoding:\n    a/x (cooldown 4m)\n  * b/y (usage 97%)\n    c/z (cooldown 1h5m)\n    d/w");
});

const usageOf = (provider, windows) => ({ [provider]: { provider, capturedAt: 0, windows } });
const userSelect = (usage, settings = {}) => selectTarget({
  ...selectBase, routeReason: "user", usage,
  settings: { ...selectBase.settings, ...settings },
}).target;

test("parseConfig validates per-provider usage thresholds and flags unused providers", () => {
  const ok = parseConfig({ ...base, $settings: { providerSwitchAboveUsedPercent: { "claude-bridge": 75, "claude-bridge:seven_day": 60, "nowhere": 50 } } });
  assert.equal(ok.warnings.length, 1);
  assert.match(ok.warnings[0], /nowhere/);
  assert.throws(() => parseConfig({ ...base, $settings: { providerSwitchAboveUsedPercent: { "claude-bridge": 101 } } }), /0\.\.100/);
  assert.throws(() => parseConfig({ ...base, $settings: { providerSwitchAboveUsedPercent: [] } }), /object/);
});

test("per-provider threshold replaces the global one only for that provider", () => {
  const claude = usageOf("claude", [{ id: "seven_day", usedPercent: 80 }]);
  assert.equal(userSelect(claude), "claude/a");
  assert.equal(userSelect(claude, { providerSwitchAboveUsedPercent: { claude: 75 } }), "openai/b");
  const openai = usageOf("openai", [{ id: "primary", usedPercent: 80 }]);
  assert.equal(userSelect(openai, { providerSwitchAboveUsedPercent: { claude: 75 } }), "claude/a");
});

test("provider:window threshold applies to that window only", () => {
  const settings = { providerSwitchAboveUsedPercent: { "claude:seven_day": 70 } };
  assert.equal(userSelect(usageOf("claude", [{ id: "five_hour", usedPercent: 80 }]), settings), "claude/a");
  assert.equal(userSelect(usageOf("claude", [{ id: "five_hour", usedPercent: 10 }, { id: "seven_day", usedPercent: 71 }]), settings), "openai/b");
  const mixed = { providerSwitchAboveUsedPercent: { claude: 90, "claude:seven_day": 70 } };
  assert.equal(userSelect(usageOf("claude", [{ id: "five_hour", usedPercent: 80 }]), mixed), "claude/a");
});

test("a limited window counts as over usage regardless of its percent", () => {
  assert.equal(userSelect(usageOf("claude", [{ id: "monthly", usedPercent: 0, limited: true }])), "openai/b");
  assert.equal(userSelect(usageOf("claude", [{ id: "monthly", usedPercent: 0, limited: true, resetsAt: 500 }])), "claude/a");
});

test("waiving a threshold keeps the target but never overrides a limited window", () => {
  const input = { ...selectBase, routeReason: "user", contextTokens: 200000 };
  const high = usageOf("claude", [{ id: "five_hour", usedPercent: 97 }]);
  const over = selectTarget({ ...input, usage: high });
  assert.equal(over.target, "openai/b");
  assert.equal(over.origin, "claude/a");
  assert.equal(over.needsConfirmation, true);
  const stayed = selectTarget({ ...input, usage: high, waivedThresholds: ["claude/a"] });
  assert.equal(stayed.target, "claude/a");
  assert.equal(stayed.needsConfirmation, false);
  const limited = usageOf("claude", [{ id: "five_hour", usedPercent: 97, limited: true }]);
  assert.equal(selectTarget({ ...input, usage: limited, waivedThresholds: ["claude/a"] }).target, "openai/b");
});

test("a stay waiver never survives the target's cooldown", () => {
  const input = { ...selectBase, routeReason: "user", contextTokens: 200000, waivedThresholds: ["claude/a"] };
  assert.equal(selectTarget(input).target, "claude/a");
  assert.equal(selectTarget({ ...input, cooldowns: { "claude/a": { nextRetryAt: 2000 } } }).target, "openai/b");
  // The incident path: the retry after a quota failure advances past the target a stay had pinned.
  const retry = { ...input, routeReason: "retry", failed: "claude/a", cooldowns: { "claude/a": { nextRetryAt: 2000 } } };
  assert.equal(selectTarget(retry).target, "openai/b");
});

test("a limited window blocks every route reason, not only user turns", () => {
  const usage = usageOf("claude", [{ id: "five_hour", usedPercent: 100, limited: true, resetsAt: 5000 }]);
  for (const routeReason of ["user", "continuation", "retry", "direct"]) {
    assert.equal(selectTarget({ ...selectBase, routeReason, failed: "claude/a", usage }).target, "openai/b");
  }
  assert.equal(providerHardLimited(usage.claude, 1000), true);
  assert.equal(providerHardLimited(usage.claude, 5000), false);
});

test("availableTargets mirrors routing eligibility for recovery decisions", () => {
  const chain = ["claude/a", "openai/b", "opencode/c"];
  const cooldowns = { "claude/a": { nextRetryAt: 2000 } };
  const usage = usageOf("openai", [{ id: "weekly", usedPercent: 100, limited: true, resetsAt: 5000 }]);
  assert.deepEqual(availableTargets({ chain, cooldowns, usage, nowMs: 1000 }), ["opencode/c"]);
  assert.deepEqual(availableTargets({ chain, cooldowns: {}, usage: {}, nowMs: 1000 }), chain);
});

test("formatStatus applies per-provider usage thresholds", () => {
  const text = formatStatus({
    roles: new Map([["coding", ["claude/a", "openai/b"]]]), activeTarget: "claude/a", nowMs: 1000,
    state: { targets: {}, usage: usageOf("claude", [{ id: "seven_day", usedPercent: 80 }]) },
    settings: { switchAboveUsedPercent: 95, providerSwitchAboveUsedPercent: { claude: 75 } },
  });
  assert.match(text, /claude\/a \(usage 80%\)/);
  assert.doesNotMatch(text, /openai\/b \(/);
});

test("parseClaudeRateLimit reads every unified window and limits only the rejected one", () => {
  const allowed = parseClaudeRateLimit({ status: "allowed", utilization: .14, rateLimitType: "five_hour", resetsAt: 2000, windows: { five_hour: { utilization: .14, resetsAt: 2000 }, seven_day: { utilization: .81, resetsAt: 3000 } } }, 1);
  assert.deepEqual(allowed.windows, [
    { id: "five_hour", usedPercent: 14, limited: false, capturedAt: 1, resetsAt: 2000000 },
    { id: "seven_day", usedPercent: 81, limited: false, capturedAt: 1, resetsAt: 3000000 },
  ]);
  const rejected = parseClaudeRateLimit({ status: "rejected", rateLimitType: "seven_day", resetsAt: 3000, windows: { five_hour: { utilization: .2, resetsAt: 2000 }, seven_day: { utilization: 1, resetsAt: 3000 } } }, 1);
  assert.deepEqual(rejected.windows.map((w) => [w.id, w.limited]), [["five_hour", false], ["seven_day", true]]);
  const headlineOnly = parseClaudeRateLimit({ status: "allowed", utilization: .3, rateLimitType: "five_hour" }, 1);
  assert.deepEqual(headlineOnly.windows, [{ id: "five_hour", usedPercent: 30, limited: false, capturedAt: 1 }]);
});

test("parseClaudeUsage keeps the routable windows and drops model-scoped ones", () => {
  const snapshot = parseClaudeUsage({ rate_limits: {
    five_hour: { utilization: 14, resets_at: "2026-10-07T20:00:00.000Z" },
    seven_day: { utilization: 100, resets_at: "2026-10-12T04:00:00.000Z" },
    seven_day_opus: { utilization: 100, resets_at: "2026-10-12T04:00:00.000Z" },
  } }, 5);
  assert.deepEqual(snapshot.windows.map((w) => [w.id, w.usedPercent, w.limited, w.capturedAt]), [["five_hour", 14, false, 5], ["seven_day", 100, true, 5]]);
  assert.equal(snapshot.windows[0].resetsAt, Date.parse("2026-10-07T20:00:00.000Z"));
  assert.throws(() => parseClaudeUsage({ rate_limits: null }), /unavailable/);
  assert.throws(() => parseClaudeUsage({ rate_limits: { five_hour: { utilization: null } } }), /no valid windows/);
});

test("parseClaudeUsage falls back to the spend meter when plan windows are null", () => {
  const snapshot = parseClaudeUsage({ rate_limits: { five_hour: null, seven_day: null, extra_usage: { is_enabled: true, utilization: 20.97, spend_limit_reached: false } } }, 5);
  assert.deepEqual(snapshot.windows, [{ id: "spend", usedPercent: 20.97, limited: false, capturedAt: 5 }]);
  assert.equal(parseClaudeUsage({ rate_limits: { extra_usage: { is_enabled: true, utilization: 40, spend_limit_reached: true } } }).windows[0].limited, true);
  assert.throws(() => parseClaudeUsage({ rate_limits: { five_hour: null, extra_usage: { is_enabled: false, utilization: 20 } } }), /no valid windows/);
});

test("unknown spend utilization preserves exhaustion through storage, routing and display", () => {
  const parsed = parseConfig(base);
  for (const utilization of [null, undefined]) {
    const snapshot = parseClaudeUsage({ rate_limits: { extra_usage: { is_enabled: true, utilization, spend_limit_reached: true } } }, 5);
    assert.deepEqual(snapshot.windows, [{ id: "spend", usedPercent: null, limited: true, capturedAt: 5 }]);
    const stored = JSON.parse(JSON.stringify(snapshot));
    const state = { targets: {}, usage: { "claude-bridge": stored } };
    const input = { ...selectBase, chain: base.coding, current: base.coding[0], previous: base.coding[0], routeReason: "user", usage: state.usage, settings: parsed.settings };
    assert.equal(selectTarget(input).target, base.coding[1]);
    assert.equal(selectTarget({ ...input, usage: { ...state.usage, "openai-codex": { windows: [{ usedPercent: 99 }] } } }).target, base.coding[1]);
    const status = formatStatus({ roles: parsed.roles, state, activeTarget: base.coding[0], settings: parsed.settings, nowMs: 5 });
    assert.match(status, /claude-bridge\/sonnet \(usage limited\)/);
    const usage = formatUsage({ providers: ["claude-bridge"], state, settings: parsed.settings, nowMs: 5 });
    assert.match(usage, /spend\s+unknown, limit 95%, OVER/);
    assert.doesNotMatch(usage, /(?:0|100)%/);
    assert.throws(() => parseClaudeUsage({ rate_limits: { extra_usage: { is_enabled: true, utilization, spend_limit_reached: false } } }), /no valid windows/);
    const streamed = parseClaudeRateLimit({ status: "allowed", rateLimitType: "five_hour", utilization: .2 }, 6);
    assert.deepEqual(mergeUsage(stored, streamed).windows[0], stored.windows[0]);
  }
});

test("parseCodexUsage uses the stream-event window ids", () => {
  const snapshot = parseCodexUsage({ rate_limit: { primary_window: { used_percent: 33, reset_at: 2000 }, secondary_window: { used_percent: 8, reset_at: 9000 } } }, 7);
  assert.deepEqual(snapshot.windows, [
    { id: "primary", usedPercent: 33, limited: false, capturedAt: 7, resetsAt: 2000000 },
    { id: "secondary", usedPercent: 8, limited: false, capturedAt: 7, resetsAt: 9000000 },
  ]);
  assert.equal(parseCodexUsage({ rate_limit: { limit_reached: true, primary_window: { used_percent: 10 } } }).windows[0].limited, true);
  assert.throws(() => parseCodexUsage({}), /no valid windows/);
});

test("formatUsage shows thresholds, resets, staleness, and refresh failures", () => {
  const nowMs = 10_000_000;
  const state = { usage: {
    "claude-bridge": { provider: "claude-bridge", capturedAt: nowMs, windows: [
      { id: "five_hour", usedPercent: 14, capturedAt: nowMs, resetsAt: nowMs + 3 * 3600_000 },
      { id: "seven_day", usedPercent: 81, capturedAt: nowMs, resetsAt: nowMs + 4 * 86400_000 },
    ] },
    "openai-codex": { provider: "openai-codex", capturedAt: nowMs - 2 * 3600_000, windows: [
      { id: "primary", usedPercent: 96, capturedAt: nowMs - 2 * 3600_000, resetsAt: nowMs - 1000 },
      { id: "secondary", usedPercent: 40, capturedAt: nowMs - 2 * 3600_000, resetsAt: nowMs + 86400_000 },
    ] },
  } };
  const text = formatUsage({
    providers: ["claude-bridge", "openai-codex", "opencode-go"], state, nowMs,
    settings: { switchAboveUsedPercent: 95, providerSwitchAboveUsedPercent: { "claude-bridge:seven_day": 75 } },
    refresh: { "claude-bridge": { ok: true }, "openai-codex": { ok: false, error: "HTTP 401" } },
  });
  assert.match(text, /claude-bridge \(refreshed\)/);
  assert.match(text, /five_hour\s+14%, resets in 3h0m, limit 95%, projected ~35% at period-average pace\n/);
  assert.match(text, /seven_day\s+81%, resets in 4d0h, limit 75%, OVER, projected ~189% at period-average pace\n/);
  assert.match(text, /openai-codex \(not refreshed: HTTP 401\)/);
  assert.match(text, /primary\s+reset \(last read 96%\), as of 2h0m ago/);
  assert.match(text, /secondary\s+40%, resets in 24h0m, limit 95%, 55\/day allowance, as of 2h0m ago/);
  assert.match(text, /opencode-go \(stored\):\n  no usage data yet/);
});

test("a Claude event without utilization never records 0%", () => {
  assert.equal(parseClaudeRateLimit({ status: "allowed", rateLimitType: "five_hour", resetsAt: 2 }, 1), null);
  const rejected = parseClaudeRateLimit({ status: "rejected", rateLimitType: "seven_day", resetsAt: 3 }, 1);
  assert.deepEqual(rejected.windows.map((w) => [w.id, w.usedPercent, w.limited]), [["seven_day", 100, true]]);
  const withWindows = parseClaudeRateLimit({ status: "allowed", rateLimitType: "five_hour", windows: { seven_day: { utilization: .27 } } }, 1);
  assert.deepEqual(withWindows.windows.map((w) => [w.id, w.usedPercent]), [["seven_day", 27]]);
});
