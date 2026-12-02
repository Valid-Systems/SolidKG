/**
 * Layout of an Astro component file: the frontmatter fence, the client scripts, and the template with the
 * expressions and component tags it renders. Extraction reads symbols and calls from it; resolution reads
 * render edges and routes from it, so both agree on which bytes are template.
 */
import { Language } from '../types';

export interface AstroBlock {
  content: string;
  startLine: number;
  language: Language;
}

export interface AstroSource {
  frontmatter: AstroBlock | null;
  scripts: AstroBlock[];
  /** The source with frontmatter, script/style bodies and HTML comments blanked; offsets and lines are unchanged. */
  template: string;
}

export interface AstroTemplateExpression {
  text: string;
  line: number;
}

export interface AstroComponentTag {
  name: string;
  line: number;
  column: number;
  directives: string[];
}

const FRONTMATTER_RE = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/;
const RAW_TEXT_TAG_RE = /<(script|style)\b/gi;
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;
const COMPONENT_TAG_RE = /<([A-Z][\w$]*(?:\.[\w$]+)*)(?=[\s/>])/g;
const DIRECTIVE_RE = /\b(?:client:(?:load|idle|visible|media|only)|server:defer)\b/g;
const SCRIPT_TYPES = new Set(['module', 'text/javascript', 'application/javascript', 'text/typescript']);
const STRING_OPENERS = /[=(,:?[{+\-*%&|!;~^]/;

export function parseAstroSource(source: string): AstroSource {
  const chars = source.split('');
  const frontmatterMatch = FRONTMATTER_RE.exec(source);
  const frontmatter: AstroBlock | null = frontmatterMatch
    ? { content: frontmatterMatch[1] ?? '', startLine: 2, language: 'typescript' }
    : null;
  if (frontmatterMatch) blank(chars, 0, frontmatterMatch[0].length);

  const scripts: AstroBlock[] = [];
  const afterFrontmatter = chars.join('');
  RAW_TEXT_TAG_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = RAW_TEXT_TAG_RE.exec(afterFrontmatter)) !== null) {
    const tag = match[1]!.toLowerCase();
    const openEnd = openingTagEnd(afterFrontmatter, match.index);
    if (openEnd < 0) break;
    const attrs = afterFrontmatter.slice(match.index + match[0].length, openEnd);
    RAW_TEXT_TAG_RE.lastIndex = openEnd + 1;
    if (attrs.trimEnd().endsWith('/')) continue;
    const closeRe = new RegExp(`</${tag}\\s*>`, 'gi');
    closeRe.lastIndex = openEnd + 1;
    const close = closeRe.exec(afterFrontmatter);
    const bodyEnd = close ? close.index : afterFrontmatter.length;
    if (tag === 'script') {
      const language = scriptLanguage(attrs);
      if (language) {
        scripts.push({
          content: afterFrontmatter.slice(openEnd + 1, bodyEnd),
          startLine: lineAt(afterFrontmatter, openEnd + 1),
          language,
        });
      }
    }
    blank(chars, openEnd + 1, bodyEnd);
    RAW_TEXT_TAG_RE.lastIndex = close ? close.index + close[0].length : afterFrontmatter.length;
  }

  const withoutRawText = chars.join('');
  HTML_COMMENT_RE.lastIndex = 0;
  while ((match = HTML_COMMENT_RE.exec(withoutRawText)) !== null) blank(chars, match.index, match.index + match[0].length);

  return { frontmatter, scripts, template: chars.join('') };
}

export function astroTemplateExpressions(template: string): AstroTemplateExpression[] {
  const expressions: AstroTemplateExpression[] = [];
  const lines = lineLocator(template);
  let open = template.indexOf('{');
  while (open !== -1) {
    const close = matchingBrace(template, open);
    if (close < 0) break;
    const text = template.slice(open + 1, close);
    if (text.replace(/\/\*[\s\S]*?\*\//g, '').trim()) expressions.push({ text, line: lines(open) });
    open = template.indexOf('{', close + 1);
  }
  return expressions;
}

export function astroComponentTags(template: string): AstroComponentTag[] {
  const tags: AstroComponentTag[] = [];
  const lines = lineLocator(template);
  COMPONENT_TAG_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = COMPONENT_TAG_RE.exec(template)) !== null) {
    const openEnd = openingTagEnd(template, match.index);
    const attrs = template.slice(match.index + match[0].length, openEnd < 0 ? undefined : openEnd);
    tags.push({
      name: match[1]!,
      line: lines(match.index),
      column: match.index - template.lastIndexOf('\n', match.index - 1) - 1,
      directives: [...new Set(attrs.match(DIRECTIVE_RE) ?? [])],
    });
  }
  return tags;
}

/**
 * Blanks static imports and `export` keywords so frontmatter parses as a function body. Offsets and lines are
 * unchanged.
 */
export function blankModuleSyntax(code: string): string {
  return code
    .replace(/^[ \t]*import(?:\s+type)?\s*(?:[\w$*{][\s\S]*?\bfrom\s*)?(['"])[^'"\n]*\1[ \t]*;?/gm, whitespaceOf)
    .replace(/^([ \t]*)(export\s+(?:default\s+)?)(?=(?:async\s+)?function\b|const\b|let\b|var\b|class\b|interface\b|type\b|enum\b|abstract\b)/gm,
      (_all, indent: string, keyword: string) => indent + whitespaceOf(keyword));
}

function scriptLanguage(attrs: string): Language | null {
  const type = /\btype\s*=\s*["']([^"']*)["']/i.exec(attrs)?.[1]?.toLowerCase();
  if (type && !SCRIPT_TYPES.has(type)) return null;
  if (/\blang\s*=\s*["'](?:ts|typescript)["']/i.test(attrs)) return 'typescript';
  // Astro bundles <script> as TypeScript; is:inline and define:vars scripts ship verbatim as JavaScript.
  return /\b(?:is:inline|define:vars)\b/.test(attrs) ? 'javascript' : 'typescript';
}

function openingTagEnd(text: string, start: number): number {
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i];
    if (ch === '>') return i;
    if (ch === '"' || ch === "'") {
      const close = text.indexOf(ch, i + 1);
      if (close < 0) return -1;
      i = close;
    } else if (ch === '{') {
      const close = matchingBrace(text, i);
      if (close < 0) return -1;
      i = close;
    }
  }
  return -1;
}

function matchingBrace(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    } else if ((ch === '"' || ch === "'" || ch === '`') && opensString(text, i)) {
      const end = stringEnd(text, i);
      if (end < 0) return -1;
      i = end;
    } else if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) return -1;
      i = end + 1;
    }
  }
  return -1;
}

/** A quote opens a string in code position; in JSX text (`Don't`, `<p>'s</p>`) it is literal text. */
function opensString(text: string, quote: number): boolean {
  let i = quote - 1;
  while (i >= 0 && /\s/.test(text[i]!)) i--;
  if (i < 0) return true;
  const prev = text[i]!;
  if (prev === '>') return text[i - 1] === '=';
  return STRING_OPENERS.test(prev);
}

/** End of the string opened at `quote`; `quote` itself when a quote/apostrophe never closes on its line. */
function stringEnd(text: string, quote: number): number {
  const q = text[quote];
  for (let i = quote + 1; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') {
      i++;
    } else if (ch === q) {
      return i;
    } else if (q !== '`' && ch === '\n') {
      return quote;
    } else if (q === '`' && ch === '$' && text[i + 1] === '{') {
      const close = matchingBrace(text, i + 1);
      if (close < 0) return -1;
      i = close;
    }
  }
  return q === '`' ? -1 : quote;
}

function lineLocator(text: string): (offset: number) => number {
  const newlines: number[] = [];
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) newlines.push(i);
  return (offset) => {
    let low = 0;
    let high = newlines.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (newlines[mid]! < offset) low = mid + 1;
      else high = mid;
    }
    return low + 1;
  };
}

function lineAt(text: string, offset: number): number {
  return lineLocator(text)(offset);
}

function blank(chars: string[], start: number, end: number): void {
  for (let i = start; i < end; i++) {
    if (chars[i] !== '\n' && chars[i] !== '\r') chars[i] = ' ';
  }
}

function whitespaceOf(text: string): string {
  return text.replace(/[^\r\n]/g, ' ');
}
