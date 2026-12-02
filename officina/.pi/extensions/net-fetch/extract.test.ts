import { describe, expect, it } from "vitest";
import { decodeEntities, htmlToText, isHtml } from "./extract.ts";

describe("htmlToText", () => {
  it("drops scripts, styles and templates", () => {
    const html = `<html><head><style>body{color:red}</style>
      <script>var x = "<p>not text</p>";</script></head>
      <body><p>Real content</p></body></html>`;
    const text = htmlToText(html);
    expect(text).toContain("Real content");
    expect(text).not.toContain("color:red");
    expect(text).not.toContain("var x");
    expect(text).not.toContain("not text");
  });

  it("turns block ends into line breaks and keeps link text", () => {
    const text = htmlToText(
      "<h1>Title</h1><p>One <a href='https://x'>link</a></p><ul><li>a</li><li>b</li></ul>",
    );
    expect(text).toBe("Title\nOne link\na\nb");
  });

  it("decodes the entities prose actually uses", () => {
    expect(htmlToText("<p>Tom &amp; Jerry&nbsp;&mdash; 3 &lt; 5</p>")).toBe(
      "Tom & Jerry — 3 < 5",
    );
    expect(decodeEntities("&#65;&#x42;&hellip;")).toBe("AB…");
  });

  it("leaves unknown entities alone rather than inventing characters", () => {
    expect(decodeEntities("&notarealentity; &#0; &#xffffffff;")).toBe(
      "&notarealentity; &#0; &#xffffffff;",
    );
  });

  it("collapses the whitespace soup of real markup", () => {
    const text = htmlToText(
      "<div>\n\n   <span>a</span>\n\n\n\n<span>b</span>   </div>",
    );
    expect(text).toBe("a b");
  });

  it("is idempotent on plain text", () => {
    const plain = "just words\n\nand more";
    expect(htmlToText(plain)).toBe(plain);
  });
});

describe("isHtml", () => {
  it("trusts the content type first", () => {
    expect(isHtml("text/html; charset=utf-8", "")).toBe(true);
    expect(isHtml("application/xhtml+xml", "")).toBe(true);
    expect(isHtml("application/json", "<html>")).toBe(false);
    expect(isHtml("text/plain", "<html>")).toBe(false);
  });

  it("falls back to sniffing only when the type is absent", () => {
    expect(isHtml("", "<!doctype html><p>x")).toBe(true);
    expect(isHtml("", "<html>")).toBe(true);
    expect(isHtml("", "# markdown")).toBe(false);
  });
});
