import { invoke } from "@tauri-apps/api/core";

/**
 * What `@` and `#` offer in a thread's message box beyond files (round 178),
 * as T3's composer has them: other threads of the workspace, other projects,
 * Claude's models, and the repository's pull requests.
 */

export type MentionItem = {
  key: string;
  label: string;
  hint: string;
  /** Typed in place of the `@word` or `#word`. */
  insert: string;
  /** What else picking it does: a thread is saved as a file and attached. */
  attach?: () => Promise<{ path: string; name: string } | null>;
};

type PastSession = {
  agent: "claude" | "codex";
  sessionId: string;
  accountDir: string | null;
  title: string | null;
  firstPrompt: string | null;
  updatedMs: number;
};

type PullRequest = {
  number: number;
  title: string;
  url: string;
  state: string;
  headRefName: string;
};

const ONE_LINE = /\s+/g;

function short(text: string, limit = 60) {
  const line = text.replace(ONE_LINE, " ").trim();
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
}

function ago(ms: number) {
  const minutes = Math.round((Date.now() - ms) / 60_000);
  if (minutes < 60) return `${Math.max(1, minutes)}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

/** Other threads of the folder, newest first; this thread's own left out. */
export async function threadMentions(
  root: string,
  accountDirs: string[],
  own: string | null,
  query: string,
): Promise<MentionItem[]> {
  const list = await invoke<PastSession[]>("anbo_list_agent_sessions", {
    root,
    accountDirs,
  });
  const words = query.toLowerCase();
  return list
    .filter((session) => session.sessionId !== own)
    .map((session) => ({
      session,
      title: short(session.title || session.firstPrompt || "Untitled thread"),
    }))
    .filter(({ title }) => !words || title.toLowerCase().includes(words))
    .sort((a, b) => b.session.updatedMs - a.session.updatedMs)
    .slice(0, 8)
    .map(({ session, title }) => ({
      key: `thread:${session.sessionId}`,
      label: title,
      hint: `${session.agent === "codex" ? "Codex" : "Claude"} thread · ${ago(session.updatedMs)}`,
      insert: "",
      attach: async () => {
        const path = await invoke<string>("anbo_export_agent_thread", {
          cwd: root,
          agent: session.agent,
          sessionId: session.sessionId,
          accountDir: session.accountDir,
          title,
        });
        return { path, name: `Thread: ${title}.md` };
      },
    }));
}

/** The other workspaces' folders, by name. */
export function projectMentions(
  spaces: { id: string; name: string; root: string | null }[],
  own: string,
  query: string,
): MentionItem[] {
  const words = query.toLowerCase();
  return spaces
    .filter(
      (space): space is { id: string; name: string; root: string } =>
        !!space.root && space.id !== own,
    )
    .filter(
      (space) =>
        !words ||
        space.name.toLowerCase().includes(words) ||
        space.root.toLowerCase().includes(words),
    )
    .slice(0, 6)
    .map((space) => ({
      key: `project:${space.id}`,
      label: space.name,
      hint: `project · ${short(space.root, 48)}`,
      insert: `@${space.root.includes(" ") ? `"${space.root}"` : space.root} `,
    }));
}

/** Claude's models, for work handed to a subagent that runs one. */
export function modelMentions(
  models: { value: string; label: string }[],
  query: string,
): MentionItem[] {
  const words = query.toLowerCase();
  return models
    .filter((model) => /^[\w.[\]-]+$/.test(model.value))
    .filter(
      (model) =>
        !words ||
        model.value.toLowerCase().includes(words) ||
        model.label.toLowerCase().includes(words),
    )
    .slice(0, 6)
    .map((model) => ({
      key: `model:${model.value}`,
      label: `@${model.value}`,
      hint: `model · ${model.label}`,
      insert: `@${model.value} `,
    }));
}

/**
 * The model mentions in a message, as a line Claude reads ahead of it: the
 * part addressed to `@sonnet` goes to a subagent running that model.
 */
export function withModelMentions(
  message: string,
  models: { value: string }[],
): string {
  const named = models
    .map((model) => model.value)
    .filter(
      (value) =>
        /^[\w.[\]-]+$/.test(value) &&
        new RegExp(`(^|\\s)@${value.replace(/[.[\]]/g, "\\$&")}(?=\\s|$)`).test(
          message,
        ),
    );
  if (!named.length) return message;
  const list = named.map((value) => `@${value}`).join(", ");
  return `(${list} ${named.length === 1 ? "names a model" : "name models"}: hand the work addressed to ${named.length === 1 ? "it" : "each"} to a subagent with the Agent tool, its model set to that one.)\n\n${message}`;
}

let prCache: { root: string; at: number; list: PullRequest[] } | null = null;

/** The repository's recent pull requests, by number or words. */
export async function pullRequestMentions(
  root: string,
  query: string,
): Promise<MentionItem[]> {
  const list =
    prCache && prCache.root === root && Date.now() - prCache.at < 60_000
      ? prCache.list
      : await invoke<PullRequest[]>("anbo_list_pull_requests", { cwd: root });
  prCache = { root, at: Date.now(), list };
  const words = query.toLowerCase();
  return list
    .filter(
      (pr) =>
        !words ||
        String(pr.number).startsWith(words) ||
        pr.title.toLowerCase().includes(words) ||
        pr.headRefName.toLowerCase().includes(words),
    )
    .slice(0, 12)
    .map((pr) => ({
      key: `pr:${pr.number}`,
      label: `#${pr.number} ${short(pr.title, 70)}`,
      hint: pr.state.toLowerCase(),
      insert: `[PR #${pr.number}: ${pr.title.replace(/[[\]]/g, "")}](${pr.url}) `,
    }));
}
