import { joinTurn } from "@/lib/beat";
import { cn } from "@/lib/utils";

// From the bright spoke back along the trail behind it.
const SPOKES = [1, 0.86, 0.72, 0.58, 0.46, 0.36, 0.28, 0.2];

/**
 * The working agent's indicator: eight spokes, the bright one a place further
 * eight times a second. It can stand for minutes, which a smoothly rotating
 * icon paid for at the display's frame rate (see `joinTurn`).
 */
export function BusySpinner({
  className,
  decorative,
}: {
  className?: string;
  /** The text beside it says what runs: nothing is announced. */
  decorative?: boolean;
}) {
  return (
    <svg
      ref={joinTurn}
      viewBox="0 0 24 24"
      fill="none"
      {...(decorative
        ? { "aria-hidden": true }
        : { role: "status", "aria-label": "Working" })}
      className={cn("anbo-turn size-4 shrink-0", className)}
    >
      {SPOKES.map((opacity, index) => (
        <path
          key={opacity}
          d="M12 3V6.5"
          stroke="currentColor"
          strokeWidth={2}
          strokeLinecap="round"
          opacity={opacity}
          transform={`rotate(${-45 * index} 12 12)`}
        />
      ))}
    </svg>
  );
}
