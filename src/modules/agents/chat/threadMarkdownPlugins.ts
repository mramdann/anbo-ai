import { useEffect, useState } from "react";
import type { PluginConfig } from "streamdown";

/**
 * Mermaid diagrams and KaTeX formulas in a thread (round 178), as T3 draws
 * them. Both are large, so each loads the first time a reply has a diagram
 * or a formula, and never for a thread that has neither.
 */

type Diagram = NonNullable<PluginConfig["mermaid"]>;
type MathPlugin = NonNullable<PluginConfig["math"]>;

/** A fenced block that says "mermaid". */
const MERMAID_FENCE = /(^|\n) {0,3}(```|~~~)[ \t]*mermaid\b/i;
/** "$$ ... $$": the form the math plugin reads; one "$" stays a dollar. */
const MATH = /\$\$[\s\S]+?\$\$/;

export function wantsMermaid(text: string): boolean {
  return MERMAID_FENCE.test(text);
}

export function wantsMath(text: string): boolean {
  return MATH.test(text);
}

const loaded: { mermaid?: Diagram; math?: MathPlugin } = {};
let mermaidLoad: Promise<unknown> | null = null;
let mathLoad: Promise<unknown> | null = null;

function loadMermaid(): Promise<unknown> {
  mermaidLoad ??= import("@streamdown/mermaid").then((module) => {
    // "strict": no script and no click handlers in a diagram from a reply.
    loaded.mermaid = module.createMermaidPlugin({
      config: { securityLevel: "strict" },
    });
  });
  return mermaidLoad;
}

function loadMath(): Promise<unknown> {
  mathLoad ??= Promise.all([
    import("@streamdown/math"),
    import("katex/dist/katex.min.css"),
  ]).then(([module]) => {
    loaded.math = module.createMathPlugin({
      errorColor: "var(--color-muted-foreground)",
    });
  });
  return mathLoad;
}

const configs = new Map<string, PluginConfig>();

/** The same object for the same plugins, so a reply is not drawn again. */
function configFor(mermaid: boolean, math: boolean): PluginConfig | undefined {
  if (!mermaid && !math) return undefined;
  const key = `${mermaid ? "m" : ""}${math ? "k" : ""}`;
  let config = configs.get(key);
  if (!config) {
    config = {
      ...(mermaid && { mermaid: loaded.mermaid }),
      ...(math && { math: loaded.math }),
    };
    configs.set(key, config);
  }
  return config;
}

/** "" without plugins, else which ones: a key that changes when they load. */
export function pluginKey(config: PluginConfig | undefined): string {
  if (!config) return "";
  return `${config.mermaid ? "m" : ""}${config.math ? "k" : ""}`;
}

/** The plugins this text needs, once they have loaded. */
export function useThreadPlugins(text: string): PluginConfig | undefined {
  const mermaid = wantsMermaid(text);
  const math = wantsMath(text);
  const [, setLoads] = useState(0);
  useEffect(() => {
    const jobs: Promise<unknown>[] = [];
    if (mermaid && !loaded.mermaid) jobs.push(loadMermaid());
    if (math && !loaded.math) jobs.push(loadMath());
    if (!jobs.length) return;
    let live = true;
    void Promise.all(jobs).then(
      () => {
        if (live) setLoads((count) => count + 1);
      },
      (error) => console.warn("[anbo] markdown plugin did not load", error),
    );
    return () => {
      live = false;
    };
  }, [mermaid, math]);
  return configFor(mermaid && !!loaded.mermaid, math && !!loaded.math);
}
