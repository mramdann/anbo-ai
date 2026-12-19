import { cn } from "@/lib/utils";
import { AgentIcon } from "@/modules/agents/lib/agentIcon";
import {
  ArrowDown01Icon,
  FlashIcon,
  Loading03Icon,
  Search01Icon,
  StarIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { modelLabel } from "./chatItems";
import {
  agyModelId,
  currentChoice,
  EFFORT_LABELS,
  effortLabel,
  filterChoices,
  type ModelChoice,
  useClaudeCatalog,
  useCliCatalog,
} from "./modelChoices";
import type { ThreadAgent } from "./threadInput";

const FAVORITES_KEY = "anbo:thread-model-favorites";
const SEEN_KEY = "anbo:thread-models-seen";

function readList(key: string): string[] | null {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? "null");
    return Array.isArray(value)
      ? value.filter((v) => typeof v === "string")
      : null;
  } catch {
    return null;
  }
}

function writeList(key: string, list: string[]) {
  try {
    localStorage.setItem(key, JSON.stringify(list.slice(0, 200)));
  } catch {}
}

/**
 * Models the user starred, and models Claude lists that the picker had not
 * shown before ("New"). The first list seen counts as known.
 */
function useModelMarks(models: ModelChoice[]) {
  const [favorites, setFavorites] = useState<string[]>(
    () => readList(FAVORITES_KEY) ?? [],
  );
  const [fresh, setFresh] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    if (!models.length) return;
    const values = models.map((model) => model.value);
    const seen = readList(SEEN_KEY);
    if (seen) {
      const known = new Set(seen);
      setFresh(new Set(values.filter((value) => !known.has(value))));
    }
    writeList(SEEN_KEY, [...new Set([...(seen ?? []), ...values])]);
  }, [models]);
  const toggle = (value: string) =>
    setFavorites((list) => {
      const next = list.includes(value)
        ? list.filter((v) => v !== value)
        : [...list, value];
      writeList(FAVORITES_KEY, next);
      return next;
    });
  return { favorites, fresh, toggle };
}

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
  menu = null,
  onCommand,
  signal,
  alsoTo = [],
  onAlsoTo,
  onOpencodeModel,
}: {
  agent: ThreadAgent;
  model?: string;
  effort?: string;
  /** Closes the agent's own model menu, when its terminal shows one. */
  menu?: (() => Promise<boolean>) | null;
  /** A shortcut: open the picker, or step the effort down or up. */
  signal?: { kind: "open" | "down" | "up"; at: number } | null;
  /** The agent waits in its terminal; a command now would land there. */
  disabled: boolean;
  onCommand: (command: string) => void;
  /** Models the next message also goes to, each in a new thread and worktree
   *  (Shift+click a model, as in T3). */
  alsoTo?: string[];
  onAlsoTo?: (models: string[]) => void;
  /** OpenCode takes a model only through its own dialog: picks it there. */
  onOpencodeModel?: (label: string) => void;
}) {
  const [open, setOpen] = useState(false);
  // Codex's model list is its own terminal menu: a second press closes it.
  const toggleMenu = () => {
    if (menu) void menu();
    else if (!disabled) onCommand("/model");
  };
  const box = useRef<HTMLDivElement>(null);
  const chip = useRef<HTMLButtonElement>(null);
  const claude = agent === "claude";
  // OpenCode and Antigravity list their models from the CLI; the list is
  // asked at once, so the chip can name the model the footer shows.
  const listed = agent === "opencode" || agent === "antigravity" ? agent : null;
  // Codex alone keeps its own terminal menu.
  const picker = claude || !!listed;
  const claudeCatalog = useClaudeCatalog(claude && open);
  const cliCatalog = useCliCatalog(listed);
  const { models, loading } = listed ? cliCatalog : claudeCatalog;
  const current = picker ? currentChoice(models, model) : null;
  const label = current?.label ?? modelLabel(model) ?? "Model";

  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) chip.current?.focus({ preventScroll: true });
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: only a new shortcut acts
  useEffect(() => {
    if (!signal) return;
    if (signal.kind === "open") {
      if (picker) setOpen(true);
      else toggleMenu();
      return;
    }
    if (!picker || disabled || !current?.efforts.length) return;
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
          if (picker) setOpen((value) => !value);
          else toggleMenu();
        }}
        aria-expanded={picker ? open : !!menu}
        aria-haspopup={picker ? "dialog" : "menu"}
        title={
          picker
            ? "Model and reasoning (Ctrl+Shift+M; effort Ctrl+Shift+, and .)"
            : menu
              ? "Close the model menu (Esc)"
              : "Model and reasoning (Ctrl+Shift+M): Codex shows its own menu here"
        }
        className="inline-flex h-7 min-w-0 items-center gap-1.5 rounded-md px-2 text-chrome text-muted-foreground hover:bg-accent hover:text-foreground"
      >
        <AgentIcon agent={agent} size={13} />
        <span className="min-w-0 truncate text-foreground/90">{label}</span>
        {effort ? (
          <span className="shrink-0 text-muted-foreground">
            · {effortLabel(effort)}
          </span>
        ) : null}
        <HugeiconsIcon icon={ArrowDown01Icon} size={11} />
      </button>
      {open && picker ? (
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
          onModel={(choice) => {
            close(true);
            if (agent === "opencode") onOpencodeModel?.(choice.label);
            else if (agent === "antigravity")
              onCommand(`/model ${agyModelId(choice, effort)}`);
            else onCommand(`/model ${choice.value}`);
          }}
          note={
            agent === "opencode"
              ? "OpenCode keeps what you pick for its next sessions too. Its own /models dialog opens for a moment."
              : agent === "antigravity"
                ? "Antigravity keeps what you pick as its default model."
                : undefined
          }
          fast={claude}
          onClose={() => close(true)}
          alsoTo={alsoTo}
          onAlsoTo={onAlsoTo}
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
  onModel,
  onClose,
  note,
  fast,
  alsoTo = [],
  onAlsoTo,
}: {
  models: ModelChoice[];
  loading: boolean;
  current: ModelChoice | null;
  effort?: string;
  disabled: boolean;
  onPick: (command: string) => void;
  onModel: (choice: ModelChoice) => void;
  onClose: () => void;
  /** The line under the lists; Claude's when left out. */
  note?: string;
  /** Claude's Fast mode button. */
  fast: boolean;
  alsoTo?: string[];
  onAlsoTo?: (models: string[]) => void;
}) {
  const [query, setQuery] = useState("");
  const [more, setMore] = useState(false);
  const marks = useModelMarks(models);
  const [active, setActive] = useState(0);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);

  useEffect(() => {
    search.current?.focus({ preventScroll: true });
  }, []);

  const shown = useMemo(() => {
    const found = filterChoices(models, query);
    // Starred models first, in the order Claude lists them.
    const starred = found.filter((choice) =>
      marks.favorites.includes(choice.value),
    );
    const rest = found.filter(
      (choice) => !marks.favorites.includes(choice.value),
    );
    const ordered = [...starred, ...rest];
    // A search looks through every model; otherwise the rest wait behind
    // "Show more", unless the current one is starred or among them.
    if (query.trim() || more) return ordered;
    return ordered.filter(
      (choice) =>
        !choice.more ||
        choice === current ||
        marks.favorites.includes(choice.value),
    );
  }, [models, query, more, current, marks.favorites]);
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
    onModel(choice);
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
                  onClick={(event) => {
                    // Shift+click: the next message also goes to this model,
                    // in a thread of its own.
                    if (event.shiftKey && onAlsoTo && choice !== current) {
                      if (!/^[\w.-]+$/.test(choice.value)) return;
                      onAlsoTo(
                        alsoTo.includes(choice.value)
                          ? alsoTo.filter((value) => value !== choice.value)
                          : [...alsoTo, choice.value].slice(0, 4),
                      );
                      return;
                    }
                    pickModel(choice);
                  }}
                  onMouseEnter={() => setActive(at)}
                  className={cn(
                    "flex w-full min-w-0 items-start gap-2 rounded-md px-2 py-1.5 text-left",
                    at === active ? "bg-accent" : "hover:bg-accent/60",
                  )}
                >
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="flex min-w-0 items-center gap-1.5 truncate text-chrome text-foreground">
                      <span className="truncate">{choice.label}</span>
                      {marks.fresh.has(choice.value) ? (
                        <span className="shrink-0 rounded bg-primary/15 px-1 text-note text-primary">
                          New
                        </span>
                      ) : null}
                    </span>
                    {choice.description ? (
                      <span className="truncate text-note text-muted-foreground">
                        {choice.description}
                      </span>
                    ) : null}
                  </span>
                  {/* biome-ignore lint/a11y/useSemanticElements: a button cannot sit inside the option's button */}
                  <span
                    role="button"
                    tabIndex={-1}
                    aria-label={
                      marks.favorites.includes(choice.value)
                        ? `Unstar ${choice.label}`
                        : `Star ${choice.label}`
                    }
                    title={
                      marks.favorites.includes(choice.value)
                        ? "Starred: listed first"
                        : "Star: list it first"
                    }
                    onClick={(event) => {
                      event.stopPropagation();
                      marks.toggle(choice.value);
                    }}
                    onKeyDown={() => {}}
                    className={cn(
                      "mt-0.5 grid size-4 shrink-0 place-items-center rounded hover:bg-accent",
                      marks.favorites.includes(choice.value)
                        ? "text-amber-400"
                        : "text-muted-foreground/50",
                    )}
                  >
                    <HugeiconsIcon icon={StarIcon} size={11} />
                  </span>
                  {alsoTo.includes(choice.value) ? (
                    <span
                      title="The next message also goes to this model"
                      className="mt-0.5 shrink-0 rounded bg-primary/15 px-1 text-note text-primary"
                    >
                      + also
                    </span>
                  ) : null}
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
                {query.trim()
                  ? `No model matches "${query}".`
                  : loading
                    ? "Asking the agent for its models..."
                    : "The agent listed no models."}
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
            {onAlsoTo ? (
              <p className="px-2 pt-1 pb-0.5 text-note text-muted-foreground">
                Shift+click: the next message also goes to that model, in a new
                thread and worktree of its own.
              </p>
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
      <div className="flex items-center gap-2 border-border/60 border-t px-3 py-1.5 text-note text-muted-foreground">
        <span className="min-w-0 flex-1">
          {disabled
            ? "The agent waits for an answer first."
            : (note ??
              "Claude Code keeps what you pick as its default for new sessions (Max: this session only).")}
        </span>
        {fast ? (
          <button
            type="button"
            disabled={disabled}
            onClick={() => onPick("/fast")}
            title="Fast mode: faster answers from the same model, billed as usage credits where your plan has them. /fast turns it on or off."
            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border/70 px-1.5 py-0.5 text-foreground hover:bg-accent disabled:opacity-40"
          >
            <HugeiconsIcon icon={FlashIcon} size={11} />
            Fast mode
          </button>
        ) : null}
      </div>
    </div>
  );
}
