import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useWorkspace } from '@/hooks/use-workspace';
import { createDefaultSnapshot, STORAGE_KEY } from '@/lib/workspace-storage';

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); localStorage.clear(); });

describe('temporary workspace isolation', () => {
  it('aborts an in-flight private request on exit without saving it', async () => {
    let signal: AbortSignal | undefined;
    const fetchMock = vi.fn((_url: string, init: RequestInit) => {
      signal = init.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    const view = renderHook(() => useWorkspace({ temporary: true, transport: 'sse' }));
    await waitFor(() => expect(view.result.current.ready).toBe(true));
    act(() => { expect(view.result.current.send('Private unfinished question', false)).toBe(true); });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(signal?.aborted).toBe(false);
    view.unmount();
    expect(signal?.aborted).toBe(true);
    await act(async () => { await Promise.resolve(); });
    expect(writes).not.toHaveBeenCalled();
  });
  it('never hydrates, writes, or syncs private history, including lifecycle flushes', async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(createDefaultSnapshot()));
    const saved = localStorage.getItem(STORAGE_KEY);
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const view = renderHook(() => useWorkspace({ temporary: true, sync: true }));
    await act(async () => { await Promise.resolve(); });
    expect(view.result.current.ready).toBe(true);
    expect(view.result.current.state.threads).toEqual([]);
    act(() => view.result.current.setState((s) => ({ ...s, conversations: { secret: [{ id: 'p', role: 'user', content: 'Private contents' }] } })));
    act(() => vi.advanceTimersByTime(1000));
    act(() => window.dispatchEvent(new StorageEvent('storage', { key: STORAGE_KEY, newValue: saved })));
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    act(() => window.dispatchEvent(new Event('pagehide')));
    expect(view.result.current.state.conversations).toEqual({});
    view.unmount();
    expect(writes).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(localStorage.getItem(STORAGE_KEY)).toBe(saved);
  });

  it('marks private requests and omits saved system context and speculative traffic', async () => {
    const fetchMock = vi.fn(async () => new Response('data: {"type":"delta","content":"Private answer"}\n\ndata: {"type":"done"}\n\n', { headers: { 'Content-Type': 'text/event-stream' } }));
    vi.stubGlobal('fetch', fetchMock);
    const view = renderHook(() => useWorkspace({ temporary: true, sync: true, transport: 'sse' }));
    await waitFor(() => expect(view.result.current.ready).toBe(true));
    await act(async () => { expect(view.result.current.send('Hello', false)).toBe(true); });
    await waitFor(() => expect(view.result.current.streaming).toBe(false));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/chat');
    expect(new Headers(init.headers).get('x-kavora-private-chat')).toBe('1');
    expect(new Headers(init.headers).has('Authorization')).toBe(false);
    expect(JSON.parse(String(init.body)).systemInstructions).toBeUndefined();
    expect(view.result.current.send('Search', false, true)).toBe(false);
    expect(view.result.current.send('Research', false, false, undefined, true)).toBe(false);
    view.unmount();
  });
});
