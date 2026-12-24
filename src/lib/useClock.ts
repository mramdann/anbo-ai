import { useEffect, useState } from "react";

/** The time now, read again every `everyMs`: for what goes stale by the clock
 *  alone, such as how long until a limit resets. */
export function useClock(everyMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(timer);
  }, [everyMs]);
  return now;
}
