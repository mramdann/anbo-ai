// First: Tauri's internals stand-in, before any component can call them.
import "./shim";
import "sonner/dist/styles.css";
import "../styles/globals.css";
import "./remote.css";

import { ThemeProvider } from "@/modules/theme";
import { type ComponentType, useEffect, useState } from "react";
import ReactDOM from "react-dom/client";
import { me } from "./connection";
import { enterByTicket, framed, tellParent } from "./embed";
import { PairScreen } from "./PairScreen";

/**
 * A paired device runs the whole app (round 185), the one Anbo's window
 * runs, against Anbo on the computer. It loads only after the page has
 * taken on the computer's OS and paths: the app reads them as it loads.
 */
function DeviceApp({ onUnpaired }: { onUnpaired: () => void }) {
  const [parts, setParts] = useState<{
    App: ComponentType;
    LinkNotice: ComponentType;
    PathPicker: ComponentType;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void (async () => {
      const { startDevice } = await import("./device");
      await startDevice(onUnpaired);
      const [{ default: App }, { LinkNotice }, { PathPicker }] =
        await Promise.all([
          import("@/app/App"),
          import("./LinkNotice"),
          import("./PathPicker"),
        ]);
      if (live) setParts({ App, LinkNotice, PathPicker });
    })().catch((cause: unknown) => {
      if (live)
        setError(cause instanceof Error ? cause.message : String(cause));
    });
    return () => {
      live = false;
    };
  }, [onUnpaired]);
  if (error) {
    return (
      <ThemeProvider>
        <div className="grid h-dvh place-items-center bg-background p-6 text-center text-sm text-muted-foreground">
          <div>
            <p>Anbo on the computer did not answer: {error}</p>
            <button
              type="button"
              className="mt-3 rounded-md border border-border px-3 py-1.5 text-foreground hover:bg-accent"
              onClick={() => window.location.reload()}
            >
              Try again
            </button>
          </div>
        </div>
      </ThemeProvider>
    );
  }
  if (!parts) {
    return (
      <div className="grid h-dvh place-items-center bg-background text-sm text-muted-foreground">
        Connecting to Anbo…
      </div>
    );
  }
  return (
    <>
      <parts.App />
      <parts.LinkNotice />
      <parts.PathPicker />
    </>
  );
}

function Root() {
  const [paired, setPaired] = useState<boolean | null>(null);
  useEffect(() => {
    if (/(?:^|[#&])pair=/.test(window.location.hash)) {
      setPaired(false);
      return;
    }
    enterByTicket()
      .then(me)
      .then((who) => setPaired(who.paired))
      .catch(() => setPaired(false));
  }, []);
  // In another Anbo's window there is no code to type: that Anbo asks for a
  // new ticket.
  useEffect(() => {
    if (paired === false && framed) tellParent("anbo:enter");
  }, [paired]);
  if (paired === null || (!paired && framed)) return null;
  if (!paired) {
    return (
      <ThemeProvider>
        {/* Afresh: the settings and the theme this screen asked for were
            refused, and are not asked for again. */}
        <PairScreen onPaired={() => window.location.reload()} />
      </ThemeProvider>
    );
  }
  return <DeviceApp onUnpaired={() => setPaired(false)} />;
}

ReactDOM.createRoot(
  document.getElementById("remote-root") as HTMLElement,
).render(<Root />);
