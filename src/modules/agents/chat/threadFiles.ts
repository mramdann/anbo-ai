import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { toast } from "sonner";

/**
 * Files a thread names: attachments, links and images in a reply, and paths
 * written as inline code. A media file shows in place; any other file opens
 * in the editor, which previews PDFs, images and video and renders Markdown.
 */

export type MediaKind = "image" | "video" | "audio";

const IMAGE = /\.(png|jpe?g|gif|webp|bmp|svg|ico|avif)$/i;
const VIDEO = /\.(mp4|webm|mov|m4v|ogv)$/i;
const AUDIO = /\.(mp3|wav|ogg|oga|flac|aac|m4a|opus)$/i;

export function mediaKindOf(path: string): MediaKind | null {
  const bare = path.split(/[?#]/, 1)[0] ?? path;
  if (IMAGE.test(bare)) return "image";
  if (VIDEO.test(bare)) return "video";
  if (AUDIO.test(bare)) return "audio";
  return null;
}

/** A file a reply points at, with the line it names, if any. */
export type FileRef = { path: string; line: number | null };

// Two letters at least, so a drive ("D:") is not a scheme.
const SCHEME = /^[a-z][a-z0-9+.-]+:/i;
const DRIVE = /^[A-Za-z]:[\\/]/;
const ABSOLUTE = /^([A-Za-z]:[\\/]|[\\/]|~([\\/]|$))/;
// "#L42", "#L42-L50", "#L42C3"; ":42", ":42:7", ":42-50".
const LINE_HASH = /#L(\d+)(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/;
const LINE_COLON = /:(\d+)(?::\d+)?(?:-\d+)?$/;

function decode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** A path from a reply, read from the thread's folder when it is relative. */
export function joinPath(cwd: string | null, path: string): string {
  if (ABSOLUTE.test(path) || !cwd) return path;
  const slash = cwd.includes("\\") ? "\\" : "/";
  const relative = path.replace(/^\.[\\/]/, "").replace(/[\\/]/g, slash);
  return `${cwd.replace(/[\\/]+$/, "")}${slash}${relative}`;
}

function withLine(text: string, cwd: string | null): FileRef | null {
  let path = text;
  let line: number | null = null;
  const hash = LINE_HASH.exec(path);
  if (hash) {
    line = Number(hash[1]);
    path = path.slice(0, hash.index);
  } else {
    const colon = LINE_COLON.exec(path);
    if (colon && colon.index > 1) {
      line = Number(colon[1]);
      path = path.slice(0, colon.index);
    }
  }
  path = path.replace(/[?#].*$/, "");
  if (!path) return null;
  return { path: joinPath(cwd, path), line: line && line > 0 ? line : null };
}

/**
 * The local file a link or an image source in a reply names: a drive or
 * rooted path, "~/…", a file: URL or a path relative to the thread's folder.
 * A web address, a mail link or an anchor in the page is not one.
 */
export function localFileRef(raw: string, cwd: string | null): FileRef | null {
  let text = decode(raw.trim());
  if (!text || /^[#?]/.test(text) || text.startsWith("//")) return null;
  if (/^file:/i.test(text)) {
    text = text.replace(/^file:(\/\/(localhost)?)?/i, "");
    if (/^\/[A-Za-z]:/.test(text)) text = text.slice(1);
  } else if (SCHEME.test(text) && !DRIVE.test(text)) {
    return null;
  }
  return withLine(text, cwd);
}

// Names a reply writes in code that are not files.
const NOT_FILES =
  /^(node|next|nuxt|vue|react|express|three|chart|d3|p5|deno|bun|socket\.io)\.js$/i;
const FILE_EXT =
  /\.(md|mdx|markdown|txt|rst|json|jsonc|json5|ya?ml|toml|ini|cfg|conf|env|lock|ts|tsx|mts|cts|js|jsx|mjs|cjs|rs|py|go|rb|java|kts?|swift|c|cc|cpp|h|hpp|cs|php|lua|sh|bash|zsh|ps1|psm1|bat|cmd|sql|graphql|gql|proto|css|scss|sass|less|html?|vue|svelte|astro|xml|csv|tsv|pdf|png|jpe?g|gif|webp|bmp|svg|ico|avif|mp4|webm|mov|m4v|mp3|wav|ogg|flac|m4a|docx?|xlsx?|pptx?|zip|wasm)$/i;

/**
 * A path written as inline code, as Claude Code and Codex both write the
 * files they mention: "src/app.ts:42", "README.md", "D:\\work\\notes.md".
 * Only something that looks like a file is one: a known extension, or any
 * extension after a folder.
 */
export function inlineCodeFileRef(
  code: string,
  cwd: string | null,
): FileRef | null {
  const text = code.trim();
  if (!text || text.length > 260 || /[\s"'`<>|*?{},;=]/.test(text)) return null;
  if (SCHEME.test(text) && !DRIVE.test(text)) return null;
  // "/api/users.json" in a reply about a Windows folder is a web route.
  if (/^\/(?!\/)/.test(text) && cwd && DRIVE.test(cwd)) return null;
  const ref = withLine(text, null);
  if (!ref) return null;
  const name = ref.path.split(/[\\/]/).pop() ?? "";
  const folder = /[\\/]/.test(ref.path);
  if (!name || NOT_FILES.test(name)) return null;
  if (
    !FILE_EXT.test(name) &&
    !(folder && /\.[A-Za-z][A-Za-z0-9]{0,7}$/.test(name))
  ) {
    return null;
  }
  return { path: joinPath(cwd, ref.path), line: ref.line };
}

// A fenced code block: what it holds is code, not a file the reply names.
const FENCE =
  /^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1[^\n]*$|(?![\s\S]))/gm;
// "[text](target)" and "![alt](target)", the target bare or in "<…>".
const LINK = /(!?)\[[^\]\n]*\]\(\s*(?:<([^>\n]+)>|([^)\s]+))[^)\n]*\)/g;
const CODE_SPAN = /`([^`\n]+)`/g;
// A drive path written bare in the text: "Saved to D:\shots\home.png.".
const BARE_IMAGE =
  /(?:^|[\s(])([A-Za-z]:[\\/][^\s`'"<>|*?()]*?\.(?:png|jpe?g|gif|webp|bmp|avif))(?=$|[\s),;:!?]|\.(?:\s|$))/gim;

/**
 * The images a reply names without showing them, in the order it names
 * them: a path in inline code, a link to a file, a drive path written bare.
 * That is how an agent tells of a screenshot it saved. An image the reply
 * shows already, and anything in a code block, is left out.
 */
export function imagesNamed(
  markdown: string,
  cwd: string | null,
  most = 6,
): string[] {
  const text = markdown.replace(FENCE, "");
  const shown = new Set<string>();
  const named: { at: number; path: string }[] = [];
  const name = (at: number, ref: FileRef | null) => {
    if (ref && mediaKindOf(ref.path) === "image")
      named.push({ at, path: ref.path });
  };
  for (const link of text.matchAll(LINK)) {
    const ref = localFileRef(link[2] ?? link[3] ?? "", cwd);
    if (link[1]) {
      if (ref) shown.add(ref.path);
    } else {
      name(link.index ?? 0, ref);
    }
  }
  for (const code of text.matchAll(CODE_SPAN))
    name(code.index ?? 0, inlineCodeFileRef(code[1], cwd));
  // Out of the code spans and links, which were read above.
  const prose = text
    .replace(CODE_SPAN, (span) => " ".repeat(span.length))
    .replace(LINK, (link) => " ".repeat(link.length));
  for (const bare of prose.matchAll(BARE_IMAGE))
    name(
      (bare.index ?? 0) + bare[0].indexOf(bare[1]),
      localFileRef(bare[1], cwd),
    );
  const paths: string[] = [];
  for (const { path } of named.sort((a, b) => a.at - b.at)) {
    if (!shown.has(path) && !paths.includes(path)) paths.push(path);
  }
  return paths.slice(0, most);
}

const ready = new Map<string, Promise<string>>();

/**
 * Makes a file the thread names ready for the page: it has to exist in a
 * folder Anbo has open or among the chat's attachments, and a media file or
 * PDF is let through the asset protocol. Resolves to its plain path.
 */
export function readyFile(path: string): Promise<string> {
  let file = ready.get(path);
  if (!file) {
    file = invoke<string>("anbo_chat_file", { path });
    file.catch(() => ready.delete(path));
    ready.set(path, file);
    if (ready.size > 300) {
      const first = ready.keys().next().value;
      if (first !== undefined) ready.delete(first);
    }
  }
  return file;
}

/** The address the page shows a media file at. */
export async function mediaUrl(path: string): Promise<string> {
  return convertFileSrc(await readyFile(path));
}

/**
 * Opens a file in the editor beside the thread, so the conversation stays in
 * view, at its line when one is named. `from` is the thread's pane when the
 * click came from a view drawn outside it.
 */
export async function openFileRef(
  ref: FileRef,
  from?: HTMLElement | null,
): Promise<void> {
  // The pane of the thread the click came from: the button pressed has the
  // focus. The dock puts the file beside that pane's group.
  const pane =
    from ??
    document.activeElement?.closest<HTMLElement>("[data-pane-leaf]") ??
    null;
  const leaf = pane ? Number(pane.dataset.paneLeaf) : Number.NaN;
  let path: string;
  try {
    path = await readyFile(ref.path);
  } catch (error) {
    toast.error(String(error));
    return;
  }
  const [{ emitTo }, { getCurrentWebviewWindow }] = await Promise.all([
    import("@tauri-apps/api/event"),
    import("@tauri-apps/api/webviewWindow"),
  ]);
  await emitTo(getCurrentWebviewWindow().label, "anbo:open-thread-file", {
    path,
    line: ref.line,
    leaf: Number.isInteger(leaf) ? leaf : null,
  }).catch(() => {});
}

// Anbo saves a sent attachment as "<8 hex>-<name>" in its attachments folder.
const SAVED_ATTACHMENT = /[\\/]attachments[\\/][0-9a-f]{8}-[^\\/]+$/i;

/** A file's name as the user knows it: a saved attachment without its
 *  prefix. */
export function fileName(path: string): string {
  const name = path.split(/[\\/]/).pop() || path;
  return SAVED_ATTACHMENT.test(path) ? name.slice(9) : name;
}

/**
 * Runs a command from a reply in a new terminal beside the thread, in the
 * thread's folder (round 178). Not in the agent's own terminal: what lands
 * there is typed into its prompt.
 */
export async function runInTerminalBeside(
  command: string,
  cwd: string | null,
  leaf: number,
): Promise<void> {
  const [{ emitTo }, { getCurrentWebviewWindow }] = await Promise.all([
    import("@tauri-apps/api/event"),
    import("@tauri-apps/api/webviewWindow"),
  ]);
  await emitTo(getCurrentWebviewWindow().label, "anbo:run-in-terminal", {
    command,
    cwd,
    leaf,
  }).catch(() => {});
}
