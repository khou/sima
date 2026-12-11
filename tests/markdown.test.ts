import { expect, test } from "vitest";
import { renderMarkdown } from "../src/markdown.js";
import { escape } from "../src/web.js";

const link = (href: string, label: string) =>
  '<a href="' + href + '" target="_blank" rel="noopener noreferrer">' + label + "</a>";

const mercury = "https://en.wikipedia.org/wiki/Mercury_(planet)";
const groupedUrl = "https://a.com/x(one)/y(two)";

test.each([
  ["  Tom & 'Jo' said \"yes\" < 5 > 2  ", "  Tom &amp; &#39;Jo&#39; said &quot;yes&quot; &lt; 5 &gt; 2  "],
  ["under_score 2*3", "under_score 2*3"],
  ["First\nSecond\n\nThird", "<p>First<br>Second</p><p>Third</p>"],
  ["First\nSecond", "First<br>Second"],
  ["First\r\nSecond\rThird", "First<br>Second<br>Third"],
  ["- One\n* Two\n1. Three\n2. Four", "<ul><li>One</li><li>Two</li></ul><ol><li>Three</li><li>Four</li></ol>"],
  ["3. Three", '<ol start="3"><li>Three</li></ol>'],
  ["**Bold**, *italic*, and _italic_.", "<strong>Bold</strong>, <em>italic</em>, and <em>italic</em>."],
  ["*italic*", "<em>italic</em>"],
  ["*échec*", "<em>échec</em>"],
  ["*完了*", "<em>完了</em>"],
  ["中文*斜体*中文", "中文<em>斜体</em>中文"],
  ["日本語*斜体*です", "日本語<em>斜体</em>です"],
  ["*réussi*", "<em>réussi</em>"],
  ["a *b c* d", "a <em>b c</em> d"],
  ["(*x*)", "(<em>x</em>)"],
  ["**bold** and *it*", "<strong>bold</strong> and <em>it</em>"],
  ["2 < 3 and *yes*", "2 &lt; 3 and <em>yes</em>"],
  ["<b>*text*</b>", "&lt;b&gt;<em>text</em>&lt;/b&gt;"],
  ["[Open & read](https://example.com/?a=1&b=2)", link("https://example.com/?a=1&amp;b=2", "Open &amp; read")],
  ["[Mail](mailto:a@example.com)", link("mailto:a@example.com", "Mail")],
  ["[Mail](mailto:a@example.com?bcc=b@example.com&subject=Hi%20there)", link("mailto:a@example.com?bcc=b@example.com&amp;subject=Hi%20there", "Mail")],
  ["[Mail](mailto:a@example.com?subject=%22%20onmouseover%3D%22x)", link("mailto:a@example.com?subject=%22%20onmouseover%3D%22x", "Mail")],
  [mercury, link(mercury, mercury)],
  ["(see " + groupedUrl + ").", "(see " + link(groupedUrl, groupedUrl) + ")."],
  ["(see https://a.com/x)", "(see " + link("https://a.com/x", "https://a.com/x") + ")"],
  ["Use http://example.com or https://example.org.", "Use " + link("http://example.com", "http://example.com") + " or " + link("https://example.org", "https://example.org") + "."],
  ["`**bold** _italic_ [x](https://example.com) <x>`", "<code>**bold** _italic_ [x](https://example.com) &lt;x&gt;</code>"],
  ["<script>alert(1)</script>", "&lt;script&gt;alert(1)&lt;/script&gt;"],
  ['<img onerror="alert(1)" src="https://example.com">', '&lt;img onerror=&quot;alert(1)&quot; src=&quot;https://example.com&quot;&gt;'],
])("renders %s", (source, html) => {
  expect(renderMarkdown(source)).toBe(html);
});

test.each(["*“ready”*", "*(note)*"])("keeps punctuation-led asterisks literal in %s", (source) => {
  expect(renderMarkdown(source)).toBe(source);
});

test.each([
  "Edited src/*.ts and tests/*.ts",
  "Updated *.md and *.mdx files",
  "Updated *échec.md and *完了.md files",
  "find . -name *.log -o -name *.tmp",
  "2*3 and 4*5",
  "Changed foo*bar and baz*qux",
  "src/*/test_*.py",
  "cols a*, b*, c",
  "*args, **kwargs",
])("preserves literal asterisks in %s", (source) => {
  expect(renderMarkdown(source)).toBe(source);
});

test.each([
  ["**bold**", "<strong>bold</strong>"],
  ["a **b c** d", "a <strong>b c</strong> d"],
  ["(**x**)", "(<strong>x</strong>)"],
])("renders bold in %s", (source, html) => {
  expect(renderMarkdown(source)).toBe(html);
});

test.each([
  "**/node_modules/**",
  "**/x/**",
  "a/**/b",
  "src/**",
  "glob **/*.ts and **/*.tsx",
])("preserves literal double asterisks in %s", (source) => {
  expect(renderMarkdown(source)).toBe(source);
});

test.each(["<", "<a"])("renders 50,000 unclosed %j prefixes in under 500 ms", (prefix) => {
  const source = prefix.repeat(50_000);
  const start = performance.now();
  const html = renderMarkdown(source);
  expect(performance.now() - start).toBeLessThan(500);
  expect(html).toBe(escape(source));
});

test.each([
  "javascript:alert(1)",
  "JaVaScRiPt:alert(1)",
  "javascript&#58;alert(1)",
  " javascript:alert(1)",
  "data:text/html,<script>alert(1)</script>",
  "vbscript:msgbox(1)",
  "//evil.example",
  "/relative",
  "https://example.com/\u0001",
  "https://example.com/\u200B",
  "https://example.com/&#10;",
  'https://example.com/"onmouseover="alert(1)',
  'https://example.com/" onmouseover="alert(1)',
  'mailto:a@example.com?subject=" onmouseover="x',
  "https://exam\nple.com",
  "\nhttps://example.com",
])("leaves the destination %j as text", (destination) => {
  const source = "[x](" + destination + ")";
  expect(renderMarkdown(source)).toBe(escape(source).replaceAll("\n", "<br>"));
});
