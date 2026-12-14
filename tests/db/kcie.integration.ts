import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyMigration, createTestDatabase, migrationFiles } from './database';

const OWNER_CONSENTED = 'owner-kcie-consented-1';
const OWNER_OPTED_OUT = 'owner-kcie-opted-out-2';
const WORKER_A = 'worker-kcie-alpha';
const WORKER_B = 'worker-kcie-beta';
const FINGERPRINT_STRONG = 'a'.repeat(64);
const FINGERPRINT_REPEAT = 'b'.repeat(64);

let db: Awaited<ReturnType<typeof createTestDatabase>>;

beforeAll(async () => {
  db = await createTestDatabase();
  for (const file of await migrationFiles()) {
    await applyMigration(db.pool, file);
  }
});

afterAll(async () => {
  await db?.dispose();
});

async function seedCompletedTurn(params: {
  ownerId: string;
  threadId: string;
  userMessageId: string;
  assistantMessageId: string;
  question: string;
  answer: string;
}) {
  await db.asRole(
    'service_role',
    `insert into public.kavora_threads (id, owner_id, created_at, updated_at, payload)
     values ($1, $2, now(), now(), jsonb_build_object('id', $1::text, 'title', 'KCIE Test Thread'))
     on conflict (id) do nothing`,
    [params.threadId, params.ownerId],
  );

  await db.asRole(
    'service_role',
    `insert into public.kavora_messages (id, owner_id, thread_id, sequence, created_at, payload)
     values
       ($1, $2, $3, 1, now() - interval '2 seconds', jsonb_build_object('id', $1::text, 'role', 'user', 'content', $4::text, 'status', 'complete')),
       ($5, $2, $3, 2, now() - interval '1 second', jsonb_build_object('id', $5::text, 'role', 'assistant', 'content', $6::text, 'status', 'complete'))`,
    [
      params.userMessageId,
      params.ownerId,
      params.threadId,
      params.question,
      params.assistantMessageId,
      params.answer,
    ],
  );
}

describe('KCIE PostgreSQL migration, RLS, queue, and deletion contracts', () => {
  it('enforces RLS and blocks anon and authenticated access to KCIE tables and RPCs', async () => {
    for (const role of ['anon', 'authenticated'] as const) {
      for (const table of [
        'kavora_kcie_preferences',
        'kavora_kcie_evaluations',
        'kavora_kcie_candidates',
      ]) {
        await expect(
          db.asRole(role, `select * from public.${table}`),
        ).rejects.toThrow();
      }

      for (const rpcCall of [
        `select public.kavora_kcie_get_preference('owner-1')`,
        `select public.kavora_kcie_set_preference('owner-1', true, 'v1')`,
        `select public.kavora_kcie_enqueue_pending_evaluations(10)`,
      ]) {
        await expect(db.asRole(role, rpcCall)).rejects.toThrow();
      }
    }

    const rlsRows = await db.pool.query<{
      relname: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
    }>(
      `select relname, relrowsecurity, relforcerowsecurity
         from pg_class
        where relnamespace = 'public'::regnamespace
          and relname in ('kavora_kcie_preferences', 'kavora_kcie_evaluations', 'kavora_kcie_candidates')
        order by relname`,
    );
    expect(rlsRows.rows).toEqual([
      {
        relname: 'kavora_kcie_candidates',
        relrowsecurity: true,
        relforcerowsecurity: true,
      },
      {
        relname: 'kavora_kcie_evaluations',
        relrowsecurity: true,
        relforcerowsecurity: true,
      },
      {
        relname: 'kavora_kcie_preferences',
        relrowsecurity: true,
        relforcerowsecurity: true,
      },
    ]);
  });

  it('defaults owner consent to disabled and only enqueues completed answers for opted-in owners', async () => {
    const defaultPref = await db.asRole(
      'service_role',
      `select public.kavora_kcie_get_preference($1) as res`,
      [OWNER_CONSENTED],
    );
    expect((defaultPref.rows[0]?.res as { enabled: boolean }).enabled).toBe(false);

    await seedCompletedTurn({
      ownerId: OWNER_OPTED_OUT,
      threadId: 'thread-opted-out',
      userMessageId: 'msg-optout-u1',
      assistantMessageId: 'msg-optout-a1',
      question: 'Does SQLite require a daemon?',
      answer: 'SQLite runs in-process without a daemon.',
    });

    await seedCompletedTurn({
      ownerId: OWNER_CONSENTED,
      threadId: 'thread-consented-1',
      userMessageId: 'msg-consented-u1',
      assistantMessageId: 'msg-consented-a1',
      question: 'Which RFC defines HTTP/3?',
      answer: 'RFC 9114 defines HTTP/3 over QUIC.',
    });

    // Before consent is enabled, scan enqueues 0.
    const beforeOptIn = await db.asRole(
      'service_role',
      `select public.kavora_kcie_enqueue_pending_evaluations(50) as res`,
    );
    expect((beforeOptIn.rows[0]?.res as { enqueued: number }).enqueued).toBe(0);

    // Enable consent for OWNER_CONSENTED only.
    const optedIn = await db.asRole(
      'service_role',
      `select public.kavora_kcie_set_preference($1, true, 'v1') as res`,
      [OWNER_CONSENTED],
    );
    expect(optedIn.rows[0]?.res).toMatchObject({ enabled: true, consentVersion: 'v1' });

    const firstScan = await db.asRole(
      'service_role',
      `select public.kavora_kcie_enqueue_pending_evaluations(50) as res`,
    );
    expect((firstScan.rows[0]?.res as { enqueued: number }).enqueued).toBe(1);

    // Duplicate scan does not re-enqueue the same completed answer.
    const duplicateScan = await db.asRole(
      'service_role',
      `select public.kavora_kcie_enqueue_pending_evaluations(50) as res`,
    );
    expect((duplicateScan.rows[0]?.res as { enqueued: number }).enqueued).toBe(0);

    // Verify job payload contains ONLY evaluation_id (never raw user message text).
    const jobs = await db.asRole(
      'service_role',
      `select payload from public.kavora_autopilot_jobs where job_type = 'kcie_evaluate'`,
    );
    expect(jobs.rows).toHaveLength(1);
    const payload = jobs.rows[0]!.payload as Record<string, unknown>;
    expect(Object.keys(payload)).toEqual(['evaluation_id']);
    expect(JSON.stringify(payload)).not.toContain('RFC 9114');
  });

  it('verifies worker lease ownership, records evaluation metadata without raw Q/A, and enforces candidate occurrence thresholds', async () => {
    // Advance scheduled jobs out of the way so we deterministically claim the kcie_evaluate job.
    await db.asRole(
      'service_role',
      `update public.kavora_autopilot_schedules set next_run_at = now() + interval '1 hour'`,
    );

    const claimed = await db.asRole(
      'service_role',
      `select * from public.kavora_autopilot_claim_job($1, 300)`,
      [WORKER_A],
    );
    expect(claimed.rows).toHaveLength(1);
    const job = claimed.rows[0] as {
      job_id: string;
      job_type: string;
      payload: { evaluation_id: string };
    };
    expect(job.job_type).toBe('kcie_evaluate');
    const evaluationId = job.payload.evaluation_id;

    // Another worker cannot fetch evaluation input with WORKER_A's lease.
    const wrongWorkerInput = await db.asRole(
      'service_role',
      `select public.kavora_kcie_get_evaluation_input($1::uuid, $2::uuid, $3, 60) as res`,
      [evaluationId, job.job_id, WORKER_B],
    );
    expect((wrongWorkerInput.rows[0]?.res as { outcome: string }).outcome).toBe(
      'lease_invalid',
    );

    // Legitimate worker fetches input cleanly.
    const validInput = await db.asRole(
      'service_role',
      `select public.kavora_kcie_get_evaluation_input($1::uuid, $2::uuid, $3, 60) as res`,
      [evaluationId, job.job_id, WORKER_A],
    );
    expect(validInput.rows[0]?.res).toMatchObject({
      outcome: 'ready',
      question: 'Which RFC defines HTTP/3?',
      answer: 'RFC 9114 defines HTTP/3 over QUIC.',
    });

    // Save result with one strong-evidence candidate and one weak single-occurrence candidate.
    const saved = await db.asRole(
      'service_role',
      `select public.kavora_kcie_save_evaluation_result(
         $1::uuid,
         $2::uuid,
         $3,
         'v1',
         'contradicted',
         'elevated',
         0.35,
         array['contradicted_claim', 'unsupported_claim'],
         $4::jsonb,
         $5::jsonb
       ) as res`,
      [
        evaluationId,
        job.job_id,
        WORKER_A,
        JSON.stringify([
          {
            url: 'https://datatracker.ietf.org/doc/html/rfc9114',
            domain: 'datatracker.ietf.org',
            title: 'RFC 9114',
            authority: 'standards-body',
            relevance: 0.95,
            freshness: 0.9,
          },
        ]),
        JSON.stringify([
          {
            fingerprint: FINGERPRINT_STRONG,
            category: 'knowledge',
            issueCode: 'contradicted_claim',
            summary: 'Sanitized contradicted factual assertion candidate.',
            evidenceRefs: [
              {
                url: 'https://datatracker.ietf.org/doc/html/rfc9114',
                domain: 'datatracker.ietf.org',
                title: 'RFC 9114',
                authority: 'standards-body',
                relevance: 0.95,
                freshness: 0.9,
              },
            ],
            sourceQuality: 0.9,
            confidence: 0.85,
            strongIndependentEvidence: true,
          },
          {
            fingerprint: FINGERPRINT_REPEAT,
            category: 'retrieval',
            issueCode: 'unsupported_claim',
            summary: 'Single weak unsupported claim without strong evidence.',
            evidenceRefs: [],
            sourceQuality: 0.4,
            confidence: 0.5,
            strongIndependentEvidence: false,
          },
        ]),
      ],
    );

    // Only the strong-evidence candidate is recorded on first occurrence; never auto-approved.
    expect(saved.rows[0]?.res).toEqual({
      outcome: 'completed',
      candidatesRecorded: 1,
    });

    const candidates = await db.asRole(
      'service_role',
      `select fingerprint, review_status, occurrence_count from public.kavora_kcie_candidates`,
    );
    expect(candidates.rows).toEqual([
      {
        fingerprint: FINGERPRINT_STRONG,
        review_status: 'proposed',
        occurrence_count: 1,
      },
    ]);

    // Repeat save is idempotent (already_completed).
    const repeatSave = await db.asRole(
      'service_role',
      `select public.kavora_kcie_save_evaluation_result(
         $1::uuid, $2::uuid, $3, 'v1', 'supported', 'low', 1.0, '{}'::text[], '[]'::jsonb, '[]'::jsonb
       ) as res`,
      [evaluationId, job.job_id, WORKER_A],
    );
    expect((repeatSave.rows[0]?.res as { outcome: string }).outcome).toBe(
      'already_completed',
    );

    const completedJob = await db.asRole(
      'service_role',
      `select public.kavora_autopilot_complete_job($1::uuid, $2, '{"status":"completed"}'::jsonb) as ok`,
      [job.job_id, WORKER_A],
    );
    expect(completedJob.rows[0]?.ok).toBe(true);
  });

  it('skips queued evaluations when owner opts out, cascades message deletes, and cleans up all KCIE rows on owner deletion', async () => {
    await seedCompletedTurn({
      ownerId: OWNER_CONSENTED,
      threadId: 'thread-consented-2',
      userMessageId: 'msg-consented-u2',
      assistantMessageId: 'msg-consented-a2',
      question: 'What port does HTTPS use by default?',
      answer: 'HTTPS uses TCP port 443 by default.',
    });

    await seedCompletedTurn({
      ownerId: OWNER_CONSENTED,
      threadId: 'thread-consented-3',
      userMessageId: 'msg-consented-u3',
      assistantMessageId: 'msg-consented-a3',
      question: 'What port does SSH use by default?',
      answer: 'SSH uses TCP port 22 by default.',
    });

    const scanRes = await db.asRole(
      'service_role',
      `select public.kavora_kcie_enqueue_pending_evaluations(50) as res`,
    );
    expect((scanRes.rows[0]?.res as { enqueued: number }).enqueued).toBe(2);

    // Deleting a message via workspace save or direct delete skips queued evaluation cleanly ('not_found').
    await db.asRole(
      'service_role',
      `delete from public.kavora_messages where id = 'msg-consented-a3'`,
    );

    // Owner opts out before worker processes the remaining queued job.
    await db.asRole(
      'service_role',
      `select public.kavora_kcie_set_preference($1, false, 'v1')`,
      [OWNER_CONSENTED],
    );

    // Drain both claimed jobs: one for deleted message ('not_found') and one for opted-out owner ('opted_out').
    const outcomes: string[] = [];
    for (let i = 0; i < 2; i += 1) {
      const claimed = await db.asRole(
        'service_role',
        `select * from public.kavora_autopilot_claim_job($1, 300)`,
        [WORKER_A],
      );
      expect(claimed.rows).toHaveLength(1);
      const claimedJob = claimed.rows[0] as {
        job_id: string;
        payload: { evaluation_id: string };
      };
      const fetchRes = await db.asRole(
        'service_role',
        `select public.kavora_kcie_get_evaluation_input($1::uuid, $2::uuid, $3, 60) as res`,
        [claimedJob.payload.evaluation_id, claimedJob.job_id, WORKER_A],
      );
      outcomes.push((fetchRes.rows[0]?.res as { outcome: string }).outcome);
    }
    expect(outcomes.sort()).toEqual(['not_found', 'opted_out']);

    // Enable consent again to verify kavora_replace_thread_records preserves active message evaluations
    // while pruning evaluations whose messages were removed from the workspace snapshot.
    await db.asRole(
      'service_role',
      `select public.kavora_kcie_set_preference($1, true, 'v1')`,
      [OWNER_CONSENTED],
    );
    await db.asRole(
      'service_role',
      `select public.kavora_replace_thread_records(
         $1,
         'owner:' || $1,
         0,
         jsonb_build_array(
           jsonb_build_object(
             'id', 'thread-consented-1',
             'createdAt', '2026-12-14T10:00:00.000Z',
             'updatedAt', '2026-12-14T10:05:00.000Z'
           )
         ),
         jsonb_build_array(
           jsonb_build_object(
             'id', 'msg-consented-u1',
             'threadId', 'thread-consented-1',
             'sequence', 1,
             'createdAt', '2026-12-14T10:00:01.000Z',
             'role', 'user',
             'content', 'Which RFC defines HTTP/3?',
             'status', 'complete'
           ),
           jsonb_build_object(
             'id', 'msg-consented-a1',
             'threadId', 'thread-consented-1',
             'sequence', 2,
             'createdAt', '2026-12-14T10:00:02.000Z',
             'role', 'assistant',
             'content', 'RFC 9114 defines HTTP/3 over QUIC.',
             'status', 'complete'
           )
         )
       )`,
      [OWNER_CONSENTED],
    );

    const retainedAfterSave = await db.asRole(
      'service_role',
      `select assistant_message_id from public.kavora_kcie_evaluations where owner_id = $1`,
      [OWNER_CONSENTED],
    );
    expect(retainedAfterSave.rows).toEqual([{ assistant_message_id: 'msg-consented-a1' }]);

    // Full owner deletion (`all`) wipes threads, messages, evaluations, owner-scoped candidates, and preferences.
    const deleteAll = await db.asRole(
      'service_role',
      `select public.kavora_delete_owner_data($1, 'all', null) as res`,
      [OWNER_CONSENTED],
    );

    expect(deleteAll.rows[0]?.res).toMatchObject({
      threads: 1,
      messages: 2,
      kcieEvaluations: 1,
      kcieCandidates: 1,
      kciePreference: true,
    });

    const remainingEvals = await db.asRole(
      'service_role',
      `select count(*)::int as n from public.kavora_kcie_evaluations where owner_id = $1`,
      [OWNER_CONSENTED],
    );
    expect(remainingEvals.rows[0]?.n).toBe(0);

    const remainingCandidates = await db.asRole(
      'service_role',
      `select count(*)::int as n from public.kavora_kcie_candidates where owner_id = $1`,
      [OWNER_CONSENTED],
    );
    expect(remainingCandidates.rows[0]?.n).toBe(0);

    const remainingPref = await db.asRole(
      'service_role',
      `select count(*)::int as n from public.kavora_kcie_preferences where owner_id = $1`,
      [OWNER_CONSENTED],
    );
    expect(remainingPref.rows[0]?.n).toBe(0);
  });
});
