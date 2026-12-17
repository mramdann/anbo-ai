import { cn } from "@/lib/utils";
import {
  AlertCircleIcon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  BubbleChatQuestionIcon,
  CheckListIcon,
  CircleIcon,
  ComputerTerminal01Icon,
  Loading03Icon,
  SecurityCheckIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useEffect, useRef, useState } from "react";
import type {
  ChatItem,
  QuestionMeta,
  SubagentMeta,
  TodoMeta,
} from "./chatItems";
import {
  cancelKey,
  isPermissionPrompt,
  optionKey,
  type TerminalPrompt,
} from "./terminalPrompt";
import {
  answerQuestion,
  answerTerminalPrompt,
  cancelTerminalPrompt,
} from "./threadInput";

export function TodoCard({ todos }: { todos: TodoMeta }) {
  const [open, setOpen] = useState(false);
  const done = todos.todos.filter((todo) => todo.status === "completed").length;
  const current = todos.todos.find((todo) => todo.status === "in_progress");
  if (!todos.todos.length) return null;
  return (
    <div className="rounded-lg border border-border/60 bg-card/40">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="flex w-full min-w-0 items-center gap-2 px-3 py-1.5 text-left text-chrome"
      >
        <HugeiconsIcon
          icon={CheckListIcon}
          size={13}
          className="shrink-0 text-muted-foreground"
        />
        <span className="shrink-0 text-foreground">
          Tasks {done}/{todos.todos.length}
        </span>
        {current && !open ? (
          <span className="min-w-0 truncate text-muted-foreground">
            · {current.text}
          </span>
        ) : null}
        <HugeiconsIcon
          icon={open ? ArrowDown01Icon : ArrowRight01Icon}
          size={11}
          className="ml-auto shrink-0 text-muted-foreground"
        />
      </button>
      {open ? (
        <ul className="panel-scrollbar flex max-h-48 flex-col gap-0.5 overflow-y-auto px-3 pb-2">
          {todos.todos.map((todo, at) => (
            <li
              // biome-ignore lint/suspicious/noArrayIndexKey: a task list is replaced whole
              key={at}
              className="flex min-w-0 items-start gap-2 text-chrome"
            >
              <HugeiconsIcon
                icon={
                  todo.status === "completed"
                    ? Tick02Icon
                    : todo.status === "in_progress"
                      ? Loading03Icon
                      : CircleIcon
                }
                size={12}
                className={cn(
                  "mt-0.5 shrink-0",
                  todo.status === "completed" && "text-emerald-400",
                  todo.status === "in_progress" &&
                    "text-foreground motion-safe:animate-spin",
                  todo.status === "pending" && "text-muted-foreground",
                )}
              />
              <span
                className={cn(
                  "min-w-0",
                  todo.status === "completed"
                    ? "text-muted-foreground line-through"
                    : "text-foreground",
                )}
              >
                {todo.text}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/**
 * The agent's open AskUserQuestion with its options as buttons. A pick is
 * typed into the terminal only once the terminal shows that question; when it
 * does not (a question with several parts, or another screen), the card says
 * so and offers the terminal.
 */
export function QuestionCard({
  leafId,
  name,
  item,
  meta,
  onShowTerminal,
}: {
  leafId: number;
  name: string;
  item: ChatItem;
  meta: QuestionMeta;
  onShowTerminal: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new question starts clean
  useEffect(() => {
    setBusy(false);
    setFailed(false);
  }, [item.id]);
  const first = meta.questions[0];
  const simple =
    meta.questions.length === 1 &&
    !!first &&
    !first.multiSelect &&
    first.options.length > 0;
  const pick = async (index: number) => {
    if (busy || !first) return;
    setBusy(true);
    setFailed(false);
    const ok = await answerQuestion(
      leafId,
      first.question,
      first.options.map((choice) => choice.label),
      index,
    );
    if (!ok) {
      setBusy(false);
      setFailed(true);
    }
  };
  const pickRef = useRef(pick);
  pickRef.current = pick;
  useEffect(() => {
    if (!simple) return;
    const onKey = (event: KeyboardEvent) => {
      const index = optionKey(event);
      if (index === null || index >= (first?.options.length ?? 0)) return;
      event.preventDefault();
      void pickRef.current(index);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [simple, first]);
  return (
    <div className="rounded-lg border border-primary/40 bg-primary/5 px-3 py-2.5">
      <div className="flex items-start gap-2">
        <HugeiconsIcon
          icon={BubbleChatQuestionIcon}
          size={14}
          className="mt-0.5 shrink-0 text-primary"
        />
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <div className="flex min-w-0 flex-col">
            {first?.header ? (
              <span className="text-note text-muted-foreground uppercase tracking-wide">
                {first.header}
              </span>
            ) : null}
            <span className="text-body text-foreground">
              {first?.question || item.text}
            </span>
          </div>
          {simple ? (
            <div className="flex flex-col gap-1">
              {first.options.map((option, index) => (
                <button
                  // biome-ignore lint/suspicious/noArrayIndexKey: options keep their order, and the order is what is answered
                  key={index}
                  type="button"
                  disabled={busy}
                  onClick={() => void pick(index)}
                  className="flex min-w-0 items-start gap-2 rounded-md border border-border/60 bg-background/60 px-2.5 py-1.5 text-left hover:border-primary/50 hover:bg-accent/60 disabled:opacity-60"
                >
                  <span className="mt-px font-mono text-note text-muted-foreground">
                    {index + 1}
                  </span>
                  <span className="flex min-w-0 flex-col">
                    <span className="text-body text-foreground">
                      {option.label}
                    </span>
                    {option.description ? (
                      <span className="text-chrome text-muted-foreground">
                        {option.description}
                      </span>
                    ) : null}
                  </span>
                </button>
              ))}
            </div>
          ) : null}
          {failed || !simple ? (
            <div className="flex items-center gap-2 text-chrome text-muted-foreground">
              <span className="min-w-0 flex-1">
                {failed
                  ? `${name}'s terminal does not show this question now. Answer it there.`
                  : "Answer this question in the terminal."}
              </span>
              <TerminalButton onClick={onShowTerminal} />
            </div>
          ) : (
            <span className="text-note text-muted-foreground">
              Or type another answer in the terminal.
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * A menu the agent shows in its terminal (a tool permission, a folder trust
 * question, an update offer, a model picker), with its own options as
 * buttons. For a permission it also names the tool call that waits, as the
 * transcript has it.
 */
/** What an option lets the agent do from then on, if more than this once. */
export function optionWarning(label: string, name: string): string | null {
  const text = label.toLowerCase();
  if (/bypass|skip (all )?permissions|dangerously/.test(text))
    return `${name} will run everything without asking.`;
  if (
    /don.t ask again|always allow|allow all|for (the rest of )?(this|the) session|auto-accept|accept edits/.test(
      text,
    )
  )
    return `From now on ${name} does this without asking${/session/.test(text) ? " for this session" : /project|folder|directory/.test(text) ? " in this folder" : ""}.`;
  return null;
}

/** Why the agent asks, from the mode it runs in, as T3's "Why am I asked?". */
function whyAsked(mode: string | undefined, name: string): string {
  switch (mode) {
    case "acceptEdits":
      return `${name} edits files without asking in this mode, but asks before commands and anything outside the workspace. Full access lets it skip asking.`;
    case "plan":
      return `In plan mode ${name} only reads and plans. It asks before it may start changing things.`;
    case "bypassPermissions":
      return `${name} runs without asking in this mode; this question comes from a rule or a check that always asks.`;
    case "auto":
      return `In auto mode a check decides; it found this one worth asking about.`;
    default:
      return `In this mode ${name} asks before it edits files or runs commands. Auto-accept edits or Full access, in the permissions menu, asks less.`;
  }
}

export function PromptCard({
  leafId,
  name,
  prompt,
  pending,
  mode,
  onShowTerminal,
}: {
  leafId: number;
  name: string;
  prompt: TerminalPrompt;
  /** The tool call the agent waits to run, if the transcript shows one. */
  pending: ChatItem | null;
  /** The permission mode the agent runs in. */
  mode?: string;
  onShowTerminal: () => void;
}) {
  const [why, setWhy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const key = `${prompt.title}|${prompt.options.map((option) => option.label).join("|")}`;
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new menu starts clean
  useEffect(() => {
    setBusy(false);
    setFailed(false);
  }, [key]);
  const permission = isPermissionPrompt(prompt);
  // A running subagent asks through its parent's terminal: name it.
  const subagent =
    permission && pending?.meta?.kind === "subagent"
      ? (pending.meta as SubagentMeta)
      : null;
  const tool = permission && !subagent ? pending : null;
  const pick = async (index: number) => {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    const ok = await answerTerminalPrompt(leafId, prompt, index);
    if (!ok) {
      setBusy(false);
      setFailed(true);
    }
  };
  // A menu whose footer offers Esc (a model list, an update offer) closes
  // from the card too; a permission question is answered, not closed.
  const closable = !permission && !!prompt.escape;
  const close = async () => {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    if (!(await cancelTerminalPrompt(leafId, prompt))) {
      setBusy(false);
      setFailed(true);
    }
  };
  const pickRef = useRef(pick);
  pickRef.current = pick;
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (closable && cancelKey(event)) {
        event.preventDefault();
        void closeRef.current();
        return;
      }
      const index = optionKey(event);
      if (index === null || index >= prompt.options.length) return;
      event.preventDefault();
      void pickRef.current(index);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [prompt.options.length, closable]);
  return (
    <div className="rounded-lg border border-primary/40 bg-primary/5 px-3 py-2.5">
      <div className="flex items-start gap-2">
        <HugeiconsIcon
          icon={permission ? SecurityCheckIcon : BubbleChatQuestionIcon}
          size={14}
          className="mt-0.5 shrink-0 text-primary"
        />
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="flex items-center gap-2 text-note text-muted-foreground uppercase tracking-wide">
              <span className="min-w-0 flex-1 truncate">
                {subagent
                  ? `${name}'s subagent "${subagent.description || subagent.agentType || "subagent"}" asks for approval`
                  : permission
                    ? `${name} asks for approval`
                    : `${name} asks`}
              </span>
              {permission ? (
                <button
                  type="button"
                  onClick={() => setWhy((value) => !value)}
                  aria-expanded={why}
                  className="shrink-0 normal-case tracking-normal underline-offset-2 hover:text-foreground hover:underline"
                >
                  Why am I asked?
                </button>
              ) : null}
            </span>
            {why ? (
              <p className="text-chrome text-muted-foreground">
                {whyAsked(mode, name)}
              </p>
            ) : null}
            {tool ? (
              <span className="text-chrome text-foreground">{tool.tool}</span>
            ) : null}
            {prompt.context.length ? (
              <pre className="panel-scrollbar mt-0.5 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border/60 bg-muted/30 px-2 py-1.5 font-mono text-note text-muted-foreground">
                {prompt.context.join("\n")}
              </pre>
            ) : tool?.text ? (
              <pre className="mt-0.5 whitespace-pre-wrap break-words rounded-md border border-border/60 bg-muted/30 px-2 py-1.5 font-mono text-note text-muted-foreground">
                {tool.text}
              </pre>
            ) : null}
            {prompt.title ? (
              <span className="text-body text-foreground">{prompt.title}</span>
            ) : null}
          </div>
          <div className="flex flex-col gap-1">
            {prompt.options.map((option) => (
              <button
                key={option.index}
                type="button"
                disabled={busy}
                onClick={() => void pick(option.index)}
                className={cn(
                  "flex min-w-0 items-start gap-2 rounded-md border px-2.5 py-1.5 text-left disabled:opacity-60",
                  option.index === prompt.selected
                    ? "border-primary/50 bg-primary/10 hover:bg-primary/15"
                    : "border-border/60 bg-background/60 hover:border-primary/50 hover:bg-accent/60",
                )}
              >
                <span className="mt-px font-mono text-note text-muted-foreground">
                  {option.index + 1}
                </span>
                <span className="flex min-w-0 flex-col">
                  <span className="text-body text-foreground">
                    {option.label}
                  </span>
                  {option.detail ? (
                    <span className="text-chrome text-muted-foreground">
                      {option.detail}
                    </span>
                  ) : null}
                  {permission && optionWarning(option.label, name) ? (
                    <span className="text-note text-amber-500">
                      {optionWarning(option.label, name)}
                    </span>
                  ) : null}
                </span>
              </button>
            ))}
          </div>
          <div className="flex items-center gap-2 text-note text-muted-foreground">
            <span className="min-w-0 flex-1">
              {failed
                ? `${name}'s terminal shows something else now. Answer it there.`
                : permission
                  ? "Keys 1 to 9 pick. To say no and what to do instead, type it below."
                  : closable
                    ? `Keys 1 to 9 pick, Esc ${prompt.escape === "skip" ? "skips" : "closes"}. Answered in the terminal.`
                    : "Keys 1 to 9 pick. Answered in the terminal."}
            </span>
            {closable && !failed ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => void close()}
                className="shrink-0 rounded-md border border-border/70 px-2 py-0.5 text-foreground hover:bg-accent disabled:opacity-50"
              >
                {prompt.escape === "skip" ? "Skip" : "Cancel"}
              </button>
            ) : null}
            {failed ? (
              <TerminalButton onClick={onShowTerminal} />
            ) : (
              <button
                type="button"
                onClick={onShowTerminal}
                className="shrink-0 underline-offset-2 hover:text-foreground hover:underline"
              >
                Show terminal
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function TerminalButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="inline-flex shrink-0 items-center gap-1 rounded-md bg-primary px-2 py-1 font-medium text-chrome text-primary-foreground hover:bg-primary/90"
    >
      <HugeiconsIcon icon={ComputerTerminal01Icon} size={12} />
      Show terminal
    </button>
  );
}

/** The agent waits for something only its terminal shows, such as a
 *  permission prompt. */
export function AttentionBanner({
  name,
  onShowTerminal,
}: {
  name: string;
  onShowTerminal: () => void;
}) {
  return (
    <div className="flex items-center gap-2 rounded-lg border border-primary/40 bg-primary/10 px-3 py-2 text-chrome">
      <HugeiconsIcon
        icon={AlertCircleIcon}
        size={14}
        className="shrink-0 text-primary"
      />
      <span className="min-w-0 flex-1">
        {name} is waiting for you in the terminal.
      </span>
      <TerminalButton onClick={onShowTerminal} />
    </div>
  );
}
