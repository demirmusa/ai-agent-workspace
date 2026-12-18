/**
 * Work item descriptions are HTML in Azure Boards; task descriptions are plain (Markdown) text. `toHtml` keeps the text
 * as it is, line by line, and `toText` reads HTML (AIWS's own or what people wrote in the Azure DevOps editor) back as
 * text, so toText(toHtml(text)) is the text again and a description that did not change is never written again.
 */
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };

export function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*);/gi, (entity, name: string) => {
    if (name[0] === '#') { const code = name[1]?.toLowerCase() === 'x' ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10); return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity; }
    return ENTITIES[name.toLowerCase()] ?? entity;
  });
}
/** Text as HTML: each line escaped, lines joined with <br>, Markdown images as <img> so Azure DevOps shows them. */
export function toHtml(text: string): string {
  const normalized = text.replace(/\r\n?/g, '\n').replace(/\s+$/, '');
  if (!normalized) return '';
  const line = (value: string): string => {
    let html = '', last = 0;
    for (const match of value.matchAll(/!\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)/g)) {
      html += escapeHtml(value.slice(last, match.index)) + `<img src="${escapeHtml(match[2]!)}" alt="${escapeHtml(match[1]!)}">`;
      last = match.index! + match[0].length;
    }
    return html + escapeHtml(value.slice(last));
  };
  return `<div>${normalized.split('\n').map(line).join('<br>')}</div>`;
}
/** HTML as text: block ends and <br> become line breaks, images Markdown images, list items "- ", other tags dropped. */
export function toText(html: string | undefined | null): string {
  if (!html) return '';
  const text = String(html)
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<img\b[^>]*>/gi, (tag) => {
      const attribute = (name: string): string => decodeEntities(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(tag)?.slice(1).find((value) => value !== undefined) ?? '');
      const source = attribute('src');
      return source ? `![${attribute('alt')}](${source})` : '';
    })
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<\/li>/gi, '')
    .replace(/<\/(?:p|div|h[1-6]|tr|blockquote|pre|ul|ol|table)>/gi, '\n')
    .replace(/<[^>]+>/g, '');
  return decodeEntities(text).replace(/\u00a0/g, ' ').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
/** Whether two descriptions read the same once both went through HTML, so a write would change nothing. */
export const sameText = (a: string, b: string): boolean => toText(toHtml(a)) === toText(toHtml(b));
