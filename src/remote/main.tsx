// First: Tauri's internals stand-in, before any component can call them.
import "./shim";
import "sonner/dist/styles.css";
import "../styles/globals.css";

import { ThemeProvider } from "@/modules/theme";
import { lazy, Suspense, useEffect, useState } from "react";
import ReactDOM from "react-dom/client";
import { me } from "./connection";
import { PairScreen } from "./PairScreen";

// The threads and everything they draw load once the device is paired.
const RemoteApp = lazy(() =>
  import("./RemoteApp").then((m) => ({ default: m.RemoteApp })),
);

function Root() {
  const [paired, setPaired] = useState<boolean | null>(null);
  useEffect(() => {
    if (/(?:^|[#&])pair=/.test(window.location.hash)) {
      setPaired(false);
      return;
    }
    me()
      .then((who) => setPaired(who.paired))
      .catch(() => setPaired(false));
  }, []);
  if (paired === null) return null;
  if (!paired) return <PairScreen onPaired={() => setPaired(true)} />;
  return (
    <Suspense fallback={null}>
      <RemoteApp onUnpaired={() => setPaired(false)} />
    </Suspense>
  );
}

ReactDOM.createRoot(
  document.getElementById("remote-root") as HTMLElement,
).render(
  <ThemeProvider>
    <Root />
  </ThemeProvider>,
);
