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
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useEffect, useState } from "react";
import type { ChatItem, QuestionMeta, TodoMeta } from "./chatItems";
import { answerQuestion } from "./threadInput";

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
                  onClick={async () => {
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
                  }}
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
