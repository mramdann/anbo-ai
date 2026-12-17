import { cn } from "@/lib/utils";
import { AgentIcon } from "@/modules/agents/lib/agentIcon";
import {
  ArrowDown01Icon,
  Loading03Icon,
  Search01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { modelLabel } from "./chatItems";
import {
  currentChoice,
  EFFORT_LABELS,
  effortLabel,
  filterChoices,
  type ModelChoice,
  useClaudeCatalog,
} from "./modelChoices";
import type { ThreadAgent } from "./threadInput";

/**
 * The model and effort chip of a thread's composer and its picker, laid out
 * as T3's: models with a search on the left, the chosen model's reasoning
 * effort on the right. A pick is typed as the CLI's own command, so the
 * agent never leaves the thread. Codex takes no model name with `/model`, so
 * its own menu opens, and the thread shows that menu as a card.
 */
export function ModelPicker({
  agent,
  model,
  effort,
  disabled,
  onCommand,
  signal,
}: {
  agent: ThreadAgent;
  model?: string;
  effort?: string;
  /** A shortcut: open the picker, or step the effort down or up. */
  signal?: { kind: "open" | "down" | "up"; at: number } | null;
  /** The agent waits in its terminal; a command now would land there. */
  disabled: boolean;
  onCommand: (command: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const chip = useRef<HTMLButtonElement>(null);
  const claude = agent === "claude";
  const { models, loading } = useClaudeCatalog(claude && open);
  const current = claude ? currentChoice(models, model) : null;
  const label = current?.label ?? modelLabel(model) ?? "Model";

  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) chip.current?.focus({ preventScroll: true });
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: only a new shortcut acts
  useEffect(() => {
    if (!signal) return;
    if (signal.kind === "open") {
      if (claude) setOpen(true);
      else if (!disabled) onCommand("/model");
      return;
    }
    if (!claude || disabled || !current?.efforts.length) return;
    const at = effort ? current.efforts.indexOf(effort) : -1;
    const next =
      current.efforts[
        Math.max(
          0,
          Math.min(
            current.efforts.length - 1,
            (at < 0 ? current.efforts.indexOf("high") : at) +
              (signal.kind === "up" ? 1 : -1),
          ),
        )
      ];
    if (next && next !== effort) onCommand(`/effort ${next}`);
  }, [signal]);

  useEffect(() => {
    if (!open) return;
    const away = (event: PointerEvent) => {
      if (!box.current?.contains(event.target as Node)) setOpen(false);
    };
    window.addEventListener("pointerdown", away, true);
    return () => window.removeEventListener("pointerdown", away, true);
  }, [open]);

  return (
    <div ref={box} className="relative">
      <button
        ref={chip}
        type="button"
        onClick={() => {
          if (claude) setOpen((value) => !value);
          else if (!disabled) onCommand("/model");
        }}
        aria-expanded={claude ? open : undefined}
        aria-haspopup={claude ? "dialog" : undefined}
        title={
          claude
            ? "Model and reasoning (Ctrl+Shift+M; effort Ctrl+Shift+, and .)"
            : "Model and reasoning (Ctrl+Shift+M): Codex shows its own menu here"
        }
        className="inline-flex h-7 min-w-0 items-center gap-1.5 rounded-md px-2 text-chrome text-muted-foreground hover:bg-accent hover:text-foreground"
      >
        <AgentIcon agent={agent} size={13} />
        <span className="min-w-0 truncate text-foreground/90">{label}</span>
        {effort ? <span>{effortLabel(effort)}</span> : null}
        <HugeiconsIcon icon={ArrowDown01Icon} size={11} />
      </button>
      {open && claude ? (
        <ClaudePicker
          models={models}
          loading={loading}
          current={current}
          effort={effort}
          disabled={disabled}
          onPick={(command) => {
            close(true);
            onCommand(command);
          }}
          onClose={() => close(true)}
        />
      ) : null}
    </div>
  );
}

function ClaudePicker({
  models,
  loading,
  current,
  effort,
  disabled,
  onPick,
  onClose,
}: {
  models: ModelChoice[];
  loading: boolean;
  current: ModelChoice | null;
  effort?: string;
  disabled: boolean;
  onPick: (command: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [more, setMore] = useState(false);
  const [active, setActive] = useState(0);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);

  useEffect(() => {
    search.current?.focus({ preventScroll: true });
  }, []);

  const shown = useMemo(() => {
    const found = filterChoices(models, query);
    // A search looks through every model; otherwise the rest wait behind
    // "Show more", unless the current one is among them.
    if (query.trim() || more) return found;
    return found.filter((choice) => !choice.more || choice === current);
  }, [models, query, more, current]);
  const hidden = !query.trim() && !more && models.some((m) => m.more);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new search starts at the top
  useEffect(() => {
    setActive(0);
  }, [query, more]);

  useEffect(() => {
    list.current
      ?.querySelector<HTMLElement>(`[data-at="${active}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const pickModel = (choice: ModelChoice) => {
    if (disabled || choice === current) return onClose();
    onPick(`/model ${choice.value}`);
  };

  const efforts = current?.efforts ?? [];

  return (
    <div
      role="dialog"
      data-model-picker=""
      aria-label="Model and reasoning"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onClose();
          return;
        }
        if (event.ctrlKey && /^[1-9]$/.test(event.key)) {
          const choice = shown[Number(event.key) - 1];
          if (choice) {
            event.preventDefault();
            pickModel(choice);
          }
        }
      }}
      className="absolute right-0 bottom-full z-30 mb-1 flex w-[34rem] max-w-[calc(100vw-2rem)] flex-col overflow-hidden rounded-xl border border-border/70 bg-popover shadow-xl"
    >
      <div className="flex min-h-0">
        <div className="flex min-w-0 flex-1 flex-col border-border/60 border-r">
          <label className="flex items-center gap-2 border-border/60 border-b px-3 py-2">
            <HugeiconsIcon
              icon={Search01Icon}
              size={13}
              className="shrink-0 text-muted-foreground"
            />
            <input
              ref={search}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "ArrowDown") {
                  event.preventDefault();
                  setActive((at) => Math.min(at + 1, shown.length - 1));
                } else if (event.key === "ArrowUp") {
                  event.preventDefault();
                  setActive((at) => Math.max(at - 1, 0));
                } else if (event.key === "Enter") {
                  event.preventDefault();
                  const choice = shown[active];
                  if (choice) pickModel(choice);
                }
              }}
              placeholder="Search models..."
              aria-label="Search models"
              className="min-w-0 flex-1 bg-transparent text-chrome text-foreground outline-none placeholder:text-muted-foreground"
            />
            {loading ? (
              <HugeiconsIcon
                icon={Loading03Icon}
                size={12}
                className="shrink-0 text-muted-foreground motion-safe:animate-spin"
              />
            ) : null}
          </label>
          <div
            ref={list}
            role="listbox"
            aria-label="Models"
            className="panel-scrollbar flex max-h-80 flex-col gap-0.5 overflow-y-auto p-1"
          >
            {shown.map((choice, at) => {
              const chosen = choice === current;
              return (
                <button
                  key={choice.value}
                  type="button"
                  role="option"
                  aria-selected={chosen}
                  data-at={at}
                  onClick={() => pickModel(choice)}
                  onMouseEnter={() => setActive(at)}
                  className={cn(
                    "flex w-full min-w-0 items-start gap-2 rounded-md px-2 py-1.5 text-left",
                    at === active ? "bg-accent" : "hover:bg-accent/60",
                  )}
                >
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate text-chrome text-foreground">
                      {choice.label}
                    </span>
                    {choice.description ? (
                      <span className="truncate text-note text-muted-foreground">
                        {choice.description}
                      </span>
                    ) : null}
                  </span>
                  {chosen ? (
                    <HugeiconsIcon
                      icon={Tick02Icon}
                      size={13}
                      className="mt-0.5 shrink-0 text-foreground"
                    />
                  ) : at < 9 ? (
                    <span className="mt-0.5 shrink-0 font-mono text-note text-muted-foreground/70">
                      Ctrl+{at + 1}
                    </span>
                  ) : null}
                </button>
              );
            })}
            {!shown.length ? (
              <p className="px-2 py-3 text-chrome text-muted-foreground">
                No model matches "{query}".
              </p>
            ) : null}
            {hidden ? (
              <button
                type="button"
                onClick={() => setMore(true)}
                className="rounded-md px-2 py-1.5 text-left text-chrome text-muted-foreground hover:bg-accent/60 hover:text-foreground"
              >
                Show more
              </button>
            ) : null}
          </div>
        </div>
        <div className="flex w-44 shrink-0 flex-col p-1">
          <div className="flex flex-col px-2 pt-1.5 pb-1">
            <span className="text-note text-muted-foreground">Reasoning</span>
            <span className="truncate text-chrome text-foreground">
              {current?.label ?? "Current model"}
            </span>
          </div>
          {efforts.length ? (
            <fieldset
              aria-label="Reasoning effort"
              className="m-0 min-w-0 border-0 p-0"
            >
              {efforts.map((level) => {
                const chosen = effort === level;
                return (
                  <button
                    key={level}
                    type="button"
                    aria-pressed={chosen}
                    onClick={() => {
                      if (disabled || chosen) return onClose();
                      onPick(`/effort ${level}`);
                    }}
                    className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-chrome hover:bg-accent/60"
                  >
                    <span className="flex-1">
                      {EFFORT_LABELS[level] ?? level}
                    </span>
                    {chosen ? (
                      <HugeiconsIcon icon={Tick02Icon} size={13} />
                    ) : null}
                  </button>
                );
              })}
            </fieldset>
          ) : (
            <p className="px-2 py-1 text-note text-muted-foreground">
              {current
                ? `${current.label} has no effort levels.`
                : "Pick a model to see its effort levels."}
            </p>
          )}
        </div>
      </div>
      <p className="border-border/60 border-t px-3 py-1.5 text-note text-muted-foreground">
        {disabled
          ? "The agent waits for an answer first."
          : "Claude Code keeps what you pick as its default for new sessions (Max: this session only)."}
      </p>
    </div>
  );
}
