import { CustomEditor, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

import { readFileSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import { homedir } from "node:os";
import { join } from "node:path";

import { DEFAULT_USAGE_SETTINGS, formatStatusLineForWidth, parseStatuslineConfig, usageWindows } from "./statusline-format.js";
import { parseConfig } from "../model-alias/model-alias-core.js";

const configFile = join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "statusline.json");
let usageSettings = DEFAULT_USAGE_SETTINGS;
// Model-alias owns both routing limits and shared display pacing settings.
const aliasConfigFile = process.env.PI_MODEL_ALIAS_MAP || join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "model-alias.json");
let aliasSettings: ReturnType<typeof parseConfig>["settings"] = { switchAboveUsedPercent: 95 };

// Same location model-alias writes; the footer only reads it, and at most once every few seconds.
const aliasStateFile = join(
  process.env.PI_MODEL_ALIAS_STATE_DIR || join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "state", "model-alias"),
  "state.json",
);
let cachedUsage: { at: number; usage: Record<string, any> } = { at: 0, usage: {} };

function providerUsage(provider: string | undefined) {
  if (!provider) return [];
  const now = Date.now();
  if (now - cachedUsage.at > 5000) {
    try {
      cachedUsage = { at: now, usage: JSON.parse(readFileSync(aliasStateFile, "utf8")).usage ?? {} };
    } catch {
      cachedUsage = { at: now, usage: {} };
    }
  }
  return usageWindows(cachedUsage.usage[provider], now, usageSettings, aliasSettings);
}

function contextPercent(ctx: any): number {
  const percent = ctx.getContextUsage()?.percent;
  return typeof percent === "number" && Number.isFinite(percent) ? Math.max(0, Math.min(100, Math.round(percent))) : 0;
}

function contextWindow(ctx: any): number {
  const window = ctx.getContextUsage()?.contextWindow;
  return typeof window === "number" && Number.isFinite(window) && window > 0 ? window : 0;
}

const LIGHT_THEMES = new Set(["light", "catppuccin-latte"]);

function paletteName(ctx: any): "dark" | "light" {
  return LIGHT_THEMES.has(ctx.ui.theme?.name ?? "") ? "light" : "dark";
}

function sessionUsage(ctx: any): { inputTokens: number; outputTokens: number; costUsd: number } {
  const totals = { input: 0, output: 0, cost: 0 };

  const addUsage = (usage: any) => {
    if (!usage) return;
    totals.input += usage.input ?? 0;
    totals.output += usage.output ?? 0;
    totals.cost += usage.cost?.total ?? 0;
  };

  for (const entry of ctx.sessionManager.getEntries()) {
    if (entry.type === "message" && entry.message.role === "assistant") {
      addUsage(entry.message.usage);
    } else if (entry.type === "message" && entry.message.role === "toolResult") {
      addUsage(entry.message.usage);
    } else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
      addUsage(entry.usage);
    }
  }

  return { inputTokens: totals.input, outputTokens: totals.output, costUsd: totals.cost };
}

// Entry id of the last assistant message at the moment the model was switched; a routed model
// recorded on that message answered for the previous selection, so it is not shown.
let staleAssistantId: string | undefined;

function routedModel(ctx: any): { provider: string; model: string } | undefined {
  const selected = ctx.model;
  if (!selected) return undefined;

  const branch = ctx.sessionManager.getBranch();
  for (let i = branch.length - 1; i >= 0; i--) {
    const message = branch[i].type === "message" ? branch[i].message : undefined;
    if (message?.role !== "assistant") continue;
    if (branch[i].id === staleAssistantId) return undefined;
    if (message.provider === selected.provider && message.model === selected.id) return undefined;
    return { provider: message.provider, model: message.model };
  }
  return undefined;
}

function installFooter(ctx: any): void {
  const provider = ctx.model?.provider;
  const model =
    provider === "alias" ? ctx.model.id : (ctx.model?.displayName ?? ctx.model?.name ?? ctx.model?.id ?? "Pi");

  ctx.ui.setFooter((tui: any, _theme: any, footerData: any) => ({
    dispose: footerData.onBranchChange(() => tui.requestRender()),
    invalidate() {},
    render(width: number) {
      const usage = sessionUsage(ctx);
      const routed = routedModel(ctx);
      return [
        formatStatusLineForWidth(
          {
            model,
            provider,
            routed,
            usage: providerUsage(routed?.provider ?? provider),
            usageSettings,
            cwd: ctx.cwd,
            branch: footerData.getGitBranch(),
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            costUsd: usage.costUsd,
            contextPercent: contextPercent(ctx),
            contextWindow: contextWindow(ctx),
            palette: paletteName(ctx),
          },
          width,
        ),
      ];
    },
  }));
}

export default function (pi: ExtensionAPI) {
  let editorFactory: ReturnType<typeof ctxEditorFactory> | undefined;
  let activeEditor: { invalidate(): void } | undefined;
  let requestEditorRender: (() => void) | undefined;

  function ctxEditorFactory(ctx: any) {
    const previous = ctx.ui.getEditorComponent();
    return (tui: any, theme: any, keybindings: any) => {
      const editor = previous?.(tui, theme, keybindings) ?? new CustomEditor(tui, theme, keybindings);
      const render = editor.render.bind(editor);
      editor.render = (width: number) => {
        const lines = render(width);
        const name = stripVTControlCharacters(pi.getSessionName() ?? "").replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trim();
        if (!name || width < 12 || lines.length === 0) return lines;
        const label = truncateToWidth(name, Math.min(60, width - 6), "…");
        const prefixWidth = width - visibleWidth(label) - 2;
        const top = truncateToWidth(lines[0], prefixWidth, "");
        return [top + ctx.ui.theme.fg("muted", ` ${label} `), ...lines.slice(1)];
      };
      activeEditor = editor;
      requestEditorRender = () => tui.requestRender();
      return editor;
    };
  }

  pi.on("session_info_changed", () => {
    activeEditor?.invalidate();
    requestEditorRender?.();
  });
  pi.on("session_shutdown", () => {
    activeEditor = undefined;
    requestEditorRender = undefined;
  });
  pi.on("session_start", (_event, ctx) => {
    if (ctx.hasUI && (!editorFactory || ctx.ui.getEditorComponent() !== editorFactory)) {
      editorFactory = ctxEditorFactory(ctx);
      ctx.ui.setEditorComponent(editorFactory);
    }
    staleAssistantId = undefined;
    usageSettings = DEFAULT_USAGE_SETTINGS;
    try {
      usageSettings = parseStatuslineConfig(JSON.parse(readFileSync(configFile, "utf8"))).usage;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        ctx.ui.notify(`statusline: ${configFile}: ${error instanceof Error ? error.message : String(error)}; using defaults`, "warning");
      }
    }
    aliasSettings = { switchAboveUsedPercent: 95 };
    try {
      aliasSettings = parseConfig(JSON.parse(readFileSync(aliasConfigFile, "utf8"))).settings;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        ctx.ui.notify(`statusline: ${aliasConfigFile}: ${error instanceof Error ? error.message : String(error)}; using default pacing`, "warning");
      }
    }
    installFooter(ctx);
  });
  pi.on("turn_end", (_event, ctx) => installFooter(ctx));
  pi.on("model_select", (_event, ctx) => {
    const branch = ctx.sessionManager.getBranch();
    staleAssistantId = branch.findLast((entry: any) => entry.type === "message" && entry.message?.role === "assistant")?.id;
    installFooter(ctx);
  });
}
