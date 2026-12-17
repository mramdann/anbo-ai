import { cn } from "@/lib/utils";
import {
  ArrowDown01Icon,
  CheckmarkCircle02Icon,
  Edit02Icon,
  LockIcon,
  NoteIcon,
  Shield01Icon,
  ShieldEnergyIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useEffect, useRef, useState } from "react";
import type { ClaudeMode } from "./terminalPrompt";
import type { ThreadAgent } from "./threadInput";

type ModeChoice = {
  mode: string;
  label: string;
  hint: string;
  icon: typeof Shield01Icon;
};

const CLAUDE_MODES: ModeChoice[] = [
  {
    mode: "default",
    label: "Ask",
    hint: "Asks before it edits files or runs commands",
    icon: Shield01Icon,
  },
  {
    mode: "acceptEdits",
    label: "Accept edits",
    hint: "Edits files without asking; asks before commands",
    icon: Edit02Icon,
  },
  {
    mode: "plan",
    label: "Plan",
    hint: "Reads and plans; changes nothing",
    icon: NoteIcon,
  },
  {
    mode: "bypassPermissions",
    label: "Full access",
    hint: "Runs everything without asking",
    icon: ShieldEnergyIcon,
  },
];

const AUTO: ModeChoice = {
  mode: "auto",
  label: "Auto",
  hint: "Claude decides what needs asking",
  icon: CheckmarkCircle02Icon,
};

const CODEX_MODES: Record<string, ModeChoice> = {
  "read-only": {
    mode: "read-only",
    label: "Read only",
    hint: "Reads; asks before every change",
    icon: LockIcon,
  },
  auto: {
    mode: "auto",
    label: "Auto",
    hint: "Works in this folder; asks to go outside it",
    icon: Shield01Icon,
  },
  "full-access": {
    mode: "full-access",
    label: "Full access",
    hint: "Runs everything without asking",
    icon: ShieldEnergyIcon,
  },
};

/**
 * What the agent may do without asking, and a way to change it from the
 * thread, as T3's permissions control. Claude's mode steps with Shift+Tab in
 * its terminal; Codex picks it in its own `/permissions` menu, which the
 * thread shows as a card.
 */
export function PermissionPicker({
  agent,
  mode,
  disabled,
  onClaudeMode,
  onCommand,
  signal,
}: {
  agent: ThreadAgent;
  /** A shortcut asked to open the picker. */
  signal?: number;
  mode?: string;
  /** The agent works or waits: a key now would land in that. */
  disabled: boolean;
  onClaudeMode: (mode: ClaudeMode) => Promise<boolean>;
  onCommand: (command: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const claude = agent === "claude";
  const choices = claude
    ? mode === "auto"
      ? [...CLAUDE_MODES, AUTO]
      : CLAUDE_MODES
    : Object.values(CODEX_MODES);
  const current = choices.find((choice) => choice.mode === mode);

  useEffect(() => {
    if (!open) return;
    const away = (event: PointerEvent) => {
      if (!box.current?.contains(event.target as Node)) setOpen(false);
    };
    window.addEventListener("pointerdown", away, true);
    return () => window.removeEventListener("pointerdown", away, true);
  }, [open]);

  // The menu takes the focus on the mode in use, so the keys work in it.
  useEffect(() => {
    if (!open) return;
    const items = menu.current?.querySelectorAll<HTMLButtonElement>(
      "[role=menuitemradio]",
    );
    const chosen = menu.current?.querySelector<HTMLButtonElement>(
      "[aria-checked=true]",
    );
    (chosen ?? items?.[0])?.focus({ preventScroll: true });
  }, [open]);

  /** Closes the menu and gives the focus back to the message box. */
  const close = () => {
    setOpen(false);
    const composer = box.current
      ?.closest("[data-agent-thread]")
      ?.querySelector<HTMLTextAreaElement>("[data-thread-composer]");
    (composer ?? trigger.current)?.focus({ preventScroll: true });
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: only a new shortcut acts
  useEffect(() => {
    if (!signal) return;
    if (claude) setOpen((value) => !value);
    else if (!disabled) onCommand("/permissions");
  }, [signal]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new mode clears the note
  useEffect(() => {
    setNote(null);
  }, [mode]);

  return (
    <div ref={box} className="relative">
      <button
        ref={trigger}
        type="button"
        onClick={() => {
          if (claude) {
            setNote(null);
            setOpen((value) => !value);
          } else if (!disabled) onCommand("/permissions");
        }}
        aria-expanded={claude ? open : undefined}
        aria-haspopup={claude ? "menu" : undefined}
        title={
          claude
            ? "What Claude may do without asking (Ctrl+Shift+A)"
            : "What Codex may do without asking (Ctrl+Shift+A): Codex shows its own menu here"
        }
        className={cn(
          "inline-flex h-7 min-w-0 items-center gap-1.5 rounded-md px-2 text-chrome hover:bg-accent hover:text-foreground",
          mode === "bypassPermissions" || mode === "full-access"
            ? "text-amber-500"
            : "text-muted-foreground",
        )}
      >
        <HugeiconsIcon icon={current?.icon ?? Shield01Icon} size={13} />
        <span className="truncate">{current?.label ?? "Permissions"}</span>
        <HugeiconsIcon icon={ArrowDown01Icon} size={11} />
      </button>
      {open && claude ? (
        <div
          ref={menu}
          role="menu"
          aria-label="Permissions"
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              close();
              return;
            }
            if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
            event.preventDefault();
            const items = [
              ...(menu.current?.querySelectorAll<HTMLButtonElement>(
                "[role=menuitemradio]",
              ) ?? []),
            ];
            const at = items.indexOf(
              document.activeElement as HTMLButtonElement,
            );
            const next =
              (at + (event.key === "ArrowDown" ? 1 : -1) + items.length) %
              items.length;
            items[next]?.focus();
          }}
          className="absolute bottom-full left-0 z-30 mb-1 w-72 rounded-xl border border-border/70 bg-popover p-1 shadow-xl"
        >
          {choices.map((choice) => {
            const chosen = choice.mode === mode;
            return (
              <button
                key={choice.mode}
                type="button"
                role="menuitemradio"
                aria-checked={chosen}
                disabled={busy}
                onClick={async () => {
                  if (chosen) return close();
                  if (disabled) {
                    setNote("Claude is busy. Change the mode when it stops.");
                    return;
                  }
                  setBusy(true);
                  const ok = await onClaudeMode(choice.mode as ClaudeMode);
                  setBusy(false);
                  if (ok) close();
                  else
                    setNote(
                      choice.mode === "bypassPermissions"
                        ? "This session does not offer Full access. Start Claude with it to use it."
                        : "Claude's terminal does not show its mode now. Try again when it waits for you.",
                    );
                }}
                className="flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent/60 disabled:opacity-60"
              >
                <HugeiconsIcon
                  icon={choice.icon}
                  size={14}
                  className="mt-0.5 shrink-0 text-muted-foreground"
                />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="text-chrome text-foreground">
                    {choice.label}
                  </span>
                  <span className="text-note text-muted-foreground">
                    {choice.hint}
                  </span>
                </span>
                {chosen ? (
                  <HugeiconsIcon
                    icon={Tick02Icon}
                    size={13}
                    className="mt-0.5 shrink-0"
                  />
                ) : null}
              </button>
            );
          })}
          <p className="px-2 pt-1 pb-1 text-note text-muted-foreground">
            {note ?? "Same as Shift+Tab in Claude's terminal."}
          </p>
        </div>
      ) : null}
    </div>
  );
}
