import { expect, test } from "vitest";
import { renderMarkdown } from "../src/markdown.js";
import { escape } from "../src/web.js";

const link = (href: string, label: string) =>
  '<a href="' + href + '" target="_blank" rel="noopener noreferrer">' + label + "</a>";

test.each([
  ["  Tom & 'Jo' said \"yes\" < 5 > 2  ", "  Tom &amp; &#39;Jo&#39; said &quot;yes&quot; &lt; 5 &gt; 2  "],
  ["under_score 2*3", "under_score 2*3"],
  ["First\nSecond\n\nThird", "<p>First<br>Second</p><p>Third</p>"],
  ["First\nSecond", "First<br>Second"],
  ["First\r\nSecond\rThird", "First<br>Second<br>Third"],
  ["- One\n* Two\n1. Three\n2. Four", "<ul><li>One</li><li>Two</li></ul><ol><li>Three</li><li>Four</li></ol>"],
  ["3. Three", '<ol start="3"><li>Three</li></ol>'],
  ["**Bold**, *italic*, and _italic_.", "<strong>Bold</strong>, <em>italic</em>, and <em>italic</em>."],
  ["[Open & read](https://example.com/?a=1&b=2)", link("https://example.com/?a=1&amp;b=2", "Open &amp; read")],
  ["[Mail](mailto:a@example.com)", link("mailto:a@example.com", "Mail")],
  ["Use http://example.com or https://example.org.", "Use " + link("http://example.com", "http://example.com") + " or " + link("https://example.org", "https://example.org") + "."],
  ["`**bold** _italic_ [x](https://example.com) <x>`", "<code>**bold** _italic_ [x](https://example.com) &lt;x&gt;</code>"],
  ["<script>alert(1)</script>", "&lt;script&gt;alert(1)&lt;/script&gt;"],
  ['<img onerror="alert(1)" src="https://example.com">', '&lt;img onerror=&quot;alert(1)&quot; src=&quot;https://example.com&quot;&gt;'],
])("renders %s", (source, html) => {
  expect(renderMarkdown(source)).toBe(html);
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
  "https://exam\nple.com",
  "\nhttps://example.com",
])("leaves the destination %j as text", (destination) => {
  const source = "[x](" + destination + ")";
  expect(renderMarkdown(source)).toBe(escape(source).replaceAll("\n", "<br>"));
});
