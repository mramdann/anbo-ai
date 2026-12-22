import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: (path: string) => `asset://${path}`,
  invoke: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

import {
  fileName,
  imagesNamed,
  inlineCodeFileRef,
  joinPath,
  localFileRef,
  mediaKindOf,
} from "./threadFiles";

describe("fileName", () => {
  it("drops the prefix Anbo gives a saved attachment, and only that", () => {
    expect(
      fileName("C:\\Users\\a\\AppData\\anbo\\attachments\\1915ac85-suara.wav"),
    ).toBe("suara.wav");
    expect(fileName("D:/w/attachments/notes.md")).toBe("notes.md");
    expect(fileName("D:/w/src/1915ac85-suara.wav")).toBe("1915ac85-suara.wav");
  });
});

describe("mediaKindOf", () => {
  it("names images, video and audio by extension", () => {
    expect(mediaKindOf("D:\\out\\shot.PNG")).toBe("image");
    expect(mediaKindOf("out/demo.mp4")).toBe("video");
    expect(mediaKindOf("voice.m4a")).toBe("audio");
    expect(mediaKindOf("notes.md")).toBeNull();
    expect(mediaKindOf("paper.pdf")).toBeNull();
  });
});

describe("localFileRef", () => {
  const cwd = "D:\\work\\app";

  it("reads drive paths, encoded backslashes and file URLs", () => {
    expect(localFileRef("D:%5Cwork%5Cnotes.md", cwd)).toEqual({
      path: "D:\\work\\notes.md",
      line: null,
    });
    expect(localFileRef("C:/x/demo.mp4", cwd)?.path).toBe("C:/x/demo.mp4");
    expect(localFileRef("file:///D:/w/a.pdf", cwd)?.path).toBe("D:/w/a.pdf");
    expect(localFileRef("~/.claude/settings.json", cwd)?.path).toBe(
      "~/.claude/settings.json",
    );
  });

  it("reads relative paths from the thread's folder, with their line", () => {
    expect(localFileRef("src/a.ts:42", cwd)).toEqual({
      path: "D:\\work\\app\\src\\a.ts",
      line: 42,
    });
    expect(localFileRef("./README.md#L7-L9", cwd)).toEqual({
      path: "D:\\work\\app\\README.md",
      line: 7,
    });
    expect(localFileRef("docs/guide.md#install", cwd)).toEqual({
      path: "D:\\work\\app\\docs\\guide.md",
      line: null,
    });
  });

  it("leaves web addresses, mail and anchors alone", () => {
    expect(localFileRef("https://example.com/a.png", cwd)).toBeNull();
    expect(localFileRef("mailto:a@example.com", cwd)).toBeNull();
    expect(localFileRef("#section", cwd)).toBeNull();
    expect(localFileRef("//cdn.example.com/x.png", cwd)).toBeNull();
  });
});

describe("inlineCodeFileRef", () => {
  const cwd = "D:/work/app";

  it("takes the paths agents write as code", () => {
    expect(inlineCodeFileRef("src/modules/a.ts:12", cwd)).toEqual({
      path: "D:/work/app/src/modules/a.ts",
      line: 12,
    });
    expect(inlineCodeFileRef("README.md", cwd)?.path).toBe(
      "D:/work/app/README.md",
    );
    expect(inlineCodeFileRef("D:\\x\\y.md", cwd)?.path).toBe("D:\\x\\y.md");
    expect(inlineCodeFileRef("out/report.custom", cwd)?.path).toBe(
      "D:/work/app/out/report.custom",
    );
  });

  it("leaves code that is not a file alone", () => {
    for (const code of [
      "console.log",
      "window.open()",
      "npm run build",
      "Node.js",
      "1.2.3",
      "src/modules",
      "https://example.com/a.md",
      "a = b.ts",
      "/data-tidak-ada.json",
    ]) {
      expect(inlineCodeFileRef(code, cwd)).toBeNull();
    }
  });
});

describe("joinPath", () => {
  it("keeps absolute paths and uses the folder's separator", () => {
    expect(joinPath("D:\\w", "/etc/x")).toBe("/etc/x");
    expect(joinPath("D:\\w\\", "a/b.md")).toBe("D:\\w\\a\\b.md");
    expect(joinPath("/home/u", "a.md")).toBe("/home/u/a.md");
    expect(joinPath(null, "a.md")).toBe("a.md");
  });
});

describe("imagesNamed", () => {
  const shot =
    "D:\\Bounties\\.anbo\\artifacts\\browser\\2026-12-22_hackerone_04be1ef49174dc12\\002-loaded.png";

  it("finds the screenshot a reply names as code, as a user saw it", () => {
    const reply = [
      "Screenshot berhasil.",
      "",
      `- Screenshot: \`${shot}\``,
      "- Halaman kebaca: daftar program aktif.",
    ].join("\n");
    expect(imagesNamed(reply, "D:\\Bounties")).toEqual([shot]);
  });

  it("reads links, bare drive paths and paths in the thread's folder", () => {
    expect(
      imagesNamed(
        "Saved `shots/home.png`, see [the menu](D:/work/menu.jpg). Also D:\\shots\\end.webp.",
        "D:\\work",
      ),
    ).toEqual([
      "D:\\work\\shots\\home.png",
      "D:/work/menu.jpg",
      "D:\\shots\\end.webp",
    ]);
  });

  it("leaves out images shown already, code blocks and other files", () => {
    expect(
      imagesNamed(
        [
          "![home](D:/a/home.png) is `D:/a/home.png`.",
          "```",
          "D:\\a\\code.png",
          "```",
          "Edited `src/app.ts` and `notes.md`.",
        ].join("\n"),
        "D:\\a",
      ),
    ).toEqual([]);
  });

  it("names each image once, in order, and a few at most", () => {
    const many = Array.from({ length: 9 }, (_, at) => `\`D:/s/${at}.png\``);
    expect(imagesNamed(`\`D:/s/1.png\` ${many.join(" ")}`, null)).toEqual([
      "D:/s/1.png",
      "D:/s/0.png",
      "D:/s/2.png",
      "D:/s/3.png",
      "D:/s/4.png",
      "D:/s/5.png",
    ]);
  });
});
