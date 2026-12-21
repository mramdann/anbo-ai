import { describe, expect, it } from "vitest";
import {
  composeMessage,
  sendThreadMessage,
  splitAttachments,
} from "./threadInput";

describe("sendThreadMessage", () => {
  it("never pastes into the shell of an agent that has quit", async () => {
    // Two lines go as a paste: a shell would run each as a command.
    await expect(sendThreadMessage("sp-1", 7, "satu\ndua")).rejects.toThrow(
      "not running",
    );
  });
});

describe("splitAttachments", () => {
  it("shows the paths composeMessage added as files", () => {
    const sent = composeMessage("What color is it?", [
      {
        path: "C:\\Users\\me\\AppData\\Local\\app\\attachments\\7de5acf4-red_square.png",
        name: "7de5acf4-red_square.png",
        image: true,
      },
      { path: "D:\\work\\my notes.txt", name: "my notes.txt", image: false },
    ]);
    const { text, files } = splitAttachments(sent);
    expect(text).toBe("What color is it?");
    expect(files.map((file) => [file.name, file.image])).toEqual([
      ["red_square.png", true],
      ["my notes.txt", false],
    ]);
  });

  it("leaves a message without paths alone", () => {
    expect(splitAttachments("fix the /api route")).toEqual({
      text: "fix the /api route",
      files: [],
    });
  });

  it("keeps a path that is not a drive path or a saved attachment", () => {
    expect(splitAttachments("look at /etc/hosts").files).toEqual([]);
    expect(
      splitAttachments("see /home/me/.local/app/attachments/1a2b3c4d-x.png")
        .files[0]?.name,
    ).toBe("x.png");
  });
});
