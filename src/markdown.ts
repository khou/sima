import { escape } from "./web.js";

// Match against escaped text in one pass so generated tags are never parsed again.
const inlineToken = new RegExp([
  /(?<code>`[^`\n]+`)/,
  /&lt;(?:(?!&gt;).){0,200}&gt;/,
  /\[(?<label>[^\[\]\n]+)\]\((?<destination>(?:[^()]|\([^()]*\))*)\)/,
  /(?<bare>(?<![\w:/@]|\]\()https?:\/\/(?:\((?:(?!&(?:lt|gt|quot|#39);)[^\s\p{Cc}\p{Cf}`*\[\]()])*\)|(?!&(?:lt|gt|quot|#39);)[^\s\p{Cc}\p{Cf}`*\[\]()])+)/u,
  /(?<![\w*\/\\.])\*\*(?![\/\\])(?<bold>[^*\n]*[^*\s\/\\])\*\*(?![\w*])/,
  /(?<![\w*\/\\.])\*(?=[\p{L}\p{N}_])(?<asterisk>[^*\n]*[^*\s])\*(?![\w*])/u,
  /(?<![\w_])_(?![\s_])(?<underscore>[^_\n]+)_(?![\w_])/,
].map((pattern) => pattern.source).join("|"), "giu");

function safeDestination(destination: string): boolean {
  if (
    !/^(?:https?:\/\/|mailto:)/i.test(destination) ||
    /[\s\p{Cc}\p{Cf}\\]|&(?:lt|gt|quot|#39);|&amp;(?:#|[a-z][a-z0-9]*;)/iu.test(destination)
  ) return false;
  const url = URL.parse(destination);
  return Boolean(url && (url.protocol === "mailto:" ? url.pathname : url.hostname));
}

function link(label: string, destination: string): string {
  // The destination is a slice of the original escaped text.
  return '<a href="' + destination + '" target="_blank" rel="noopener noreferrer">' + label + "</a>";
}

function inline(text: string, links: "all" | "web" | false): string {
  return text.replace(inlineToken, (token: string, ...args) => {
    const { code, label, destination, bare, bold, asterisk, underscore } = args.at(-1) as Record<string, string | undefined>;
    if (code) return "<code>" + code.slice(1, -1) + "</code>";
    if (label && destination !== undefined && links && safeDestination(destination) &&
        (links === "all" || /^https?:/i.test(destination)))
      return link(inline(label, false), destination);
    if (bare && links && safeDestination(bare)) {
      const url = bare.replace(/[.,!?;:]+$/, "");
      if (safeDestination(url)) return link(url, url) + bare.slice(url.length);
    }
    if (bold) return "<strong>" + inline(bold, links) + "</strong>";
    const italic = asterisk ?? underscore;
    if (italic) return "<em>" + inline(italic, links) + "</em>";
    return token;
  });
}

const listItem = /^(?:[-*]|(\d+)\.) (.+)$/;

export function renderMarkdown(text: string, links: "all" | "web" = "all"): string {
  const paragraphs = escape(text).replace(/\r\n?/g, "\n").split(/\n(?:[^\S\n]*\n)+/);
  return paragraphs.map((paragraph) => {
    const blocks: string[] = [];
    const lines = paragraph.split("\n");
    for (let index = 0; index < lines.length;) {
      const item = listItem.exec(lines[index]!);
      if (item) {
        const ordered = item[1] !== undefined;
        const tag = ordered ? "ol" : "ul";
        const start = ordered && Number(item[1]) !== 1 ? ' start="' + item[1] + '"' : "";
        const items: string[] = [];
        let next = item;
        do {
          items.push("<li>" + inline(next[2]!, links) + "</li>");
          index++;
          const match = listItem.exec(lines[index] ?? "");
          if (!match || (match[1] !== undefined) !== ordered) break;
          next = match;
        } while (index < lines.length);
        blocks.push("<" + tag + start + ">" + items.join("") + "</" + tag + ">");
      } else {
        const prose: string[] = [];
        do {
          prose.push(lines[index]!);
          index++;
        } while (index < lines.length && !listItem.test(lines[index]!));
        const html = inline(prose.join("\n"), links).replaceAll("\n", "<br>");
        if (html) blocks.push(paragraphs.length > 1 ? "<p>" + html + "</p>" : html);
      }
    }
    return blocks.join("");
  }).join("");
}
