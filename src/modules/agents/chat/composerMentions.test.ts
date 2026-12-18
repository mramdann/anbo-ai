import { describe, expect, it } from "vitest";
import {
  modelMentions,
  projectMentions,
  withModelMentions,
} from "./composerMentions";

const MODELS = [
  { value: "sonnet", label: "Sonnet 5.5" },
  { value: "opus", label: "Opus 5.5" },
  { value: "sonnet[1m]", label: "Sonnet 5.5 (1M context)" },
];

describe("withModelMentions", () => {
  it("asks for a subagent on the model named", () => {
    expect(withModelMentions("@sonnet check the tests", MODELS)).toBe(
      "(@sonnet names a model: hand the work addressed to it to a subagent with the Agent tool, its model set to that one.)\n\n@sonnet check the tests",
    );
  });

  it("leaves other mentions alone", () => {
    expect(withModelMentions("read @sonnet.md and @src/opus", MODELS)).toBe(
      "read @sonnet.md and @src/opus",
    );
    expect(withModelMentions("no models here", MODELS)).toBe("no models here");
  });

  it("names several", () => {
    expect(withModelMentions("@opus plan, @sonnet[1m] read", MODELS)).toMatch(
      /^\(@opus, @sonnet\[1m\] name models: hand the work addressed to each/,
    );
  });
});

describe("menus", () => {
  it("lists models and other projects", () => {
    expect(modelMentions(MODELS, "son").map((item) => item.insert)).toEqual([
      "@sonnet ",
      "@sonnet[1m] ",
    ]);
    const spaces = [
      { id: "a", name: "Here", root: "D:/here" },
      { id: "b", name: "Web", root: "D:/my web" },
      { id: "c", name: "Empty", root: null },
    ];
    expect(projectMentions(spaces, "a", "").map((item) => item.insert)).toEqual(
      ['@"D:/my web" '],
    );
  });
});
