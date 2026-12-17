import {
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
} from "@/components/ui/context-menu";
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "@/components/ui/dropdown-menu";
import {
  COMPACT_CONTENT,
  COMPACT_ITEM,
} from "@/modules/explorer/lib/menuItemClass";
import type { ComponentType, ReactNode } from "react";
import { toast } from "sonner";
import { type PastSessionRef, threadActions } from "../lib/threadActions";
import {
  isSnoozed,
  snoozeChoices,
  type ThreadKey,
  useThreadMeta,
} from "../lib/threadMeta";

type ItemProps = {
  className?: string;
  onSelect?: (event: Event) => void;
  disabled?: boolean;
  children?: ReactNode;
};
type Kit = {
  Item: ComponentType<ItemProps>;
  Sub: ComponentType<{ children?: ReactNode }>;
  SubTrigger: ComponentType<{ className?: string; children?: ReactNode }>;
  SubContent: ComponentType<{ className?: string; children?: ReactNode }>;
  Separator: ComponentType<{ className?: string }>;
};

export const DROPDOWN_KIT: Kit = {
  Item: DropdownMenuItem as ComponentType<ItemProps>,
  Sub: DropdownMenuSub,
  SubTrigger: DropdownMenuSubTrigger,
  SubContent: DropdownMenuSubContent,
  Separator: DropdownMenuSeparator,
};

export const CONTEXT_KIT: Kit = {
  Item: ContextMenuItem as ComponentType<ItemProps>,
  Sub: ContextMenuSub,
  SubTrigger: ContextMenuSubTrigger,
  SubContent: ContextMenuSubContent,
  Separator: ContextMenuSeparator,
};

/** What a menu acts on: an open thread (its leaf) or a past session. */
export type ThreadMenuTarget = {
  key: ThreadKey;
  /** The pane of an open thread; null for a past session. */
  leafId: number | null;
  /** The CLI session, when Anbo knows it. */
  session: PastSessionRef | null;
};

function copySessionId(id: string): void {
  void navigator.clipboard.writeText(id).then(
    () => toast.success("Session ID copied", { description: id }),
    () => toast.error("Could not copy the session ID"),
  );
}

/**
 * The thread actions T3 has on a thread (round 174): rename, pin, snooze,
 * fork, restart, copy its id, archive. The same items serve the row's
 * context menu, its "⋯" button and the thread header.
 */
export function ThreadMenuItems({
  kit,
  target,
  onRename,
  onFind,
}: {
  kit: Kit;
  target: ThreadMenuTarget;
  onRename: () => void;
  onFind?: () => void;
}) {
  const { Item, Sub, SubTrigger, SubContent, Separator } = kit;
  const meta = useThreadMeta((s) => s.meta[target.key]);
  const { setPinned, snooze, setArchived } = useThreadMeta.getState();
  const open = target.leafId !== null;
  const session = target.session;
  const snoozed = isSnoozed(meta, Date.now());
  const actions = threadActions();
  return (
    <>
      <Item className={COMPACT_ITEM} onSelect={onRename}>
        Rename…
        <span className="ml-auto text-muted-foreground">F2</span>
      </Item>
      {open || meta?.pinnedAt ? (
        <Item
          className={COMPACT_ITEM}
          onSelect={() => setPinned(target.key, !meta?.pinnedAt)}
        >
          {meta?.pinnedAt ? "Unpin" : "Pin"}
        </Item>
      ) : null}
      {open ? (
        snoozed ? (
          <Item
            className={COMPACT_ITEM}
            onSelect={() => snooze(target.key, null)}
          >
            Wake now
          </Item>
        ) : (
          <Sub>
            <SubTrigger className={COMPACT_ITEM}>Snooze</SubTrigger>
            <SubContent className={COMPACT_CONTENT}>
              {snoozeChoices(new Date()).map((choice) => (
                <Item
                  key={choice.label}
                  className={COMPACT_ITEM}
                  onSelect={() => snooze(target.key, choice.until)}
                >
                  {choice.label}
                </Item>
              ))}
            </SubContent>
          </Sub>
        )
      ) : null}
      {onFind ? (
        <Item className={COMPACT_ITEM} onSelect={onFind}>
          Find in thread
          <span className="ml-auto text-muted-foreground">Ctrl+F</span>
        </Item>
      ) : null}
      {session || open ? <Separator /> : null}
      {!open && session ? (
        <Item
          className={COMPACT_ITEM}
          onSelect={() => actions?.openSession(session)}
        >
          Open
        </Item>
      ) : null}
      {session ? (
        <Item
          className={COMPACT_ITEM}
          disabled={!actions}
          onSelect={() =>
            open && target.leafId !== null
              ? actions?.forkThread(target.leafId)
              : actions?.openSession(session, { fork: true })
          }
        >
          Fork into a new thread
        </Item>
      ) : null}
      {open && target.leafId !== null && session ? (
        <Item
          className={COMPACT_ITEM}
          disabled={!actions}
          onSelect={() =>
            target.leafId !== null && actions?.restartThread(target.leafId)
          }
        >
          Restart session
        </Item>
      ) : null}
      {session ? (
        <Item
          className={COMPACT_ITEM}
          onSelect={() => copySessionId(session.sessionId)}
        >
          Copy session ID
        </Item>
      ) : null}
      {session ? (
        <>
          <Separator />
          {open && target.leafId !== null ? (
            <Item
              className={COMPACT_ITEM}
              onSelect={() =>
                target.leafId !== null && actions?.archiveThread(target.leafId)
              }
            >
              Archive
            </Item>
          ) : (
            <Item
              className={COMPACT_ITEM}
              onSelect={() => setArchived(target.key, !meta?.archivedAt)}
            >
              {meta?.archivedAt ? "Unarchive" : "Archive"}
            </Item>
          )}
        </>
      ) : null}
    </>
  );
}
