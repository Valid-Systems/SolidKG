/**
 * Astro content collections: reads such as `getCollection('blog')` name their collection by string, so no static
 * edge reaches the collection defined in the content config. Links each read, and each `reference('x')` schema
 * field, to the definition in the reader's own Astro project.
 */
import type { Edge, Node } from '../../types';
import type { ResolutionContext } from '../types';
import { enclosingFn } from './shared';
import { astroContentConfigRoot } from '../frameworks/astro';

const SOURCE_FILE_RE = /\.(?:astro|[cm]?[jt]sx?)$/;
const COLLECTION_READ_RE = /\b(getCollection|getEntry|getEntries|getLiveCollection|getLiveEntry|getEntryBySlug|getDataEntryById|reference)\s*\(\s*(['"])([\w./-]+)\2/g;
const DEFINE_COLLECTION_RE = /\b(?:const|let|var)\s+([\w$]+)\s*=\s*define(?:Live)?Collection\s*\(/g;
const COLLECTIONS_EXPORT_RE = /\bexport\s+const\s+collections\s*=\s*\{/;
const COLLECTION_ENTRY_RE = /^\s*(?:(['"])([\w./-]+)\1|([\w$]+))\s*(:\s*([\w$]+))?/;
const VALUE_KINDS = new Set(['constant', 'variable']);

type CollectionDefinition = { root: string; node: Node };

export function astroContentCollectionEdges(ctx: ResolutionContext): Edge[] {
  const files = ctx.getAllFiles();
  const definitions = new Map<string, CollectionDefinition[]>();
  for (const file of files) {
    const root = astroContentConfigRoot(file);
    if (root === null) continue;
    for (const [name, node] of collectionDefinitions(file, ctx)) {
      definitions.set(name, [...(definitions.get(name) ?? []), { root, node }]);
    }
  }
  if (definitions.size === 0) return [];

  const edges: Edge[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    if (!SOURCE_FILE_RE.test(file)) continue;
    const content = ctx.readFile(file);
    if (!content || (!content.includes('astro:content') && astroContentConfigRoot(file) === null)) continue;
    const nodes = ctx.getNodesInFile(file);
    COLLECTION_READ_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = COLLECTION_READ_RE.exec(content)) !== null) {
      const target = definitionFor(definitions.get(match[3]!) ?? [], file);
      if (!target) continue;
      const line = content.slice(0, match.index).split('\n').length;
      const source = enclosingFn(nodes, line) ?? enclosingValue(nodes, line);
      if (!source || source.id === target.id) continue;
      const key = `${source.id}>${target.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push({
        source: source.id,
        target: target.id,
        kind: 'calls',
        line,
        provenance: 'heuristic',
        metadata: {
          synthesizedBy: 'astro-content-collection',
          via: match[1],
          collection: match[3],
          registeredAt: `${target.filePath}:${target.startLine}`,
        },
      });
    }
  }
  return edges;
}

/** The definition in the reader's own project; with none there, the collection's only definition anywhere. */
function definitionFor(candidates: CollectionDefinition[], readerFile: string): Node | null {
  const scoped = candidates
    .filter((candidate) => readerFile.startsWith(candidate.root))
    .sort((a, b) => b.root.length - a.root.length);
  if (scoped[0]) return scoped[0].node;
  return candidates.length === 1 ? candidates[0]!.node : null;
}

function collectionDefinitions(file: string, ctx: ResolutionContext): Map<string, Node> {
  const definitions = new Map<string, Node>();
  const content = ctx.readFile(file);
  if (!content) return definitions;
  const values = new Map<string, Node>();
  for (const node of ctx.getNodesInFile(file)) {
    if (VALUE_KINDS.has(node.kind)) values.set(node.name, node);
  }
  const exported = exportedCollections(content);
  if (exported) {
    const fallback = values.get('collections');
    for (const [key, binding] of exported) {
      const node = values.get(binding) ?? fallback;
      if (node) definitions.set(key, node);
    }
    return definitions;
  }
  DEFINE_COLLECTION_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = DEFINE_COLLECTION_RE.exec(content)) !== null) {
    const node = values.get(match[1]!);
    if (node) definitions.set(match[1]!, node);
  }
  return definitions;
}

/** Collection key → the identifier bound to it in `export const collections = { ... }`. */
function exportedCollections(content: string): Map<string, string> | null {
  const start = COLLECTIONS_EXPORT_RE.exec(content);
  if (!start) return null;
  const entries = new Map<string, string>();
  let depth = 0;
  let entryStart = start.index + start[0].length;
  for (let i = entryStart; i < content.length; i++) {
    const ch = content[i];
    if (ch === '{' || ch === '(' || ch === '[') depth++;
    else if ((ch === '}' || ch === ')' || ch === ']') && depth > 0) depth--;
    else if ((ch === ',' && depth === 0) || ch === '}') {
      const entry = COLLECTION_ENTRY_RE.exec(content.slice(entryStart, i));
      const key = entry?.[2] ?? entry?.[3];
      if (key) entries.set(key, entry?.[4] ? entry[5] ?? key : key);
      if (ch === '}') break;
      entryStart = i + 1;
    }
  }
  return entries;
}

function enclosingValue(nodes: Node[], line: number): Node | null {
  let best: Node | null = null;
  for (const node of nodes) {
    if (!VALUE_KINDS.has(node.kind) || node.startLine > line || (node.endLine ?? node.startLine) < line) continue;
    if (!best || node.startLine >= best.startLine) best = node;
  }
  return best;
}
