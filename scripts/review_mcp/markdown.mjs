// 블록 렌더러의 결과를 MCP Markdown과 검증 가능한 자동 관리 구간으로 변환한다.
import { digest, requireThat } from "./core.mjs";

const escape = (text) => String(text).replace(/[\\`*_{}[\]<>#|]/g, "\\$&");
function rich(parts = []) {
  return parts.map((part) => {
    let value = escape(part.text?.content ?? part.plain_text ?? "");
    const annotate = (line) => {
      if (!line.trim()) return line;
      const leading = /^\s*/.exec(line)[0], trailing = /\s*$/.exec(line)[0];
      let content = line.trim();
      if (part.annotations?.bold) content = `**${content}**`;
      if (part.annotations?.italic) content = `*${content}*`;
      return leading + content + trailing;
    };
    value = value.split("\n").map(annotate).join("\n");
    const link = part.text?.link?.url;
    if (link && /^https?:\/\//.test(link)) value = `[${value}](${link.replace(/[()\s]/g, encodeURIComponent)})`;
    return value;
  }).join("");
}
export function blocksMarkdown(blocks) {
  return blocks.map((block) => {
    const b = block[block.type] ?? {};
    const text = rich(b.rich_text);
    const children = block.type !== "table" && b.children?.length ? `\n${blocksMarkdown(b.children).split("\n").map((line) => `\t${line}`).join("\n")}` : "";
    if (block.type.startsWith("heading_")) return `${"#".repeat(Number(block.type.at(-1)))} ${text}`;
    switch (block.type) {
      case "paragraph": return text + children;
      case "bulleted_list_item": return `- ${text}${children}`;
      case "numbered_list_item": return `1. ${text}${children}`;
      case "to_do": return `- [${b.checked ? "x" : " "}] ${text}${children}`;
      case "quote": case "callout": return `> ${text.replaceAll("\n", "\n> ")}${children}`;
      case "toggle": return `${text}${children}`;
      case "divider": return "---";
      case "code": {
        const raw = (b.rich_text ?? []).map((part) => part.text?.content ?? part.plain_text ?? "").join("");
        requireThat(!raw.includes("```"), "unsupported_nested_code_fence");
        return `\`\`\`${b.language === "plain text" ? "text" : b.language}\n${raw}\n\`\`\``;
      }
      case "table": {
        const rows = b.children.map((row) => row.table_row.cells.map(rich).map((cell) => cell.replaceAll("\n", "<br>")));
        if (!rows.length) return "";
        const header = b.has_column_header ? rows.shift() : Array(b.table_width).fill("");
        return [header, header.map(() => "---"), ...rows].map((row) => `| ${row.join(" | ")} |`).join("\n");
      }
      default: throw new Error("unsupported_report_block");
    }
  }).join("\n\n");
}
export const boundaries = (kind) => [`## IdeaLens MCP ${kind} BEGIN`, `## IdeaLens MCP ${kind} END`];
export function managed(kind, content) {
  const [start, end] = boundaries(kind);
  requireThat(!content.includes(start) && !content.includes(end), "managed_marker_collision");
  return `${start}\n${content}\n${end}`;
}
export function section(text, kind) {
  const [start, end] = boundaries(kind);
  const at = text.indexOf(start), until = text.indexOf(end);
  requireThat(at >= 0 && until > at && text.lastIndexOf(start) === at && text.lastIndexOf(end) === until, "managed_section_missing_or_ambiguous");
  return text.slice(at, until + end.length);
}
export function encodeState(value) {
  const json = JSON.stringify(value);
  requireThat(Buffer.byteLength(json) <= 350_000, "state_too_large");
  // 각 조각을 JSON 문자열로 감싸 개행·코드 펜스와 Unicode를 손실 없이 보존한다.
  const chunks = [];
  for (let at = 0; at < json.length; at += 12_000) chunks.push(JSON.stringify({ part: chunks.length, data: json.slice(at, at + 12_000) }));
  return managed("STATE", [`sha256:${digest(value)}`, ...chunks.map((chunk) => `\`\`\`json\n${chunk}\n\`\`\``)].join("\n\n"));
}
export function decodeState(text) {
  const body = section(text, "STATE");
  const hash = /sha256:([0-9a-f]{64})/.exec(body)?.[1];
  const chunks = [...body.matchAll(/```json\n([^]*?)\n```/g)].map((match) => JSON.parse(match[1]));
  requireThat(chunks.length > 0 && chunks.every((chunk, index) => chunk.part === index && typeof chunk.data === "string"), "invalid_state_chunks");
  const value = JSON.parse(chunks.map((chunk) => chunk.data).join(""));
  requireThat(digest(value) === hash, "state_hash_mismatch");
  return value;
}
