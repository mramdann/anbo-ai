import { clsx, type ClassValue } from "clsx"
import { extendTailwindMerge } from "tailwind-merge"

// The type scale in globals.css (--text-note … --text-display). Without it
// tailwind-merge reads `text-note` as a colour and drops it next to
// `text-muted-foreground`, so the text falls back to the inherited size.
const twMerge = extendTailwindMerge({
  extend: {
    theme: {
      text: ["note", "chrome", "body", "main", "title", "display"],
    },
  },
})

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

export function isMarkdownPath(path: string): boolean {
  return /\.(md|markdown|mdx)$/i.test(path)
}
