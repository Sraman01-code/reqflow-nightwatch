import { createHash } from "node:crypto";
import { stripVTControlCharacters } from "node:util";

/**
 * A report is a list of blocks: { title }, { heading }, { subheading }, { lead }, { text }, { note }, { list },
 * { table: { head, rows } } and { output }. Their text is a string, an array of texts, { code }, { strong },
 * { risk } or { link, text }. Package names, advisories, test output and the model's words are all untrusted,
 * so both renderers escape every string.
 */
export const toMarkdown = (blocks) => `${blocks.map(markdownBlock).join("\n\n")}\n`;

function markdownBlock(block) {
  const [[kind, value]] = Object.entries(block);
  switch (kind) {
    case "title":
      return `# ${md(value)}`;
    case "heading":
      return `## ${md(value)}`;
    case "subheading":
      return `### ${md(value)}`;
    case "lead":
      return `**${md(value)}**`;
    case "note":
      return `> ${md(value)}`;
    case "list":
      return value.map((item) => `- ${md(item)}`).join("\n");
    case "table":
      return [value.head, value.head.map(() => "---"), ...value.rows.map((row) => row.map(md))]
        .map((cells) => `| ${cells.join(" | ")} |`)
        .join("\n");
    case "output": {
      const longest = Math.max(2, ...(value.match(/`+/g) ?? []).map((run) => run.length));
      const fence = "`".repeat(longest + 1);
      return `${fence}text\n${clean(value)}\n${fence}`;
    }
    default:
      return md(value);
  }
}

function md(text) {
  if (Array.isArray(text)) return text.map(md).join("");
  if (typeof text === "string") return oneLine(text).replace(/[\\`*_[\]<>|#~]/g, String.raw`\$&`);
  if (text.code !== undefined) return `\`${oneLine(text.code).replace(/[`|]/g, " ")}\``;
  if (text.strong !== undefined) return `**${md(text.strong)}**`;
  if (text.risk !== undefined) return md(text.risk);
  return isSafeLink(text.link) ? `[${md(text.text)}](${text.link})` : md(text.text);
}

/**
 * A page without scripts or outside files, so it can be mailed or opened anywhere. Its security policy allows
 * nothing but our own style sheet, by its hash.
 */
export function toHtml(blocks) {
  const title = html(blocks.find((block) => block.title)?.title ?? "Nightwatch report");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src '${STYLE_HASH}'">
<title>${title}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
${blocks.map(htmlBlock).join("\n")}
</main>
</body>
</html>
`;
}

function htmlBlock(block) {
  const [[kind, value]] = Object.entries(block);
  switch (kind) {
    case "title":
      return `<h1>${html(value)}</h1>`;
    case "heading":
      return `<h2>${html(value)}</h2>`;
    case "subheading":
      return `<h3>${html(value)}</h3>`;
    case "lead":
      return `<p class="lead">${html(value)}</p>`;
    case "note":
      return `<blockquote>${html(value)}</blockquote>`;
    case "list":
      return `<ul>\n${value.map((item) => `<li>${html(item)}</li>`).join("\n")}\n</ul>`;
    case "table": {
      const head = value.head.map((cell) => `<th scope="col">${html(cell)}</th>`).join("");
      const rows = value.rows.map((row) => `<tr>${row.map((cell) => `<td>${html(cell)}</td>`).join("")}</tr>`);
      return `<div class="scroll"><table>\n<thead><tr>${head}</tr></thead>\n<tbody>\n${rows.join("\n")}\n</tbody>\n</table></div>`;
    }
    case "output":
      return `<pre>${escapeHtml(clean(value))}</pre>`;
    default:
      return `<p>${html(value)}</p>`;
  }
}

function html(text) {
  if (Array.isArray(text)) return text.map(html).join("");
  if (typeof text === "string") return escapeHtml(oneLine(text));
  if (text.code !== undefined) return `<code>${escapeHtml(oneLine(text.code))}</code>`;
  if (text.strong !== undefined) return `<strong>${html(text.strong)}</strong>`;
  if (text.risk !== undefined) return `<span class="risk ${escapeHtml(text.risk)}">${escapeHtml(text.risk)}</span>`;
  return isSafeLink(text.link) ? `<a href="${escapeHtml(text.link)}">${html(text.text)}</a>` : html(text.text);
}

const clean = (text) => stripVTControlCharacters(text).trim();
const oneLine = (text) => stripVTControlCharacters(text).replace(/\s+/g, " ");
const isSafeLink = (url) => /^https:\/\/[^\s<>"'()\\]+$/.test(url ?? "");
const ENTITIES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escapeHtml = (text) => text.replace(/[&<>"']/g, (character) => ENTITIES[character]);

const STYLE = `
:root { color-scheme: light dark; --text: #1d2330; --muted: #5b6475; --line: #dfe3ea; --soft: #f5f6f9; --page: #fff; --link: #3454d1; }
@media (prefers-color-scheme: dark) {
  :root { --text: #e6e9f0; --muted: #9aa4b8; --line: #2d3444; --soft: #1c2230; --page: #131824; --link: #93a8ff; }
}
body { margin: 0; background: var(--page); color: var(--text); font: 16px/1.6 system-ui, sans-serif; }
main { max-width: 52rem; margin: 0 auto; padding: 2.5rem 1.25rem 4rem; }
h1 { font-size: 1.7rem; line-height: 1.25; margin: 0 0 1rem; }
h2 { font-size: 1.2rem; margin: 2.5rem 0 .75rem; padding-bottom: .35rem; border-bottom: 1px solid var(--line); }
h3 { font-size: 1rem; margin: 1.5rem 0 .5rem; }
a { color: var(--link); }
.lead { font-size: 1.15rem; font-weight: 600; }
blockquote { margin: 1rem 0; padding: .1rem 0 .1rem 1rem; border-left: 3px solid var(--line); color: var(--muted); }
code, pre { font: .875em/1.5 ui-monospace, monospace; background: var(--soft); border-radius: 4px; }
code { padding: .1em .35em; overflow-wrap: anywhere; }
pre { padding: .85rem 1rem; overflow-x: auto; }
.scroll { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; font-size: .94rem; }
th, td { text-align: left; vertical-align: top; padding: .5rem .75rem .5rem 0; border-bottom: 1px solid var(--line); }
th { color: var(--muted); font-weight: 600; }
li { margin: .3rem 0; }
.risk { display: inline-block; padding: 0 .55em; border-radius: 1em; font-size: .85em; font-weight: 600; color: #fff; background: #5b6475; }
.risk.green { background: #1a7f37; }
.risk.yellow { background: #ffd24d; color: #3a2c00; }
.risk.red { background: #c62f2f; }
`;
const STYLE_HASH = `sha256-${createHash("sha256").update(STYLE).digest("base64")}`;
