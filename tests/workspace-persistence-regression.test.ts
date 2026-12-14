import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorkspaceApiSync } from '@/hooks/workspace-api-sync';
import { createDefaultSnapshot, parseWorkspace } from '@/lib/workspace-storage';
import type { Message, Thread, WorkspaceSnapshot } from '@/types/workspace';

const thread = (id: string): Thread => ({
  id,
  title: 'Saved thread',
  group: 'Today',
  modelId: 'kavora',
  updatedAt: '2025-01-01T00:00:00Z',
});
const message = (i: number): Message => ({ id: `local-${i}`, role: 'user', content: `Turn ${i}` });
const snapshot = (id: string, messages: Message[]): WorkspaceSnapshot => ({
  ...createDefaultSnapshot(),
  threads: [thread(id)],
  conversations: { [id]: messages },
  activeId: id,
});
const linksKey = 'kavora.workspace.api-sync.v1';

beforeEach(() => localStorage.clear());
afterEach(() => vi.unstubAllGlobals());

describe('workspace persistence regressions', () => {
  it('restores valid local histories beyond the former thread and message limits', () => {
    const messages = Array.from({ length: 501 }, (_, i) => message(i));
    const local = snapshot('long', messages);
    local.threads.push(...Array.from({ length: 100 }, (_, i) => thread(`other-${i}`)));
    local.conversations['other-0'] = [message(900)];
    const restored = parseWorkspace(JSON.stringify(local));
    expect(restored?.threads).toHaveLength(101);
    expect(restored?.conversations.long).toHaveLength(501);
    expect(restored?.conversations['other-0']).toMatchObject([message(900)]);
    expect(restored?.activeId).toBe('long');
  });

  it('keeps local attachment details on repeated hydration of the same message', async () => {
    const local = snapshot('local', [{
      ...message(0),
      webSearch: true,
      attachments: [{ id: 'attachment', name: 'notes.txt', kind: 'text', size: 3, mimeType: 'text/plain' }],
    }]);
    const remote = { ...thread('remote'), version: 1 };
    const create = { thread: remote, messages: [{ id: 'remote-message' }] };
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      if (init?.method === 'POST') return Response.json(create);
      if (input.startsWith('/api/threads?')) return Response.json({ items: [remote], nextCursor: null });
      return Response.json({
        thread: remote,
        messages: [{ ...message(0), id: 'remote-message', sequence: 1 }],
      });
    }));
    const sync = createWorkspaceApiSync();
    await sync.sync(local);
    const one = await sync.hydrate(() => local);
    const two = await sync.hydrate(() => one);
    expect(two.conversations.local[0]).toMatchObject(local.conversations.local[0]);
  });

  it('keeps the old copy until every batch is saved and retries cleanup after reload', async () => {
    const prior = snapshot('local', [message(0)]);
    const updated = snapshot('local', Array.from({ length: 51 }, (_, i) => message(i + 1)));
    const old = { ...thread('original'), version: 1 };
    let creates = 0;
    let failOldDelete = true;
    const calls: string[] = [];
    const saved = new Set(['original']);
    const savedMessages = new Map<string, Message[]>();
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      calls.push(`${method} ${url}`);
      if (method === 'POST') {
        const id = ['original', 'incomplete', 'replacement'][creates++];
        saved.add(id);
        const { messages } = JSON.parse(String(init?.body)) as { messages: Message[] };
        savedMessages.set(id, messages);
        return Response.json({ thread: { ...thread(id), version: 1 }, messages: messages.map((_, i) => ({ id: `${id}-${i}` })) });
      }
      if (method === 'PATCH') {
        if (url.endsWith('/incomplete')) return Response.json({}, { status: 503 });
        return Response.json({ thread: { ...thread('replacement'), version: 2 }, messages: [{ id: 'replacement-50' }] });
      }
      if (method === 'DELETE') {
        if (url.endsWith('/original') && failOldDelete) return Response.json({}, { status: 503 });
        saved.delete(url.split('/').at(-1) ?? '');
        return Response.json({ deleted: true });
      }
      if (url.startsWith('/api/threads?')) return Response.json({ items: [...saved].map((id) => ({ ...thread(id), version: 1 })), nextCursor: null });
      if (url.endsWith('/original')) return Response.json({ thread: old, messages: [{ ...message(0), id: 'original-0', sequence: 1 }] });
      if (url.endsWith('/incomplete')) return Response.json({
        thread: { ...thread('incomplete'), version: 1 },
        messages: (savedMessages.get('incomplete') ?? []).map((m, i) => ({ ...m, id: `incomplete-${i}`, sequence: i + 1 })),
      });
      return Response.json({ thread: { ...thread('replacement'), version: 2 }, messages: updated.conversations.local.map((m, i) => ({ ...m, id: `replacement-${i}`, sequence: i + 1 })) });
    }));
    const sync = createWorkspaceApiSync();
    await sync.sync(prior);
    await expect(sync.sync(updated)).rejects.toThrow('503');
    expect(calls).not.toContain('DELETE /api/threads/original');
    expect(JSON.parse(localStorage.getItem(linksKey) ?? '{}').threads.local.remoteId).toBe('original');

    const retry = createWorkspaceApiSync();
    expect((await retry.hydrate(() => updated)).threads.map(({ id }) => id)).toEqual(['local']);
    await retry.sync(updated);
    expect(calls.indexOf('PATCH /api/threads/replacement')).toBeLessThan(calls.indexOf('DELETE /api/threads/original'));
    expect(JSON.parse(localStorage.getItem(linksKey) ?? '{}').threads.local.remoteId).toBe('replacement');
    expect(saved).toEqual(new Set(['original', 'replacement']));

    failOldDelete = false;
    const reloaded = createWorkspaceApiSync();
    expect((await reloaded.hydrate(() => updated)).threads.map(({ id }) => id)).toEqual(['local']);
    await reloaded.sync(updated);
    expect(saved).toEqual(new Set(['replacement']));
  });
});
