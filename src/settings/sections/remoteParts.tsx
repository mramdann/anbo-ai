"use no memo"; // Drawn anew every second for the countdown: remembering buys nothing.

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { Copy01Icon, Delete02Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon, type IconSvgElement } from "@hugeicons/react";
import type { ReactNode } from "react";
import { copy } from "./remoteShared";

export function CopyIcon({ text }: { text: string }) {
  return (
    <button
      type="button"
      aria-label={`Copy ${text}`}
      className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
      onClick={() => copy(text)}
    >
      <HugeiconsIcon icon={Copy01Icon} size={13} />
    </button>
  );
}

/** One of a few choices, side by side. */
export function Choice({
  chosen,
  onChoose,
  children,
}: {
  chosen: boolean;
  onChoose: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={chosen}
      onClick={onChoose}
      className={cn(
        "rounded-md border px-2 py-0.5 text-[11px]",
        chosen
          ? "border-foreground/50 bg-accent"
          : "border-border/60 text-muted-foreground hover:text-foreground",
      )}
    >
      {children}
    </button>
  );
}

/** A one-time code to type elsewhere. */
export function OneTimeCode({
  lead,
  code,
  note,
  copies,
  copyLabel,
  onCancel,
  children,
}: {
  lead: string;
  code: string;
  note: string;
  copies: string;
  copyLabel: string;
  onCancel: () => void;
  children?: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-2">
      <p className="text-[12px]">{lead}</p>
      <p className="font-mono text-[20px] font-semibold tracking-[0.12em]">
        {code}
      </p>
      <p className="text-[11px] text-muted-foreground">{note}</p>
      {children}
      <div className="mt-auto flex gap-2">
        <Button size="sm" variant="outline" onClick={() => copy(copies)}>
          <HugeiconsIcon icon={Copy01Icon} size={13} />
          {copyLabel}
        </Button>
        <Button size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

/** A device or an app that may reach Anbo, and the button that ends it. */
export function AllowedRow({
  icon,
  label,
  detail,
  onRevoke,
  revokeLabel = "Revoke",
}: {
  icon: IconSvgElement;
  label: ReactNode;
  detail: string;
  onRevoke: () => void;
  revokeLabel?: string;
}) {
  return (
    <div className="flex items-center gap-3 rounded-md border border-border/60 bg-card/60 px-3 py-2">
      <HugeiconsIcon
        icon={icon}
        size={16}
        className="shrink-0 text-muted-foreground"
      />
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="flex items-center gap-1.5 text-[12px] font-medium">
          {label}
        </span>
        <span className="truncate text-[10.5px] text-muted-foreground">
          {detail}
        </span>
      </div>
      <Button
        size="sm"
        variant="ghost"
        className="text-destructive hover:text-destructive"
        onClick={onRevoke}
      >
        <HugeiconsIcon icon={Delete02Icon} size={13} />
        {revokeLabel}
      </Button>
    </div>
  );
}
