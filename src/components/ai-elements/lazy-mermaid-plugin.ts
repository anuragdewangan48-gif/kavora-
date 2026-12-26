import type { DiagramPlugin } from 'streamdown';

/**
 * Mermaid diagram plugin that loads the ~MB Mermaid engine only when a
 * diagram is actually rendered.
 *
 * `@streamdown/mermaid` statically imports `mermaid`, so importing it from a
 * client component put the whole engine in every chat's first load. This
 * keeps the same plugin contract (`getMermaid(config).render(id, source)`) and
 * defers the import to the first `render()` call. Conversations without
 * diagrams never download Mermaid.
 */

type MermaidConfig = Parameters<DiagramPlugin['getMermaid']>[0];
type MermaidInstance = ReturnType<DiagramPlugin['getMermaid']>;

let loadPlugin: Promise<DiagramPlugin> | undefined;

function loadMermaidPlugin(): Promise<DiagramPlugin> {
  loadPlugin ??= import('@streamdown/mermaid').then((mod) => mod.mermaid);
  return loadPlugin;
}

export const lazyMermaid: DiagramPlugin = {
  name: 'mermaid',
  type: 'diagram',
  language: 'mermaid',
  getMermaid(config?: MermaidConfig): MermaidInstance {
    let options = config;
    return {
      initialize(next) {
        options = next;
      },
      render(id, source) {
        return loadMermaidPlugin().then((plugin) => plugin.getMermaid(options).render(id, source));
      },
    };
  },
};
