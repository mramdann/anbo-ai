import { cn } from "@/lib/utils";
import { setThreadDropHandler } from "@/modules/terminal/lib/leafView";
import {
  ArrowDown01Icon,
  ArrowUp02Icon,
  Attachment01Icon,
  Cancel01Icon,
  File01Icon,
  Image01Icon,
  Loading03Icon,
  StopIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { invoke } from "@tauri-apps/api/core";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { modelLabel } from "./chatItems";
import {
  type Attachment,
  attachmentFor,
  CLAUDE_EFFORTS,
  CLAUDE_MODELS,
  composeMessage,
  interruptAgent,
  LONG_PASTE,
  openModelMenu,
  SLASH_COMMANDS,
  saveAttachment,
  sendThreadMessage,
  type ThreadAgent,
} from "./threadInput";

const MAX_MESSAGE_CHARS = 8_000;
const MAX_ATTACHMENTS = 20;

type MenuItem = { key: string; label: string; hint: string; insert: string };
type Menu = {
  kind: "slash" | "mention";
  /** Where the replaced text starts and ends in the message. */
  from: number;
  to: number;
  items: MenuItem[];
};

type SearchHit = { path: string; rel: string; name: string; is_dir: boolean };

/** The "@word" or leading "/word" the caret is in, if any. */
function tokenAtCaret(
  text: string,
  caret: number,
): { kind: "slash" | "mention"; from: number; query: string } | null {
  const before = text.slice(0, caret);
  const slash = /^\/([\w-]*)$/.exec(before);
  if (slash) return { kind: "slash", from: 0, query: slash[1] };
  const mention = /(^|\s)@([^\s@]*)$/.exec(before);
  if (mention)
    return {
      kind: "mention",
      from: before.length - mention[2].length - 1,
      query: mention[2],
    };
  return null;
}

export function ThreadComposer({
  agent,
  name,
  spaceId,
  leafId,
  cwd,
  working,
  waiting,
  model,
  effort,
  onSent,
  onShowTerminal,
}: {
  agent: ThreadAgent;
  name: string;
  spaceId: string;
  leafId: number;
  cwd: string | null;
  working: boolean;
  /** The agent waits for an answer in its terminal: what is typed now would
   *  land in that prompt, not as a message. */
  waiting: boolean;
  model?: string;
  effort?: string;
  onSent: () => void;
  onShowTerminal: () => void;
}) {
  const [text, setText] = useState("");
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [menu, setMenu] = useState<Menu | null>(null);
  const [active, setActive] = useState(0);
  const [modelOpen, setModelOpen] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const modelBox = useRef<HTMLDivElement>(null);
  const searchGeneration = useRef(0);

  useEffect(() => {
    input.current?.focus({ preventScroll: true });
  }, []);

  useLayoutEffect(() => {
    const element = input.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${Math.min(element.scrollHeight, 220)}px`;
  });

  const addAttachments = (more: Attachment[]) => {
    setAttachments((list) => {
      const known = new Set(list.map((file) => file.path));
      const fresh = more.filter((file) => !known.has(file.path));
      return [...list, ...fresh].slice(0, MAX_ATTACHMENTS);
    });
  };

  // Files dropped on this thread come here instead of into the terminal.
  useEffect(() => {
    setThreadDropHandler(leafId, (paths) => {
      const dropped = paths.map(attachmentFor);
      setAttachments((list) => {
        const known = new Set(list.map((file) => file.path));
        const fresh = dropped.filter((file) => !known.has(file.path));
        return [...list, ...fresh].slice(0, MAX_ATTACHMENTS);
      });
      input.current?.focus({ preventScroll: true });
    });
    return () => setThreadDropHandler(leafId, null);
  }, [leafId]);

  const updateMenu = (value: string, caret: number) => {
    const token = tokenAtCaret(value, caret);
    if (!token) {
      setMenu(null);
      return;
    }
    if (token.kind === "slash") {
      const query = token.query.toLowerCase();
      const items = SLASH_COMMANDS[agent]
        .filter((command) => command.name.slice(1).startsWith(query))
        .map((command) => ({
          key: command.name,
          label: command.name,
          hint: command.hint,
          insert: `${command.name} `,
        }));
      setMenu(
        items.length ? { kind: "slash", from: 0, to: caret, items } : null,
      );
      setActive(0);
      return;
    }
    if (!cwd) {
      setMenu(null);
      return;
    }
    const generation = ++searchGeneration.current;
    const from = token.from;
    void invoke<{ hits: SearchHit[] }>("fs_search", {
      root: cwd,
      query: token.query,
      limit: 12,
    })
      .then((result) => {
        if (generation !== searchGeneration.current) return;
        const items = result.hits.map((hit) => ({
          key: hit.path,
          label: hit.rel || hit.name,
          hint: hit.is_dir ? "folder" : "",
          insert: `@${hit.rel || hit.name}${hit.is_dir ? "/" : ""} `,
        }));
        setMenu(
          items.length ? { kind: "mention", from, to: caret, items } : null,
        );
        setActive(0);
      })
      .catch(() => {
        if (generation === searchGeneration.current) setMenu(null);
      });
  };

  const pick = (item: MenuItem) => {
    if (!menu) return;
    const next = text.slice(0, menu.from) + item.insert + text.slice(menu.to);
    setText(next);
    setMenu(null);
    const caret = menu.from + item.insert.length;
    requestAnimationFrame(() => {
      input.current?.focus({ preventScroll: true });
      input.current?.setSelectionRange(caret, caret);
    });
  };

  const send = async () => {
    const message = composeMessage(text, attachments);
    if (!message || sending) return;
    if (waiting) {
      setError(
        `${name} is waiting for an answer in the terminal. Answer it first; your message stays here.`,
      );
      return;
    }
    setSending(true);
    setError(null);
    try {
      await sendThreadMessage(spaceId, leafId, message);
      setText("");
      setAttachments([]);
      setMenu(null);
      onSent();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSending(false);
      input.current?.focus({ preventScroll: true });
    }
  };

  // The model menu closes when focus leaves the chip and its menu, not when
  // it moves from the chip to an item.
  const closeOnLeave = (event: React.FocusEvent) => {
    if (!modelBox.current?.contains(event.relatedTarget as Node | null))
      setModelOpen(false);
  };

  const closeOnEscape = (event: React.KeyboardEvent) => {
    if (event.key === "Escape" && modelOpen) {
      event.stopPropagation();
      setModelOpen(false);
      modelBox.current
        ?.querySelector<HTMLButtonElement>("button[aria-haspopup]")
        ?.focus({ preventScroll: true });
    }
  };

  /** Types one of the CLI's own commands, such as a model switch. */
  const runCommand = (command: string) => {
    if (waiting) {
      setError(
        `${name} is waiting for an answer in the terminal. Answer it first.`,
      );
      return;
    }
    setError(null);
    void sendThreadMessage(spaceId, leafId, command).catch((caught) =>
      setError(caught instanceof Error ? caught.message : String(caught)),
    );
  };

  const paste = async (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files = [...event.clipboardData.files];
    const pastedText = event.clipboardData.getData("text/plain");
    if (!files.length && pastedText.length < LONG_PASTE) return;
    event.preventDefault();
    setError(null);
    try {
      if (files.length) {
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        const saved = await Promise.all(
          files.map((file, at) =>
            saveAttachment(
              file,
              file.name && file.name !== "image.png"
                ? file.name
                : `pasted-${stamp}${at ? `-${at}` : ""}.${(file.type.split("/")[1] || "png").replace("jpeg", "jpg")}`,
            ),
          ),
        );
        addAttachments(saved);
      } else {
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        addAttachments([
          await saveAttachment(
            new Blob([pastedText], { type: "text/plain" }),
            `pasted-${stamp}.txt`,
          ),
        ]);
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  };

  const browse = async () => {
    const picked = await openDialog({ multiple: true, directory: false }).catch(
      () => null,
    );
    if (!picked) return;
    const paths = Array.isArray(picked) ? picked : [picked];
    addAttachments(paths.map((path) => attachmentFor(String(path))));
    input.current?.focus({ preventScroll: true });
  };

  const label = modelLabel(model);
  const canSend = !!composeMessage(text, attachments) && !sending;
  const modelChoices = useMemo(
    () => (agent === "claude" ? CLAUDE_MODELS : []),
    [agent],
  );

  return (
    <div className="relative">
      {error ? (
        <p className="mb-1 px-1 text-note text-destructive">{error}</p>
      ) : null}
      {menu ? (
        <div
          role="listbox"
          aria-label={menu.kind === "slash" ? "Commands" : "Files"}
          className="panel-scrollbar absolute right-0 bottom-full left-0 z-20 mb-1 max-h-64 overflow-y-auto rounded-lg border border-border/70 bg-popover p-1 shadow-lg"
        >
          {menu.items.map((item, at) => (
            <button
              key={item.key}
              type="button"
              role="option"
              aria-selected={at === active}
              onMouseDown={(event) => {
                event.preventDefault();
                pick(item);
              }}
              onMouseEnter={() => setActive(at)}
              className={cn(
                "flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1 text-left text-chrome",
                at === active
                  ? "bg-accent text-foreground"
                  : "text-foreground/90",
              )}
            >
              <span
                className={cn(
                  "min-w-0 truncate",
                  menu.kind === "mention" && "font-mono text-note",
                )}
              >
                {item.label}
              </span>
              {item.hint ? (
                <span className="ml-auto shrink-0 truncate text-note text-muted-foreground">
                  {item.hint}
                </span>
              ) : null}
            </button>
          ))}
        </div>
      ) : null}
      <div className="flex flex-col gap-1.5 rounded-2xl border border-border/70 bg-card px-3 pt-2.5 pb-2 shadow-sm focus-within:border-ring/70">
        {attachments.length ? (
          <div className="flex flex-wrap gap-1.5">
            {attachments.map((file) => (
              <span
                key={file.path}
                title={file.path}
                className="inline-flex max-w-56 items-center gap-1 rounded-md border border-border/60 bg-muted/50 py-0.5 pr-0.5 pl-1.5 text-note text-foreground"
              >
                <HugeiconsIcon
                  icon={file.image ? Image01Icon : File01Icon}
                  size={12}
                  className="shrink-0 text-muted-foreground"
                />
                <span className="min-w-0 truncate">{file.name}</span>
                <button
                  type="button"
                  aria-label={`Remove ${file.name}`}
                  onClick={() =>
                    setAttachments((list) =>
                      list.filter((other) => other.path !== file.path),
                    )
                  }
                  className="grid size-4 shrink-0 place-items-center rounded hover:bg-accent"
                >
                  <HugeiconsIcon icon={Cancel01Icon} size={10} />
                </button>
              </span>
            ))}
          </div>
        ) : null}
        <textarea
          ref={input}
          rows={1}
          value={text}
          maxLength={MAX_MESSAGE_CHARS}
          onChange={(event) => {
            setText(event.target.value);
            updateMenu(
              event.target.value,
              event.target.selectionStart ?? event.target.value.length,
            );
          }}
          onPaste={(event) => void paste(event)}
          onBlur={() => setMenu(null)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (menu) {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setActive((at) => (at + 1) % menu.items.length);
                return;
              }
              if (event.key === "ArrowUp") {
                event.preventDefault();
                setActive(
                  (at) => (at - 1 + menu.items.length) % menu.items.length,
                );
                return;
              }
              if (event.key === "Enter" || event.key === "Tab") {
                event.preventDefault();
                const item = menu.items[active];
                if (item) pick(item);
                return;
              }
              if (event.key === "Escape") {
                event.preventDefault();
                setMenu(null);
                return;
              }
            }
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              void send();
            }
          }}
          placeholder={`Message ${name}. @ files, / commands`}
          aria-label={`Message ${name}`}
          className="max-h-56 min-h-6 w-full resize-none bg-transparent text-main leading-6 text-foreground outline-none placeholder:text-muted-foreground"
        />
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => void browse()}
            aria-label="Attach files"
            title="Attach files (or drop or paste them here)"
            className="grid size-7 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <HugeiconsIcon icon={Attachment01Icon} size={15} />
          </button>
          <div ref={modelBox} className="relative ml-auto">
            <button
              type="button"
              onClick={() => setModelOpen((value) => !value)}
              onKeyDown={closeOnEscape}
              onBlur={closeOnLeave}
              aria-expanded={modelOpen}
              aria-haspopup="menu"
              title="Model and effort"
              className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-chrome text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <span className="text-foreground/90">{label ?? "Model"}</span>
              {effort ? <span>{effort}</span> : null}
              <HugeiconsIcon icon={ArrowDown01Icon} size={11} />
            </button>
            {modelOpen ? (
              <div
                role="menu"
                aria-label="Model and effort"
                onKeyDown={closeOnEscape}
                onBlur={closeOnLeave}
                className="absolute right-0 bottom-full z-20 mb-1 w-64 rounded-lg border border-border/70 bg-popover p-1 shadow-lg"
              >
                {modelChoices.length ? (
                  <div className="px-2 pt-1 pb-0.5 text-note text-muted-foreground">
                    Model
                  </div>
                ) : null}
                {modelChoices.map((choice) => {
                  const current = !!label?.startsWith(choice.label);
                  return (
                    <button
                      key={choice.alias}
                      type="button"
                      role="menuitemradio"
                      aria-checked={current}
                      onClick={() => {
                        setModelOpen(false);
                        if (current) return;
                        runCommand(`/model ${choice.alias}`);
                      }}
                      className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-chrome hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
                    >
                      <span className="flex-1">{choice.label}</span>
                      {current ? (
                        <HugeiconsIcon icon={Tick02Icon} size={12} />
                      ) : null}
                    </button>
                  );
                })}
                {agent === "claude" ? (
                  <>
                    <div className="mt-1 border-border/60 border-t px-2 pt-1.5 pb-0.5 text-note text-muted-foreground">
                      Effort
                    </div>
                    {CLAUDE_EFFORTS.map((choice) => {
                      const current = effort === choice.level;
                      return (
                        <button
                          key={choice.level}
                          type="button"
                          role="menuitemradio"
                          aria-checked={current}
                          onClick={() => {
                            setModelOpen(false);
                            if (current) return;
                            runCommand(`/effort ${choice.level}`);
                          }}
                          className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-chrome hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
                        >
                          <span className="flex-1">{choice.label}</span>
                          {current ? (
                            <HugeiconsIcon icon={Tick02Icon} size={12} />
                          ) : null}
                        </button>
                      );
                    })}
                    <p className="px-2 pt-1 pb-1.5 text-note text-muted-foreground leading-snug">
                      Claude Code keeps the model and effort you pick as its
                      default for new sessions too (Max: this session only).
                    </p>
                  </>
                ) : null}
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setModelOpen(false);
                    if (waiting) {
                      onShowTerminal();
                      return;
                    }
                    void openModelMenu(spaceId, leafId)
                      .then(onShowTerminal)
                      .catch((caught) =>
                        setError(
                          caught instanceof Error
                            ? caught.message
                            : String(caught),
                        ),
                      );
                  }}
                  className="flex w-full flex-col items-start rounded-md px-2 py-1 text-left text-chrome hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
                >
                  <span>
                    {agent === "claude" ? "More models…" : "Model and effort…"}
                  </span>
                  <span className="text-note text-muted-foreground">
                    Opens {name}'s own menu in its terminal
                  </span>
                </button>
              </div>
            ) : null}
          </div>
          {working ? (
            <button
              type="button"
              onClick={() => interruptAgent(leafId)}
              aria-label="Stop"
              title="Stop (Esc in the terminal)"
              className="grid size-7 shrink-0 place-items-center rounded-full bg-foreground text-background hover:bg-foreground/85"
            >
              <HugeiconsIcon icon={StopIcon} size={13} />
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => void send()}
            disabled={!canSend}
            aria-label="Send"
            title={
              working
                ? "Send now; the agent takes it after its turn"
                : "Send (Enter)"
            }
            className="grid size-7 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground disabled:opacity-40"
          >
            <HugeiconsIcon
              icon={sending ? Loading03Icon : ArrowUp02Icon}
              size={15}
              className={sending ? "motion-safe:animate-spin" : undefined}
            />
          </button>
        </div>
      </div>
    </div>
  );
}
