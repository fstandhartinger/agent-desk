// Urgent card 593 (5 Dec 2026): held-out evaluation packs, Codex attempt logs and held transcripts stay out of the Desk.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-heldout-'));
const holds = path.join(dir, 'path-holds.list');
fs.writeFileSync(holds, '# comment\n/h/.codex/sessions/2026/12/05/rollout-held.jsonl\n/h/jobs/held-dir/\nrelative/ignored\n');
process.env.DESK_HOLDS_FILE = holds;
const { isDenied } = await import('../src/paths.js');

test('held-out packs, attempt logs and held transcripts are denied; ordinary job files are not', () => {
  for (const p of [
    '/h/jobs/a/state/heldout/w/pack-W48-ho/pools/HO-HF.jsonl',
    '/h/jobs/a/held-out/x.md', '/h/jobs/a/held_out/x.md', '/h/jobs/a/pack-W50-ho/m.json', '/h/jobs/a/HO-AA.jsonl',
    '/h/jobs/a/.codex-attempt-aB12cd/recent.log', '/h/jobs/a/.codex-attempt.log.gz',
    '/h/.codex/sessions/2026/12/05/rollout-held.jsonl', '/h/jobs/held-dir/x.txt',
  ]) assert.equal(isDenied(p), true, p);
  for (const p of [
    '/h/jobs/a/STATE.md', '/h/jobs/a/candidates/kit/README.md', '/h/.codex/sessions/2026/12/05/rollout-other.jsonl',
    '/h/jobs/held-dir-2/x.txt', '/h/jobs/a/package-ho.md', '/h/jobs/relative/ignored',
  ]) assert.equal(isDenied(p), false, p);
});
