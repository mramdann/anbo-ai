import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import { modelLabel } from "./chatItems";

/** A model Claude Code offers, as its own model menu lists it. */
export type ModelChoice = {
  /** What `/model <value>` takes. */
  value: string;
  /** The model it resolves to, such as "claude-opus-5-5". */
  model: string;
  label: string;
  description: string;
  /** Listed under "Show more" rather than at the top. */
  more: boolean;
  /** Effort levels this model takes, in order. */
  efforts: string[];
};

/** A slash command or skill Claude Code lists. */
export type CommandChoice = { name: string; description: string; hint: string };

export type ClaudeCatalog = {
  models: ModelChoice[];
  commands: CommandChoice[];
};

/** Used until Claude Code answers, or when it cannot. */
export const FALLBACK_MODELS: ModelChoice[] = [
  {
    value: "opus",
    model: "claude-opus-5-5",
    label: "Opus 5.5",
    description: "",
    more: false,
    efforts: ["low", "medium", "high", "xhigh", "max"],
  },
  {
    value: "sonnet",
    model: "claude-sonnet-5-5",
    label: "Sonnet 5.5",
    description: "",
    more: false,
    efforts: ["low", "medium", "high", "xhigh", "max"],
  },
  {
    value: "haiku",
    model: "claude-haiku-5-5",
    label: "Haiku 5.5",
    description: "",
    more: false,
    efforts: ["low", "medium", "high", "xhigh", "max"],
  },
];

export const EFFORT_LABELS: Record<string, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};

export function effortLabel(level: string | undefined): string | null {
  if (!level) return null;
  return EFFORT_LABELS[level] ?? level;
}

let pending: Promise<ClaudeCatalog> | null = null;
let known: ClaudeCatalog | null = null;

const FALLBACK: ClaudeCatalog = { models: FALLBACK_MODELS, commands: [] };

/**
 * The models and commands Claude Code lists, asked once per app run (Claude
 * Code answers in about two seconds without calling a model, and the backend
 * keeps the answer for hours).
 */
export function loadClaudeCatalog(): Promise<ClaudeCatalog> {
  if (known) return Promise.resolve(known);
  pending ??= invoke<ClaudeCatalog>("anbo_claude_models", { accountDir: null })
    .then((catalog) => {
      known = {
        models: catalog.models.length ? catalog.models : FALLBACK_MODELS,
        commands: catalog.commands ?? [],
      };
      return known;
    })
    .catch(() => {
      pending = null;
      return FALLBACK;
    });
  return pending;
}

/** Claude's models and commands, starting from a fallback while they load. */
export function useClaudeCatalog(on: boolean): ClaudeCatalog & {
  loading: boolean;
} {
  const [catalog, setCatalog] = useState<ClaudeCatalog | null>(known);
  useEffect(() => {
    if (!on || known) {
      if (known) setCatalog(known);
      return;
    }
    let live = true;
    void loadClaudeCatalog().then((next) => {
      if (live) setCatalog(next);
    });
    return () => {
      live = false;
    };
  }, [on]);
  return { ...(catalog ?? FALLBACK), loading: on && !catalog };
}

/**
 * The choice the agent runs now. "Default" stands for another model, so it
 * is only the answer when nothing more exact matches.
 */
export function currentChoice(
  models: ModelChoice[],
  model: string | undefined,
): ModelChoice | null {
  if (!model) return null;
  const bare = model.replace(/\[1m\]$/, "");
  const label = modelLabel(model)?.replace(/ 1M$/, "");
  const real = models.filter((choice) => choice.value !== "default");
  return (
    real.find((choice) => choice.model === bare || choice.value === bare) ??
    real.find(
      (choice) => choice.label === model || (!!label && choice.label === label),
    ) ??
    real.find((choice) => !!choice.model && bare.startsWith(choice.model)) ??
    null
  );
}

/** Choices whose name or description holds every word of `query`. */
export function filterChoices(
  models: ModelChoice[],
  query: string,
): ModelChoice[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return models;
  return models.filter((choice) => {
    const text =
      `${choice.label} ${choice.value} ${choice.model} ${choice.description}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
}
