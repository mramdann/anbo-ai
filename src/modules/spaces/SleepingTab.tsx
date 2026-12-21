/**
 * A saved tab in view beside a running one, while its workspace still waits
 * for the user's word (ResumeGate). It says so, where the pane was blank;
 * pressing it brings the pause screen.
 */
export function SleepingTab({
  title,
  onOpen,
}: {
  title: string;
  onOpen: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onOpen}
      className="grid size-full place-items-center p-6 text-center text-[12px] text-muted-foreground hover:text-foreground"
    >
      <span className="max-w-64">
        "{title}" is a saved tab that has not started yet. Click to choose.
      </span>
    </button>
  );
}
