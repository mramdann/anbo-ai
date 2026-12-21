import { useEffect, useState } from "react";
import { useDeviceLink } from "./device";

/** A blip that heals by itself is not worth a word. */
const SAY_AFTER_MS = 2_500;

/** While the line to Anbo is down, what the page shows is old and what it
 *  sends does not arrive: it says so. */
export function LinkNotice() {
  const down = useDeviceLink((s) => s.link !== "open");
  const [late, setLate] = useState(false);
  useEffect(() => {
    if (!down) return;
    const timer = window.setTimeout(() => setLate(true), SAY_AFTER_MS);
    return () => {
      window.clearTimeout(timer);
      setLate(false);
    };
  }, [down]);
  if (!down || !late) return null;
  return (
    <div
      role="status"
      className="fixed inset-x-0 top-11 z-50 mx-auto w-fit max-w-[90vw] rounded-md border border-border bg-popover px-3 py-1.5 text-center text-[12px] text-popover-foreground shadow-md"
    >
      No connection to Anbo on the computer. Trying again…
    </div>
  );
}
