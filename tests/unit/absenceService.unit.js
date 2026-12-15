// Unit tests for absence creation. Run with: npm run test:unit
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('../../database.js');
const AbsenceService = require('../../services/absenceService.js');

const MEMBER = 1;
const AM = 'ouverture';
const PM = 'fermeture';

let tmpDir, db, service;

const run = (sql, params = []) =>
  new Promise((resolve, reject) => db.db.run(sql, params, (err) => (err ? reject(err) : resolve())));

// Stored absences of the test member, oldest first, as "start slot > end slot"
async function stored() {
  const rows = await service.getAbsences();
  return rows
    .sort((a, b) => a.start_date.localeCompare(b.start_date) || a.start_slot.localeCompare(b.start_slot) * -1)
    .map((a) => `${a.start_date} ${a.start_slot} > ${a.end_date} ${a.end_slot}`);
}

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bcfk-test-'));
  db = new Database(path.join(tmpDir, 'planning.db'));
  service = new AbsenceService(db);
  await run('INSERT INTO members (id, first_name, last_name) VALUES (?, ?, ?)', [MEMBER, 'Test', 'Member']);
});

afterEach(async () => {
  await new Promise((resolve) => db.db.close(resolve));
  fs.rmSync(tmpDir, { recursive: true });
});

test('afternoons on consecutive days stay separate (the morning between is not absent)', async () => {
  await service.createAbsence(MEMBER, '2026-12-22', '2026-12-22', PM, PM);
  await service.createAbsence(MEMBER, '2026-12-23', '2026-12-23', PM, PM);
  assert.deepEqual(await stored(), ['2026-12-22 fermeture > 2026-12-22 fermeture', '2026-12-23 fermeture > 2026-12-23 fermeture']);
});

test('mornings on consecutive days stay separate (the afternoon between is not absent)', async () => {
  await service.createAbsence(MEMBER, '2026-12-22', '2026-12-22', AM, AM);
  await service.createAbsence(MEMBER, '2026-12-23', '2026-12-23', AM, AM);
  assert.deepEqual(await stored(), ['2026-12-22 ouverture > 2026-12-22 ouverture', '2026-12-23 ouverture > 2026-12-23 ouverture']);
});

test('an afternoon and the next morning touch and are merged', async () => {
  await service.createAbsence(MEMBER, '2026-12-22', '2026-12-22', PM, PM);
  await service.createAbsence(MEMBER, '2026-12-23', '2026-12-23', AM, AM);
  assert.deepEqual(await stored(), ['2026-12-22 fermeture > 2026-12-23 ouverture']);
});

test('morning then afternoon of the same day become a full day', async () => {
  await service.createAbsence(MEMBER, '2026-12-22', '2026-12-22', AM, AM);
  await service.createAbsence(MEMBER, '2026-12-22', '2026-12-22', PM, PM);
  assert.deepEqual(await stored(), ['2026-12-22 ouverture > 2026-12-22 fermeture']);
});

test('a new absence bridging two existing ones merges all three', async () => {
  await service.createAbsence(MEMBER, '2026-12-21', '2026-12-21', AM, PM);
  await service.createAbsence(MEMBER, '2026-12-23', '2026-12-23', AM, PM);
  await service.createAbsence(MEMBER, '2026-12-22', '2026-12-22', AM, PM);
  assert.deepEqual(await stored(), ['2026-12-21 ouverture > 2026-12-23 fermeture']);
});

test('absences of another member are never merged', async () => {
  await run('INSERT INTO members (id, first_name, last_name) VALUES (?, ?, ?)', [2, 'Other', 'Member']);
  await service.createAbsence(2, '2026-12-22', '2026-12-22', AM, AM);
  await service.createAbsence(MEMBER, '2026-12-22', '2026-12-22', PM, PM);
  assert.equal((await service.getAbsences()).length, 2);
});

test('an invalid slot is rejected and nothing is stored', async () => {
  await assert.rejects(service.createAbsence(MEMBER, '2026-12-22', '2026-12-22', 'midi', PM), /Invalid slot/);
  assert.deepEqual(await stored(), []);
});

test('merging covers exactly the union of half-days, for every pair of periods over 4 days', () => {
  const days = ['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24'];
  const position = (date, slot) => days.indexOf(date) * 2 + (slot === PM ? 1 : 0);
  const halfDays = days.flatMap((d) => [[d, AM], [d, PM]]);
  const periods = halfDays.flatMap((start, i) => halfDays.slice(i).map((end) => [start, end]));

  for (const [es, ee] of periods) {
    for (const [ns, ne] of periods) {
      const existing = { id: 1, start_date: es[0], start_slot: es[1], end_date: ee[0], end_slot: ee[1] };
      const covered = new Set();
      for (let p = position(...es); p <= position(...ee); p++) covered.add(p);
      for (let p = position(...ns); p <= position(...ne); p++) covered.add(p);
      const union = [...covered].sort((a, b) => a - b);
      const contiguous = union.at(-1) - union[0] + 1 === union.length;

      const { mergedPeriod, overlappingIds } = service.findOverlapsAndMerge([existing], ns[0], ne[0], ns[1], ne[1]);
      const label = `${es} > ${ee} + ${ns} > ${ne}`;
      assert.equal(overlappingIds.length === 1, contiguous, `merge decision for ${label}`);
      if (contiguous) {
        assert.equal(position(mergedPeriod.startDate, mergedPeriod.startSlot), union[0], `merged start for ${label}`);
        assert.equal(position(mergedPeriod.endDate, mergedPeriod.endSlot), union.at(-1), `merged end for ${label}`);
      }
    }
  }
});

test('when storing the merged absence fails, the absences it replaces are kept', async () => {
  await service.createAbsence(MEMBER, '2026-12-22', '2026-12-22', AM, AM);
  await run("CREATE TRIGGER fail_insert BEFORE INSERT ON absences BEGIN SELECT RAISE(ABORT, 'insert refused'); END");

  await assert.rejects(service.createAbsence(MEMBER, '2026-12-22', '2026-12-22', PM, PM), /insert refused/);

  assert.deepEqual(await stored(), ['2026-12-22 ouverture > 2026-12-22 ouverture']);
});

test('a failed creation does not leave a transaction open', async () => {
  await service.createAbsence(MEMBER, '2026-12-22', '2026-12-22', AM, AM);
  await run("CREATE TRIGGER fail_insert BEFORE INSERT ON absences BEGIN SELECT RAISE(ABORT, 'insert refused'); END");
  await assert.rejects(service.createAbsence(MEMBER, '2026-12-22', '2026-12-22', PM, PM));
  await run('DROP TRIGGER fail_insert');

  await service.createAbsence(MEMBER, '2026-12-22', '2026-12-22', PM, PM);
  assert.deepEqual(await stored(), ['2026-12-22 ouverture > 2026-12-22 fermeture']);
});
