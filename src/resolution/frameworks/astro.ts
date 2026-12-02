/**
 * Astro Framework Resolver
 *
 * File-based routes under src/pages (pages with getStaticPaths, and API endpoints), template component tags
 * resolved through the file's own imports, and the globals an Astro template uses without importing them.
 */

import * as path from 'path';
import { Node } from '../../types';
import { detectLanguage } from '../../extraction/grammars';
import { resolveImportPath } from '../import-resolver';
import { FrameworkResolver, ResolutionContext, ResolvedRef, UnresolvedRef } from '../types';

const ROUTE_ID_PREFIX = 'route:astro:';
const PAGES_DIR_RE = /(?:^|\/)src\/pages\/(.+)$/;
const CONTENT_CONFIG_RE = /(?:^|\/)src\/(?:content\.config|content\/config)\.(?:ts|mts|js|mjs)$/;
const PAGE_EXTENSIONS = new Set(['.astro']);
const ENDPOINT_EXTENSIONS = new Set(['.ts', '.js', '.mts', '.mjs']);
const ENDPOINT_HANDLER_RE = /^export\s+(?:async\s+function|function|const|let)\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|ALL)\b/gm;
const STATIC_PATHS_RE = /^export\s+(?:async\s+function|function|const)\s+getStaticPaths\b/m;
const ON_DEMAND_RE = /^export\s+const\s+prerender\s*=\s*false\b/m;
const CONFIG_FILES = ['astro.config.mjs', 'astro.config.ts', 'astro.config.js', 'astro.config.mts', 'astro.config.cjs'];
const RENDERABLE_KINDS = new Set(['component', 'function', 'class']);

export const astroResolver: FrameworkResolver = {
  name: 'astro',
  languages: ['astro', 'typescript', 'javascript'],

  detect(context: ResolutionContext): boolean {
    return hasAstroDependency(context.readFile('package.json'))
      || CONFIG_FILES.some((file) => context.fileExists(file))
      || context.getAllFiles().some((file) => file.endsWith('.astro'));
  },

  resolve(ref: UnresolvedRef, context: ResolutionContext): ResolvedRef | null {
    if (ref.fromNodeId.startsWith(ROUTE_ID_PREFIX)) {
      const handler = context.getNodesInFile(ref.filePath).find((node) =>
        node.name === ref.referenceName && node.kind !== 'route' && node.kind !== 'import'
      );
      return handler ? { original: ref, targetNodeId: handler.id, confidence: 1, resolvedBy: 'framework' } : null;
    }
    if (ref.language === 'astro' && ref.referenceKind === 'references') {
      const component = resolveAstroComponent(ref.referenceName, ref.filePath, context);
      if (component) return { original: ref, targetNodeId: component.id, confidence: 0.95, resolvedBy: 'framework' };
    }
    return null;
  },

  extract(filePath, content) {
    const routePath = astroRoutePath(filePath);
    const extension = path.extname(filePath).toLowerCase();
    if (!routePath) return { nodes: [], references: [] };
    const language = detectLanguage(filePath);
    const rendering = ON_DEMAND_RE.test(content) ? 'on-demand' : 'prerendered';
    const nodes: Node[] = [];
    const references: UnresolvedRef[] = [];
    const addRoute = (name: string, signature: string, line: number, handlers: string[]): void => {
      const route: Node = {
        id: `${ROUTE_ID_PREFIX}${filePath}:${name}`,
        kind: 'route',
        name,
        qualifiedName: `${filePath}::route:${name}`,
        filePath,
        language,
        signature,
        startLine: line,
        endLine: line,
        startColumn: 0,
        endColumn: 0,
        updatedAt: Date.now(),
      };
      nodes.push(route);
      for (const handler of handlers) {
        references.push({ fromNodeId: route.id, referenceName: handler, referenceKind: 'references', line, column: 0, filePath, language });
      }
    };

    if (PAGE_EXTENSIONS.has(extension)) {
      const component = path.basename(filePath, extension);
      const handlers = STATIC_PATHS_RE.test(content) ? [component, 'getStaticPaths'] : [component];
      addRoute(routePath, `Astro page (${rendering})`, 1, handlers);
    } else if (ENDPOINT_EXTENSIONS.has(extension)) {
      ENDPOINT_HANDLER_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = ENDPOINT_HANDLER_RE.exec(content)) !== null) {
        const method = match[1]!;
        const line = content.slice(0, match.index).split('\n').length;
        addRoute(`${method} ${routePath}`, `Astro endpoint (${rendering})`, line, [method]);
      }
    }
    return { nodes, references };
  },
};

/**
 * The node a template tag renders. Astro has no global component registry, so a tag resolves only through an
 * import of the same file; `<Icons.Star>` follows a namespace import to the `Star` export.
 */
export function resolveAstroComponent(tagName: string, fromFile: string, context: ResolutionContext): Node | null {
  const [localName, ...members] = tagName.split('.');
  const mapping = context.getImportMappings(fromFile, 'astro').find((imp) => imp.localName === localName);
  if (!mapping) return null;
  const targetFile = resolveImportPath(mapping.source, fromFile, 'astro', context);
  if (!targetFile) return null;
  const renderable = context.getNodesInFile(targetFile).filter((node) => RENDERABLE_KINDS.has(node.kind));
  const member = members[members.length - 1];
  if (member) return renderable.find((node) => node.name === member) ?? null;
  if (mapping.isDefault) {
    return renderable.find((node) => node.kind === 'component')
      ?? renderable.find((node) => node.name === localName)
      ?? renderable.find((node) => node.isExported)
      ?? null;
  }
  return renderable.find((node) => node.name === mapping.exportedName) ?? null;
}

/**
 * Template globals (`Astro.*`, `<Fragment>`) and tags bound by frontmatter locals such as
 * `const { Content } = await render(entry)`: none of them names a symbol of another file.
 */
export function isAstroTemplateGlobal(ref: UnresolvedRef, context: ResolutionContext): boolean {
  if (ref.language !== 'astro') return false;
  const name = ref.referenceName;
  if (name === 'Astro' || name.startsWith('Astro.') || name === 'Fragment') return true;
  if (ref.referenceKind !== 'references' || !/^[A-Z]/.test(name)) return false;
  const localName = name.split('.')[0];
  return !context.getImportMappings(ref.filePath, 'astro').some((imp) => imp.localName === localName)
    && !context.getNodesInFile(ref.filePath).some((node) => node.name === localName && node.kind !== 'component');
}

/** `src/pages/blog/[slug].astro` → `/blog/[slug]`; null for files Astro does not route. */
export function astroRoutePath(filePath: string): string | null {
  const match = PAGES_DIR_RE.exec(filePath.replace(/\\/g, '/'));
  if (!match) return null;
  const relative = match[1]!;
  const extension = path.extname(relative).toLowerCase();
  if (!PAGE_EXTENSIONS.has(extension) && !ENDPOINT_EXTENSIONS.has(extension)) return null;
  if (relative.endsWith('.d.ts')) return null;
  const segments = relative.slice(0, -extension.length).split('/');
  if (segments.some((segment) => segment.startsWith('_'))) return null;
  if (segments[segments.length - 1] === 'index') segments.pop();
  return `/${segments.join('/')}`;
}

/** The project root (`''` or `apps/web/`) of an Astro content config file; null for any other file. */
export function astroContentConfigRoot(filePath: string): string | null {
  const normalized = filePath.replace(/\\/g, '/');
  const match = CONTENT_CONFIG_RE.exec(normalized);
  if (!match) return null;
  return match[0].startsWith('/') ? normalized.slice(0, match.index + 1) : '';
}

function hasAstroDependency(packageJson: string | null): boolean {
  if (!packageJson) return false;
  try {
    const pkg = JSON.parse(packageJson) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    return Boolean(pkg.dependencies?.astro ?? pkg.devDependencies?.astro);
  } catch {
    return false;
  }
}
