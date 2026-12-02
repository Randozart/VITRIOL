import { describe, expect, it } from "vitest";
import {
  formatScalar,
  parseFrontMatter,
  parseScalar,
  stripComment,
} from "./frontmatter.ts";

describe("parseFrontMatter", () => {
  it("reads scalars, nested maps, scalar lists and flat-map lists", () => {
    const doc = [
      "---",
      "wo: 3",
      "objective: keep going",
      "flag: true",
      "nothing: null",
      "scope:",
      '  write_paths: ["a/**", "b/c.ts"]',
      '  forbidden: ["git push"]',
      "guardrails:",
      "  - id: I1",
      '    statement: "no writes outside scope"',
      "    pinned_by: scope.test.ts::gate",
      "  - id: I2",
      "    statement: parity",
      "    pinned_by: rules.test.ts::parity",
      "---",
      "Body line",
    ].join("\n");
    const { data, body } = parseFrontMatter(doc);
    expect(data.wo).toBe(3);
    expect(data.objective).toBe("keep going");
    expect(data.flag).toBe(true);
    expect(data.nothing).toBeNull();
    expect(data.scope).toEqual({
      write_paths: ["a/**", "b/c.ts"],
      forbidden: ["git push"],
    });
    expect(data.guardrails).toEqual([
      {
        id: "I1",
        statement: "no writes outside scope",
        pinned_by: "scope.test.ts::gate",
      },
      { id: "I2", statement: "parity", pinned_by: "rules.test.ts::parity" },
    ]);
    expect(body).toBe("Body line");
  });

  it("ignores comments and blank lines, keeps # inside quotes", () => {
    const doc = [
      "---",
      'a: "x # not a comment" # real comment',
      "",
      "# full comment",
      "b: 2",
      "---",
    ].join("\n");
    const { data } = parseFrontMatter(doc);
    expect(data.a).toBe("x # not a comment");
    expect(data.b).toBe(2);
  });

  it("rejects a document without front-matter", () => {
    expect(() => parseFrontMatter("# just a heading")).toThrow(/line 1/);
  });

  it("rejects unclosed front-matter", () => {
    expect(() => parseFrontMatter("---\na: 1\n")).toThrow(/not closed/);
  });

  it("rejects tabs (invisible breakage)", () => {
    expect(() => parseFrontMatter("---\na:\n\tb: 1\n---")).toThrow(/tabs/);
  });

  it("rejects odd indentation and stray list items in a map", () => {
    expect(() => parseFrontMatter("---\na: 1\n   b: 2\n---")).toThrow(
      /multiple of 2/,
    );
    expect(() => parseFrontMatter("---\na: 1\n- x\n---")).toThrow(
      /list item inside a map/,
    );
  });

  it("rejects malformed JSON-looking values instead of guessing", () => {
    expect(() => parseScalar("[not json")).toThrow(/malformed/);
    expect(() => parseFrontMatter('---\na: ["x"\n---')).toThrow(
      /malformed|closed/,
    );
  });

  it("rejects a top-level list", () => {
    expect(() => parseFrontMatter("---\n- a\n- b\n---")).toThrow(/mapping/);
  });
});

describe("stripComment / formatScalar", () => {
  it("strips only unquoted comments", () => {
    expect(stripComment('a: "keep # me" # drop')).toBe('a: "keep # me" ');
    expect(stripComment("#whole line")).toBe("");
  });

  it("round-trips scalars it renders", () => {
    for (const v of [
      "plain",
      "with space",
      'quote"inside',
      "a: b",
      12,
      true,
      null,
      ["x", "y"],
    ]) {
      expect(parseScalar(formatScalar(v as never))).toEqual(v);
    }
  });
});
