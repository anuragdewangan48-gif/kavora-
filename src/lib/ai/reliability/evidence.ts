import type { WebSource } from '@/types/web-search';
import type { EvidenceBlock } from '@/lib/ai/evidence';
import type { PageReadBatch } from '@/server/search/page-reader';
import type { EvidenceSnapshot, EvidenceSourceRef } from './types';

function isLiveMode(mode: string | undefined): boolean {
  return mode === 'live-public-api';
}

function domainFromUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    return undefined;
  }
}

export function snapshotFromWebSearch(input: {
  query: string;
  sources: readonly WebSource[];
  pageBatch?: PageReadBatch;
}): EvidenceSnapshot {
  const webSources = [...input.sources];
  const pageReadSources: EvidenceSourceRef[] = (input.pageBatch?.pages ?? []).map((page) => ({
    kind: 'page_read',
    title: page.source.title,
    url: page.source.url,
    domain: page.source.domain || domainFromUrl(page.source.url),
    snippet: page.source.snippet,
    text: page.text,
    retrievedAt: page.retrievedAt,
    live: true,
  }));

  const hasPageText = pageReadSources.length > 0;
  const hasLiveEvidence = webSources.length > 0 || hasPageText;

  return {
    webSources,
    pageReadSources,
    otherSources: [],
    hasLiveEvidence,
    hasPageText,
    sourceCount: webSources.length + pageReadSources.length,
    query: input.query,
  };
}

export function snapshotFromReAct(input: {
  query: string;
  evidence?: EvidenceBlock;
  pageBatch?: PageReadBatch;
}): EvidenceSnapshot {
  const pageReadSources: EvidenceSourceRef[] = (input.pageBatch?.pages ?? []).map((page) => ({
    kind: 'page_read',
    title: page.source.title,
    url: page.source.url,
    domain: page.source.domain || domainFromUrl(page.source.url),
    snippet: page.source.snippet,
    text: page.text,
    retrievedAt: page.retrievedAt,
    live: true,
  }));

  const otherSources: EvidenceSourceRef[] = (input.evidence?.sources ?? []).map((source) => ({
    kind: 'live_intelligence',
    title: source.title,
    url: source.url,
    domain: domainFromUrl(source.url),
    snippet: source.summary,
    retrievedAt: source.retrievedAt,
    live: isLiveMode(source.mode),
  }));

  const hasLiveEvidence =
    (input.evidence?.liveSourceCount ?? 0) > 0 || pageReadSources.length > 0;
  const hasPageText = pageReadSources.length > 0;

  return {
    webSources: [],
    pageReadSources,
    otherSources,
    hasLiveEvidence,
    hasPageText,
    sourceCount: pageReadSources.length + otherSources.length,
    query: input.query,
  };
}

export function flattenEvidenceSources(snapshot: EvidenceSnapshot): EvidenceSourceRef[] {
  const web: EvidenceSourceRef[] = snapshot.webSources.map((source) => ({
    kind: 'web_search',
    title: source.title,
    url: source.url,
    domain: source.domain || domainFromUrl(source.url),
    snippet: source.snippet,
    live: true,
  }));
  return [...web, ...snapshot.pageReadSources, ...snapshot.otherSources];
}

/** Known evidence URLs (normalized for comparison). */
export function knownEvidenceUrls(snapshot: EvidenceSnapshot): Set<string> {
  const urls = new Set<string>();
  for (const ref of flattenEvidenceSources(snapshot)) {
    if (!ref.url) continue;
    const normalized = normalizeUrlForCompare(ref.url);
    if (normalized) urls.add(normalized);
  }
  return urls;
}

export function normalizeUrlForCompare(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    url.hash = '';
    // Normalize scheme for comparison (publishers often redirect http->https).
    url.protocol = 'https:';
    // normalize trailing slash (except root)
    if (url.pathname !== '/' && url.pathname.endsWith('/')) {
      url.pathname = url.pathname.slice(0, -1);
    }
    url.hostname = url.hostname.toLowerCase().replace(/^www\./, '');
    // drop common tracking params
    for (const key of [...url.searchParams.keys()]) {
      if (/^(utm_|fbclid$|gclid$|mc_cid$|mc_eid$|ref$|ref_src$)/i.test(key)) {
        url.searchParams.delete(key);
      }
    }
    url.searchParams.sort();
    return url.toString();
  } catch {
    return null;
  }
}

export function evidenceTextCorpus(snapshot: EvidenceSnapshot): string {
  const parts: string[] = [];
  for (const source of snapshot.webSources) {
    parts.push(source.title, source.snippet, source.domain, source.url);
  }
  for (const ref of [...snapshot.pageReadSources, ...snapshot.otherSources]) {
    parts.push(ref.title, ref.snippet ?? '', ref.url ?? '', ref.text ?? '');
  }
  return parts.join('\n').toLowerCase();
}
