import { basename } from "@/lib/path";
import { isMarkdownPath } from "@/lib/utils";
import {
  type AgentTabIdentity,
  type AgentTabNameRequest,
  allocateAgentTabNames,
  sameAgentFamily,
} from "@/modules/agents/lib/agentTabName";
import type { AgentWorktree } from "@/modules/agents/lib/agentWorktree";
import type { AgentInstanceCount } from "@/modules/agents/lib/launcher";
import type {
  AgentResumeState,
  PersistedAgentResume,
} from "@/modules/agents/lib/resume";
import type { ExternalBrowser } from "@/modules/browser/external/model";
import {
  planSpacePause,
  spaceResumeTabIds,
} from "@/modules/spaces/lib/pauseSpace";
import { staysAsleep } from "@/modules/spaces/lib/resumeGate";
import {
  useResumeGate,
  useResumePending,
} from "@/modules/spaces/lib/resumeGateStore";
import {
  tabClosedUnasked,
  tabShownUnasked,
} from "@/modules/terminal/lib/focusGuard";
import {
  adoptLeafAgentResume,
  armLeafAgentResume,
  deactivateLeafAgentResume,
  findLeafCwd,
  hasLeaf,
  leafIds,
  nextLeafId,
  type PaneBounds,
  type PaneDirection,
  type PaneNode,
  pinLeafAgentResumeSession,
  rearmLeafAgentResume,
  removeLeaf,
  replaceLeafAgentResume,
  setLeafCwd as setLeafCwdInTree,
  siblingLeafOf,
  swapLeafInDirection,
} from "@/modules/terminal/lib/panes";
import { disposeSession } from "@/modules/terminal/lib/useTerminalSession";
import { useCallback, useEffect, useRef, useState } from "react";
import { noteTabClosed } from "./closedTabs";
import { nextInPanel } from "./panelFronts";
import {
  type RuntimeIdAllocator,
  reserveRuntimeIds,
  runtimeTabIdAllocator,
  takeRuntimeId,
} from "./runtimeId";

const runtimeIds = runtimeTabIdAllocator();

type TabBase = {
  spaceId: string;
  /** Restored from disk, not yet activated: rendered as a placeholder, not mounted. */
  cold?: boolean;
  /** Only on a paired device's page: whether the tab sleeps on the computer,
   *  whatever it does on the page (tabSleeps). */
  asleep?: boolean;
  /** Restored from disk; see tabLayoutKey for tabs opened in this launch. */
  layoutKey?: string;
};

export type TerminalTab = TabBase & {
  id: number;
  kind: "terminal";
  title: string;
  cwd?: string;
  paneTree: PaneNode;
  activeLeafId: number;
  blocks?: boolean;
  /** AI agent cannot read buffer / context of this terminal. */
  private?: boolean;
  /** User-set label that overrides the cwd-derived name. Survives cd. */
  customTitle?: string;
  /** Stable CLI identity and automatically allocated workspace callsign. */
  agent?: AgentTabIdentity;
  /** That agent has ended here: the tab is a plain terminal until it is back. */
  agentEnded?: boolean;
  /** The agent's own worktree and branch, when launched in one (r176). */
  worktree?: AgentWorktree;
};

export type EditorTab = TabBase & {
  id: number;
  kind: "editor";
  title: string;
  path: string;
  dirty: boolean;
  /**
   * True while the tab is in the transient "preview" state — opened by a
   * single-click in the explorer and not yet pinned by the user. A preview tab
   * is replaced by the next single-click rather than accumulating.
   */
  preview: boolean;
  overrideLanguage?: string | null;
};

export type BrowserTab = TabBase & {
  id: number;
  kind: "browser";
  title: string;
  url: string;
  favicon?: string;
  external?: ExternalBrowser;
  /** True while the tab's page is navigating/loading. Drives the tab spinner. */
  loading?: boolean;
};

export type MarkdownTab = TabBase & {
  id: number;
  kind: "markdown";
  title: string;
  path: string;
};

export type AiDiffStatus = "pending" | "approved" | "rejected";

export type AiDiffTab = TabBase & {
  id: number;
  kind: "ai-diff";
  title: string;
  path: string;
  /** "" for newly created files. */
  originalContent: string;
  proposedContent: string;
  /** Tool-call approval id used to resolve the AI SDK approval. */
  approvalId: string;
  status: AiDiffStatus;
  isNewFile: boolean;
};

export type GitDiffTab = TabBase & {
  id: number;
  kind: "git-diff";
  title: string;
  path: string;
  repoRoot: string;
  mode: "-" | "+";
  originalPath: string | null;
  preview: boolean;
};

export type GitHistoryTab = TabBase & {
  id: number;
  kind: "git-history";
  title: string;
  repoRoot: string;
};

export type GitCommitFileDiffTab = TabBase & {
  id: number;
  kind: "git-commit-file";
  title: string;
  repoRoot: string;
  sha: string;
  shortSha: string;
  subject: string;
  path: string;
  originalPath: string | null;
};

export type Tab =
  | TerminalTab
  | EditorTab
  | BrowserTab
  | MarkdownTab
  | AiDiffTab
  | GitDiffTab
  | GitHistoryTab
  | GitCommitFileDiffTab;

export type TabPatch = Partial<{
  external: ExternalBrowser;
  title: string;
  cwd: string;
  path: string;
  dirty: boolean;
  url: string;
  favicon: string | null;
  /** Empty string resets a terminal tab to its cwd-derived name. */
  customTitle: string;
  overrideLanguage: string | null;
  loading: boolean;
}>;

export type GitDiffOpenInput = {
  path: string;
  repoRoot: string;
  mode: "-" | "+";
  originalPath?: string | null;
  title?: string;
};

function titleFromUrl(url: string): string {
  try {
    const u = new URL(url);
    return u.host || url;
  } catch {
    return url || "Browser";
  }
}

export function occupiedNamesInSpace(
  tabs: readonly Tab[],
  spaceId: string,
  excludeTabId?: number,
): string[] {
  const names: string[] = [];
  for (const tab of tabs) {
    if (tab.spaceId !== spaceId || tab.id === excludeTabId) continue;
    if (tab.kind !== "terminal" || !tab.agent) continue;
    names.push(tab.customTitle ?? tab.agent.name, tab.agent.name);
  }
  return names;
}

export function moveTabIntoSpace(
  tab: Tab,
  tabs: readonly Tab[],
  targetSpaceId: string,
): Tab {
  if (tab.kind !== "terminal" || !tab.agent) {
    return { ...tab, spaceId: targetSpaceId } as Tab;
  }
  const occupied = occupiedNamesInSpace(tabs, targetSpaceId, tab.id);
  const visibleName = tab.customTitle ?? tab.agent.name;
  const foldedOccupied = new Set(
    occupied.map((candidate) => candidate.toLocaleLowerCase()),
  );
  const visibleCollision = foldedOccupied.has(visibleName.toLocaleLowerCase());
  const identityCollision = foldedOccupied.has(
    tab.agent.name.toLocaleLowerCase(),
  );
  if (!visibleCollision && !identityCollision) {
    return { ...tab, spaceId: targetSpaceId };
  }
  const [name] = allocateAgentTabNames(tab.agent, 1, occupied);
  return {
    ...tab,
    spaceId: targetSpaceId,
    title: visibleCollision ? name : visibleName,
    customTitle: visibleCollision ? undefined : tab.customTitle,
    agent: { ...tab.agent, name },
  };
}

export function createAgentTerminalTabs({
  spaceId,
  cwd,
  agent,
  tabIds,
  agentLeafIds,
  agentResumes = [],
  occupiedNames = [],
  names: chosenNames,
  cwds = [],
  worktrees = [],
}: {
  spaceId: string;
  cwd: string | undefined;
  agent: AgentTabNameRequest;
  tabIds: readonly number[];
  agentLeafIds: readonly number[];
  agentResumes?: ReadonlyArray<PersistedAgentResume | undefined>;
  occupiedNames?: readonly string[];
  /** Names picked ahead, as a worktree's branch is named after its agent. */
  names?: readonly string[];
  /** A folder per agent, in place of `cwd`: each one's own worktree. */
  cwds?: ReadonlyArray<string | undefined>;
  worktrees?: ReadonlyArray<AgentWorktree | undefined>;
}): TerminalTab[] {
  if (
    tabIds.length < 1 ||
    tabIds.length > 4 ||
    tabIds.length !== agentLeafIds.length
  ) {
    throw new RangeError("Agent launch requires one to four tab and leaf IDs.");
  }
  // A name picked ahead stands unless another launch took it meanwhile.
  const taken = new Set(occupiedNames.map((name) => name.toLowerCase()));
  const keep =
    chosenNames?.length === tabIds.length &&
    chosenNames.every((name) => name && !taken.has(name.toLowerCase()))
      ? chosenNames
      : null;
  const names =
    keep ?? allocateAgentTabNames(agent, tabIds.length, occupiedNames);
  return tabIds.map((tabId, index) => {
    const own = cwds[index] ?? cwd;
    const worktree = worktrees[index];
    return {
      id: tabId,
      kind: "terminal",
      spaceId,
      title: names[index],
      agent: { ...agent, name: names[index] },
      cwd: own,
      paneTree: {
        kind: "leaf",
        id: agentLeafIds[index],
        cwd: own,
        ...(agentResumes[index] && {
          agentResume: agentResumes[index],
        }),
      },
      activeLeafId: agentLeafIds[index],
      ...(worktree && { worktree }),
    } satisfies TerminalTab;
  });
}

export function adoptDetectedAgentIdentity(
  tabs: Tab[],
  leafId: number,
  agent: AgentTabNameRequest,
): Tab[] {
  const target = tabs.find(
    (tab) =>
      tab.kind === "terminal" && !tab.private && hasLeaf(tab.paneTree, leafId),
  );
  if (target?.kind !== "terminal") return tabs;
  if (target.agent && sameAgentFamily(target.agent, agent.launcherId)) {
    return tabs;
  }
  const occupied = occupiedNamesInSpace(tabs, target.spaceId, target.id);
  const [name] = allocateAgentTabNames(agent, 1, occupied);
  return tabs.map((tab) =>
    tab.id === target.id
      ? {
          ...target,
          title: name,
          agent: { ...agent, name },
          agentEnded: undefined,
        }
      : tab,
  );
}

/**
 * The tab of a leaf whose agent ended or came back. `live` are the leaves an
 * agent runs in: a split tab stands for its agent while one still does. A
 * sleeping tab keeps what its restore said.
 */
export function withAgentEnded(
  tabs: Tab[],
  leafId: number,
  ended: boolean,
  live: (leafId: number) => boolean = () => false,
): Tab[] {
  const target = tabs.find(
    (tab) => tab.kind === "terminal" && hasLeaf(tab.paneTree, leafId),
  );
  if (target?.kind !== "terminal" || !target.agent) return tabs;
  if (!!target.agentEnded === ended) return tabs;
  if (
    ended &&
    (target.cold ||
      leafIds(target.paneTree).some((id) => id !== leafId && live(id)))
  ) {
    return tabs;
  }
  return tabs.map((tab) =>
    tab === target ? { ...target, agentEnded: ended ? true : undefined } : tab,
  );
}

export const DEFAULT_SPACE_ID = "default";

// Returns the tab at position `idx` within the given space, or undefined when
// idx is out of range or no matching space tab exists.
export function pickTabBySpaceIndex(
  tabs: Tab[],
  idx: number,
  spaceId: string,
): Tab | undefined {
  const pool = tabs.filter((t) => t.spaceId === spaceId);
  return pool[idx];
}

// Next active after close, scoped to the closing tab's space. null = last tab of
// its space, which callers treat as "refuse to close".
export function nextActiveInSpace(
  tabs: Tab[],
  closingId: number,
): number | null {
  const closing = tabs.find((t) => t.id === closingId);
  if (!closing) return null;
  const sameSpace = tabs.filter((t) => t.spaceId === closing.spaceId);
  if (sameSpace.length <= 1) return null;
  const idx = sameSpace.findIndex((t) => t.id === closingId);
  return (sameSpace[idx - 1] ?? sameSpace[idx + 1]).id;
}

// The tab in use once `closingId` is gone: one of its own panel where the
// workspace is shown, else the next of the space.
function tabAfterClose(tabs: Tab[], closingId: number): number | null {
  return nextInPanel(tabs, closingId) ?? nextActiveInSpace(tabs, closingId);
}

// Gap index is relative to the space's own strip, including the dragged tab.
export function reorderTabsByGap(
  tabs: Tab[],
  fromId: number,
  toGapIndex: number,
): Tab[] {
  const moved = tabs.find((t) => t.id === fromId);
  if (!moved) return tabs;
  const sameSpace = tabs.filter((t) => t.spaceId === moved.spaceId);
  const spaceFrom = sameSpace.findIndex((t) => t.id === fromId);
  let spaceTarget = toGapIndex > spaceFrom ? toGapIndex - 1 : toGapIndex;
  spaceTarget = Math.max(0, Math.min(spaceTarget, sameSpace.length - 1));
  if (spaceTarget === spaceFrom) return tabs;
  const anchor = sameSpace[spaceTarget];
  const next = tabs.filter((t) => t.id !== fromId);
  const anchorIdx = next.findIndex((t) => t.id === anchor.id);
  const insertIdx = spaceTarget > spaceFrom ? anchorIdx + 1 : anchorIdx;
  next.splice(insertIdx, 0, moved);
  return next;
}

export function planGitDiffOpen(
  tabs: Tab[],
  input: GitDiffOpenInput,
  spaceId: string,
  pin: boolean,
  allocId: () => number,
): { tabs: Tab[]; targetId: number } {
  const title = input.title ?? `${basename(input.path)} (${input.mode})`;
  const originalPath = input.originalPath ?? null;
  const matches = (tab: Tab): tab is GitDiffTab =>
    tab.kind === "git-diff" &&
    tab.spaceId === spaceId &&
    tab.repoRoot === input.repoRoot &&
    tab.path === input.path &&
    tab.mode === input.mode;
  const matchingTabs = tabs.filter(matches);
  const existing = matchingTabs.find((tab) => !tab.preview) ?? matchingTabs[0];

  if (existing) {
    const preview = pin ? false : existing.preview;
    if (
      existing.title === title &&
      existing.originalPath === originalPath &&
      existing.preview === preview
    ) {
      return { tabs, targetId: existing.id };
    }
    return {
      tabs: tabs.map((tab) =>
        tab.id === existing.id
          ? { ...existing, title, originalPath, preview }
          : tab,
      ),
      targetId: existing.id,
    };
  }

  const id = allocId();
  const tab = {
    id,
    kind: "git-diff",
    spaceId,
    title,
    path: input.path,
    repoRoot: input.repoRoot,
    mode: input.mode,
    originalPath,
    preview: !pin,
  } satisfies GitDiffTab;

  if (pin) return { tabs: [...tabs, tab], targetId: id };

  const previewIndex = tabs.findIndex(
    (candidate) =>
      candidate.kind === "git-diff" &&
      candidate.spaceId === spaceId &&
      candidate.preview,
  );
  if (previewIndex === -1) return { tabs: [...tabs, tab], targetId: id };

  const next = [...tabs];
  next[previewIndex] = tab;
  return { tabs: next, targetId: id };
}

type TabOpenPlan = { tabs: Tab[]; targetId: number };

/** The plan behind `openFileTab`, whose comment describes `pin`. */
export function planFileOpen(
  tabs: Tab[],
  path: string,
  pin: boolean,
  spaceId: string,
  allocId: () => number,
): TabOpenPlan {
  if (pin) {
    const existing = tabs.find((t) => t.kind === "editor" && t.path === path);
    if (existing) {
      if ((existing as EditorTab).preview) {
        return {
          tabs: tabs.map((t) =>
            t.id === existing.id ? { ...t, preview: false } : t,
          ),
          targetId: existing.id,
        };
      }
      return { tabs, targetId: existing.id };
    }
    const id = allocId();
    return {
      tabs: [
        ...tabs,
        {
          id,
          kind: "editor",
          spaceId,
          title: basename(path),
          path,
          dirty: false,
          preview: false,
        } satisfies EditorTab,
      ],
      targetId: id,
    };
  }
  const persistent = tabs.find(
    (t) => t.kind === "editor" && t.path === path && !(t as EditorTab).preview,
  );
  if (persistent) return { tabs, targetId: persistent.id };
  // Reuse the slot if it already shows the same path.
  const existingPreview = tabs.find(
    (t) => t.kind === "editor" && t.path === path && (t as EditorTab).preview,
  );
  if (existingPreview) return { tabs, targetId: existingPreview.id };
  // Replace the current preview slot, or append a new one.
  const previewIdx = tabs.findIndex(
    (t) => t.kind === "editor" && (t as EditorTab).preview,
  );
  const id = allocId();
  const tab: EditorTab = {
    id,
    kind: "editor",
    spaceId,
    title: basename(path),
    path,
    dirty: false,
    preview: true,
  };
  if (previewIdx === -1) return { tabs: [...tabs, tab], targetId: id };
  const next = [...tabs];
  next[previewIdx] = tab;
  return { tabs: next, targetId: id };
}

export function planMarkdownOpen(
  tabs: Tab[],
  path: string,
  spaceId: string,
  allocId: () => number,
): TabOpenPlan {
  const existing = tabs.find((t) => t.kind === "markdown" && t.path === path);
  if (existing) return { tabs, targetId: existing.id };
  const id = allocId();
  const tab: MarkdownTab = {
    id,
    kind: "markdown",
    spaceId,
    title: basename(path),
    path,
  };
  return { tabs: [...tabs, tab], targetId: id };
}

type AiDiffOpenInput = {
  path: string;
  originalContent: string;
  proposedContent: string;
  approvalId: string;
  isNewFile: boolean;
};

export function planAiDiffOpen(
  tabs: Tab[],
  input: AiDiffOpenInput,
  spaceId: string,
  allocId: () => number,
): TabOpenPlan {
  const existing = tabs.find(
    (t) => t.kind === "ai-diff" && t.approvalId === input.approvalId,
  );
  if (existing) return { tabs, targetId: existing.id };
  const id = allocId();
  const tab: AiDiffTab = {
    id,
    kind: "ai-diff",
    spaceId,
    title: `${basename(input.path)} (AI diff)`,
    path: input.path,
    originalContent: input.originalContent,
    proposedContent: input.proposedContent,
    approvalId: input.approvalId,
    status: "pending",
    isNewFile: input.isNewFile,
  };
  return { tabs: [...tabs, tab], targetId: id };
}

/**
 * A diff tab goes once its ask is answered, the last tab of its workspace
 * too: kept there it read "Applied", after a denial as well (round 143).
 * `fallback` is the tab to show when the closed one was in view, -1 for none:
 * `back`, the tab it took the view from, while that still stands in its
 * workspace. Its neighbour took the user to the end of the strip after every
 * answer, away from the tab they were on.
 */
export function planAiDiffClose(
  tabs: Tab[],
  approvalId: string,
  back: number | null = null,
): { tabs: Tab[]; closedId: number; fallback: number } | null {
  const target = tabs.find(
    (t) => t.kind === "ai-diff" && t.approvalId === approvalId,
  );
  if (!target) return null;
  const stands = tabs.some(
    (t) => t.id === back && t.id !== target.id && t.spaceId === target.spaceId,
  );
  return {
    tabs: tabs.filter((t) => t.id !== target.id),
    closedId: target.id,
    fallback:
      stands && back !== null ? back : (tabAfterClose(tabs, target.id) ?? -1),
  };
}

/**
 * A diff tab that comes into view remembers the tab it took the view from,
 * while that one still stands: shown again because the diff tab over it
 * closed, it keeps the tab it had.
 */
export function noteCameOver(
  cameOver: Map<number, number>,
  tabs: Tab[],
  shown: number,
  before: number,
): void {
  if (shown === before) return;
  const diff = tabs.some((t) => t.id === shown && t.kind === "ai-diff");
  if (diff && tabs.some((t) => t.id === before)) cameOver.set(shown, before);
}

/**
 * The tab an ask's diff tab took the view from, taken out of `cameOver` as
 * the diff tab closes. A diff tab that came over this one goes back to this
 * one's tab instead.
 */
export function takeReturnTab(
  cameOver: Map<number, number>,
  tabs: Tab[],
  approvalId: string,
): number | null {
  const closing = tabs.find(
    (t) => t.kind === "ai-diff" && t.approvalId === approvalId,
  );
  if (!closing) return null;
  const back = cameOver.get(closing.id);
  cameOver.delete(closing.id);
  for (const [tab, over] of cameOver) {
    if (over !== closing.id) continue;
    if (back === undefined || back === tab) cameOver.delete(tab);
    else cameOver.set(tab, back);
  }
  return back ?? null;
}

/**
 * The diff tab of an ask in the workspace in view. A tab of another
 * workspace is on its way out (the tabs follow the workspace in view), and
 * showing it would put a tab in view that this workspace does not have.
 */
export function aiDiffTabOf(
  tabs: Tab[],
  approvalId: string,
  spaceId: string,
): number | null {
  const tab = tabs.find(
    (t) =>
      t.kind === "ai-diff" &&
      t.approvalId === approvalId &&
      t.spaceId === spaceId,
  );
  return tab ? tab.id : null;
}

/** Whether an ask's diff tab is the tab in view: closed, it shows another. */
export function aiDiffTabInView(
  tabs: Tab[],
  approvalId: string,
  activeId: number,
): boolean {
  return tabs.some(
    (t) =>
      t.id === activeId && t.kind === "ai-diff" && t.approvalId === approvalId,
  );
}

/** One new tab id per open, however often React runs its plan. */
export function onceId(allocator: RuntimeIdAllocator): () => number {
  let id: number | null = null;
  return () => {
    id ??= takeRuntimeId(allocator);
    return id;
  };
}

/**
 * Applies an open plan and activates its tab. React runs a state updater at
 * once only while the component has no pending update, otherwise at its next
 * render, so an id assigned inside one could still be null right after the
 * call: the tab was added but never activated (a file opened after the window
 * came back from minimized stayed behind the current tab). The plan runs on
 * the tabs already known, for an id the caller gets at once, and again inside
 * the updater on whatever is current then. The activation reads the updater's
 * choice: React runs it after the tabs updater, as the tabs state is declared
 * before `activeId`.
 *
 * `behind` adds the tab without showing it: the tab in view stays in view.
 * With no tab in view there is nothing to stay behind, and it is shown.
 */
export function applyTabOpen(
  plan: (tabs: Tab[]) => TabOpenPlan,
  tabsRef: { current: Tab[] },
  setTabs: (update: (tabs: Tab[]) => Tab[]) => void,
  setActiveId: (update: (id: number) => number) => void,
  behind = false,
): number {
  const now = plan(tabsRef.current);
  tabsRef.current = now.tabs;
  let targetId = now.targetId;
  let known: Tab[] = now.tabs;
  setTabs((tabs) => {
    const next = plan(tabs);
    targetId = next.targetId;
    known = next.tabs;
    return next.tabs;
  });
  setActiveId((active) => {
    if (!behind) return targetId;
    const target = known.find((tab) => tab.id === targetId);
    const inView = known.some(
      (tab) =>
        tab.id === active &&
        tab.id !== targetId &&
        tab.spaceId === target?.spaceId,
    );
    return inView ? active : targetId;
  });
  return now.targetId;
}

export function createTerminalTab(
  tabId: number,
  leafId: number,
  spaceId: string,
  cwd?: string,
  options: { title?: string; cold?: boolean } = {},
): TerminalTab {
  const assignedTitle = options.title?.trim();
  const title = assignedTitle || (cwd ? basename(cwd) : "shell");
  return {
    id: tabId,
    kind: "terminal",
    spaceId,
    cold: options.cold ?? true,
    title,
    ...(assignedTitle && { customTitle: title }),
    cwd,
    paneTree: { kind: "leaf", id: leafId, cwd },
    activeLeafId: leafId,
  };
}

/** The tabs with `tab` right after `after`, as a browser places a tab one of
 *  its pages opened, or at the end when there is no such tab. */
export function insertTabAfter(tabs: Tab[], tab: Tab, after?: number): Tab[] {
  const at = after === undefined ? -1 : tabs.findIndex((t) => t.id === after);
  return at < 0
    ? [...tabs, tab]
    : [...tabs.slice(0, at + 1), tab, ...tabs.slice(at + 1)];
}

export function planSpaceRemoval(
  tabs: Tab[],
  currentActiveId: number,
  spaceId: string,
  fallbackSpaceId: string,
): { tabs: Tab[]; disposeLeafIds: number[]; activeId: number } | null {
  const removed = tabs.filter((t) => t.spaceId === spaceId);
  if (removed.length === 0) return null;
  const disposeLeafIds = removed
    .filter((t) => t.kind === "terminal")
    .flatMap((t) => leafIds((t as TerminalTab).paneTree));
  const next = tabs.filter((t) => t.spaceId !== spaceId);
  let activeId = currentActiveId;
  if (!next.some((t) => t.id === currentActiveId)) {
    // The fallback space's last tab, or nothing at all: a space left empty
    // shows its launch deck rather than a shell nobody asked for.
    const inFallback = next.filter((t) => t.spaceId === fallbackSpaceId);
    activeId = inFallback.length ? inFallback[inFallback.length - 1].id : -1;
  }
  return { tabs: next, disposeLeafIds, activeId };
}

export function planSpaceReset(
  tabs: Tab[],
  spaceId: string,
  cwd: string | undefined,
  tabId: number,
  leafId: number,
): { tabs: Tab[]; disposeLeafIds: number[]; activeId: number } {
  const removed = tabs.filter((tab) => tab.spaceId === spaceId);
  const disposeLeafIds = removed
    .filter((tab) => tab.kind === "terminal")
    .flatMap((tab) => leafIds((tab as TerminalTab).paneTree));
  const nextTab: TerminalTab = {
    id: tabId,
    kind: "terminal",
    spaceId,
    title: "shell",
    cwd,
    paneTree: { kind: "leaf", id: leafId, cwd },
    activeLeafId: leafId,
  };
  return {
    tabs: [...tabs.filter((tab) => tab.spaceId !== spaceId), nextTab],
    disposeLeafIds,
    activeId: tabId,
  };
}

function patchTab(x: Tab, patch: TabPatch): Tab {
  if (x.kind === "terminal") {
    return {
      ...x,
      ...(patch.title !== undefined && { title: patch.title }),
      ...(patch.cwd !== undefined && { cwd: patch.cwd }),
      ...(patch.customTitle !== undefined && {
        customTitle: patch.customTitle === "" ? undefined : patch.customTitle,
      }),
    };
  }
  if (x.kind === "browser") {
    return {
      ...x,
      ...(patch.title !== undefined && { title: patch.title }),
      ...(patch.favicon !== undefined && {
        favicon: patch.favicon ?? undefined,
      }),
      ...(patch.url !== undefined && {
        url: patch.url,
      }),
      ...(patch.loading !== undefined && { loading: patch.loading }),
      ...(patch.external !== undefined && { external: patch.external }),
    };
  }
  if (x.kind === "markdown") {
    return {
      ...x,
      ...(patch.title !== undefined && { title: patch.title }),
    };
  }
  // editor tab: auto-promote from preview the moment the file becomes dirty.
  const autoPin =
    patch.dirty === true && (x as EditorTab).preview ? { preview: false } : {};
  return {
    ...x,
    ...autoPin,
    ...(patch.title !== undefined && { title: patch.title }),
    ...(patch.dirty !== undefined && { dirty: patch.dirty }),
    ...(patch.path !== undefined && { path: patch.path }),
    ...(patch.overrideLanguage !== undefined && {
      overrideLanguage: patch.overrideLanguage,
    }),
  };
}

/** Browser pages repeat their title, URL and loading state; a patch that
 * changes nothing keeps the tab, so the app above it does not re-render. */
function sameTab(before: Tab, after: Tab): boolean {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of keys) {
    if (before[key as keyof Tab] !== after[key as keyof Tab]) return false;
  }
  return true;
}

export function useTabs(initial?: Partial<TerminalTab>) {
  const initialIdsRef = useRef<{ tabId: number; leafId: number } | null>(null);
  if (initialIdsRef.current === null) {
    initialIdsRef.current = {
      tabId: takeRuntimeId(runtimeIds),
      leafId: takeRuntimeId(runtimeIds),
    };
  }
  const initialIds = initialIdsRef.current;
  const [tabs, setTabs] = useState<Tab[]>(() => {
    const { tabId, leafId } = initialIds;
    return [
      {
        id: tabId,
        kind: "terminal",
        spaceId: DEFAULT_SPACE_ID,
        cold: true,
        title: initial?.title ?? "shell",
        cwd: initial?.cwd,
        paneTree: { kind: "leaf", id: leafId, cwd: initial?.cwd },
        activeLeafId: leafId,
      },
    ];
  });
  useEffect(() => {
    reserveRuntimeIds(runtimeIds, [
      ...tabs.map((tab) => tab.id),
      ...tabs.flatMap((tab) =>
        tab.kind === "terminal" ? leafIds(tab.paneTree) : [],
      ),
    ]);
  }, [tabs]);
  const [activeId, setActiveId] = useState(initialIds.tabId);
  const [activeBrowserTabIds, setActiveBrowserTabIds] = useState<
    Record<string, number | null>
  >({});
  const setActiveBrowserTabId = useCallback(
    (spaceId: string, id: number | null) => {
      setActiveBrowserTabIds((m) => {
        if ((m[spaceId] ?? null) === id) return m;
        return { ...m, [spaceId]: id };
      });
    },
    [],
  );
  // Gates warming until boot resolves the restore, so no shell spawns before it.
  const [booted, setBooted] = useState(false);
  const nextIdRef = runtimeIds;
  const activeSpaceIdRef = useRef(DEFAULT_SPACE_ID);
  const tabsRef = useRef(tabs);
  const activeIdRef = useRef(activeId);

  useEffect(() => {
    tabsRef.current = tabs;
  }, [tabs]);

  // The tab each diff tab took the view from, by the diff tab's id.
  const cameOverRef = useRef(new Map<number, number>());
  useEffect(() => {
    const before = activeIdRef.current;
    activeIdRef.current = activeId;
    noteCameOver(cameOverRef.current, tabsRef.current, activeId, before);
  }, [activeId]);

  // Activating a cold tab warms it: one choke point for every activation path.
  // Not in a workspace that still waits for the user's word (resumeGate.ts):
  // its tab in view wakes once the user says resume.
  const resumePending = useResumePending();
  useEffect(() => {
    if (!booted) return;
    setTabs((curr) => {
      const t = curr.find((x) => x.id === activeId);
      if (!t?.cold || staysAsleep(resumePending, t)) return curr;
      return curr.map((x) => (x.id === activeId ? { ...x, cold: false } : x));
    });
  }, [activeId, booted, resumePending]);

  const warmTab = useCallback(
    (id: number) => {
      if (!booted) return;
      setTabs((current) => {
        const tab = current.find((candidate) => candidate.id === id);
        if (!tab?.cold) return current;
        return current.map((candidate) =>
          candidate.id === id ? { ...candidate, cold: false } : candidate,
        );
      });
    },
    [booted],
  );

  // A paired device's page (round 186) shows the computer's tabs: they come
  // from Anbo once the page has booted, and a change made here goes to it.
  useEffect(() => {
    if (!__ANBO_REMOTE__ || !booted) return;
    let live = true;
    let stop: (() => void) | undefined;
    void import("@/remote/deviceTabs").then((mirror) => {
      if (live) {
        stop = mirror.mirrorTabs({
          setTabs,
          activeId: () => activeIdRef.current,
          setActiveId,
        });
      }
    });
    return () => {
      live = false;
      stop?.();
    };
  }, [booted]);
  useEffect(() => {
    if (!__ANBO_REMOTE__) return;
    void import("@/remote/deviceTabs").then((mirror) =>
      mirror.tabsChanged(tabs),
    );
  }, [tabs]);

  // A paused space's tabs go cold again; App ends their processes once the
  // cold tabs are rendered (planSpacePause).
  const pauseSpaceTabs = useCallback((spaceId: string): boolean => {
    if (!planSpacePause(tabsRef.current, spaceId)) return false;
    setTabs((current) => planSpacePause(current, spaceId) ?? current);
    // Asleep again by the user's hand: opening it asks first, as after a start.
    useResumeGate.getState().ask([spaceId]);
    return true;
  }, []);

  const resumeSpaceTabs = useCallback(
    (spaceId: string) => {
      if (!booted) return;
      useResumeGate.getState().release(spaceId);
      setTabs((current) => {
        const ids = new Set(spaceResumeTabIds(current, spaceId));
        if (ids.size === 0) return current;
        return current.map((tab) =>
          ids.has(tab.id) ? { ...tab, cold: false } : tab,
        );
      });
    },
    [booted],
  );

  const allocId = useCallback(() => nextIdRef.current++, []);

  const markBooted = useCallback(() => setBooted(true), []);

  const setActiveSpaceForNewTabs = useCallback((spaceId: string) => {
    activeSpaceIdRef.current = spaceId;
  }, []);

  const replaceTabs = useCallback((next: Tab[], nextActiveId: number) => {
    if (next.length === 0) return;
    setTabs(next);
    setActiveId(nextActiveId);
  }, []);

  // Appends a cold terminal tab to a space without stealing focus, so the
  // overview can populate a space in place; it spawns when first opened.
  const newTabInSpace = useCallback(
    (
      spaceId: string,
      cwd?: string,
      options: { title?: string; warm?: boolean } = {},
    ) => {
      const tabId = nextIdRef.current++;
      const leafId = nextIdRef.current++;
      setTabs((curr) => [
        ...curr,
        createTerminalTab(tabId, leafId, spaceId, cwd, {
          title: options.title,
          cold: !options.warm,
        }),
      ]);
      return { tabId, leafId };
    },
    [],
  );

  // Reassigns a tab to another space. Returns true when the moved tab was active
  // and emptied its source space, so the caller should follow it into the target.
  const moveTabToSpace = useCallback(
    (tabId: number, targetSpaceId: string): boolean => {
      const curr = tabsRef.current;
      const tab = curr.find((t) => t.id === tabId);
      if (!tab || tab.spaceId === targetSpaceId) return false;
      setTabs((prev) =>
        prev.map((t) =>
          t.id === tabId ? moveTabIntoSpace(t, prev, targetSpaceId) : t,
        ),
      );
      if (activeIdRef.current !== tabId) return false;
      const fallback = tabAfterClose(curr, tabId);
      if (fallback !== null) {
        setActiveId(fallback);
        return false;
      }
      return true;
    },
    [],
  );

  // Positions a tab next to a target tab, inheriting the target's space. Returns
  // true when the active tab crossed into the target space and emptied its
  // source, so the caller should follow it.
  const reorderTab = useCallback(
    (tabId: number, targetTabId: number, edge: "top" | "bottom"): boolean => {
      if (tabId === targetTabId) return false;
      const curr = tabsRef.current;
      const moved = curr.find((t) => t.id === tabId);
      const target = curr.find((t) => t.id === targetTabId);
      if (!moved || !target) return false;
      const crossSpace = moved.spaceId !== target.spaceId;
      setTabs((prev) => {
        const without = prev.filter((t) => t.id !== tabId);
        let idx = without.findIndex((t) => t.id === targetTabId);
        if (idx < 0) return prev;
        if (edge === "bottom") idx += 1;
        const next: Tab = crossSpace
          ? moveTabIntoSpace(moved, prev, target.spaceId)
          : moved;
        without.splice(idx, 0, next);
        return without;
      });
      if (!crossSpace || activeIdRef.current !== tabId) return false;
      const fallback = tabAfterClose(curr, tabId);
      if (fallback !== null) {
        setActiveId(fallback);
        return false;
      }
      return true;
    },
    [],
  );

  const removeTabsForSpace = useCallback(
    (spaceId: string, fallbackSpaceId: string) => {
      let toDispose: number[] = [];
      setTabs((curr) => {
        const plan = planSpaceRemoval(
          curr,
          activeIdRef.current,
          spaceId,
          fallbackSpaceId,
        );
        if (!plan) return curr;
        toDispose = plan.disposeLeafIds;
        setActiveId(plan.activeId);
        return plan.tabs;
      });
      for (const lid of toDispose) disposeSession(lid);
    },
    [],
  );

  const newTab = useCallback((cwd?: string) => {
    const tabId = nextIdRef.current++;
    const leafId = nextIdRef.current++;
    setTabs((t) => [
      ...t,
      {
        id: tabId,
        kind: "terminal",
        spaceId: activeSpaceIdRef.current,
        title: "shell",
        cwd,
        paneTree: { kind: "leaf", id: leafId, cwd },
        activeLeafId: leafId,
      },
    ]);
    setActiveId(tabId);
    return tabId;
  }, []);

  const newBlockTab = useCallback((cwd?: string) => {
    const tabId = nextIdRef.current++;
    const leafId = nextIdRef.current++;
    setTabs((t) => [
      ...t,
      {
        id: tabId,
        kind: "terminal",
        spaceId: activeSpaceIdRef.current,
        title: "blocks",
        cwd,
        paneTree: { kind: "leaf", id: leafId, cwd },
        activeLeafId: leafId,
        blocks: true,
      },
    ]);
    setActiveId(tabId);
    return tabId;
  }, []);

  useEffect(() => {
    if (!import.meta.env?.DEV || typeof window === "undefined") return;
    (
      window as unknown as { __anboNewBlockTab?: (cwd?: string) => number }
    ).__anboNewBlockTab = newBlockTab;
  }, [newBlockTab]);

  const newAgentTabs = useCallback(
    (
      cwd: string | undefined,
      agent: AgentTabNameRequest,
      instances: AgentInstanceCount,
      agentResumes: Array<PersistedAgentResume | undefined> = [],
      options: {
        spaceId?: string;
        activate?: boolean;
        names?: readonly string[];
        cwds?: ReadonlyArray<string | undefined>;
        worktrees?: ReadonlyArray<AgentWorktree | undefined>;
      } = {},
    ) => {
      if (!Number.isInteger(instances) || instances < 1 || instances > 4) {
        throw new RangeError("Agent instance count must be between 1 and 4.");
      }
      const spaceId = options.spaceId ?? activeSpaceIdRef.current;
      const tabIds = Array.from(
        { length: instances },
        () => nextIdRef.current++,
      );
      const agentLeafIds = Array.from(
        { length: instances },
        () => nextIdRef.current++,
      );
      setTabs((current) => {
        const created = createAgentTerminalTabs({
          spaceId,
          cwd,
          agent,
          tabIds,
          agentLeafIds,
          agentResumes,
          occupiedNames: occupiedNamesInSpace(current, spaceId),
          names: options.names,
          cwds: options.cwds,
          worktrees: options.worktrees,
        });
        return [...current, ...created];
      });
      if (options.activate !== false) setActiveId(tabIds[0]);
      return { tabIds, leafIds: agentLeafIds };
    },
    [],
  );

  const newAgentTab = useCallback(
    (
      cwd: string | undefined,
      agent: AgentTabNameRequest,
      agentResume?: PersistedAgentResume,
    ) => {
      const { tabIds, leafIds: agentLeafIds } = newAgentTabs(cwd, agent, 1, [
        agentResume,
      ]);
      return { tabId: tabIds[0], leafId: agentLeafIds[0] };
    },
    [newAgentTabs],
  );

  const pinAgentResumeSession = useCallback(
    (
      leafId: number,
      sessionId: string,
      sessionBinding?: PersistedAgentResume["sessionBinding"],
    ) => {
      setTabs((current) =>
        current.map((tab) => {
          if (tab.kind !== "terminal" || !hasLeaf(tab.paneTree, leafId)) {
            return tab;
          }
          const paneTree = pinLeafAgentResumeSession(
            tab.paneTree,
            leafId,
            sessionId,
            sessionBinding,
          );
          return paneTree === tab.paneTree ? tab : { ...tab, paneTree };
        }),
      );
    },
    [],
  );

  const deactivateAgentResume = useCallback((leafId: number) => {
    setTabs((current) =>
      current.map((tab) => {
        if (tab.kind !== "terminal" || !hasLeaf(tab.paneTree, leafId)) {
          return tab;
        }
        const paneTree = deactivateLeafAgentResume(tab.paneTree, leafId);
        return paneTree === tab.paneTree ? tab : { ...tab, paneTree };
      }),
    );
  }, []);

  const setAgentEnded = useCallback(
    (leafId: number, ended: boolean, live?: (leafId: number) => boolean) => {
      setTabs((current) => withAgentEnded(current, leafId, ended, live));
    },
    [],
  );

  const armAgentResume = useCallback((leafId: number, sessionId: string) => {
    setTabs((current) =>
      withAgentEnded(current, leafId, false).map((tab) => {
        if (tab.kind !== "terminal" || !hasLeaf(tab.paneTree, leafId)) {
          return tab;
        }
        const paneTree = armLeafAgentResume(tab.paneTree, leafId, sessionId);
        return paneTree === tab.paneTree ? tab : { ...tab, paneTree };
      }),
    );
  }, []);

  const rearmAgentResume = useCallback(
    (leafId: number, agent: string, discoveryStartedAt: number) => {
      setTabs((current) =>
        current.map((tab) => {
          if (tab.kind !== "terminal" || !hasLeaf(tab.paneTree, leafId)) {
            return tab;
          }
          const paneTree = rearmLeafAgentResume(
            tab.paneTree,
            leafId,
            agent,
            discoveryStartedAt,
          );
          return paneTree === tab.paneTree ? tab : { ...tab, paneTree };
        }),
      );
    },
    [],
  );

  const adoptAgentResume = useCallback(
    (leafId: number, resume: AgentResumeState) => {
      setTabs((current) =>
        current.map((tab) => {
          if (tab.kind !== "terminal" || !hasLeaf(tab.paneTree, leafId)) {
            return tab;
          }
          const paneTree = adoptLeafAgentResume(tab.paneTree, leafId, resume);
          return paneTree === tab.paneTree ? tab : { ...tab, paneTree };
        }),
      );
    },
    [],
  );

  const replaceAgentResume = useCallback(
    (leafId: number, resume: AgentResumeState) => {
      setTabs((current) =>
        current.map((tab) => {
          if (tab.kind !== "terminal" || !hasLeaf(tab.paneTree, leafId)) {
            return tab;
          }
          const paneTree = replaceLeafAgentResume(tab.paneTree, leafId, resume);
          return paneTree === tab.paneTree ? tab : { ...tab, paneTree };
        }),
      );
    },
    [],
  );

  const adoptAgentIdentity = useCallback(
    (leafId: number, agent: AgentTabNameRequest) => {
      setTabs((current) => adoptDetectedAgentIdentity(current, leafId, agent));
    },
    [],
  );

  const newPrivateTab = useCallback((cwd?: string) => {
    const tabId = nextIdRef.current++;
    const leafId = nextIdRef.current++;
    setTabs((t) => [
      ...t,
      {
        id: tabId,
        kind: "terminal",
        spaceId: activeSpaceIdRef.current,
        title: "private",
        cwd,
        paneTree: { kind: "leaf", id: leafId, cwd },
        activeLeafId: leafId,
        private: true,
      },
    ]);
    setActiveId(tabId);
    return tabId;
  }, []);

  /**
   * Opens a file in an editor tab.
   *
   * - `pin = true` (default) — opens or activates a **persistent** tab.
   *   If the path is currently in the preview slot it is promoted in-place.
   *   Use this for programmatic opens (AI diff, New File dialog, etc.).
   * - `pin = false` — VSCode-style **preview** tab. A single shared slot is
   *   reused: if a persistent tab for the path already exists it is activated;
   *   otherwise the current preview slot is replaced with the new path.
   */
  const openFileTab = useCallback((path: string, pin = true) => {
    const spaceId = activeSpaceIdRef.current;
    const allocId = onceId(nextIdRef);
    return applyTabOpen(
      (tabs) => planFileOpen(tabs, path, pin, spaceId, allocId),
      tabsRef,
      setTabs,
      setActiveId,
    );
  }, []);

  /**
   * Promotes a preview tab to a persistent one. Called on double-click of the
   * tab title in the tab bar. Dirty editor tabs also auto-promote.
   */
  const pinTab = useCallback((id: number) => {
    setTabs((curr) =>
      curr.map((t) => {
        if (t.id !== id) return t;
        if ((t.kind === "editor" || t.kind === "git-diff") && t.preview) {
          return { ...t, preview: false };
        }
        return t;
      }),
    );
  }, []);

  // `behind`: the ask came while the user types in a terminal or an editor.
  // The tab that took their place took their keys too, so it waits behind.
  const openAiDiffTab = useCallback(
    (input: AiDiffOpenInput, behind = false) => {
      const spaceId = activeSpaceIdRef.current;
      const allocId = onceId(nextIdRef);
      return applyTabOpen(
        (tabs) => planAiDiffOpen(tabs, input, spaceId, allocId),
        tabsRef,
        setTabs,
        setActiveId,
        behind,
      );
    },
    [],
  );

  /** Brings an ask's diff tab in front, as its card's own link asks for. */
  const showAiDiffTab = useCallback((approvalId: string) => {
    const id = aiDiffTabOf(
      tabsRef.current,
      approvalId,
      activeSpaceIdRef.current,
    );
    if (id === null) return false;
    setActiveId(id);
    return true;
  }, []);

  const setAiDiffStatus = useCallback(
    (approvalId: string, status: AiDiffStatus) => {
      setTabs((curr) =>
        curr.map((t) =>
          t.kind === "ai-diff" && t.approvalId === approvalId
            ? { ...t, status }
            : t,
        ),
      );
    },
    [],
  );

  const closeAiDiffTab = useCallback((approvalId: string) => {
    // The tab under it comes into view without the user asking: a terminal
    // there must not take the keys of a user who types to the agent.
    if (aiDiffTabInView(tabsRef.current, approvalId, activeIdRef.current)) {
      tabShownUnasked();
    }
    const back = takeReturnTab(
      cameOverRef.current,
      tabsRef.current,
      approvalId,
    );
    setTabs((curr) => {
      const plan = planAiDiffClose(curr, approvalId, back);
      if (!plan) return curr;
      setActiveId((active) =>
        plan.closedId === active ? plan.fallback : active,
      );
      return plan.tabs;
    });
  }, []);

  const newBrowserTab = useCallback(
    (
      url: string,
      activate = true,
      spaceId = activeSpaceIdRef.current,
      external?: ExternalBrowser,
      after?: number,
    ) => {
      const id = nextIdRef.current++;
      setTabs((t) =>
        insertTabAfter(
          t,
          {
            id,
            kind: "browser",
            spaceId,
            title: titleFromUrl(url),
            url,
            ...(external && { external, loading: false }),
          },
          after,
        ),
      );
      if (activate) setActiveId(id);
      return id;
    },
    [],
  );

  const newMarkdownTab = useCallback((path: string) => {
    const spaceId = activeSpaceIdRef.current;
    const allocId = onceId(nextIdRef);
    return applyTabOpen(
      (tabs) => planMarkdownOpen(tabs, path, spaceId, allocId),
      tabsRef,
      setTabs,
      setActiveId,
    );
  }, []);

  const setOverrideLanguage = useCallback((id: number, lang: string | null) => {
    setTabs((curr) =>
      curr.map((t) => {
        if (t.id !== id || t.kind !== "editor") return t;
        return {
          ...t,
          overrideLanguage: lang,
        };
      }),
    );
  }, []);

  const setMarkdownView = useCallback(
    (id: number, mode: "rendered" | "raw") => {
      setTabs((curr) =>
        curr.map((t) => {
          if (
            t.id !== id ||
            !isMarkdownPath((t as { path?: string }).path ?? "")
          )
            return t;
          if (mode === "raw" && t.kind === "markdown") {
            return {
              ...t,
              kind: "editor" as const,
              dirty: false,
              preview: false,
              overrideLanguage:
                (t as { overrideLanguage?: string | null }).overrideLanguage ??
                null,
            };
          }
          if (mode === "rendered" && t.kind === "editor") {
            if (t.dirty) return t;
            return {
              id: t.id,
              kind: "markdown" as const,
              spaceId: t.spaceId,
              cold: t.cold,
              title: t.title,
              path: t.path,
              overrideLanguage: t.overrideLanguage ?? null,
            };
          }
          return t;
        }),
      );
    },
    [],
  );

  const openGitDiffTab = useCallback((input: GitDiffOpenInput, pin = false) => {
    const curr = tabsRef.current;
    const plan = planGitDiffOpen(
      curr,
      input,
      activeSpaceIdRef.current,
      pin,
      () => nextIdRef.current++,
    );
    if (plan.tabs !== curr) {
      tabsRef.current = plan.tabs;
      setTabs(plan.tabs);
    }
    setActiveId(plan.targetId);
    return plan.targetId;
  }, []);

  const openCommitHistoryTab = useCallback(
    (input: { repoRoot: string; branch?: string | null }) => {
      const curr = tabsRef.current;
      const existing = curr.find(
        (t) => t.kind === "git-history" && t.repoRoot === input.repoRoot,
      );
      const title = input.branch ? `History · ${input.branch}` : "Git History";
      if (existing) {
        const nextTabs = curr.map((t) =>
          t.id === existing.id ? { ...t, title } : t,
        );
        tabsRef.current = nextTabs;
        setTabs(nextTabs);
        setActiveId(existing.id);
        return existing.id;
      }
      const id = nextIdRef.current++;
      const nextTabs = [
        ...curr,
        {
          id,
          kind: "git-history",
          spaceId: activeSpaceIdRef.current,
          title,
          repoRoot: input.repoRoot,
        } satisfies GitHistoryTab,
      ];
      tabsRef.current = nextTabs;
      setTabs(nextTabs);
      setActiveId(id);
      return id;
    },
    [],
  );

  const openCommitFileDiffTab = useCallback(
    (input: {
      repoRoot: string;
      sha: string;
      shortSha: string;
      subject: string;
      path: string;
      originalPath: string | null;
    }) => {
      const curr = tabsRef.current;
      const existing = curr.find(
        (t) =>
          t.kind === "git-commit-file" &&
          t.repoRoot === input.repoRoot &&
          t.sha === input.sha &&
          t.path === input.path,
      );
      const title = `${basename(input.path)} @ ${input.shortSha}`;
      if (existing) {
        const nextTabs = curr.map((t) =>
          t.id === existing.id
            ? {
                ...t,
                title,
                subject: input.subject,
                originalPath: input.originalPath,
              }
            : t,
        );
        tabsRef.current = nextTabs;
        setTabs(nextTabs);
        setActiveId(existing.id);
        return existing.id;
      }
      const id = nextIdRef.current++;
      const nextTabs = [
        ...curr,
        {
          id,
          kind: "git-commit-file",
          spaceId: activeSpaceIdRef.current,
          title,
          repoRoot: input.repoRoot,
          sha: input.sha,
          shortSha: input.shortSha,
          subject: input.subject,
          path: input.path,
          originalPath: input.originalPath,
        } satisfies GitCommitFileDiffTab,
      ];
      tabsRef.current = nextTabs;
      setTabs(nextTabs);
      setActiveId(id);
      return id;
    },
    [],
  );

  const closeTab = useCallback((id: number) => {
    let toDispose: number[] = [];
    noteTabClosed(id);
    setTabs((curr) => {
      const fallback = tabAfterClose(curr, id);
      const target = curr.find((t) => t.id === id);
      if (target?.kind === "terminal") {
        toDispose = leafIds(target.paneTree);
      }
      const next = curr.filter((t) => t.id !== id);
      // Last tab closed → empty tabs (workspace welcome). activeId=-1 when none left.
      setActiveId((active) => (id === active ? (fallback ?? -1) : active));
      return next;
    });
    for (const lid of toDispose) disposeSession(lid);
  }, []);

  // A close that is not the user's own (an agent's, a shell that ended): a
  // terminal that comes into view in its place leaves the keys where they are.
  const closeTabUnasked = useCallback(
    (id: number) => {
      tabClosedUnasked(id, activeIdRef.current);
      closeTab(id);
    },
    [closeTab],
  );

  const updateTab = useCallback((id: number, patch: TabPatch) => {
    setTabs((t) => {
      let changed = false;
      const next = t.map((x) => {
        if (x.id !== id) return x;
        const updated = patchTab(x, patch);
        if (sameTab(x, updated)) return x;
        changed = true;
        return updated;
      });
      return changed ? next : t;
    });
  }, []);

  const selectByIndex = useCallback(
    (idx: number, spaceId?: string) => {
      const t = spaceId ? pickTabBySpaceIndex(tabs, idx, spaceId) : tabs[idx];
      if (t) setActiveId(t.id);
    },
    [tabs],
  );

  /** Update a leaf's cwd; mirror to the tab's `cwd` when the leaf is active.
   * Bails out without setTabs when nothing actually changed — shell integration
   * re-emits OSC 7 on every prompt, including empty Enters, so this fires at
   * keystroke rate. Always-setTabs there cascades a paneTree re-render across
   * every open tab. */
  const setLeafCwd = useCallback((leafId: number, cwd: string) => {
    setTabs((curr) => {
      let changed = false;
      const next = curr.map((t) => {
        if (t.kind !== "terminal" || !hasLeaf(t.paneTree, leafId)) return t;
        const paneTree = setLeafCwdInTree(t.paneTree, leafId, cwd);
        const isActive = t.activeLeafId === leafId;
        const cwdChanged = isActive && t.cwd !== cwd;
        if (paneTree === t.paneTree && !cwdChanged) return t;
        changed = true;
        return { ...t, paneTree, ...(cwdChanged && { cwd }) };
      });
      return changed ? next : curr;
    });
  }, []);

  const focusPane = useCallback((tabId: number, leafId: number) => {
    setTabs((curr) =>
      curr.map((t) => {
        if (t.id !== tabId || t.kind !== "terminal") return t;
        if (!hasLeaf(t.paneTree, leafId)) return t;
        if (t.activeLeafId === leafId) return t;
        const cwd = findLeafCwd(t.paneTree, leafId);
        return {
          ...t,
          activeLeafId: leafId,
          ...(cwd !== undefined && { cwd }),
        };
      }),
    );
  }, []);

  const focusNextPaneInTab = useCallback((tabId: number, delta: 1 | -1) => {
    setTabs((curr) =>
      curr.map((t) => {
        if (t.id !== tabId || t.kind !== "terminal") return t;
        const next = nextLeafId(t.paneTree, t.activeLeafId, delta);
        if (next === t.activeLeafId) return t;
        const cwd = findLeafCwd(t.paneTree, next);
        return { ...t, activeLeafId: next, ...(cwd !== undefined && { cwd }) };
      }),
    );
  }, []);

  const swapActivePaneInDirection = useCallback(
    (tabId: number, direction: PaneDirection, bounds?: PaneBounds[]) => {
      setTabs((curr) =>
        curr.map((t) => {
          if (t.id !== tabId || t.kind !== "terminal") return t;
          const paneTree = swapLeafInDirection(
            t.paneTree,
            t.activeLeafId,
            direction,
            bounds,
          );
          return paneTree === t.paneTree ? t : { ...t, paneTree };
        }),
      );
    },
    [],
  );

  const closePaneByLeaf = useCallback((leafId: number): void => {
    let didRemove = false;
    setTabs((curr) => {
      const tab = curr.find(
        (t) => t.kind === "terminal" && hasLeaf(t.paneTree, leafId),
      );
      if (tab?.kind !== "terminal") return curr;
      const newTree = removeLeaf(tab.paneTree, leafId);
      if (newTree === null) {
        const fallback = tabAfterClose(curr, tab.id);
        if (fallback === null) return curr;
        const next = curr.filter((x) => x.id !== tab.id);
        setActiveId((active) => (active === tab.id ? fallback : active));
        didRemove = true;
        return next;
      }
      const remaining = leafIds(newTree);
      let newActive = tab.activeLeafId;
      if (tab.activeLeafId === leafId) {
        const sib = siblingLeafOf(tab.paneTree, leafId);
        newActive = sib && remaining.includes(sib) ? sib : remaining[0];
      }
      didRemove = true;
      return curr.map((x) =>
        x.id === tab.id
          ? { ...x, paneTree: newTree, activeLeafId: newActive }
          : x,
      );
    });
    if (didRemove) disposeSession(leafId);
  }, []);

  const resetSpace = useCallback((spaceId: string, cwd?: string) => {
    const tabId = nextIdRef.current++;
    const leafId = nextIdRef.current++;
    let toDispose: number[] = [];
    setTabs((curr) => {
      const plan = planSpaceReset(curr, spaceId, cwd, tabId, leafId);
      toDispose = plan.disposeLeafIds;
      return plan.tabs;
    });
    setActiveId(tabId);
    for (const id of toDispose) disposeSession(id);
    return tabId;
  }, []);

  // Workspace tanpa tab terbuka (welcome state). Buang semua tab + dispose sesi PTY.
  // activeId=-1 → efek warming tak menemukan tab → tak ada spawn.
  const clearTabs = useCallback(() => {
    setTabs((curr) => {
      for (const t of curr) {
        if (t.kind === "terminal")
          for (const lid of leafIds(t.paneTree)) disposeSession(lid);
      }
      return [];
    });
    setActiveId(-1);
  }, []);

  const reorderTabByGap = useCallback((fromId: number, toGapIndex: number) => {
    setTabs((prev) => reorderTabsByGap(prev, fromId, toGapIndex));
  }, []);

  return {
    tabs,
    setTabs,
    activeId,
    setActiveId,
    warmTab,
    pauseSpaceTabs,
    resumeSpaceTabs,
    allocId,
    replaceTabs,
    moveTabToSpace,
    reorderTab,
    reorderTabByGap,
    newTabInSpace,
    removeTabsForSpace,
    markBooted,
    setActiveSpaceForNewTabs,
    setOverrideLanguage,
    newTab,
    newBlockTab,
    newAgentTab,
    newAgentTabs,
    pinAgentResumeSession,
    deactivateAgentResume,
    armAgentResume,
    setAgentEnded,
    rearmAgentResume,
    adoptAgentResume,
    replaceAgentResume,
    adoptAgentIdentity,
    newPrivateTab,
    openFileTab,
    pinTab,
    newBrowserTab,
    activeBrowserTabIds,
    setActiveBrowserTabId,
    newMarkdownTab,
    setMarkdownView,
    openAiDiffTab,
    showAiDiffTab,
    openGitDiffTab,
    openCommitHistoryTab,
    openCommitFileDiffTab,
    setAiDiffStatus,
    closeAiDiffTab,
    closeTab,
    closeTabUnasked,
    updateTab,
    selectByIndex,
    setLeafCwd,
    focusPane,
    focusNextPaneInTab,
    swapActivePaneInDirection,
    closePaneByLeaf,
    resetSpace,
    clearTabs,
  };
}
