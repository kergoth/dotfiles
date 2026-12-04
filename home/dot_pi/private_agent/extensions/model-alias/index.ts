import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join } from "node:path";
import { clampThinkingLevel, getSupportedThinkingLevels, isRetryableAssistantError, type AssistantMessage, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { advanceResume, availableTargets, branchRoutedTarget, classifyFailure, clearCooldowns, configuredTargets, formatStatus, formatUsage, filterResolvedTargets, localDate, mergeUsage, paceWarning, parseClaudeRateLimit, parseCodexRateLimits, parseConfig, parseModelRef, ownsSessionState, pendingRecoveryTarget, providerHardLimited, recordDayStart, recordFailure, recordSuccess, recoveryAction, selectTarget, watchdogStillCurrent } from "./model-alias-core.js";
import { appendEvent, pruneAnnounced, readState, resolveStatePaths, updateState } from "./model-alias-store.js";
import { fetchClaudeUsage, fetchCodexUsage, fetchOpenCodeUsage } from "./model-alias-usage.js";

const agentDir = getAgentDir();
const mapPath = process.env.PI_MODEL_ALIAS_MAP || join(agentDir, "model-alias.json");
const statePaths = resolveStatePaths(process.env, agentDir);
const raw = JSON.parse(readFileSync(mapPath, "utf8"));
const config = parseConfig(raw);

type SessionState = { current?: string };
const STARTUP_CONTEXT = 1_000_000;
const STARTUP_OUTPUT = 128_000;

export default function modelAlias(pi: ExtensionAPI): void {
  let ctx: ExtensionContext | undefined;
  let requiredRegistration: { dispose(): void } | undefined;
  let disposeClaudeEvents: (() => void) | undefined;
  let activeTarget: string | undefined;
  let activeTimer: ReturnType<typeof setTimeout> | undefined;
  let firstEvent = true;
  let pendingTarget: string | undefined;
  let pendingCompaction = false;
  const stayedTargets = new Set<string>();
  // One notice per condition per process; routing runs on every turn, so repeats would bury the transcript.
  const announced = new Set<string>();
  let compactionInProgress = false;
  let pendingResume = false;
  let resuming = false;
  let routeId = 0;
  let resumeState = { routeId: 0, count: 0 };
  const usagePollAt = new Map<string, number>();
  let watchdogGeneration = 0;

  const clearWatchdog = () => { watchdogGeneration += 1; if (activeTimer) clearTimeout(activeTimer); activeTimer = undefined; };
  const queueResume = () => {
    const next = advanceResume(resumeState, routeId, 2);
    resumeState = next.state;
    if (!next.allowed) { ctx?.ui.notify("model-alias: automatic recovery stopped after two resumes", "error"); pendingResume = false; pendingTarget = undefined; return; }
    pendingResume = true;
  };
  const sendResume = () => {
    if (!pendingResume) return;
    pendingResume = false;
    resuming = true;
    pi.sendMessage({ customType: "model-alias-resume", content: "Continue after model alias recovery.", display: false }, { triggerTurn: true, deliverAs: "followUp" });
  };
  const expireWatchdog = async (generation: number, target: string, phase: string) => {
    activeTimer = undefined;
    let expired = false;
    await updateState(statePaths, (state) => {
      expired = watchdogStillCurrent(generation, watchdogGeneration, Boolean(ctx));
      if (expired) state.targets[target] = recordFailure(state.targets[target], { kind: "transient" }, config.defaults.cooldown, Date.now());
    });
    if (!expired || !watchdogStillCurrent(generation, watchdogGeneration, Boolean(ctx))) return;
    await appendEvent(statePaths, { type: "stall", target, phase, timestamp: Date.now() });
    if (!watchdogStillCurrent(generation, watchdogGeneration, Boolean(ctx))) return;
    queueResume();
    ctx!.abort();
  };
  const armWatchdog = (ms: number) => {
    clearWatchdog();
    if (!activeTarget) return;
    const generation = watchdogGeneration;
    const target = activeTarget;
    const phase = firstEvent ? "first-event" : "event-gap";
    activeTimer = setTimeout(() => { void expireWatchdog(generation, target, phase); }, ms);
  };

  for (const warning of config.warnings) console.warn(`[model-alias] ${warning}`);

  // A target only counts when the registry resolves it and its provider holds credentials. Routing would throw
  // on either, so recovery must not treat one as a fallback it can reach.
  const eligible = (registry: ExtensionContext["modelRegistry"]) => (target: string) => {
    const ref = parseModelRef(target);
    const model = registry.find(ref.provider, ref.modelId);
    return Boolean(model) && registry.hasConfiguredAuth(model!);
  };

  async function persistUsage(snapshot: ReturnType<typeof parseClaudeRateLimit> | ReturnType<typeof parseCodexRateLimits>) {
    if (!snapshot) return;
    const pending: string[] = [];
    const notificationContext = ctx?.hasUI ? ctx : undefined;
    await updateState(statePaths, (state) => {
      state.usage[snapshot.provider] = mergeUsage(state.usage[snapshot.provider], snapshot);
      const reset = snapshot.windows.filter((window) => window.limited && window.resetsAt).map((window) => window.resetsAt!);
      if (reset.length) for (const targets of config.roles.values()) for (const target of targets) if (parseModelRef(target).provider === snapshot.provider) {
        const previous = state.targets[target];
        state.targets[target] = { failCount: Math.max(1, previous?.failCount ?? 0), successCount: 0, nextRetryAt: Math.max(previous?.nextRetryAt ?? 0, ...reset) };
      }
      const nowMs = Date.now();
      state.announced = pruneAnnounced(state.announced, nowMs);
      state.dayStart[snapshot.provider] ??= {};
      for (const window of snapshot.windows) {
        const warning = paceWarning({ window, snapshot, settings: config.settings, nowMs });
        if (notificationContext && warning && !state.announced[warning.key]) {
          state.announced[warning.key] = warning.expiresAt;
          pending.push(warning.message);
        }
        state.dayStart[snapshot.provider][window.id] = recordDayStart(state.dayStart[snapshot.provider][window.id], window, localDate(nowMs));
      }
    });
    for (const message of pending) notificationContext?.ui.notify(`model-alias: ${message}; router then leaves it for user turns`, "warning");
  }

  async function pollOpenCode(registry: ExtensionContext["modelRegistry"], ref: ReturnType<typeof parseModelRef>) {
    const model = registry.find(ref.provider, ref.modelId);
    if (!model) throw new Error(`${ref.provider}/${ref.modelId} is not registered`);
    const auth = await registry.getApiKeyAndHeaders(model);
    if (!auth.ok) throw new Error(auth.error);
    return fetchOpenCodeUsage("https://opencode.ai/zen/go/v1/usage", auth.headers ?? (auth.apiKey ? { Authorization: `Bearer ${auth.apiKey}` } : {}));
  }

  async function pollUsageIfDue(provider: string, intervalMs: number, fetchSnapshot: () => Promise<ReturnType<typeof parseClaudeRateLimit>>) {
    if (Date.now() < (usagePollAt.get(provider) ?? 0)) return false;
    usagePollAt.set(provider, Date.now() + intervalMs);
    try {
      await persistUsage(await fetchSnapshot());
      return true;
    } catch (error) {
      await appendEvent(statePaths, { type: "usage-error", provider, reason: error instanceof Error ? error.message : String(error), timestamp: Date.now() });
      return false;
    }
  }

  const loadClaudeSdk = async () => {
    const require = createRequire(join(agentDir, "npm", "package.json"));
    return import(pathToFileURL(require.resolve("@anthropic-ai/claude-agent-sdk")).href);
  };

  // Fetches live utilization for every provider an alias chain uses, so `/alias usage` never reports a snapshot left over from the last time that provider streamed.
  async function refreshUsage(registry: ExtensionContext["modelRegistry"]) {
    const refs = [...new Set([...config.roles.values()].flat())].map(parseModelRef);
    const firstOf = (provider: string) => refs.find((ref) => ref.provider === provider);
    const fetchers: Record<string, (ref: ReturnType<typeof parseModelRef>) => Promise<NonNullable<ReturnType<typeof parseClaudeRateLimit>>>> = {
      "claude-bridge": () => fetchClaudeUsage(loadClaudeSdk),
      "openai-codex": async (ref) => {
        const model = registry.find(ref.provider, ref.modelId);
        if (!model) throw new Error(`${ref.provider}/${ref.modelId} is not registered`);
        const auth = await registry.getApiKeyAndHeaders(model);
        if (!auth.ok || !auth.apiKey) throw new Error(auth.ok ? "no Codex token" : auth.error);
        return fetchCodexUsage(auth.apiKey);
      },
      "opencode-go": (ref) => pollOpenCode(registry, ref),
    };
    const providers = Object.keys(fetchers).filter((provider) => firstOf(provider));
    const refresh: Record<string, { ok: boolean; error?: string }> = {};
    await Promise.all(providers.map(async (provider) => {
      try {
        await persistUsage(await fetchers[provider](firstOf(provider)!));
        refresh[provider] = { ok: true };
      } catch (error) {
        refresh[provider] = { ok: false, error: error instanceof Error ? error.message : String(error) };
        await appendEvent(statePaths, { type: "usage-error", provider, reason: refresh[provider].error, timestamp: Date.now() });
      }
    }));
    return { providers, refresh };
  }

  function registerRole(role: string, metadata?: { contextWindow?: number; maxTokens?: number; input?: readonly ("text" | "image")[]; thinkingLevels?: readonly ModelThinkingLevel[] }) {
    pi.registerVirtualModel<SessionState>({
      provider: "alias", id: role, name: `Alias: ${role}`,
      contextWindow: metadata?.contextWindow ?? STARTUP_CONTEXT,
      maxTokens: metadata?.maxTokens ?? STARTUP_OUTPUT,
      input: metadata?.input ?? ["text", "image"],
      thinkingLevels: metadata?.thinkingLevels ?? ["off", "minimal", "low", "medium", "high", "xhigh"],
      async route(request, routeCtx) {
        if (request.reason === "user" && !resuming) { routeId += 1; resumeState = { routeId, count: 0 }; }
        if (ownsSessionState(request.reason)) resuming = false;
        const routeRole = request.reason === "direct" && compactionInProgress ? config.settings.compactionAlias : role;
        const configuredChain = config.roles.get(routeRole) ?? [];
        const chain = filterResolvedTargets(configuredChain, eligible(routeCtx.modelRegistry));
        let shared = await readState(statePaths.state);
        const chainRefs = chain.map(parseModelRef);
        const openCodeTarget = chainRefs.find((ref) => ref.provider === "opencode-go");
        // Usage-billed Claude logins send no utilization in stream events, so only a poll can show spend approaching the switch threshold.
        const claudeTarget = request.reason === "user" ? chainRefs.find((ref) => ref.provider === "claude-bridge") : undefined;
        const polled = await Promise.all([
          openCodeTarget ? pollUsageIfDue("opencode-go", config.settings.opencodeUsagePollMs, () => pollOpenCode(routeCtx.modelRegistry, openCodeTarget)) : false,
          claudeTarget ? pollUsageIfDue("claude-bridge", config.settings.claudeUsagePollMs, () => fetchClaudeUsage(loadClaudeSdk, { timeoutMs: 10000 })) : false,
        ]);
        if (polled.some(Boolean)) shared = await readState(statePaths.state);
        const previous = request.previous ? `${request.previous.model.provider}/${request.previous.model.id}` : undefined;
        const failed = request.failed ? `${request.failed.model.provider}/${request.failed.model.id}` : undefined;
        const nowMs = Date.now();
        const available = availableTargets({ chain, cooldowns: shared.targets, usage: shared.usage, nowMs, staleAfterMs: config.settings.usagePacing.staleAfterMs });
        // A target that became unreachable while the user was being asked must not be forced through later.
        if (request.reason !== "direct" && pendingTarget && !available.includes(pendingTarget)) { pendingTarget = undefined; pendingCompaction = false; }
        const recoveryTarget = pendingRecoveryTarget(request.reason, pendingTarget, chain, available);
        const selectInput = { routeReason: request.reason, chain, current: request.state?.current, previous, failed, contextTokens: routeCtx.getContextUsage()?.tokens ?? null, cooldowns: shared.targets, usage: shared.usage, settings: config.settings, nowMs, waivedThresholds: [...stayedTargets] };
        let selected = recoveryTarget
          ? { target: recoveryTarget, origin: undefined, crossesProvider: true, needsConfirmation: false, reason: "pending-recovery" }
          : selectTarget(selectInput);
        if (request.reason !== "direct" && selected.reason === "least-unavailable" && ctx) {
          const key = `blocked:${routeRole}:${selected.target}:${shared.targets[selected.target]?.nextRetryAt ?? 0}`;
          if (!announced.has(key)) {
            if (announced.size > 200) announced.clear();
            announced.add(key);
            ctx.ui.notify(`model-alias: no ${routeRole} target is available; routing to ${selected.target} anyway`, "warning");
          }
        }
        if (selected.needsConfirmation && !pendingTarget) {
          const fallback = recoveryAction(config.settings.unattendedSwitch, routeCtx.mode === "tui" ? "interactive" : routeCtx.mode, false);
          let action = fallback;
          if (routeCtx.hasUI) {
            const stay = selected.origin;
            // Staying only makes sense while the origin is merely over its pacing threshold. An exhausted,
            // cooled, or recovered-elsewhere target would fail the request it is kept for.
            const stayEligible = (state: Awaited<ReturnType<typeof readState>>) => stay !== undefined && !providerHardLimited(state.usage[parseModelRef(stay).provider], Date.now(), config.settings.usagePacing.staleAfterMs) && (state.targets[stay]?.nextRetryAt ?? 0) <= Date.now();
            const offerStay = stayEligible(shared);
            const options = offerStay ? ["Switch provider", "Compact then switch", `Stay on ${stay}`, "Stop"] : ["Switch provider", "Compact then switch", "Stop"];
            const answer = await routeCtx.ui.select(`Switch a ${routeCtx.getContextUsage()?.tokens ?? "large"}-token session to ${selected.target}?`, options, { timeout: config.settings.confirmTimeoutMs });
            // Only an offered option counts; RPC clients can answer with any string, so anything else defers to policy.
            action = answer === "Switch provider" ? "switch" : answer === "Compact then switch" ? "compact" : answer === "Stop" ? "stop" : answer !== undefined && offerStay && answer === `Stay on ${stay}` ? "stay" : fallback;
            if (action === "stay") {
              // Another session can exhaust the origin while the prompt is open.
              const fresh = await readState(statePaths.state);
              if (!stayEligible(fresh)) action = "switch";
              else {
                shared = fresh;
                stayedTargets.add(stay!);
                selected = { ...selected, target: stay!, crossesProvider: false, needsConfirmation: false, reason: "user-stay" };
              }
            }
          }
          if (action === "stop") throw new Error("model-alias: cross-provider switch declined");
          if (action === "compact") { pendingTarget = selected.target; pendingCompaction = true; throw new Error("model-alias: compacting before cross-provider switch"); }
        }
        const ref = parseModelRef(selected.target);
        const model = routeCtx.modelRegistry.find(ref.provider, ref.modelId);
        if (!model) throw new Error(`model-alias: target not found: ${selected.target}`);
        if (ownsSessionState(request.reason)) activeTarget = selected.target;
        if (request.reason !== "direct") { firstEvent = true; armWatchdog(config.defaults.timeouts.firstEventMs); }
        if (request.reason !== "direct" && pendingTarget === selected.target) pendingTarget = undefined;
        return { model, thinkingLevel: clampThinkingLevel(model, request.thinkingLevel), state: request.state?.current === selected.target ? request.state : { current: selected.target } };
      },
    });
  }

  for (const role of config.roles.keys()) registerRole(role);

  async function registerForChildren(sessionId: string) {
    try {
      const require = createRequire(join(agentDir, "npm", "package.json"));
      const { registerRequiredChildExtensions } = await import(require.resolve("pi-subagents/required-child-extensions"));
      requiredRegistration = registerRequiredChildExtensions({ sessionId, extensions: [{ id: "model-alias", path: fileURLToPath(import.meta.url) }] });
    } catch (error) {
      await appendEvent(statePaths, { type: "subagent-registration-unavailable", reason: error instanceof Error ? error.message : String(error), timestamp: Date.now() });
    }
  }

  pi.on("session_start", async (_event, sessionCtx) => {
    ctx = sessionCtx;
    for (const [role, chain] of config.roles) {
      const models = chain.map(parseModelRef).map((ref) => sessionCtx.modelRegistry.find(ref.provider, ref.modelId)).filter((model) => model !== undefined);
      const first = models[0];
      if (!first) { sessionCtx.ui.notify(`model-alias: ${role} has no resolvable targets`, "warning"); continue; }
      if (models.length !== chain.length) sessionCtx.ui.notify(`model-alias: ${role} is skipping ${chain.length - models.length} unresolved target(s)`, "warning");
      const thinkingLevels = [...new Set(models.flatMap((model) => getSupportedThinkingLevels(model)))];
      registerRole(role, { contextWindow: first.contextWindow, maxTokens: first.maxTokens, input: first.input, thinkingLevels });
    }
    disposeClaudeEvents = pi.events.on("claude-bridge/rate-limit/v1", (data) => {
      const snapshot = parseClaudeRateLimit(data, Date.now());
      if (snapshot) void persistUsage(snapshot);
      else if (!["allowed", "allowed_warning", "rejected"].includes(data?.status)) void appendEvent(statePaths, { type: "usage-error", provider: "claude-bridge", reason: "invalid rate-limit event", timestamp: Date.now() });
    });
    await registerForChildren(sessionCtx.sessionManager.getSessionId());
  });

  pi.on("provider_stream_event", async (event) => {
    const snapshot = parseCodexRateLimits(event.data, Date.now());
    if (!snapshot) return;
    await persistUsage(snapshot);
  });

  const observeStreamEvent = () => {
    if (!activeTimer) return;
    firstEvent = false;
    armWatchdog(config.defaults.timeouts.stallMs);
  };
  pi.on("provider_stream_event", observeStreamEvent);
  pi.on("message_update", observeStreamEvent);

  pi.on("message_end", async (event) => {
    clearWatchdog();
    if (event.message.role !== "assistant") return;
    const message = event.message as AssistantMessage;
    const target = `${message.provider}/${message.model}`;
    // The failed target only means anything inside the alias that routed it. Judging it by the first role that
    // lists the model would credit a foreign role's targets, so recovery uses this alias's eligible chain.
    const role = ctx?.model?.provider === "alias" ? ctx.model.id : undefined;
    const configured = role ? config.roles.get(role) : undefined;
    // The origin is judged by the alias's configured chain, so a failure is still recorded and classified even
    // if its credentials vanished mid-flight; alternatives additionally have to be reachable right now.
    if (!configured?.includes(target)) return;
    const chain = ctx ? configured.filter(eligible(ctx.modelRegistry)) : [];
    if (message.stopReason === "stop" || message.stopReason === "toolUse") {
      await updateState(statePaths, (state) => { const next = recordSuccess(state.targets[target], config.defaults.cooldown.resetSuccesses); if (next) state.targets[target] = next; else delete state.targets[target]; });
      return;
    }
    if (message.stopReason !== "error") return;
    const failure = classifyFailure(message.errorMessage, message.provider, Date.now());
    if (failure.kind === "aborted") return;
    let anotherAvailable = false;
    await updateState(statePaths, (state) => {
      state.targets[target] = recordFailure(state.targets[target], failure, config.defaults.cooldown, Date.now());
      anotherAvailable = availableTargets({ chain, cooldowns: state.targets, usage: state.usage, nowMs: Date.now(), staleAfterMs: config.settings.usagePacing.staleAfterMs }).some((candidate) => candidate !== target);
    });
    await appendEvent(statePaths, { type: "failure", target, kind: failure.kind, reason: message.errorMessage ?? "unknown", timestamp: Date.now() });
    if (failure.kind === "quota" && anotherAvailable && !isRetryableAssistantError(message)) return { message: { ...message, errorMessage: `rate limit: ${message.provider} quota exhausted [model-alias]` } };
  });

  pi.on("agent_settled", async () => {
    if (pendingCompaction && ctx) {
      pendingCompaction = false;
      compactionInProgress = true;
      ctx.compact({ onComplete: () => { compactionInProgress = false; queueResume(); sendResume(); }, onError: (error) => { compactionInProgress = false; ctx?.ui.notify(`model-alias: compaction failed, switching without it: ${error.message}`, "warning"); queueResume(); sendResume(); } });
      return;
    }
    sendResume();
  });

  pi.registerCommand("alias", {
    description: "Show alias routing and cooldowns, `usage` for live provider limits, or `reset [target]` to clear cooldowns",
    getArgumentCompletions: (prefix) => {
      const words = ["usage", "reset", ...configuredTargets(config.roles).map((target) => `reset ${target}`)];
      return words.filter((word) => word.startsWith(prefix)).map((word) => ({ value: word, label: word }));
    },
    handler: async (args, commandCtx) => {
      const [action, target, ...extra] = args.trim().split(/\s+/).filter(Boolean);
      if (!action) {
        const state = await readState(statePaths.state);
        commandCtx.ui.notify(commandCtx.ui.theme.fg("text", formatStatus({ roles: config.roles, state, activeTarget: branchRoutedTarget(commandCtx.sessionManager.getBranch()), settings: config.settings, nowMs: Date.now() })), "info");
        return;
      }
      if (action === "usage" && !target) {
        commandCtx.ui.notify("model-alias: fetching live usage...", "info");
        const { providers, refresh } = await refreshUsage(commandCtx.modelRegistry);
        const state = await readState(statePaths.state);
        commandCtx.ui.notify(commandCtx.ui.theme.fg("text", formatUsage({ providers, state, settings: config.settings, refresh, nowMs: Date.now() })), "info");
        return;
      }
      if (action !== "reset" || extra.length) { commandCtx.ui.notify("usage: /alias [usage | reset [provider/model]]", "error"); return; }
      if (target && !configuredTargets(config.roles).includes(target)) { commandCtx.ui.notify(`model-alias: ${target} is not in any alias chain`, "error"); return; }
      let cleared: string[] = [];
      await updateState(statePaths, (state) => { cleared = clearCooldowns(state, target); });
      await appendEvent(statePaths, { type: "reset", target: target ?? "all", cleared, timestamp: Date.now() });
      commandCtx.ui.notify(cleared.length ? `model-alias: cleared cooldowns for ${cleared.join(", ")}` : "model-alias: no cooldowns to clear", "info");
    },
  });

  pi.on("session_shutdown", () => { clearWatchdog(); disposeClaudeEvents?.(); disposeClaudeEvents = undefined; requiredRegistration?.dispose(); requiredRegistration = undefined; ctx = undefined; });
}
