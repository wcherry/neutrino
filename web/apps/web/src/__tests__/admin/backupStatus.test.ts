import { expect, it } from 'vitest';
import { describeBackups } from '@/app/(apps)/admin/BackupStatus';

const NOW = Date.parse('2026-12-30T12:00:00Z');
const status = { configured: true, everyHours: 24, lastSuccess: '2026-12-30T02:00:00Z', lastError: null };

it.each([
  ['a recent one', status, false, /^Last backup/],
  ['none yet', { ...status, lastSuccess: null }, true, /No backup/],
  ['a failure', { ...status, lastError: 'disk full' }, true, /failed: disk full/],
  ['an old one', { ...status, lastSuccess: '2026-12-27T02:00:00Z' }, true, /overdue/],
  ['an old one made by hand', { ...status, everyHours: 0, lastSuccess: '2026-11-01T02:00:00Z' }, false, /by hand/],
])('describes %s', (_name, s, problem, text) => {
  const said = describeBackups(s, NOW);
  expect(said.problem).toBe(problem);
  expect(said.text).toMatch(text);
});
