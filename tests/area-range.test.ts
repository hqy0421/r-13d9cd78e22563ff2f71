import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { SQLiteDatabase } from 'expo-sqlite';
import { calculateCoverageRange, calculateTaxonRange } from '../src/coverage/range';
import {
  resolveAreaBasis,
  recordAreaMeasurement,
  type AreaMeasurement,
} from '../src/coverage/area';
import { fieldBoard, stationBoard } from '../src/coverage/board';
import { campaignRollup } from '../src/coverage/dashboard';
import { boardTable, campaignTable } from '../src/evidence/delimited';
import { verifyArchive, reproduceArchive } from '../src/coverage/archive';
import { describeHistory } from '../src/evidence/history';
import { OBSERVERS } from '../src/taxonomy/register';
import { FIELD_PLAN, type SurveyPlan } from '../src/design/plan';
import { MemoryJournal } from '../src/journal/memory';
import { SQLiteJournal } from '../src/journal/sqlite';
import { StaleSnapshot, SurveyJournal } from '../src/journal/survey';
import { installTraining, OPENING_TRIALS, TRAINING_TIME } from '../src/journal/training';
import { confirmOrigin, trainingFix } from '../src/marking/origin';
import type { Observation } from '../src/observations/readings';

const q01 = FIELD_PLAN.quadrats[0]!;
const q02 = FIELD_PLAN.quadrats[1]!;
const q02Visit = 'Q02-A';

function mossBand(report: ReturnType<typeof calculateCoverageRange>) {
  const band = report.species.find((item) => item.taxonId === 'moss');
  assert.ok(band, 'moss band exists');
  return band;
}

function reading(id: string, cellId: string, moss: number, observerId = 'mei'): Observation {
  return {
    id, visitId: q02Visit, cellId, originId: 'origin-q02', observerId, taxonomyId: '2026a',
    enteredAt: TRAINING_TIME,
    readings: [
      { code: 'M1', taxonId: 'moss', percent: moss },
      { code: 'S1', taxonId: 'sedge', percent: 0 },
      { code: 'F1', taxonId: 'forb', percent: 0 },
    ],
  };
}

function areaEvent(stratumId: string, area: number, id: string, measuredBy = 'mei'): AreaMeasurement {
  return {
    id, visitId: q02Visit, quadratId: 'Q02', stratumId, area, measuredBy,
    enteredAt: TRAINING_TIME, batchId: 'batch-test',
  };
}

function approx(actual: number, expected: number, epsilon = 1e-9) {
  assert.ok(Math.abs(actual - expected) <= epsilon, `expected ${expected} ± ${epsilon}, got ${actual}`);
}

test('largest unsampled layer keeps its area and the whole quadrat gets a feasible range', () => {
  // edge is the smaller layer (25), inner is the largest (75) and has no sample.
  const report = calculateCoverageRange(
    FIELD_PLAN, q02Visit, [reading('observation-1', 'E1', 40)], [],
    [{ stratumId: 'edge', area: 25 }, { stratumId: 'inner', area: 75 }],
  );
  const moss = mossBand(report);
  assert.equal(moss.largestStratumId, 'inner');
  assert.equal(moss.largestArea, 75);
  assert.equal(moss.largestHasSample, false);
  assert.deepEqual(moss.unsampledStrata, ['inner']);
  // Sampled edge contributes 40 * 25/100 = 10; the missing largest layer is
  // not zero: it can contribute up to 100 * 75/100 = 75.
  approx(moss.low, 10);
  approx(moss.high, 85);
  approx(moss.width, 75);
  assert.equal(moss.estimate, 40); // renormalized over sampled area only
});

test('a late effective sample narrows the range and a dispute exit widens it again', () => {
  const areas = [areaEvent('edge', 30, 'area-1'), areaEvent('inner', 70, 'area-2')];

  const empty = calculateCoverageRange(FIELD_PLAN, q02Visit, [], [], areas);
  let moss = mossBand(empty);
  approx(moss.low, 0);
  approx(moss.high, 100);
  approx(moss.width, 100);
  assert.equal(moss.largestHasSample, false);

  // Late reading at I1 (the largest/inner layer) gives it a valid sample at 55%.
  const narrowed = calculateCoverageRange(
    FIELD_PLAN, q02Visit, [reading('observation-4', 'I1', 55)], [], areas,
  );
  moss = mossBand(narrowed);
  approx(moss.low, 38.5); // 55 * 70/100
  approx(moss.high, 68.5); // + unsampled edge 30
  approx(moss.width, 30);
  assert.equal(moss.largestHasSample, true);
  assert.deepEqual(moss.unsampledStrata, ['edge']);

  // A second observer at I1 disagrees by 25 points with no review decision:
  // the cell has no effective sample, so inner is unknown again.
  const disputed: Observation[] = [
    reading('observation-4', 'I1', 55, 'mei'),
    { ...reading('observation-5', 'I1', 80, 'jules'), taxonomyId: '2026b',
      readings: [
        { code: 'VM', taxonId: 'moss', percent: 80 },
        { code: 'RS', taxonId: 'sedge', percent: 0 },
        { code: 'CL', taxonId: 'forb', percent: 0 },
      ] },
  ];
  const widened = calculateCoverageRange(FIELD_PLAN, q02Visit, disputed, [], areas);
  moss = mossBand(widened);
  approx(moss.low, 0);
  approx(moss.high, 100);
  approx(moss.width, 100);

  // The reviewer selects the first reading: the layer is effective again.
  const decision = {
    id: 'decision-6', visitId: q02Visit, cellId: 'I1', reviewerId: 'avery',
    chosenId: 'observation-4', observationIds: ['observation-4', 'observation-5'],
    reason: 'Field sheets checked against the training scan', enteredAt: TRAINING_TIME,
  };
  const resolved = calculateCoverageRange(FIELD_PLAN, q02Visit, disputed, [decision], areas);
  moss = mossBand(resolved);
  approx(moss.low, 38.5);
  approx(moss.high, 68.5);
  approx(moss.width, 30);
});

test('area basis falls back from measurements to slices, planned areas and weights', () => {
  const measured = resolveAreaBasis(FIELD_PLAN, q02Visit, [
    areaEvent('inner', 70, 'area-1'),
    areaEvent('edge', 30, 'area-2'),
    areaEvent('edge', 34, 'area-3'), // later adjustment for edge wins
  ]);
  const edge = measured.find((layer) => layer.stratumId === 'edge')!;
  const inner = measured.find((layer) => layer.stratumId === 'inner')!;
  assert.equal(edge.area, 34);
  assert.equal(edge.source, 'measured');
  assert.equal(edge.measurementId, 'area-3');
  assert.equal(inner.area, 70);

  const planned = resolveAreaBasis(FIELD_PLAN, q02Visit, []);
  assert.deepEqual(planned.map((layer) => [layer.stratumId, layer.area, layer.source]),
    [['edge', 40, 'planned'], ['inner', 60, 'planned']]);

  const weightPlan: SurveyPlan = {
    ...FIELD_PLAN,
    strata: [
      { id: 'edge', label: 'Edge', weight: 0.4 },
      { id: 'inner', label: 'Interior', weight: 0.6 },
    ],
  };
  const weighted = resolveAreaBasis(weightPlan, q02Visit, []);
  assert.deepEqual(weighted.map((layer) => [layer.stratumId, layer.area, layer.source]),
    [['edge', 0.4, 'weight'], ['inner', 0.6, 'weight']]);

  // A plain slice overrides only the layers it names.
  const sliced = resolveAreaBasis(FIELD_PLAN, q02Visit, [{ stratumId: 'inner', area: 90 }]);
  assert.equal(sliced.find((layer) => layer.stratumId === 'inner')!.source, 'measured');
  assert.equal(sliced.find((layer) => layer.stratumId === 'edge')!.source, 'planned');

  assert.throws(() => calculateTaxonRange(FIELD_PLAN, q02Visit, 'lichen', [], [], []), /Unknown target taxon/);
});

test('journal appends an area batch atomically and drives the board through the dispute loop', async () => {
  const storage = new MemoryJournal();
  const journal = new SurveyJournal(storage, undefined, undefined, undefined, () => TRAINING_TIME);
  await journal.mark(0, q02.id, trainingFix(q02, TRAINING_TIME));

  const areas = await journal.recordAreas(1, [
    { visitId: q02Visit, stratumId: 'edge', area: '30', measuredBy: 'mei' },
    { visitId: q02Visit, stratumId: 'inner', area: 70, measuredBy: 'mei', batchId: 'batch-q02-1' },
  ]);
  assert.deepEqual(areas.map((item) => item.id), ['area-2', 'area-3']);
  assert.ok(areas.every((item) => item.batchId === 'batch-q02-1' || item.batchId === 'area-batch-2'));
  let state = await journal.snapshot();
  assert.equal(state.revision, 3);
  assert.equal(state.areas.length, 2);
  assert.deepEqual((await storage.read()).map((row) => row.revision), [1, 2, 3]);

  let board = journal.board(state, { visitId: q02Visit });
  assert.equal(board.stations.length, 2);
  const row = stationBoard(FIELD_PLAN, state, 'Q02', q02Visit);
  assert.equal(row.visitId, q02Visit);
  assert.equal(row.bands[0]?.low, 0);
  assert.equal(row.bands[0]?.high, 100);
  assert.ok(row.alerts.some((alert) => alert.code === 'largest-stratum-unsampled'));

  const meiReading = await journal.observe(3, {
    visitId: q02Visit, cellId: 'I1', observerId: 'mei', taxonomyId: '2026a',
    fields: { M1: '55', S1: '20', F1: '5' },
  });
  const julesReading = await journal.observe(4, {
    visitId: q02Visit, cellId: 'I1', observerId: 'jules', taxonomyId: '2026b',
    fields: { VM: '80', RS: '20', CL: '5' },
  });
  state = await journal.snapshot();
  const reopenedRange = journal.coverageRange(state, q02Visit).species[0]!;
  approx(reopenedRange.low, 0);
  approx(reopenedRange.high, 100);
  assert.equal(journal.review(state, q02Visit).find((cell) => cell.cellId === 'I1')?.effective, undefined);

  const decision = await journal.decide(5, {
    visitId: q02Visit, cellId: 'I1', reviewerId: 'avery',
    chosenId: meiReading.id, reason: 'Checked both field sheets against the scan',
  });
  assert.deepEqual(decision.observationIds, [meiReading.id, julesReading.id]);
  state = await journal.snapshot();
  const narrowed = journal.taxonRange(state, q02Visit, 'moss');
  approx(narrowed.low, 38.5);
  approx(narrowed.high, 68.5);
  board = journal.board(state, { visitId: q02Visit });
  const q02Board = board.stations.find((station) => station.quadratId === 'Q02')!;
  assert.equal(q02Board.bands[0]?.largestHasSample, true);
  assert.ok(q02Board.alerts.some((alert) => alert.code === 'open-range'));
  assert.ok(!q02Board.alerts.some((alert) => alert.code === 'largest-stratum-unsampled'));
});

test('a bad row rejects the whole area batch without advancing the journal', async () => {
  const storage = new MemoryJournal();
  const journal = new SurveyJournal(storage);
  await journal.mark(0, q01.id, trainingFix(q01, TRAINING_TIME));

  const good = { visitId: 'Q01-A', stratumId: 'edge', area: 40, measuredBy: 'mei' };
  await assert.rejects(journal.recordAreas(1, [good, { ...good, stratumId: 'inner', area: '0' }]), /positive/i);
  await assert.rejects(journal.recordAreas(1, [{ ...good, area: '-5' }]), /positive/i);
  await assert.rejects(journal.recordAreas(1, [{ ...good, measuredBy: 'avery' }]), /not qualified/);
  await assert.rejects(journal.recordAreas(1, [{ ...good, stratumId: 'bogus' }]), /Unknown stratum/);

  const emptyStorage = new MemoryJournal();
  const emptyJournal = new SurveyJournal(emptyStorage);
  await assert.rejects(emptyJournal.recordAreas(0, [good]), /Mark the quadrat origin/);

  const state = await journal.snapshot();
  assert.equal(state.revision, 1);
  assert.equal(state.areas.length, 0);
  await assert.rejects(journal.recordAreas(99, [good]), StaleSnapshot);
  const origin = confirmOrigin(q01, trainingFix(q01, TRAINING_TIME), 'origin-q01');
  assert.throws(() => recordAreaMeasurement(
    FIELD_PLAN, [], [origin], good, 'area-x', TRAINING_TIME), /team member/);
  assert.throws(() => recordAreaMeasurement(
    FIELD_PLAN, [], [], good, 'area-x', TRAINING_TIME), /Mark the quadrat origin/);
});

test('a mixed batch appends readings and area adjustments together with consecutive revisions', async () => {
  const storage = new MemoryJournal();
  const journal = new SurveyJournal(storage, undefined, undefined, undefined, () => TRAINING_TIME);
  await journal.mark(0, q01.id, trainingFix(q01, TRAINING_TIME));

  const result = await journal.recordBatch(1, [
    { kind: 'area', draft: { visitId: 'Q01-A', stratumId: 'edge', area: 35, measuredBy: 'mei' } },
    { kind: 'observation', draft: OPENING_TRIALS[0]! },
    { kind: 'area', draft: { visitId: 'Q01-A', stratumId: 'inner', area: 65, measuredBy: 'mei' } },
  ]);
  assert.equal(result.events.length, 3);
  assert.equal(result.areas.length, 2);
  assert.equal(result.observations.length, 1);
  assert.equal(result.revision, 4);
  assert.deepEqual((await storage.read()).map((row) => row.revision), [1, 2, 3, 4]);

  const state = await journal.snapshot();
  const moss = journal.coverageRange(state, 'Q01-A').species[0]!;
  // E1's first (and only) effective reading is moss 20 on edge area 35: 7.
  // Inner has no sample and area 65 adds up to 65.
  approx(moss.low, 7);
  approx(moss.high, 72);
  approx(moss.width, 65);

  await assert.rejects(journal.recordBatch(state.revision, []), /at least one/);
});

test('filed reports keep the original area caliber after later corrections and stay auditable', async () => {
  const storage = new MemoryJournal();
  await installTraining(storage);
  const journal = new SurveyJournal(storage, undefined, undefined, undefined, () => TRAINING_TIME);

  await journal.recordAreas(8, [
    { visitId: 'Q01-A', stratumId: 'edge', area: 20, measuredBy: 'mei' },
    { visitId: 'Q01-A', stratumId: 'inner', area: 80, measuredBy: 'mei' },
  ]);
  let state = await journal.snapshot();
  assert.equal(state.revision, 10);

  const archived = await journal.archive(10, 'Q01-A');
  assert.equal(archived.throughRevision, 10);
  assert.deepEqual(archived.areas.map((item) => item.area), [20, 80]);
  const filedMoss = archived.range.species[0]!;
  // Training Q01-A at this point: E1 effective moss 20 (edge), I1 moss 60 (inner);
  // E2 is unresolved but each layer still has a sample.
  approx(filedMoss.low, 52); // 20*0.2 + 60*0.8
  approx(filedMoss.high, 52);
  assert.equal(filedMoss.width, 0);

  const verification = verifyArchive(archived);
  assert.equal(verification.coverageMatches, true);
  assert.equal(verification.rangeMatches, true);
  const reproduced = reproduceArchive(archived);
  assert.deepEqual(reproduced.range, archived.range);
  assert.deepEqual(reproduced.coverage, archived.coverage);

  // A later area correction batch changes the live basis but not the filed slice.
  await journal.recordAreas(11, [
    { visitId: 'Q01-A', stratumId: 'edge', area: 50, measuredBy: 'jules' },
    { visitId: 'Q01-A', stratumId: 'inner', area: 50, measuredBy: 'jules' },
  ]);
  state = await journal.snapshot();
  const liveMoss = journal.coverageRange(state, 'Q01-A').species[0]!;
  approx(liveMoss.low, 40); // 20*0.5 + 60*0.5
  assert.equal(archived.range.species[0]!.low, 52);
  assert.deepEqual(archived.areas.map((item) => item.area), [20, 80]);
  assert.equal(verifyArchive(archived).rangeMatches, true);

  const liveRollup = campaignRollup(journal.plan, state, { source: 'live' });
  const filedRollup = campaignRollup(journal.plan, state, { source: 'last-archive' });
  const liveVisit = liveRollup.visits.find((item) => item.visit.id === 'Q01-A')!;
  const filedVisit = filedRollup.visits.find((item) => item.visit.id === 'Q01-A')!;
  approx(liveVisit.range!.species[0]!.low, 40);
  approx(filedVisit.range!.species[0]!.low, 52);
  assert.equal(filedVisit.archiveId, archived.id);

  // The all-station board anchors Q01 at its latest dated visit (Q01-B),
  // while an explicit visit query anchors the opening visit.
  const board = fieldBoard(journal.plan, state);
  assert.equal(board.stations.length, 2);
  assert.equal(board.stations.find((item) => item.quadratId === 'Q01')!.visitId, 'Q01-B');
  assert.equal(stationBoard(journal.plan, state, 'Q01', 'Q01-A').visitId, 'Q01-A');

  const campaignCsv = campaignTable(liveRollup);
  assert.match(campaignCsv, /range_low,range_high,range_width,area_basis/);
  assert.match(campaignCsv, /Q01-A,2026-06-10,Live journal,moss/);
  assert.match(boardTable(board), /quadrat_id,site,visit_id,date,stage,revision,taxon/);
});

test('area ranges and batches survive production SQLite reopen with the archive', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'quadratfield-area-'));
  let connection: DatabaseSync | undefined;
  try {
    const file = join(folder, 'area-survey.db');
    connection = new DatabaseSync(file);
    const storage = new SQLiteJournal(portableAdapter(connection));
    await storage.initialize();
    await installTraining(storage);
    const journal = new SurveyJournal(storage);

    let state = await journal.snapshot();
    await journal.recordAreas(state.revision, [
      { visitId: 'Q01-A', stratumId: 'edge', area: 25, measuredBy: 'mei' },
      { visitId: 'Q01-A', stratumId: 'inner', area: 75, measuredBy: 'mei' },
    ]);
    state = await journal.snapshot();
    assert.equal(state.areas.length, 2);
    approx(journal.coverageRange(state, 'Q01-A').species[0]!.low, 50);

    const archive = await journal.archive(state.revision, 'Q01-A');
    assert.equal(archive.range.species[0]!.low, 50);

    connection.close();
    connection = new DatabaseSync(file);
    const reopened = new SurveyJournal(new SQLiteJournal(portableAdapter(connection)));
    state = await reopened.snapshot();
    assert.equal(state.areas.length, 2);
    assert.deepEqual(state.archives, [archive]);
    approx(reopened.coverageRange(state, 'Q01-A').species[0]!.low, 50);
    assert.equal(state.archives[0]!.areas[0]!.area, 25);
    assert.equal(state.archives[0]!.range.species[0]!.low, 50);
    assert.equal(verifyArchive(state.archives[0]!).rangeMatches, true);
  } finally {
    connection?.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

test('area events appear in the evidence history and are searchable', async () => {
  const storage = new MemoryJournal();
  const journal = new SurveyJournal(storage, undefined, undefined, undefined, () => TRAINING_TIME);
  await journal.mark(0, q02.id, trainingFix(q02, TRAINING_TIME));
  await journal.recordAreas(1, [
    { visitId: q02Visit, stratumId: 'edge', area: 30, measuredBy: 'mei' },
    { visitId: q02Visit, stratumId: 'inner', area: 70, measuredBy: 'mei' },
  ]);
  const state = await journal.snapshot();

  const page = describeHistory(state.rows, FIELD_PLAN, OBSERVERS, { kinds: ['origin', 'area'], limit: 20 });
  assert.equal(page.entries.length, 3);
  const areaEntries = page.entries.filter((entry) => entry.kind === 'area');
  assert.deepEqual(areaEntries.map((entry) => entry.id).sort(), ['area-2', 'area-3']);
  const inner = areaEntries.find((entry) => entry.id === 'area-3')!;
  assert.equal(inner.title, 'Stratum area measured');
  assert.equal(inner.actor, 'mei');
  assert.equal(inner.quadratId, 'Q02');
  assert.match(inner.details.join(' '), /inner · 70 m² · batch/);

  const searched = describeHistory(state.rows, FIELD_PLAN, OBSERVERS,
    { kinds: ['area'], search: 'inner 70', limit: 20 });
  assert.equal(searched.matching, 1);
  assert.equal(searched.entries[0]!.id, 'area-3');

  const q02Only = describeHistory(state.rows, FIELD_PLAN, OBSERVERS,
    { kinds: ['area'], visitId: q02Visit, limit: 20 });
  assert.equal(q02Only.entries.length, 2);
});

function portableAdapter(database: DatabaseSync): SQLiteDatabase {
  return {
    async execAsync(sql: string) { database.exec(sql); },
    async runAsync(sql: string, ...params: (number | string)[]) { return database.prepare(sql).run(...params); },
    async getAllAsync(sql: string) { return database.prepare(sql).all(); },
  } as unknown as SQLiteDatabase;
}
