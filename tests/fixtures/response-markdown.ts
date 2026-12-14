const ordering =
  'The service writes an audit event before it acknowledges each change. That ordering matters: a worker can retry a request after its connection drops, even when the first request already succeeded. The audit log records what was committed, rather than what the caller happened to observe.';
const retention =
  'Keep the hot index small enough to rebuild during an ordinary incident. Older events can move to cold storage once the index checkpoint and the archive manifest agree. Store the checkpoint alongside the manifest so the restore process knows exactly where to resume.';
const recovery =
  'Measure recovery against a real workload. Replay a sample of writes, compare the resulting records with the original snapshot, and record the elapsed time. A backup is not usable merely because the scheduled upload completed.';
const staging =
  'Use the same schema version and retention settings in staging and production. Record any differences before running the drill, and treat a passing result as provisional until the production configuration has been exercised.';
const table =
  '| Storage tier | Retrieval latency | Typical restore operation | Retention configuration | Operational considerations |\n| --- | --- | --- | --- | --- |\n| Hot | Seconds | Read directly | Recent checkpoints | Costs more |\n| Cold | Hours | Request retrieval first | Older partitions | Plan ahead |';
const code =
  '```sh\n./replay --dry-run --checkpoint ./archive/checkpoints/production-events-partition-03/checkpoint-2048.json --namespace restore-drill --verify-manifest\n```';
const tutorial =
  '1. Download the manifest.\n2. Compare the recorded checksum with the local file.\n   - If they match, proceed.\n   - If they differ, fetch a fresh copy.\n3. Record the version you verified.';
const quote =
  '> Never point a restore drill at production.\n>\n> A namespace is not isolation if both environments share credentials.';
const cite = '[1](#source-a1-1)';

export const markdownFixtures = {
  conversation: 'Hey! Glad that helped. We can pick it up whenever you’re ready.',
  definition:
    '**Write amplification** is the ratio of bytes written to storage to bytes requested by the application.\n\nFor example, a 4 KB update that causes 12 KB of writes has a write amplification of 3×.',
  explanation: [
    '# A practical backup policy',
    ordering,
    retention,
    '## Recovery targets',
    'Choose a recovery time target and a separate target for data loss.',
    '### Restore drills',
    recovery,
    '#### Keep a record',
    'Save the elapsed time and the manifest version.',
  ].join('\n\n'),
  technical: [
    '# Replaying the event log',
    ordering,
    retention,
    recovery,
    '## Restore in isolation',
    staging,
    '4. Copy the checkpoint.\n\n   Preserve the original for comparison.\n\n   - Verify the manifest.\n   - Verify archive boundaries.\n\n5. Replay only events newer than the checkpoint.',
    quote,
    '~~~sh\nprintf "%s\\n" "restoring archive"\n\n  ./restore --checkpoint checkpoint.json\n~~~',
    'Checkpoint details\n------------------',
    'The checkpoint stores a partition and its offset.',
    '\tpartition: events-03\n\toffset: 2048\n\n\tchecksum: d8a7',
    '***',
    'Compare the replay output to the original snapshot before marking the drill complete.',
  ].join('\n\n'),
  comparison: [
    'Pick a tier based on how quickly you need to restore.',
    table,
    'Keep the latest checkpoint hot even if the archive moves to cold storage.',
  ].join('\n\n'),
  tutorial: ['## Verify an archive', tutorial].join('\n\n'),
  mixed: [
    'Use `--dry-run` to preview changes without writing records.',
    '- Check the target namespace.\n- Confirm the checkpoint exists.',
    code,
    'If the plan lists an unexpected partition, stop and inspect the manifest.',
  ].join('\n\n'),
  citations: `The archive format is documented in the [reference guide](https://example.com/archive). Verify the checksum before you replay an archive ${cite}.`,
  research: [
    '## Executive brief',
    `${ordering} ${cite}`,
    `${retention} ${cite}`,
    '## What the evidence supports',
    `${recovery} ${cite}`,
    table,
    '## Limitations',
    `${staging} ${cite}`,
    'The checks cover one partition. They do not establish how long a full-region restore would take.',
  ].join('\n\n'),
  mobile: [
    '## Before you deploy',
    'Keep the identifier `sha256:4e7b95bc92861d76c3d85fb53e44bb02cb1aac8b3a7db3a266d182b37bcdeb4` handy.',
    quote,
    tutorial,
    code,
    '***',
    'If the manifest does not match, leave the current deployment in place.',
  ].join('\n\n'),
} as const;

export const markdownSources = [{ domain: 'example.com', title: 'Restore checklist' }];
