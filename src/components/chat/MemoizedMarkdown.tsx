'use client';
import { Fragment, memo, useMemo, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';

const STREAMING_SPLIT_THRESHOLD = 1000;
const MIN_BLOCK_CHUNK_CHARS = 600;
const REMARK_PLUGINS = [remarkGfm];
const boundaryParser = unified().use(remarkParse).use(remarkGfm).freeze();

/** Optional source metadata used to label inline citation pills on hover. */
export interface CitationSource {
  domain?: string;
  title?: string;
}

const PREVIEW_DOCUMENT_START = `<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; form-action 'none'; base-uri 'none'; object-src 'none'">
<script>
  (() => {
    let reported = false;
    const report = () => {
      if (reported) return;
      reported = true;
      const show = () => {
        const status = document.createElement('p');
        status.setAttribute('role', 'status');
        status.textContent = 'Some preview code could not run in the isolated preview.';
        status.style.cssText = 'position:fixed;inset:0 0 auto;z-index:2147483647;margin:0;padding:0.5lh;background:Canvas;color:CanvasText;font-family:system-ui';
        document.body.prepend(status);
      };
      if (document.body) show();
      else document.addEventListener('DOMContentLoaded', show, { once: true });
    };
    window.addEventListener('error', report);
    window.addEventListener('unhandledrejection', report);
    window.addEventListener('securitypolicyviolation', report);
  })();
</script>`;

function CopyablePre({ children, language }: { children?: React.ReactNode; language: string }) {
  const ref = useRef<HTMLPreElement>(null);
  const [status, setStatus] = useState('Copy code');
  const [preview, setPreview] = useState<string | null>(null);
  const showPreview = language === 'html' && preview !== null;
  const readCode = () => ref.current?.querySelector('code')?.textContent ?? '';

  async function copy() {
    try {
      await navigator.clipboard.writeText(showPreview ? preview : readCode());
      setStatus('Copied');
    } catch {
      setStatus('Copy failed');
    }
  }

  return (
    <div className="kv-code-card my-4 min-w-0 overflow-hidden rounded-xl border border-current/15">
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold">{language || 'Code'}</span>
          {language === 'html' && (
            <div role="group" aria-label="HTML view" className="inline-flex rounded-lg border border-current/20 p-0.5">
              <button type="button" aria-pressed={!showPreview} onClick={() => setPreview(null)} className="rounded-md px-3 py-2 aria-pressed:bg-current/10 aria-pressed:font-semibold">
                Code
              </button>
              <button type="button" aria-pressed={showPreview} onClick={() => { if (!showPreview) setPreview(readCode()); }} className="rounded-md px-3 py-2 aria-pressed:bg-current/10 aria-pressed:font-semibold">
                Preview
              </button>
            </div>
          )}
        </div>
        <button type="button" onClick={copy} className="inline-flex items-center gap-1 rounded px-2 py-2" aria-label={status}>
          {status === 'Copied' ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
          <span aria-live="polite">{status}</span>
        </button>
      </div>
      {showPreview ? (
        <div className="h-[70vh] min-h-80 w-full overflow-hidden">
          <iframe
            className="block h-full w-full border-0 bg-white"
            title="HTML preview"
            sandbox="allow-scripts"
            referrerPolicy="no-referrer"
            srcDoc={PREVIEW_DOCUMENT_START + preview}
          />
        </div>
      ) : (
        <pre ref={ref} className="kv-code-body max-h-128 overflow-auto">{children}</pre>
      )}
    </div>
  );
}

function citationTitle(sources: CitationSource[] | undefined, href: string): string {
  const match = /(\d+)$/.exec(href);
  const index = match ? Number(match[1]) : Number.NaN;
  const source = sources && Number.isFinite(index) ? sources[index - 1] : undefined;
  const domain = source?.domain?.trim() ?? '';
  const title = source?.title?.trim() ?? '';
  if (domain || title) return [domain, title].filter(Boolean).join(' — ');
  return 'View source';
}

function createMarkdownComponents(sources?: CitationSource[]): Components {
  return {
    pre: ({ node, children }) => {
      void node;
      const element = node?.children.find((child) => child.type === 'element' && child.tagName === 'code');
      const classes = element?.type === 'element' ? element.properties.className : undefined;
      const language = (Array.isArray(classes) ? classes : [classes])
        .find((name): name is string => typeof name === 'string' && name.startsWith('language-'))
        ?.slice('language-'.length).toLowerCase() ?? '';
      return <CopyablePre language={language}>{children}</CopyablePre>;
    },
    table: (props) => {
      const { node, ...rest } = props;
      void node;
      return (
        <div
          className="kavora-table-wrap kv-msg-table-wrap"
          role="region"
          aria-label="Table"
          tabIndex={0}
        >
          <table {...rest} />
        </div>
      );
    },
    a: (props) => {
      const { node, ...rest } = props;
      void node;
      const href = typeof rest.href === 'string' ? rest.href : '';
      if (href.startsWith('#source-')) {
        // In-page citation pointing at a source card; no new tab.
        return (
          <a
            {...rest}
            className="citation-ref kv-msg-citation inline-flex h-4 w-4 min-h-4 min-w-4 items-center justify-center leading-4 font-semibold"
            title={citationTitle(sources, href)}
          />
        );
      }
      const external = /^https?:\/\//i.test(href);
      return external ? <a {...rest} target="_blank" rel="noopener noreferrer" /> : <a {...rest} />;
    },
  };
}

export const markdownComponents: Components = createMarkdownComponents();

const MemoMarkdownBlock = memo(function MemoMarkdownBlock({
  content,
  sources,
}: {
  content: string;
  sources?: CitationSource[];
}) {
  const components = useMemo(() => createMarkdownComponents(sources), [sources]);
  return (
    <Markdown remarkPlugins={REMARK_PLUGINS} components={components}>
      {content}
    </Markdown>
  );
});

// References (including footnotes) can resolve across any block boundary. A
// literal closing bracket + colon is necessary for a definition even when its
// label spans lines or is inside a container. False positives just opt out.
const hasPotentialDefinition = (markdown: string) => markdown.includes(']:');

function completeLineEnd(markdown: string): number {
  // Leave a trailing CR uncommitted until we know whether it precedes LF.
  return Math.max(markdown.lastIndexOf('\n'), markdown.lastIndexOf('\r', markdown.length - 2)) + 1;
}

// A probe is useful only after the line following a blank separator is
// complete. Start near the minimum chunk size and skip previously seen probes
// so ordinary tokens and successive lines of a long fence don't rerun remark.
function latestBoundaryProbe(markdown: string, start: number, end: number, after = 0): number {
  const candidate = /(?:\r\n|\n|\r(?!\n))[ \t]*(?:\r\n|\n|\r(?!\n))[^\r\n]+(?:\r\n|\n|\r(?!\n))/g;
  candidate.lastIndex = Math.max(start + MIN_BLOCK_CHUNK_CHARS - 2, after - 2);
  let latest = after;
  for (
    let match = candidate.exec(markdown);
    match && candidate.lastIndex <= end;
    match = candidate.exec(markdown)
  ) {
    latest = candidate.lastIndex;
    // Share the terminating newline with the next possible separator.
    candidate.lastIndex -=
      markdown[candidate.lastIndex - 2] === '\r' && markdown[candidate.lastIndex - 1] === '\n'
        ? 2
        : 1;
  }
  return latest;
}

/** Find sealed chunks using the same Markdown grammar as the renderer. */
function sealBlocks(completeLines: string): { chunks: string[]; length: number } {
  const chunks: string[] = [];
  let start = 0;
  const { children } = boundaryParser.parse(completeLines);
  for (let i = 1; i < children.length; i += 1) {
    const end = children[i - 1]?.position?.end.offset;
    const next = children[i]?.position?.start.offset;
    if (end === undefined || next === undefined || end - start < MIN_BLOCK_CHUNK_CHARS) continue;
    const gap = completeLines.slice(end, next);
    // Only cut at a blank-line boundary, keeping the next block's indentation.
    // In particular, never rely on the last line of a list or quote to infer
    // whether the parser is still inside that container.
    const separator = /^[ \t]*(?:\r\n|\n|\r(?!\n))(?:[ \t]*(?:\r\n|\n|\r(?!\n)))+/.exec(gap);
    if (!separator) continue;
    const cut = end + separator[0].length;
    if (completeLines[cut] === '\uFEFF') continue; // A new document strips its leading BOM.
    chunks.push(completeLines.slice(start, cut));
    start = cut;
  }
  return { chunks, length: start };
}

/** Long streams consist of completed chunks plus one reparsed active tail. */
export function splitStreamingMarkdownBlocks(markdown: string): string[] {
  if (markdown.length <= STREAMING_SPLIT_THRESHOLD || hasPotentialDefinition(markdown)) {
    return [markdown];
  }
  const end = completeLineEnd(markdown);
  if (!latestBoundaryProbe(markdown, 0, end)) return [markdown];
  const { chunks, length } = sealBlocks(markdown.slice(0, end));
  return [...chunks, markdown.slice(length)];
}

interface StreamCheckpoint {
  probedPrefix: string;
  chunks: string[];
  sealedLength: number;
}

export const MemoizedMarkdown = memo(function MemoizedMarkdown({
  content,
  streaming = false,
  sources,
}: {
  content: string;
  streaming?: boolean;
  sources?: CitationSource[];
}) {
  const [checkpoint, setCheckpoint] = useState<StreamCheckpoint | null>(null);
  const canSplit = content.length > STREAMING_SPLIT_THRESHOLD && !hasPotentialDefinition(content);
  let current =
    canSplit && checkpoint && content.startsWith(checkpoint.probedPrefix) ? checkpoint : null;

  if (streaming && canSplit) {
    const sealedLength = current?.sealedLength ?? 0;
    const previousProbe = current?.probedPrefix.length ?? 0;
    const probe = latestBoundaryProbe(
      content,
      sealedLength,
      completeLineEnd(content),
      previousProbe,
    );
    if (probe > previousProbe) {
      const sealed = sealBlocks(content.slice(sealedLength, probe));
      current = {
        probedPrefix: content.slice(0, probe),
        chunks: [...(current?.chunks ?? []), ...sealed.chunks],
        sealedLength: sealedLength + sealed.length,
      };
    }
  }
  // Derived state (not a render-time ref mutation): interruption/retry is safe.
  // Keep sealed children when streaming ends so copy state and focus survive.
  if (current !== checkpoint) setCheckpoint(current);
  const blocks = [...(current?.chunks ?? []), content.slice(current?.sealedLength ?? 0)];

  return (
    <>
      {blocks.map((block, index) => (
        <Fragment key={index}>
          {index > 0 && '\n'}
          <MemoMarkdownBlock content={block} sources={sources} />
        </Fragment>
      ))}
    </>
  );
});
