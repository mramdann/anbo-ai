import { beginPageWork } from "@/lib/nativeWorkOrder";
import { IS_WINDOWS } from "@/lib/platform";
import type { WorkspaceEnv } from "@/modules/workspace";
import {
  isWindowPresentationDocumentVisible,
  isWindowPresentationCovered,
  subscribeWindowPresentation,
} from "@/lib/windowPresentation";
import { Alert02Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { isTauri } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  forwardRef,
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { useAgentCallsign } from "@/modules/agents/lib/agentCallsign";
import {
  noteUserInPage,
  noteUserLeftPage,
  noteUserUsedBrowserTab,
  registerPageKeyboard,
} from "@/modules/tabs/lib/browserTabShow";
import { BROWSER_PANEL_ATTRIBUTE } from "@/modules/tabs/lib/dockContentArea";
import { useTheme } from "@/modules/theme";
import {
  ensureBrowserAutomationActivityListener,
  useBrowserAutomationActor,
} from "./automationActivity";
import {
  applyBrowserDesignStatus,
  getBrowserDesignStatus,
  useBrowserDesign,
} from "./design/designState";
import { readDesignTheme } from "./design/designTheme";
import {
  setAutomationEffectsEnabled,
  useAutomationEffectsEnabled,
} from "./automationState";
import {
  devicePreset,
  isEmulating,
  RESPONSIVE_DEVICE,
  viewportFor,
} from "./devices";
import {
  BrowserAddressBar,
  type BrowserAddressBarHandle,
} from "./BrowserAddressBar";
import { BrowserStartPage } from "./BrowserStartPage";
import {
  type BrowserProfile,
  EXTERNAL_BROWSERS_ENABLED,
  profileLabel,
  useExternalBrowsers,
} from "./external/store";
import { recordBrowserVisit } from "./history";
import {
  BROWSER_FOCUS_EVENT,
  BROWSER_NAV_EVENT,
  BROWSER_LOADING_FALLBACK_MS,
  type BrowserFocusEvent,
  type BrowserNavEvent,
  isOwnBrowserFocusEvent,
  browserDesignSet,
  browserDesignTheme,
  browserEmbedDispatch,
  browserEmbedFocus,
  browserEmbedInsertText,
  browserEmbedNavigate,
  browserEmbedRelease,
  browserEmbedSetPunchHole,
  browserEmbedSetUiOverlay,
  browserEmbedSetViewport,
  browserEmbedSetZoom,
  browserEmbedSnapshot,
  browserEmbedUpdate,
  browserEmbedUrl,
  browserPresentationBounds,
  browserUrlError,
  canMeasureBrowserPane,
  createBrowserOwnerId,
  forgetBrowserOwnerId,
  isReportableBrowserNavUrl,
  isSelfReferenceUrl,
  isSupportedBrowserUrl,
  type PunchHole,
  shouldShowBrowserPane,
  toPhysicalBounds,
} from "./native";
import {
  floatingSurfaceHoles,
  notifyNativeBrowserLayout,
  subscribeNativeBrowserLayout,
  useNativeBrowserDragActive,
  useNativeBrowserOverlayOpen,
} from "./nativeVisibility";

export type BrowserPaneHandle = {
  reload: () => void;
  navigate: (url: string) => void;
  focusAddressBar: () => void;
  getUrl: () => string;
  insertText: (text: string) => Promise<boolean>;
};

type Props = {
  id: number;
  url: string;
  visible: boolean;
  workspaceRoot: string | null;
  workspace: WorkspaceEnv;
  initialLoading: boolean;
  onUrlChange: (url: string) => void;
  onTitleChange: (title: string) => void;
  onLoadingChange?: (loading: boolean) => void;
  /** The page took focus: this tab is the one being used. */
  onActivate?: () => void;
  /** While hidden, keep the size of the box this pane renders in (a tab of
   *  the space in view; see followsHostSize). */
  followHidden?: boolean;
};

type DesiredBounds = {
  key: string;
  bounds: ReturnType<typeof toPhysicalBounds>;
  visible: boolean;
  effectsEnabled: boolean;
};

// Design mode is rare and its chrome is not small; neither belongs in the
// eager bundle of a pane that mostly just hosts a page.
const DesignToolbar = lazy(() => import("./design/DesignToolbar"));
const DesignSendDialog = lazy(() => import("./design/DesignSendDialog"));

const EMPTY_BOUNDS = { x: 0, y: 0, width: 0, height: 0 };

// How many of its own URL reports a pane remembers while its tab catches up.
// The tab shows the newest report in its next render; only the few that come
// in between a render and its effects are ever behind it.
const MAX_REPORTED_URLS = 16;

// How long a hidden pane's box has to keep one size before the page behind it
// is resized: a window resize drag would otherwise lay out every hidden page
// again in each frame.
const HIDDEN_BOUNDS_SETTLE_MS = 150;

// Which panes hold each native browser, and the releases their unmounts queued.
// A hot update in Dev runs this module again and re-runs every pane's effects:
// the old cleanup queues a release in these maps, so the new mount has to find
// it in the same maps to call it off. Kept in the module's hot data for that;
// production evaluates the module once.
type PaneRegistry = {
  mountedOwnerCounts: Map<number, number>;
  pendingReleases: Map<number, ReturnType<typeof setTimeout>>;
  visibleNativeBrowserOwners: Map<number, number>;
  lastVisibleBrowserBounds: Map<number, DesiredBounds["bounds"]>;
};
const paneRegistry: PaneRegistry = import.meta.hot?.data.paneRegistry ?? {
  mountedOwnerCounts: new Map(),
  pendingReleases: new Map(),
  visibleNativeBrowserOwners: new Map(),
  lastVisibleBrowserBounds: new Map(),
};
if (import.meta.hot) import.meta.hot.data.paneRegistry = paneRegistry;
const {
  mountedOwnerCounts,
  pendingReleases,
  visibleNativeBrowserOwners,
  lastVisibleBrowserBounds,
} = paneRegistry;

// What a hidden pane that follows its box (followHidden) needs to tell a tab
// that lives in that box from one shown in another group. The hidden host
// takes its box from the browser panel when there is one, so a tab last shown
// in the panel follows it; in a free layout it takes the active group's box,
// so a tab follows only once its shown size matched the box it was last laid
// out in, and one from another group keeps the size it was shown at instead
// of resizing whenever focus moves between groups. Kept while the tab's space
// is in the background, so a resize meanwhile is caught up with when the space
// is shown; losing them to a hot update costs one follow at most.
const followedHiddenBoxes = new Map<number, DesiredBounds["bounds"]>();
const shownInBrowserPanel = new Set<number>();

function sameSize(
  a: DesiredBounds["bounds"],
  b: DesiredBounds["bounds"],
): boolean {
  return Math.abs(a.width - b.width) <= 2 && Math.abs(a.height - b.height) <= 2;
}

function syncNativeBrowserSurface(): void {
  if (visibleNativeBrowserOwners.size > 0) {
    document.documentElement.dataset.nativeBrowserLive = "true";
  } else {
    delete document.documentElement.dataset.nativeBrowserLive;
  }
}

function acquireNativeBrowserSurface(id: number): void {
  visibleNativeBrowserOwners.set(
    id,
    (visibleNativeBrowserOwners.get(id) ?? 0) + 1,
  );
  syncNativeBrowserSurface();
}

function releaseNativeBrowserSurface(id: number): void {
  const remaining = (visibleNativeBrowserOwners.get(id) ?? 1) - 1;
  if (remaining > 0) {
    visibleNativeBrowserOwners.set(id, remaining);
  } else {
    visibleNativeBrowserOwners.delete(id);
  }
  syncNativeBrowserSurface();
}

// Memoized: the app re-renders for every title, URL and loading change of any
// tab in any workspace, and each pane would re-render with it.
export const BrowserPane = memo(
  forwardRef<BrowserPaneHandle, Props>(function BrowserPane(
    {
      id,
      url,
      visible,
      workspaceRoot,
      workspace,
      initialLoading,
      onUrlChange,
      onTitleChange,
      onLoadingChange,
      onActivate,
      followHidden = false,
    },
    ref,
  ) {
    const native = isTauri();
    const [iframeNonce, setIframeNonce] = useState(0);
    const [nativeError, setNativeError] = useState<string | null>(null);
    const [freezeFrame, setFreezeFrame] = useState<string | null>(null);
    const addressRef = useRef<BrowserAddressBarHandle>(null);
    const contentRef = useRef<HTMLDivElement>(null);
    const ownerIdRef = useRef(createBrowserOwnerId(id));
    const currentUrlRef = useRef(url);
    // The URLs this pane sent up to its tab that the tab has yet to show,
    // oldest first. The tab follows the page a render or more behind, so its
    // URL landing on one of them is the tab catching up, not a request to
    // navigate. Taken as one, a slow UI reloaded a page that had changed its
    // own URL back to where it had been, and each reload's reports kept it
    // bouncing between the two.
    const reportedUrlsRef = useRef<string[]>([]);
    // Moves on whenever the pane learns where the page is other than from its
    // periodic read: a navigation event, or a navigation it asked for.
    const urlSequenceRef = useRef(0);
    const workspaceContextRef = useRef({ root: workspaceRoot, workspace });
    const urlPropRef = useRef(url);
    const onUrlChangeRef = useRef(onUrlChange);
    const onTitleChangeRef = useRef(onTitleChange);
    const onActivateRef = useRef(onActivate);
    useEffect(() => {
      onActivateRef.current = onActivate;
    }, [onActivate]);
    const visibleRef = useRef(visible);
    const overlayOpen = useNativeBrowserOverlayOpen(
      contentRef,
      native && IS_WINDOWS && visible && !!url,
    );
    const overlayOpenRef = useRef(overlayOpen);
    const dragActive = useNativeBrowserDragActive();
    const dragActiveRef = useRef(dragActive);
    const suppressionReadyRef = useRef(false);
    const suppressionRequestRef = useRef(0);
    const sentKeyRef = useRef("");
    const desiredRef = useRef<DesiredBounds | null>(null);
    const inFlightRef = useRef(false);
    const disposedRef = useRef(false);
    const boundsErrorRef = useRef(false);
    const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const [zoom, setZoom] = useState(1.0);
    const [deviceId, setDeviceId] = useState(RESPONSIVE_DEVICE.id);
    const device = useMemo(() => devicePreset(deviceId), [deviceId]);
    const deviceRef = useRef(device);
    deviceRef.current = device;
    // CSS size of the pane, kept from the bounds we already measure so the
    // emulated viewport can be scaled down to fit inside it.
    const paneCssRef = useRef({ width: 0, height: 0 });
    const sentViewportRef = useRef("");
    const [emulatedFit, setEmulatedFit] = useState<number | null>(null);
    const applyViewportRef = useRef<(force?: boolean) => void>(() => {});
    const zoomRef = useRef(1);
    const scheduleViewportRef = useRef<() => void>(() => {});
    const viewportTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const effectsEnabled = useAutomationEffectsEnabled();
    useEffect(ensureBrowserAutomationActivityListener, []);
    const design = useBrowserDesign(id);
    const [designSendOpen, setDesignSendOpen] = useState(false);
    const automationActor = useBrowserAutomationActor(id);
    const holdingAgent = useAgentCallsign(automationActor?.ptyId);
    const { resolvedMode, activeTheme } = useTheme();
    const sentDesignThemeRef = useRef("");
    const toggleDesign = useCallback(() => {
      const next = !getBrowserDesignStatus(id).active;
      const theme = next ? readDesignTheme(resolvedMode) : undefined;
      sentDesignThemeRef.current = theme ? JSON.stringify(theme) : "";
      void browserDesignSet(id, next, theme)
        .then(applyBrowserDesignStatus)
        .catch((error: unknown) => {
          toast.error(
            next ? "Design mode could not start" : "Design mode did not close",
            {
              description:
                error instanceof Error ? error.message : String(error),
            },
          );
        });
    }, [id, resolvedMode]);
    // biome-ignore lint/correctness/useExhaustiveDependencies: activeTheme is the trigger, not an input; the colours are read off the document once the provider has painted them
    useEffect(() => {
      if (!design.active) return;
      // The provider paints the new palette in its own effect, which runs
      // after this one, so the read waits a tick or it would ship the old one.
      const timer = setTimeout(() => {
        const theme = readDesignTheme(resolvedMode);
        const signature = JSON.stringify(theme);
        if (signature === sentDesignThemeRef.current) return;
        sentDesignThemeRef.current = signature;
        void browserDesignTheme(id, theme).catch(() => {});
      }, 0);
      return () => clearTimeout(timer);
    }, [design.active, resolvedMode, activeTheme, id]);
    const [loading, setLoading] = useState(initialLoading);
    const onLoadingChangeRef = useRef(onLoadingChange);
    const lastHoleRef = useRef("");
    const desiredHolesRef = useRef<{ key: string; holes: PunchHole[] } | null>(
      null,
    );
    const holesInFlightRef = useRef(false);
    const retryAttemptRef = useRef(0);
    const urlError = browserUrlError(url);

    // One hole request at a time, the newest winning. Dragging the voice orb
    // updates the holes every frame, and overlapping requests could reach the
    // webview out of order and leave an old cut in place.
    const sendHoles = useCallback(() => {
      const desired = desiredHolesRef.current;
      if (holesInFlightRef.current || !desired) return;
      if (desired.key === lastHoleRef.current) return;
      lastHoleRef.current = desired.key;
      holesInFlightRef.current = true;
      void browserEmbedSetPunchHole(id, ownerIdRef.current, desired.holes)
        .catch(() => {})
        .finally(() => {
          holesInFlightRef.current = false;
          sendHoles();
        });
    }, [id]);

    /**
     * Push the current device and fit to the tab, skipping the call when
     * nothing about it changed. Resizing a split pane produces a stream of
     * bounds updates, and a CDP round trip per frame is exactly the kind of
     * per-frame native work that made the whole desktop crawl before.
     */
    const applyViewport = useCallback(
      (force = false) => {
        if (!native || disposedRef.current) return;
        const preset = deviceRef.current;
        const pane = paneCssRef.current;
        const viewport = viewportFor(preset, pane.width, pane.height);
        const emulating = isEmulating(preset);
        const key = emulating
          ? `${preset.id}:${viewport.fitScale}:${viewport.height}`
          : "off";
        if (!force && key === sentViewportRef.current) return;
        sentViewportRef.current = key;
        setEmulatedFit(emulating ? viewport.fitScale : null);
        browserEmbedSetViewport(
          id,
          ownerIdRef.current,
          emulating ? viewport : { ...preset, fitScale: 1 },
        )
          .then(() => {
            // Clearing resets the tab to 100%, so give the user back the zoom
            // they had chosen before the emulation borrowed it.
            if (!emulating && zoomRef.current !== 1) {
              return browserEmbedSetZoom(
                id,
                ownerIdRef.current,
                zoomRef.current,
              );
            }
          })
          .catch(console.error);
      },
      [id, native],
    );

    /** Coalesce a burst of resize events into one call once it settles. */
    const scheduleViewport = useCallback(() => {
      if (!native || !isEmulating(deviceRef.current)) return;
      if (viewportTimerRef.current) clearTimeout(viewportTimerRef.current);
      viewportTimerRef.current = setTimeout(() => {
        viewportTimerRef.current = null;
        applyViewport();
      }, 150);
    }, [applyViewport, native]);

    const handleDevice = useCallback(
      (nextId: string) => {
        setDeviceId(nextId);
        deviceRef.current = devicePreset(nextId);
        if (viewportTimerRef.current) {
          clearTimeout(viewportTimerRef.current);
          viewportTimerRef.current = null;
        }
        applyViewport();
      },
      [applyViewport],
    );

    const handleZoom = useCallback(
      (newZoom: number) => {
        setZoom(newZoom);
        if (native) {
          browserEmbedSetZoom(id, ownerIdRef.current, newZoom).catch(
            console.error,
          );
        }
      },
      [id, native],
    );

    applyViewportRef.current = applyViewport;
    scheduleViewportRef.current = scheduleViewport;
    zoomRef.current = zoom;
    onUrlChangeRef.current = onUrlChange;
    onTitleChangeRef.current = onTitleChange;
    urlPropRef.current = url;
    visibleRef.current = visible;
    onLoadingChangeRef.current = onLoadingChange;
    workspaceContextRef.current = { root: workspaceRoot, workspace };

    // Propagate the per-tab loading flag up to the tab store (tab spinner).
    useEffect(() => {
      onLoadingChangeRef.current?.(loading);
    }, [loading]);

    // Keep a bounded fallback for a renderer that never reports completion.
    // Normal loading state follows the native Started/Finished lifecycle.
    useEffect(() => {
      if (!loading) return;
      const timer = setTimeout(
        () => setLoading(false),
        BROWSER_LOADING_FALLBACK_MS,
      );
      return () => clearTimeout(timer);
    }, [loading]);

    const reportNativeError = useCallback((error: unknown) => {
      boundsErrorRef.current = false;
      setNativeError(error instanceof Error ? error.message : String(error));
    }, []);

    // Sends a URL the page reached up to its tab, unless the tab holds it
    // already or has it on the way; `always` sends it anyway.
    const reportUrl = useCallback((next: string, always = false) => {
      const reported = reportedUrlsRef.current;
      const held =
        next === (reported[reported.length - 1] ?? urlPropRef.current);
      if (held && !always) return;
      if (!held) {
        reported.push(next);
        if (reported.length > MAX_REPORTED_URLS) reported.shift();
      }
      onUrlChangeRef.current(next);
    }, []);

    const sendDesiredBounds = useCallback(() => {
      if (!native || disposedRef.current || inFlightRef.current) return;
      const desired = desiredRef.current;
      if (!desired || desired.key === sentKeyRef.current) return;
      sentKeyRef.current = desired.key;
      inFlightRef.current = true;
      // Native work that can wait, such as building the voice orb, holds back
      // until pages going up are done; the first one creates the webview.
      const pageWorkDone = beginPageWork();
      void browserEmbedUpdate(
        id,
        ownerIdRef.current,
        currentUrlRef.current,
        desired.bounds,
        desired.visible,
        workspaceContextRef.current,
        desired.effectsEnabled,
      )
        .then(() => {
          if (disposedRef.current) return;
          if (IS_WINDOWS && desired.visible && lastHoleRef.current !== "none") {
            // Restoring the native paint region also clears every punch hole
            // (the voice orb's, the toasts'). Recompute them
            // only after the visible bounds update has completed so the final
            // region cannot be overwritten by a race.
            // Only when a hole was actually applied: re-sending an empty list
            // repeats what the bounds update just did, on every single update.
            lastHoleRef.current = "";
            notifyNativeBrowserLayout();
          }
          if (IS_WINDOWS && overlayOpenRef.current) {
            void browserEmbedSetUiOverlay(id, ownerIdRef.current, true).catch(
              () => {},
            );
          }
          retryAttemptRef.current = 0;
          if (boundsErrorRef.current) {
            boundsErrorRef.current = false;
            setNativeError(null);
          }
        })
        .catch((error) => {
          if (disposedRef.current) return;
          boundsErrorRef.current = true;
          setNativeError(
            error instanceof Error ? error.message : String(error),
          );
          const failedKey = desired.key;
          if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
          // A failure here almost always means the UI thread is already
          // saturated. Retrying at a fixed second adds to the very queue that
          // caused it and never lets go, so back off instead.
          const attempt = Math.min(retryAttemptRef.current + 1, 6);
          retryAttemptRef.current = attempt;
          const delay = Math.min(1_000 * 2 ** (attempt - 1), 30_000);
          retryTimerRef.current = setTimeout(() => {
            retryTimerRef.current = null;
            if (sentKeyRef.current !== failedKey) return;
            sentKeyRef.current = "";
            sendDesiredBounds();
          }, delay);
        })
        .finally(() => {
          pageWorkDone();
          inFlightRef.current = false;
          sendDesiredBounds();
        });
    }, [id, native]);

    useLayoutEffect(() => {
      if (!native || !IS_WINDOWS || !visible || !url || urlError) return;
      acquireNativeBrowserSurface(id);
      return () => {
        releaseNativeBrowserSurface(id);
      };
    }, [id, native, url, urlError, visible]);

    // Toasts sink and raise the page on every pass of the pointer, so each
    // change goes out once: when an overlay closes, the cleanup of the run that
    // sank the page has raised it already. The first run always says where the
    // page stands, as a pane that mounted again owns it from then on.
    const sunkRef = useRef<boolean | null>(null);
    useEffect(() => {
      overlayOpenRef.current = overlayOpen;
      if (!native || !IS_WINDOWS || !visible || !url) return;
      if (overlayOpen !== sunkRef.current) {
        sunkRef.current = overlayOpen;
        void browserEmbedSetUiOverlay(
          id,
          ownerIdRef.current,
          overlayOpen,
        ).catch(reportNativeError);
      }
      return () => {
        if (sunkRef.current) {
          sunkRef.current = false;
          void browserEmbedSetUiOverlay(id, ownerIdRef.current, false).catch(
            () => {},
          );
        }
      };
    }, [id, native, overlayOpen, reportNativeError, url, visible]);

    const syncBounds = useCallback(() => {
      if (!native) return;
      const element = contentRef.current;
      const currentUrl = currentUrlRef.current;
      const allowedUrl =
        isSupportedBrowserUrl(currentUrl) && !isSelfReferenceUrl(currentUrl);
      const canMeasure = canMeasureBrowserPane(
        isWindowPresentationDocumentVisible(
          document.visibilityState === "visible",
        ) && !isWindowPresentationCovered(),
        allowedUrl,
        !!element,
      );
      const rect =
        canMeasure && element ? element.getBoundingClientRect() : null;
      const hasArea = !!rect && rect.width >= 1 && rect.height >= 1;
      const dpr = window.devicePixelRatio || 1;
      const measuredBounds = hasArea
        ? toPhysicalBounds(rect, dpr)
        : EMPTY_BOUNDS;
      if (followHidden && !visibleRef.current && hasArea) {
        const box = followedHiddenBoxes.get(id);
        const lastShown = lastVisibleBrowserBounds.get(id);
        if (
          lastShown &&
          (shownInBrowserPanel.has(id) || (box && sameSize(lastShown, box)))
        ) {
          lastVisibleBrowserBounds.set(id, measuredBounds);
        }
        followedHiddenBoxes.set(id, measuredBounds);
      }
      const bounds = browserPresentationBounds(
        visibleRef.current,
        measuredBounds,
        lastVisibleBrowserBounds.get(id) ?? null,
      );
      const shouldShow = shouldShowBrowserPane(
        canMeasure,
        visibleRef.current,
        hasArea,
        suppressionReadyRef.current,
      );
      if (shouldShow) {
        lastVisibleBrowserBounds.set(id, bounds);
        followedHiddenBoxes.delete(id);
        if (element?.closest(`[${BROWSER_PANEL_ATTRIBUTE}]`)) {
          shownInBrowserPanel.add(id);
        } else {
          shownInBrowserPanel.delete(id);
        }
      }
      // Physical bounds divided by the ratio they were scaled by gives the
      // CSS size the child webview lays out in.
      const dprNow = window.devicePixelRatio || 1;
      paneCssRef.current = {
        width: bounds.width / dprNow,
        height: bounds.height / dprNow,
      };
      scheduleViewportRef.current();
      desiredRef.current = {
        key:
          `${effectsEnabled}:` +
          (shouldShow
            ? `show:${bounds.x},${bounds.y},${bounds.width},${bounds.height}:${currentUrl}`
            : canMeasure && hasArea
              ? `hidden:${bounds.x},${bounds.y},${bounds.width},${bounds.height}:${currentUrl}`
              : "hide"),
        bounds,
        visible: shouldShow,
        effectsEnabled,
      };
      sendDesiredBounds();

      // Keep floating surfaces (the voice orb, toasts)
      // visible and usable over the page without sinking the complete native
      // browser behind the main webview.
      if (IS_WINDOWS && shouldShow) {
        const holes = rect ? floatingSurfaceHoles(rect, dpr) : [];
        const key = holes.length
          ? holes
              .map(
                (hole) =>
                  `${hole.x},${hole.y},${hole.width},${hole.height},${hole.radius}`,
              )
              .join(";")
          : "none";
        desiredHolesRef.current = { key, holes };
        sendHoles();
      }
    }, [
      id,
      native,
      sendDesiredBounds,
      sendHoles,
      effectsEnabled,
      followHidden,
    ]);

    useLayoutEffect(() => {
      if (!native) return;
      syncBounds();
      if (!visible) {
        if (!followHidden) return;
        // A hidden tab opened in the space in view kept the size it got when
        // it opened: after a window resize or a layout change it came forward
        // at the old size and resized under an agent that had measured its
        // page. It follows its box now, once the box settles.
        let timer: ReturnType<typeof setTimeout> | undefined;
        const hiddenObserver = new ResizeObserver(() => {
          if (timer) clearTimeout(timer);
          timer = setTimeout(() => {
            timer = undefined;
            syncBounds();
          }, HIDDEN_BOUNDS_SETTLE_MS);
        });
        const element = contentRef.current;
        if (element) hiddenObserver.observe(element);
        return () => {
          hiddenObserver.disconnect();
          if (timer) clearTimeout(timer);
        };
      }
      let frame = 0;
      const scheduleBounds = () => {
        if (!frame) {
          frame = requestAnimationFrame(() => {
            frame = 0;
            syncBounds();
          });
        }
      };
      const element = contentRef.current;
      const resizeObserver = new ResizeObserver(scheduleBounds);
      if (element) resizeObserver.observe(element);
      // Layout signals arrive already gathered into an animation frame, so the
      // sync runs right there rather than a frame later. A hole then moves in
      // the frame its surface moves: when a dismissed toast lets the stack
      // drop, the hole it leaves must not show the desktop for a frame.
      const unsubscribeLayout = subscribeNativeBrowserLayout(syncBounds);
      // Minimize can suspend animation frames before a queued layout callback
      // runs. Apply presentation transitions immediately so the native child
      // surface is parked before Windows starts composing the restore frame.
      const unsubscribePresentation = subscribeWindowPresentation((next) => {
        if (next === "ready") sentKeyRef.current = "";
        syncBounds();
      });
      return () => {
        resizeObserver.disconnect();
        unsubscribeLayout();
        unsubscribePresentation();
        if (frame) {
          cancelAnimationFrame(frame);
          frame = 0;
        }
      };
    }, [native, syncBounds, visible, followHidden]);

    useEffect(() => {
      disposedRef.current = false;
      if (!native) return;
      const pending = pendingReleases.get(id);
      if (pending) clearTimeout(pending);
      pendingReleases.delete(id);
      mountedOwnerCounts.set(id, (mountedOwnerCounts.get(id) ?? 0) + 1);
      return () => {
        disposedRef.current = true;
        if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
        if (viewportTimerRef.current) clearTimeout(viewportTimerRef.current);
        const ownerId = ownerIdRef.current;
        const remaining = Math.max(0, (mountedOwnerCounts.get(id) ?? 1) - 1);
        if (remaining > 0) {
          mountedOwnerCounts.set(id, remaining);
          return;
        }
        mountedOwnerCounts.delete(id);
        const timer = setTimeout(() => {
          pendingReleases.delete(id);
          if ((mountedOwnerCounts.get(id) ?? 0) > 0) return;
          lastVisibleBrowserBounds.delete(id);
          followedHiddenBoxes.delete(id);
          shownInBrowserPanel.delete(id);
          forgetBrowserOwnerId(id, ownerId);
          void browserEmbedRelease(id, ownerId).catch(() => {});
        }, 0);
        pendingReleases.set(id, timer);
      };
    }, [id, native]);

    useEffect(() => {
      if (!native || !visible) return;
      let alive = true;
      let reading = false;
      const reconcileLiveUrl = () => {
        if (reading) return;
        reading = true;
        // A navigation event or request that comes in while this read is out
        // is newer than its answer, which a busy UI can take up late.
        const sequence = urlSequenceRef.current;
        void browserEmbedUrl(id, ownerIdRef.current)
          .then((liveUrl) => {
            // A page just created reads about:blank until its first navigation
            // commits. Taken up, that hid the page behind a URL error until
            // the next read, so this takes only what navigation events take.
            if (
              !alive ||
              sequence !== urlSequenceRef.current ||
              !liveUrl ||
              liveUrl === currentUrlRef.current ||
              !isReportableBrowserNavUrl(liveUrl)
            ) {
              return;
            }
            currentUrlRef.current = liveUrl;
            reportUrl(liveUrl);
          })
          .catch(() => {})
          .finally(() => {
            reading = false;
          });
      };
      const interval = setInterval(reconcileLiveUrl, 1_000);
      return () => {
        alive = false;
        clearInterval(interval);
      };
    }, [id, native, reportUrl, visible]);

    useEffect(() => {
      dragActiveRef.current = dragActive;
      if (!native) return;
      const request = ++suppressionRequestRef.current;
      if (!dragActive) {
        setFreezeFrame(null);
        suppressionReadyRef.current = false;
        sentKeyRef.current = "";
        syncBounds();
        return;
      }
      if (!visible || !currentUrlRef.current) {
        setFreezeFrame(null);
        suppressionReadyRef.current = false;
        sentKeyRef.current = "";
        syncBounds();
        return;
      }

      let frame = 0;
      void browserEmbedSnapshot(id, ownerIdRef.current)
        .catch(() => null)
        .then((snapshot) => {
          if (
            disposedRef.current ||
            suppressionRequestRef.current !== request ||
            !dragActiveRef.current
          ) {
            return;
          }
          if (snapshot) setFreezeFrame(snapshot);
          frame = requestAnimationFrame(() => {
            if (
              disposedRef.current ||
              suppressionRequestRef.current !== request ||
              !dragActiveRef.current
            ) {
              return;
            }
            suppressionReadyRef.current = true;
            sentKeyRef.current = "";
            syncBounds();
          });
        });
      return () => {
        if (frame) cancelAnimationFrame(frame);
      };
    }, [dragActive, id, native, syncBounds, visible]);

    // A click inside the page never reaches the document, so the shell cannot
    // see that this panel is the one in use. WebView2 says so; pass it on —
    // but only while the pane is shown, since a page focused out of sight
    // (automation typing into a background tab) must not pull the tab forward.
    // While it is shown the page can also take the keyboard back: an answer
    // to an ask pressed from it moved the keyboard into the shell's document
    // (diffTabPlan.ts). Out of view it is no page the user is in.
    useEffect(() => {
      if (!native || !visible) return;
      let unlisten: UnlistenFn | undefined;
      let alive = true;
      void listen<BrowserFocusEvent>(BROWSER_FOCUS_EVENT, ({ payload }) => {
        if (!isOwnBrowserFocusEvent(payload, id, ownerIdRef.current)) return;
        noteUserUsedBrowserTab(id);
        noteUserInPage(id);
        onActivateRef.current?.();
      }).then((stop) => {
        if (alive) unlisten = stop;
        else stop();
      });
      const stopKeyboard = registerPageKeyboard(id, () => {
        void browserEmbedFocus(id, ownerIdRef.current)
          .catch(() => false)
          .then((taken) => {
            if (!taken) noteUserLeftPage(id);
          });
      });
      return () => {
        alive = false;
        unlisten?.();
        stopKeyboard();
        noteUserLeftPage(id);
      };
    }, [id, native, visible]);

    useEffect(() => {
      if (!native) return;
      let alive = true;
      let unlisten: UnlistenFn | undefined;
      void listen<BrowserNavEvent>(BROWSER_NAV_EVENT, ({ payload }) => {
        if (
          !payload ||
          payload.tabId !== id ||
          payload.ownerId !== ownerIdRef.current ||
          !isReportableBrowserNavUrl(payload.url)
        )
          return;
        urlSequenceRef.current += 1;
        if (payload.kind === "navigated") {
          setLoading(true);
        } else if (payload.kind === "loaded") {
          setLoading(false);
          recordBrowserVisit(payload.url);
          // The device belongs to the tab, not to one document, so re-assert it
          // rather than letting a new page quietly come back full size.
          if (isEmulating(deviceRef.current)) applyViewportRef.current(true);
          return;
        }
        if (payload.kind === "title" && payload.title?.trim()) {
          const title = payload.title.trim().slice(0, 200);
          onTitleChangeRef.current(title);
          recordBrowserVisit(payload.url, title);
        }
        currentUrlRef.current = payload.url;
        reportUrl(payload.url, payload.kind === "navigated");
      }).then((dispose) => {
        if (alive) unlisten = dispose;
        else dispose();
      });
      return () => {
        alive = false;
        unlisten?.();
      };
    }, [id, native, reportUrl]);

    useEffect(() => {
      if (!native || !url) return;
      if (urlError) {
        boundsErrorRef.current = false;
        return;
      }
      setNativeError(null);
      // The tab catching up with a URL this pane reported: the page was there
      // already and may have moved on since, so it is no request to go back.
      const reported = reportedUrlsRef.current;
      const caughtUp = reported.lastIndexOf(url);
      if (caughtUp >= 0) {
        reported.splice(0, caughtUp + 1);
        return;
      }
      reported.length = 0;
      if (url === currentUrlRef.current) return;
      currentUrlRef.current = url;
      urlSequenceRef.current += 1;
      setLoading(true);
      void browserEmbedNavigate(
        id,
        ownerIdRef.current,
        url,
        workspaceContextRef.current,
      ).catch(reportNativeError);
    }, [id, native, reportNativeError, url, urlError]);

    const navigate = useCallback(
      (next: string) => {
        currentUrlRef.current = next;
        urlSequenceRef.current += 1;
        reportUrl(next, true);
        setNativeError(null);
        if (native) {
          const validationError = browserUrlError(next);
          if (validationError) {
            boundsErrorRef.current = false;
            setNativeError(validationError);
          } else {
            setLoading(true);
            void browserEmbedNavigate(
              id,
              ownerIdRef.current,
              next,
              workspaceContextRef.current,
            ).catch(reportNativeError);
          }
          syncBounds();
        } else {
          recordBrowserVisit(next);
        }
      },
      [id, native, reportNativeError, reportUrl, syncBounds],
    );

    // A new tab started from a Chrome or Edge profile in the browser menu
    // opens its first web page there, with that profile's logins, unless it
    // was switched to Anbo's own browser. The tab itself becomes that page.
    // Every other new tab is Anbo's browser.
    const browserProfile = useExternalBrowsers((state) =>
      EXTERNAL_BROWSERS_ENABLED ? state.newTabProfiles[id] : undefined,
    );
    const browserLabel = browserProfile ? profileLabel(browserProfile) : null;
    const [ownBrowser, setOwnBrowser] = useState(false);
    const [openingInBrowser, setOpeningInBrowser] = useState(false);
    const [browserOpenError, setBrowserOpenError] = useState<string | null>(
      null,
    );
    const openInBrowser = useCallback(
      async (next: string, profile: BrowserProfile) => {
        if (!workspaceRoot) return;
        setOpeningInBrowser(true);
        setBrowserOpenError(null);
        try {
          const service = await import("./external/sync");
          await service.openExternalBrowserInto(
            next,
            workspaceRoot,
            id,
            profile,
          );
          useExternalBrowsers.getState().setNewTabProfile(id, null);
        } catch (cause) {
          setBrowserOpenError(String(cause));
          setOpeningInBrowser(false);
        }
      },
      [id, workspaceRoot],
    );
    const go = useCallback(
      (next: string) => {
        if (openingInBrowser) return;
        if (
          !url &&
          browserProfile &&
          !ownBrowser &&
          /^https?:\/\//i.test(next)
        )
          void openInBrowser(next, browserProfile);
        else navigate(next);
      },
      [
        url,
        browserProfile,
        ownBrowser,
        openingInBrowser,
        openInBrowser,
        navigate,
      ],
    );

    const dispatch = useCallback(
      (action: "back" | "forward" | "reload") => {
        if (native) {
          setLoading(true);
          void browserEmbedDispatch(id, ownerIdRef.current, action).catch(
            reportNativeError,
          );
        } else if (action === "reload") setIframeNonce((nonce) => nonce + 1);
      },
      [id, native, reportNativeError],
    );

    useImperativeHandle(
      ref,
      () => ({
        reload: () => dispatch("reload"),
        navigate,
        focusAddressBar: () => addressRef.current?.focus(),
        getUrl: () => currentUrlRef.current,
        insertText: (text: string) =>
          browserEmbedInsertText(id, ownerIdRef.current, text),
      }),
      [dispatch, id, navigate],
    );

    const showXfoHint = !native && url ? !isLocalUrl(url) : false;
    const browserError = urlError ?? nativeError;
    const designAvailable =
      native && IS_WINDOWS && !!url && !browserError && !!workspaceRoot;

    return (
      <div
        className={`flex h-full w-full flex-col overflow-hidden ${native && url && !browserError ? "bg-transparent" : "bg-background"}`}
        style={{
          visibility: visible ? "visible" : "hidden",
          pointerEvents: visible ? "auto" : "none",
        }}
        // The user's own press or key in the tab's bar (its address, its
        // buttons): this page is their choice for the panel.
        onPointerDownCapture={() => noteUserUsedBrowserTab(id)}
        onKeyDownCapture={() => noteUserUsedBrowserTab(id)}
      >
        <BrowserAddressBar
          ref={addressRef}
          url={url}
          onSubmit={go}
          onBack={() => dispatch("back")}
          onForward={() => dispatch("forward")}
          onReload={() => dispatch("reload")}
          zoom={zoom}
          onZoom={handleZoom}
          emulatedFit={emulatedFit}
          deviceId={deviceId}
          onDevice={handleDevice}
          effectsEnabled={effectsEnabled}
          onToggleEffects={() => setAutomationEffectsEnabled(!effectsEnabled)}
          designActive={design.active}
          onToggleDesign={
            designAvailable || design.active ? toggleDesign : undefined
          }
        />
        {design.active ? (
          <Suspense fallback={null}>
            <DesignToolbar
              tabId={id}
              status={design}
              onSend={() => setDesignSendOpen(true)}
              onExit={toggleDesign}
            />
          </Suspense>
        ) : null}
        {designSendOpen ? (
          <Suspense fallback={null}>
            <DesignSendDialog
              open={designSendOpen}
              onOpenChange={setDesignSendOpen}
              tabId={id}
              workspaceRoot={workspaceRoot}
              status={design}
              preferredAgent={holdingAgent}
            />
          </Suspense>
        ) : null}
        {showXfoHint ? (
          <div className="flex h-7 shrink-0 items-center gap-1.5 border-b border-border/60 bg-amber-500/8 px-3 text-[11px] text-amber-600 dark:text-amber-400">
            <HugeiconsIcon icon={Alert02Icon} size={12} strokeWidth={1.75} />
            <span className="truncate">
              Public sites may refuse the browser-development iframe. Open the
              desktop app for native browsing.
            </span>
          </div>
        ) : null}
        <div
          ref={contentRef}
          className={
            url
              ? native
                ? browserError || loading
                  ? "relative min-h-0 flex-1 bg-background"
                  : "relative min-h-0 flex-1 bg-transparent"
                : "relative min-h-0 flex-1 bg-white"
              : "relative min-h-0 flex-1 bg-background"
          }
        >
          {native && visible && dragActive && freezeFrame && !browserError ? (
            <img
              src={freezeFrame}
              alt=""
              aria-hidden
              draggable={false}
              className="pointer-events-none absolute inset-0 h-full w-full select-none object-fill"
            />
          ) : null}
          {url ? (
            native ? (
              browserError ? (
                <BrowserError message={browserError} />
              ) : loading ? (
                <div className="absolute inset-0 flex items-center justify-center bg-background z-0">
                  <div className="h-5 w-5 animate-spin rounded-full border-2 border-primary border-t-transparent" />
                </div>
              ) : null
            ) : (
              <iframe
                key={`${url}#${iframeNonce}`}
                src={url}
                title="Browser"
                className="h-full w-full border-0"
                sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads"
                referrerPolicy="no-referrer"
                allow="clipboard-read; clipboard-write; fullscreen"
              />
            )
          ) : (
            <BrowserStartPage
              visible={visible}
              onNavigate={go}
              browserChoice={
                browserLabel
                  ? {
                      label: browserLabel,
                      inBrowser: !ownBrowser,
                      opening: openingInBrowser,
                      error: browserOpenError,
                      onToggle: () => {
                        setOwnBrowser((own) => !own);
                        setBrowserOpenError(null);
                      },
                    }
                  : null
              }
            />
          )}
        </div>
      </div>
    );
  }),
);

function BrowserError({ message }: { message: string }) {
  return (
    <div className="flex h-full w-full flex-col items-center justify-center gap-3 px-6 text-center">
      <div className="flex size-10 items-center justify-center rounded-2xl border border-border/60 bg-card text-amber-500">
        <HugeiconsIcon icon={Alert02Icon} size={18} strokeWidth={1.5} />
      </div>
      <div className="space-y-1">
        <p className="text-[12.5px] font-medium text-foreground">
          Browser unavailable
        </p>
        <p className="max-w-md text-[11px] leading-relaxed text-muted-foreground">
          {message}
        </p>
      </div>
    </div>
  );
}

function isLocalUrl(url: string): boolean {
  try {
    const hostname = new URL(url).hostname;
    return (
      hostname === "localhost" ||
      hostname === "127.0.0.1" ||
      hostname === "0.0.0.0" ||
      hostname === "[::1]" ||
      hostname.endsWith(".localhost")
    );
  } catch {
    return false;
  }
}
