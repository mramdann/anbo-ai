import babel from "@rolldown/plugin-babel";
import { readFileSync } from "fs";
import tailwindcss from "@tailwindcss/vite";
import react, { reactCompilerPreset } from "@vitejs/plugin-react";
import path from "path";
import { defineConfig, type PluginOption, type UserConfig } from "vite";
import Inspect from "vite-plugin-inspect";
import { configDefaults } from "vitest/config";

const host = process.env.TAURI_DEV_HOST;
// `ANBO_REMOTE_BUILD=1` (scripts/build-remote.mjs): build only the remote
// page (round 180), into dist/remote, after the app build.
const REMOTE_BUILD = process.env.ANBO_REMOTE_BUILD === "1";

// The startup screen is plain HTML that renders before any module evaluates,
// so the version has to be baked in rather than read at runtime. This is the
// same field release-please keeps in step with the installer.
const manifest = JSON.parse(
  readFileSync(path.resolve(import.meta.dirname, "package.json"), "utf8"),
) as { version: string; repository?: { url?: string } };
const appVersion: string = manifest.version;
// The owner segment of the repository URL, which is the GitHub username. Read
// from the manifest rather than from `git remote`, so a build from a tarball
// with no .git still names the author.
const appAuthor: string =
  manifest.repository?.url?.match(/github\.com\/([^/]+)\//)?.[1] ?? "";

// Bundle/treemap analysis is opt-in: `ANALYZE=true pnpm build` emits stats.html.
const analyze = process.env.ANALYZE === "true";

// Module-graph inspector is opt-in via `pnpm dev:inspect`; keeps plain
// `pnpm dev` from paying its transform-tracking overhead on every run.
const inspectGraph = process.env.INSPECT === "true";

// https://vite.dev/config/
export default defineConfig(async ({ command, mode }): Promise<UserConfig> => ({
  plugins: [
    babel({
      presets: [reactCompilerPreset({ target: "19" })],
    }),
    react(),
    tailwindcss(),
    {
      name: "anbo-startup-version",
      transformIndexHtml(html: string) {
        // A dev build carries the last released number, so without this the
        // splash would claim to be a release it is not.
        const label =
          mode === "development" ? `${appVersion} dev` : appVersion;
        return html
          .replaceAll("%ANBO_VERSION%", label)
          .replaceAll("%ANBO_AUTHOR%", appAuthor);
      },
    },
    // Module-graph inspector at /__inspect (who-imports-what, per-plugin
    // transforms). Opt-in via `pnpm dev:inspect`, never in a production build.
    ...(mode === "development" && inspectGraph
      ? [Inspect() as PluginOption]
      : []),
    ...(analyze
      ? [
          (await import("rollup-plugin-visualizer")).visualizer({
            filename: "stats.html",
            template: "treemap",
            gzipSize: true,
            brotliSize: true,
            open: true,
          }) as PluginOption,
        ]
      : []),
  ],
  // True only in the paired device's page (round 185), which runs the whole
  // app against Anbo on the computer: what only the computer's own window
  // does is left out of it, and what only the page does is left out of the
  // app, at build time.
  // The page looks for its Tauri stand-in (src/remote/shim.ts) under a name of
  // its own: shown in a frame of another Anbo, WebView2 has already put that
  // app's objects there, fixed, under Tauri's names (round 217).
  define: {
    __ANBO_REMOTE__: JSON.stringify(REMOTE_BUILD),
    ...(REMOTE_BUILD && {
      "window.__TAURI_INTERNALS__": "window.__ANBO_PAGE_INTERNALS__",
      "window.__TAURI_EVENT_PLUGIN_INTERNALS__":
        "window.__ANBO_PAGE_EVENT_PLUGIN_INTERNALS__",
      "window.__TAURI_OS_PLUGIN_INTERNALS__":
        "window.__ANBO_PAGE_OS_PLUGIN_INTERNALS__",
    }),
  },
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "./src"),
      // Shim keeps the ~117 kB CJS protocol package out of the bundle.
      "vscode-languageserver-protocol": path.resolve(
        import.meta.dirname,
        "./src/modules/lsp/lib/protocolShim.ts",
      ),
      // Since 4.5.1 the icons' entry is one 7 MB module with every icon in
      // it, so all the icons Anbo uses land in one chunk that both windows
      // load at startup (+19 KiB gzip). The entry with one module per icon
      // is still in the package; the build takes that one, and an icon stays
      // in the chunk that shows it. Dev keeps the single file: it is quicker
      // to pre-bundle.
      ...(command === "build"
        ? {
            "@hugeicons/core-free-icons": path.resolve(
              import.meta.dirname,
              "./node_modules/@hugeicons/core-free-icons/dist/esm/index.barrel.js",
            ),
          }
        : {}),
    },
  },
  build: {
    target:
      process.env.TAURI_ENV_PLATFORM === "windows" ? "chrome120" : "es2022",
    chunkSizeWarningLimit: 1500,
    // The page a paired phone or computer opens (round 180) is built on
    // its own, after the app: in the same build it would share chunks with
    // the main window, splitting its startup code from 7 files into 15
    // (+7 KiB gzip). Its icons are the app's, so its build copies none.
    outDir: REMOTE_BUILD ? "dist/remote" : "dist",
    copyPublicDir: !REMOTE_BUILD,
    rolldownOptions: {
      input: REMOTE_BUILD
        ? { remote: path.resolve(import.meta.dirname, "remote.html") }
        : {
            main: path.resolve(import.meta.dirname, "index.html"),
            settings: path.resolve(import.meta.dirname, "settings.html"),
            voice: path.resolve(import.meta.dirname, "voice.html"),
          },
      // Oxc drops `debugger` by default. These calls return undefined, so
      // marking them pure lets DCE strip them from production builds.
      treeshake: {
        manualPureFunctions: [
          "console.debug",
          "console.info",
          "console.trace",
        ],
      },
    },
  },
  clearScreen: false,
  test: {
    exclude: [...configDefaults.exclude, "**/.claude/**"],
    coverage: {
      provider: "v8",
      reporter: ["text", "json-summary"],
      include: [
        "src/lib/boundedMap.ts",
        "src/modules/ai/lib/compact.ts",
        "src/modules/ai/lib/security.ts",
        "src/modules/editor/lib/aiDiffPolicy.ts",
        "src/modules/markdown/policy.ts",
      ],
      thresholds: {
        perFile: true,
        statements: 65,
        branches: 50,
        functions: 85,
        lines: 70,
      },
    },
  },
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
}));
