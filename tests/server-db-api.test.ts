import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_PAGE_SIZE,
  MAX_AUDIT_ENTRIES,
  MAX_TITLE_LENGTH,
  REPOSITORY_SCHEMA_VERSION,
  ServerDatabase,
  parseThreadQuery,
  resetDatabase,
  tokenizeText,
} from '@/server/db/repository';
import { resetDbRateLimiters } from '@/server/db/request-owner';
import { GET as listThreads, POST as createThread } from '@/app/api/threads/route';
import {
  DELETE as deleteThread,
  GET as getThread,
  PATCH as patchThread,
} from '@/app/api/threads/[id]/route';

/* -------------------------------------------------------------------------- */
/* Harness                                                                    */
/* -------------------------------------------------------------------------- */

interface ApiResponse {
  status: number;
  body: Record<string, unknown>;
  headers: Headers;
}

const BASE = 'http://localhost:3000';

function jsonRequest(url: string, method: string, body?: unknown, headers = {}): Request {
  return new Request(url, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function params(id: string): { params: Promise<{ id: string }> } {
  return { params: Promise.resolve({ id }) };
}

async function read(response: Response): Promise<ApiResponse> {
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
    headers: response.headers,
  };
}

async function list(query = ''): Promise<ApiResponse> {
  return read(await listThreads(new Request(`${BASE}/api/threads${query}`)));
}

async function create(body: unknown): Promise<ApiResponse> {
  return read(await createThread(jsonRequest(`${BASE}/api/threads`, 'POST', body)));
}

async function detail(id: string): Promise<ApiResponse> {
  return read(await getThread(new Request(`${BASE}/api/threads/${id}`), params(id)));
}

async function patch(id: string, body: unknown, headers = {}): Promise<ApiResponse> {
  return read(
    await patchThread(jsonRequest(`${BASE}/api/threads/${id}`, 'PATCH', body, headers), params(id)),
  );
}

async function remove(id: string): Promise<ApiResponse> {
  return read(
    await deleteThread(new Request(`${BASE}/api/threads/${id}`, { method: 'DELETE' }), params(id)),
  );
}

function errorCode(response: ApiResponse): unknown {
  return (response.body.error as Record<string, unknown> | undefined)?.code;
}

function itemsOf(response: ApiResponse): Array<Record<string, unknown>> {
  return response.body.items as Array<Record<string, unknown>>;
}

function idOf(response: ApiResponse): string {
  return (response.body.thread as Record<string, unknown>).id as string;
}

/** Seed three threads with distinct text so search and filters are testable. */
async function seedThreads() {
  const roadmap = await create({
    title: 'Product launch roadmap',
    group: 'Pinned',
    modelId: 'kavora-pro',
    messages: [
      { role: 'user', content: 'Help me plan the launch of our nebula analytics product.' },
      {
        role: 'assistant',
        content: 'Start with a focused four-week discovery cycle before the beta.',
        thoughts: ['Clarify the launch constraint'],
        status: 'complete',
      },
    ],
  });
  const writing = await create({
    title: 'Writing that sounds like me',
    group: 'Today',
    messages: [{ role: 'user', content: 'Make my project updates sound clearer and human.' }],
  });
  const mountain = await create({
    title: 'Weekend in the mountains',
    group: 'Previous 7 Days',
    modelId: 'light',
    messages: [{ role: 'user', content: 'Plan a slow weekend near the alpine trail.' }],
  });
  expect(roadmap.status).toBe(201);
  expect(writing.status).toBe(201);
  expect(mountain.status).toBe(201);
  return {
    roadmap: idOf(roadmap),
    writing: idOf(writing),
    mountain: idOf(mountain),
  };
}

beforeEach(() => {
  // A fresh memory-only repository per test: no /tmp writes, no cross-test rows.
  resetDatabase();
  resetDbRateLimiters();
});

afterEach(() => {
  resetDatabase();
  resetDbRateLimiters();
});

/* -------------------------------------------------------------------------- */
/* POST /api/threads                                                          */
/* -------------------------------------------------------------------------- */

describe('POST /api/threads', () => {
  it('creates a thread with an initial turn and returns 201', async () => {
    const response = await create({
      title: 'Review the API architecture',
      group: 'Pinned',
      modelId: 'pro',
      messages: [
        { role: 'user', content: 'How should we structure our API review?' },
        {
          role: 'assistant',
          content: 'Start with the consumer contract, then the error surface.',
          thoughts: ['Contract first'],
          status: 'complete',
        },
      ],
    });

    expect(response.status).toBe(201);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const thread = response.body.thread as Record<string, unknown>;
    expect(thread).toMatchObject({
      title: 'Review the API architecture',
      group: 'Pinned',
      modelId: 'kavora-pro',
      version: 1,
      messageCount: 2,
      branchedFrom: null,
    });
    expect(typeof thread.id).toBe('string');
    expect(thread.createdAt).toBe(thread.updatedAt);

    const messages = response.body.messages as Array<Record<string, unknown>>;
    expect(messages.map((message) => message.role)).toEqual(['user', 'assistant']);
    expect(messages.map((message) => message.sequence)).toEqual([1, 2]);
    expect(messages.every((message) => message.threadId === thread.id)).toBe(true);
    expect(response.body).not.toHaveProperty('artifacts');
  });

  it('applies defaults for an empty thread and aliases legacy model ids', async () => {
    const response = await create({ title: 'Fresh thread', modelId: 'light' });
    expect(response.status).toBe(201);
    expect(response.body.thread).toMatchObject({
      title: 'Fresh thread',
      group: 'Today',
      modelId: 'kavora-light',
      messageCount: 0,
    });
    expect(response.body.messages).toEqual([]);
  });

  it('validates the payload field by field with 400 responses', async () => {
    const noTitle = await create({ group: 'Today' });
    expect(noTitle.status).toBe(400);
    expect(errorCode(noTitle)).toBe('VALIDATION_ERROR');
    expect((noTitle.body.error as { details: Array<{ path: string }> }).details).toContainEqual(
      expect.objectContaining({ path: 'title', code: 'required' }),
    );

    expect((await create({})).status).toBe(400);
    expect((await create({ title: '   ' })).status).toBe(400);
    expect((await create({ title: 'x'.repeat(MAX_TITLE_LENGTH + 1) })).status).toBe(400);
    expect((await create([])).status).toBe(400);
    expect((await create('not-an-object')).status).toBe(400);

    const badGroup = await create({ title: 'Grouped', group: 'Yesterday' });
    expect(badGroup.status).toBe(400);
    expect((badGroup.body.error as { details: unknown[] }).details).toContainEqual(
      expect.objectContaining({ path: 'group', code: 'invalid_value' }),
    );

    expect((await create({ title: 'Model', modelId: 'gpt-unknown' })).status).toBe(400);
    expect((await create({ title: 'Retired', modelId: 'gemini-3.5-flash' })).status).toBe(400);

    const badMessages = await create({ title: 'Messages', messages: [{ role: 'narrator' }] });
    expect(badMessages.status).toBe(400);
    const paths = (badMessages.body.error as { details: Array<{ path: string }> }).details.map(
      (issue) => issue.path,
    );
    expect(paths).toContain('messages[0].role');
    expect(paths).toContain('messages[0].content');

    expect((await create({ title: 'Too many', messages: 'nope' })).status).toBe(400);
  });

  it('rejects malformed JSON with a 400 instead of throwing', async () => {
    const response = await createThread(
      new Request(`${BASE}/api/threads`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{not json',
      }),
    );
    const parsed = await read(response);
    expect(parsed.status).toBe(400);
    expect((parsed.body.error as { details: Array<{ code: string }> }).details[0].code).toBe(
      'invalid_json',
    );
  });
});

/* -------------------------------------------------------------------------- */
/* GET /api/threads                                                           */
/* -------------------------------------------------------------------------- */

describe('GET /api/threads', () => {
  it('lists newest-first with counts and pagination metadata', async () => {
    const { roadmap } = await seedThreads();
    const response = await list();
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.body).toMatchObject({
      total: 3,
      hasMore: false,
      nextCursor: null,
      limit: DEFAULT_PAGE_SIZE,
      query: { q: '', group: null },
    });
    const items = itemsOf(response);
    expect(items).toHaveLength(3);
    // Newest first; ties on `updatedAt` fall back to the id for stable paging.
    expect(items.map((item) => item.title).sort()).toEqual([
      'Product launch roadmap',
      'Weekend in the mountains',
      'Writing that sounds like me',
    ]);
    const timestamps = items.map((item) => item.updatedAt as string);
    expect([...timestamps].sort().reverse()).toEqual(timestamps);
    const listed = items.find((item) => item.id === roadmap);
    expect(listed).toMatchObject({ messageCount: 2 });
    expect(listed?.matchScore).toBeUndefined();
  });

  it('searches titles, message content, and thoughts with match metadata', async () => {
    const { roadmap } = await seedThreads();

    const byTitle = await list('?q=roadmap');
    expect(itemsOf(byTitle).map((item) => item.id)).toEqual([roadmap]);
    expect(itemsOf(byTitle)[0].snippet).toContain('roadmap');
    expect(Number(itemsOf(byTitle)[0].matchScore)).toBeGreaterThan(0);

    const byContent = await list('?q=nebula');
    expect(itemsOf(byContent).map((item) => item.title)).toEqual(['Product launch roadmap']);
    expect(String(itemsOf(byContent)[0].snippet)).toContain('nebula');

    const byThought = await list('?q=constraint');
    expect(itemsOf(byThought).map((item) => item.title)).toEqual(['Product launch roadmap']);

    const noMatch = await list('?q=quasar');
    expect(noMatch.status).toBe(200);
    expect(itemsOf(noMatch)).toEqual([]);
    expect(noMatch.body.total).toBe(0);

    // Search is case-insensitive and multi-term scoring still filters correctly.
    expect(itemsOf(await list('?q=ALPINE'))).toHaveLength(1);
    expect(itemsOf(await list('?q=launch%20nebula'))).toHaveLength(1);
    // Every term must match: "nebula" lives in one thread, "alpine" in another.
    expect(itemsOf(await list('?q=nebula%20alpine'))).toHaveLength(0);
    expect(itemsOf(await list('?q=nebula%20discovery'))).toHaveLength(1);
    expect(itemsOf(await list('?q=alpine%20trail'))).toHaveLength(1);
  });

  it('filters pinned groups case-insensitively and rejects unknown groups', async () => {
    await seedThreads();
    const pinned = await list('?group=Pinned');
    expect(pinned.status).toBe(200);
    expect(itemsOf(pinned).map((item) => item.title)).toEqual(['Product launch roadmap']);
    expect(itemsOf(await list('?group=today')).map((item) => item.title)).toEqual([
      'Writing that sounds like me',
    ]);
    expect(itemsOf(await list('?group=Previous%207%20Days'))).toHaveLength(1);

    const invalid = await list('?group=Yesterday');
    expect(invalid.status).toBe(400);
    expect(errorCode(invalid)).toBe('VALIDATION_ERROR');
    expect((invalid.body.error as { details: Array<{ path: string }> }).details[0].path).toBe(
      'group',
    );
  });

  it('paginates with an opaque cursor that is bound to the filters', async () => {
    await seedThreads();
    const first = await list('?limit=2');
    expect(itemsOf(first)).toHaveLength(2);
    expect(first.body.hasMore).toBe(true);
    expect(first.body.total).toBe(3);
    const cursor = first.body.nextCursor as string;
    expect(typeof cursor).toBe('string');
    expect(cursor.length).toBeGreaterThan(0);

    const second = await list(`?limit=2&cursor=${encodeURIComponent(cursor)}`);
    expect(itemsOf(second)).toHaveLength(1);
    expect(second.body.hasMore).toBe(false);
    expect(second.body.nextCursor).toBeNull();
    const firstIds = itemsOf(first).map((item) => item.id);
    const secondIds = itemsOf(second).map((item) => item.id);
    expect(secondIds.filter((id) => firstIds.includes(id))).toEqual([]);

    // A cursor from a different filter set must not silently return wrong rows.
    const mismatched = await list(`?limit=2&q=roadmap&cursor=${encodeURIComponent(cursor)}`);
    expect(mismatched.status).toBe(400);
    expect(errorCode(mismatched)).toBe('INVALID_CURSOR');

    const tampered = await list('?cursor=not-a-cursor');
    expect(tampered.status).toBe(400);
    expect(errorCode(tampered)).toBe('INVALID_CURSOR');
  });

  it('rejects invalid limit and over-long queries', async () => {
    expect((await list('?limit=0')).status).toBe(400);
    expect((await list('?limit=101')).status).toBe(400);
    expect((await list('?limit=abc')).status).toBe(400);
    expect((await list(`?q=${'x'.repeat(201)}`)).status).toBe(400);
    expect((await list('?limit=1')).status).toBe(200);
  });

  it('keeps pagination stable when a page is fully consumed', async () => {
    const ids: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      const created = await create({ title: `Thread ${index}` });
      ids.push(idOf(created));
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 10; page += 1) {
      const response: ApiResponse = await list(
        `?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      );
      seen.push(...itemsOf(response).map((item) => item.id as string));
      cursor = response.body.nextCursor as string | null;
      if (!cursor) break;
    }
    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);
    expect(new Set(seen)).toEqual(new Set(ids));
  });
});

/* -------------------------------------------------------------------------- */
/* GET /api/threads/[id]                                                      */
/* -------------------------------------------------------------------------- */

describe('GET /api/threads/[id]', () => {
  it('returns metadata and ordered history', async () => {
    const { roadmap } = await seedThreads();
    await patch(roadmap, {
      message: {
        role: 'assistant',
        content: 'Here is the roadmap as text.',
      },
    });

    const response = await detail(roadmap);
    expect(response.status).toBe(200);
    expect(response.headers.get('ETag')).toBe('"2"');
    const thread = response.body.thread as Record<string, unknown>;
    expect(thread).toMatchObject({ id: roadmap, messageCount: 3, version: 2 });
    expect(thread).not.toHaveProperty('artifactCount');
    const messages = response.body.messages as Array<Record<string, unknown>>;
    expect(messages).toHaveLength(3);
    expect(messages.map((message) => message.sequence)).toEqual([1, 2, 3]);
    expect(messages[2].content).toBe('Here is the roadmap as text.');
    // The Artifact feature is gone: no attachment payload is ever returned.
    expect(response.body).not.toHaveProperty('artifacts');
    expect(messages[2]).not.toHaveProperty('artifactId');
  });

  it('persists the <thought> transcript and duration in the message metadata', async () => {
    const created = await create({
      title: 'Thought persistence',
      group: 'Today',
      modelId: 'kavora',
      messages: [
        { role: 'user', content: 'hi' },
        {
          role: 'assistant',
          content: 'Hey! How can I help?',
          thoughts: [],
          status: 'complete',
          thought: 'The user sent a simple greeting. A short, warm reply fits best here.',
          thoughtMs: 420,
        },
      ],
    });
    expect(created.status).toBe(201);
    const id = idOf(created);

    // Appended turns carry the transcript too (the post-stream sync path).
    const appended = await patch(id, {
      message: {
        role: 'assistant',
        content: 'Here is the answer.',
        thoughts: [],
        status: 'complete',
        thought: 'First check the edge cases.',
        thoughtMs: 1500,
      },
    });
    expect(appended.status).toBe(200);

    // A reload reads the transcript straight back out of the database.
    const response = await detail(id);
    expect(response.status).toBe(200);
    const messages = response.body.messages as Array<Record<string, unknown>>;
    expect(messages).toHaveLength(3);
    expect(messages[1]).toMatchObject({
      role: 'assistant',
      content: 'Hey! How can I help?',
      thought: 'The user sent a simple greeting. A short, warm reply fits best here.',
      thoughtMs: 420,
    });
    expect(messages[2]).toMatchObject({
      role: 'assistant',
      content: 'Here is the answer.',
      thought: 'First check the edge cases.',
      thoughtMs: 1500,
    });
  });

  it('returns 404 for unknown threads', async () => {
    const response = await detail('does-not-exist');
    expect(response.status).toBe(404);
    expect(errorCode(response)).toBe('THREAD_NOT_FOUND');
  });
});

/* -------------------------------------------------------------------------- */
/* PATCH /api/threads/[id]                                                    */
/* -------------------------------------------------------------------------- */

describe('PATCH /api/threads/[id]', () => {
  it('renames, re-groups, switches model, and bumps the version', async () => {
    const { writing } = await seedThreads();
    const renamed = await patch(writing, {
      title: 'Writing that sounds human',
      group: 'Pinned',
      modelId: 'kavora-pro',
    });
    expect(renamed.status).toBe(200);
    expect(renamed.body.thread).toMatchObject({
      id: writing,
      title: 'Writing that sounds human',
      group: 'Pinned',
      modelId: 'kavora-pro',
      version: 2,
      messageCount: 1,
    });

    const again = await patch(writing, { title: 'Even clearer writing' });
    expect((again.body.thread as Record<string, unknown>).version).toBe(3);

    expect(itemsOf(await list('?group=Pinned')).map((item) => item.id)).toEqual(
      expect.arrayContaining([writing]),
    );
  });

  it('appends message turns and keeps sequence numbers contiguous', async () => {
    const { mountain } = await seedThreads();
    const appended = await patch(mountain, {
      message: { role: 'assistant', content: 'Leave Sunday unplanned.', status: 'complete' },
    });
    expect(appended.status).toBe(200);
    const messages = appended.body.messages as Array<Record<string, unknown>>;
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ sequence: 2, threadId: mountain, version: 1 });
    expect(appended.body).not.toHaveProperty('artifacts');

    const batch = await patch(mountain, {
      messages: [
        { role: 'user', content: 'What should I pack?' },
        { role: 'assistant', content: 'Layers, water, and a paper map.' },
      ],
    });
    expect(batch.status).toBe(200);
    expect((batch.body.messages as unknown[]).length).toBe(2);

    const final = await detail(mountain);
    expect((final.body.messages as unknown[]).length).toBe(4);
    expect(
      (final.body.messages as Array<Record<string, unknown>>).map((message) => message.sequence),
    ).toEqual([1, 2, 3, 4]);
  });

  it('enforces optimistic concurrency through expectedVersion and If-Match', async () => {
    const { roadmap } = await seedThreads();
    const stale = await patch(roadmap, { title: 'Stale rename', expectedVersion: 99 });
    expect(stale.status).toBe(409);
    expect(errorCode(stale)).toBe('VERSION_CONFLICT');

    const current = await patch(roadmap, { title: 'Current rename', expectedVersion: 1 });
    expect(current.status).toBe(200);
    expect((current.body.thread as Record<string, unknown>).version).toBe(2);

    const ifMatchStale = await patch(roadmap, { title: 'Header rename' }, { 'If-Match': '"1"' });
    expect(ifMatchStale.status).toBe(409);

    const ifMatchFresh = await patch(roadmap, { title: 'Header rename' }, { 'If-Match': '2' });
    expect(ifMatchFresh.status).toBe(200);
    expect((ifMatchFresh.body.thread as Record<string, unknown>).title).toBe('Header rename');

    const malformed = await patch(roadmap, { title: 'Header rename' }, { 'If-Match': 'abc' });
    expect(malformed.status).toBe(400);
  });

  it('returns 400 for empty or invalid patches and 404 for unknown threads', async () => {
    const { roadmap } = await seedThreads();

    const empty = await patch(roadmap, {});
    expect(empty.status).toBe(400);
    expect(errorCode(empty)).toBe('VALIDATION_ERROR');
    expect((empty.body.error as { details: Array<{ code: string }> }).details[0].code).toBe(
      'empty_patch',
    );

    expect((await patch(roadmap, { title: '' })).status).toBe(400);
    expect((await patch(roadmap, { group: 'Someday' })).status).toBe(400);
    expect((await patch(roadmap, { modelId: 'unknown-model' })).status).toBe(400);
    expect((await patch(roadmap, { expectedVersion: 0, title: 'x' })).status).toBe(400);
    expect(
      (
        await patch(roadmap, {
          message: { role: 'user', content: 'a' },
          messages: [{ role: 'user', content: 'b' }],
        })
      ).status,
    ).toBe(400);
    expect((await patch(roadmap, { messages: [] })).status).toBe(400);
    expect((await patch(roadmap, { messages: [{ role: 'user', content: '' }] })).status).toBe(400);

    const missing = await patch('nope', { title: 'Ghost' });
    expect(missing.status).toBe(404);
    expect(errorCode(missing)).toBe('THREAD_NOT_FOUND');
  });
});

/* -------------------------------------------------------------------------- */
/* DELETE /api/threads/[id]                                                   */
/* -------------------------------------------------------------------------- */

describe('DELETE /api/threads/[id]', () => {
  it('deletes the thread and its messages', async () => {
    const created = await create({
      title: 'Disposable thread',
      messages: [{ role: 'assistant', content: 'A stored reply.' }],
    });
    const threadId = idOf(created);

    const deleted = await remove(threadId);
    expect(deleted.status).toBe(200);
    expect(deleted.body).toMatchObject({
      deleted: true,
      threadId,
      messagesDeleted: 1,
    });
    expect(deleted.body).not.toHaveProperty('artifactsDetached');

    expect((await detail(threadId)).status).toBe(404);
    expect(itemsOf(await list()).map((item) => item.id)).not.toContain(threadId);
  });

  it('returns 404 for unknown or malformed ids', async () => {
    const missing = await remove('missing-thread');
    expect(missing.status).toBe(404);
    expect(errorCode(missing)).toBe('THREAD_NOT_FOUND');

    const blank = await remove('   ');
    expect(blank.status).toBe(400);
  });

  it('is idempotent-safe: the second delete is a 404', async () => {
    const created = await create({ title: 'Once only' });
    expect((await remove(idOf(created))).status).toBe(200);
    expect((await remove(idOf(created))).status).toBe(404);
  });
});

/* -------------------------------------------------------------------------- */
/* Thread branching                                                           */
/* -------------------------------------------------------------------------- */

describe('thread branching', () => {
  it('copies messages up to the branch point and links the source', async () => {
    const { roadmap } = await seedThreads();
    const source = await detail(roadmap);
    const sourceMessages = source.body.messages as Array<Record<string, unknown>>;

    const branch = await create({
      branchFrom: {
        threadId: roadmap,
        fromMessageId: sourceMessages[0].id,
        title: 'Launch branch',
      },
    });
    expect(branch.status).toBe(201);
    const thread = branch.body.thread as Record<string, unknown>;
    expect(thread).toMatchObject({
      title: 'Launch branch',
      group: 'Pinned',
      modelId: 'kavora-pro',
      messageCount: 1,
      branchedFrom: { threadId: roadmap, messageId: sourceMessages[0].id },
    });
    const copied = branch.body.messages as Array<Record<string, unknown>>;
    expect(copied).toHaveLength(1);
    expect(copied[0].content).toBe(sourceMessages[0].content);
    // Branch copies are new rows, not aliases of the source messages.
    expect(copied[0].id).not.toBe(sourceMessages[0].id);
    expect(copied[0].threadId).toBe(thread.id);

    const full = await create({ branchFrom: { threadId: roadmap } });
    expect((full.body.thread as Record<string, unknown>).messageCount).toBe(2);
    expect((full.body.thread as Record<string, unknown>).title).toBe(
      'Product launch roadmap · branch',
    );

    const before = (await list()).body.total;
    // A bad branch point is rejected without creating an orphan thread.
    const bad = await create({ branchFrom: { threadId: roadmap, fromMessageId: 'ghost' } });
    expect(bad.status).toBe(400);
    expect(errorCode(bad)).toBe('UNKNOWN_MESSAGE');
    expect((await list()).body.total).toBe(before);
    // The copy is searchable, and the source thread keeps its own messages.
    const branched = itemsOf(await list('?q=Launch%20branch'));
    expect(branched.map((item) => item.title)).toContain('Launch branch');
    expect((await detail(roadmap)).body.thread).toMatchObject({ messageCount: 2 });
  });
});

/* -------------------------------------------------------------------------- */
/* Repository internals                                                       */
/* -------------------------------------------------------------------------- */

describe('repository engine', () => {
  it('commits atomically: a failed append leaves no partial rows', async () => {
    const database = resetDatabase();
    const created = database.createThread({
      title: 'Atomicity check',
      group: null,
      modelId: null,
      messages: [],
      branchFrom: null,
    });
    const before = database.stats();
    const createdId = created.thread.id;

    // The optimistic-concurrency guard aborts inside the transaction, after the
    // draft state has already been mutated.
    expect(() =>
      database.updateThread(createdId, {
        title: 'Should roll back',
        group: null,
        modelId: null,
        expectedVersion: 99,
        messages: [
          {
            role: 'user',
            content: 'valid first turn',
            thoughts: [],
            status: 'complete',
          },
          {
            role: 'user',
            content: 'second turn',
            thoughts: [],
            status: 'complete',
          },
        ],
      }),
    ).toThrowError(/is at version/);

    const after = database.stats();
    expect(after.messages).toBe(before.messages);
    expect(after.walEntries).toBe(before.walEntries);
    expect(database.getThreadDetail(createdId).thread.messageCount).toBe(0);
    expect(database.getThreadDetail(createdId).thread.title).toBe('Atomicity check');
  });

  it('writes a validated JSON document to disk and reloads it', () => {
    const directory = mkdtempSync(join(tmpdir(), 'kavora-db-'));
    const file = join(directory, 'kavora-db.json');
    try {
      const writer = new ServerDatabase({ persistPath: file });
      const created = writer.createThread({
        title: 'Persisted thread',
        group: 'Pinned',
        modelId: 'kavora-pro',
        messages: [
          {
            role: 'user',
            content: 'Remember the alpine trail.',
            thoughts: [],
            status: 'complete',
          },
        ],
        branchFrom: null,
      });

      const document = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
      expect(document.schemaVersion).toBe(REPOSITORY_SCHEMA_VERSION);
      expect(Object.keys(document.state as Record<string, unknown>)).toContain('threads');

      const reader = new ServerDatabase({ persistPath: file });
      const stats = reader.stats();
      expect(stats.threads).toBe(1);
      expect(stats.messages).toBe(1);
      expect(stats.persistence).toMatchObject({ enabled: true, path: file, lastError: null });
      expect(stats.indexes.threads).toBe(1);
      expect(reader.getThreadDetail(created.thread.id).messages[0].content).toBe(
        'Remember the alpine trail.',
      );

      // A corrupted document is ignored, never thrown at the request.
      writeFileSync(file, '{"schemaVersion":1,"state":{"threads":[]}}', 'utf8');
      const recovered = new ServerDatabase({ persistPath: file });
      expect(recovered.stats().threads).toBe(0);
      expect(recovered.stats().persistence.lastError).toContain('schema validation');

      writeFileSync(file, 'not json at all', 'utf8');
      const unreadable = new ServerDatabase({ persistPath: file });
      expect(unreadable.stats().threads).toBe(0);
      expect(unreadable.stats().persistence.lastError).not.toBeNull();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('reloads retired model IDs without rewriting saved history', () => {
    const directory = mkdtempSync(join(tmpdir(), 'kavora-db-history-'));
    const file = join(directory, 'kavora-db.json');
    try {
      const writer = new ServerDatabase({ persistPath: file });
      const created = writer.createThread({
        title: 'Historical model',
        group: 'Today',
        modelId: 'kavora',
        messages: [
          { role: 'user', content: 'Keep this answer.', thoughts: [], status: 'complete' },
        ],
        branchFrom: null,
      });
      const document = JSON.parse(readFileSync(file, 'utf8')) as {
        state: {
          threads: Record<string, { modelId: string }>;
          messages: Record<string, { modelId?: string }>;
        };
      };
      document.state.threads[created.thread.id]!.modelId = 'gemini-3.5-flash';
      for (const message of Object.values(document.state.messages)) {
        message.modelId = 'gemini-3.5-flash';
      }
      writeFileSync(file, JSON.stringify(document), 'utf8');

      const reader = new ServerDatabase({ persistPath: file });
      const detail = reader.getThreadDetail(created.thread.id);
      expect(reader.stats().persistence.lastError).toBeNull();
      expect(detail.thread.modelId).toBe('gemini-3.5-flash');
      expect(detail.messages[0]?.modelId).toBe('gemini-3.5-flash');
      expect(detail.messages[0]?.content).toBe('Keep this answer.');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('throws and rolls back a write when the configured persist path is unwritable', () => {
    // A regular file cannot be a parent directory, so persistence is guaranteed
    // to fail on every platform (unlike an arbitrary /proc path).
    const directory = mkdtempSync(join(tmpdir(), 'kavora-db-'));
    const blocker = join(directory, 'blocker');
    writeFileSync(blocker, 'not a directory', 'utf8');
    try {
      const database = new ServerDatabase({ persistPath: join(blocker, 'kavora-db.json') });
      let writeError: unknown;
      try {
        database.createThread({
          title: 'Must not report success',
          group: null,
          modelId: null,
          messages: [],
          branchFrom: null,
        });
      } catch (error) {
        writeError = error;
      }

      expect(writeError).toMatchObject({ status: 503, code: 'PERSISTENCE_FAILED' });
      const stats = database.stats();
      expect(stats.threads).toBe(0);
      expect(stats.persistence.enabled).toBe(true);
      expect(stats.persistence.lastError).not.toBeNull();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('caps the audit log and exposes newest-first pages', async () => {
    const database = resetDatabase();
    for (let index = 0; index < MAX_AUDIT_ENTRIES + 25; index += 1) {
      database.createThread({
        title: `Audit ${index}`,
        group: null,
        modelId: null,
        messages: [],
        branchFrom: null,
      });
    }
    const stats = database.stats();
    expect(stats.auditEntries).toBe(MAX_AUDIT_ENTRIES);
    expect(stats.walEntries).toBeLessThanOrEqual(250);
    expect(stats.indexes.threads).toBe(MAX_AUDIT_ENTRIES + 25);

    const page = database.getAuditLog({ limit: 5 });
    expect(page.items).toHaveLength(5);
    expect(page.total).toBe(MAX_AUDIT_ENTRIES);
    expect(page.items[0].action).toBe('thread.create');
    expect(page.items[0].detail.title).toBe(`Audit ${MAX_AUDIT_ENTRIES + 24}`);
    expect(page.items[0].id).not.toBe(page.items[1].id);
  });

  it('tokenizes search text deterministically', () => {
    expect(tokenizeText('Nebula, the Trail! a x')).toEqual(['nebula', 'the', 'trail']);
    expect(tokenizeText('')).toEqual([]);
  });

  it('lets three concurrent clients make progress without lost writes', () => {
    const database = resetDatabase();
    const threadId = database.createThread({
      title: 'Contended',
      group: null,
      modelId: null,
      messages: [],
      branchFrom: null,
    }).thread.id;
    const clients = [1, 1, 1];
    let wins = 0;
    let conflicts = 0;
    for (let round = 0; round < 20; round += 1) {
      clients.forEach((known, client) => {
        try {
          const result = database.updateThread(threadId, {
            title: `client ${client} round ${round}`,
            group: null,
            modelId: null,
            messages: [],
            expectedVersion: known,
          });
          clients[client] = result.thread.version;
          wins += 1;
        } catch (error) {
          conflicts += 1;
          expect((error as { status?: number }).status).toBe(409);
          // Re-read the live version, exactly as a real client would.
          clients[client] = database.getThreadDetail(threadId).thread.version;
        }
      });
    }
    expect(wins + conflicts).toBe(60);
    expect(conflicts).toBeGreaterThan(0);
    expect(database.getThreadDetail(threadId).thread.version).toBe(wins + 1);
    // A permanently stale token can never overwrite the current row.
    expect(() =>
      database.updateThread(threadId, {
        title: 'stale',
        group: null,
        modelId: null,
        messages: [],
        expectedVersion: 1,
      }),
    ).toThrowError(/is at version/);
  });

  it('rejects invalid query parameters at the parser level', () => {
    expect(parseThreadQuery(new URLSearchParams('group=pinned&limit=5')).ok).toBe(true);
    const invalid = parseThreadQuery(new URLSearchParams('limit=-2&cursor='));
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.issues.map((issue) => issue.path)).toEqual(['limit', 'cursor']);
    }
  });
});
