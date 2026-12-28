import { ArrowLeft01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { comeBack } from "./away";

/** The title bar while another computer's Anbo shows: which, and back. */
export default function AwayTitle({ name }: { name: string }) {
  return (
    <>
      <button
        type="button"
        onClick={comeBack}
        title="Back to this computer"
        className="flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 text-chrome text-muted-foreground hover:bg-accent hover:text-foreground"
      >
        <HugeiconsIcon icon={ArrowLeft01Icon} size={14} />
        This computer
      </button>
      <span className="truncate text-chrome font-medium">{name}</span>
    </>
  );
}
