import { assembleArchive, type Archive } from '../coverage/archive';
import { calculateCoverage } from '../coverage/summary';
import { calculateCoverageRange, type CoverageRange, type SpeciesRange } from '../coverage/range';
import { fieldBoard, type FieldBoard, type BoardQuery } from '../coverage/board';
import { FIELD_PLAN, requiredById, type SurveyPlan } from '../design/plan';
import { confirmOrigin, type Fix, type Origin } from '../marking/origin';
import { recordObservation, type Observation, type ObservationDraft } from '../observations/readings';
import { approveDecision, evaluateVisit, type Decision, type DecisionDraft } from '../review/decisions';
import {
  recordAreaMeasurement,
  type AreaMeasurement,
  type AreaMeasurementDraft,
} from '../coverage/area';
import { OBSERVERS, TAXONOMIES, type Observer, type Taxonomy } from '../taxonomy/register';

export type Event =
  | { kind: 'origin'; data: Origin }
  | { kind: 'observation'; data: Observation }
  | { kind: 'decision'; data: Decision }
  | { kind: 'area'; data: AreaMeasurement }
  | { kind: 'archive'; data: Archive };
export type Row = { revision: number; event: Event };

/** One entry of a batch that may mix supplementary readings and area adjustments. */
export type JournalBatchEntry =
  | { kind: 'observation'; draft: ObservationDraft }
  | { kind: 'area'; draft: AreaMeasurementDraft };

export type JournalBatchResult = { revision: number; events: Event[]; areas: AreaMeasurement[]; observations: Observation[] };

export interface JournalStorage {
  read(): Promise<readonly Row[]>;
  append(expectedRevision: number, events: readonly Event[]): Promise<boolean>;
}

export type Snapshot = {
  revision: number;
  rows: readonly Row[];
  origins: Origin[];
  observations: Observation[];
  decisions: Decision[];
  areas: AreaMeasurement[];
  archives: Archive[];
};

export class StaleSnapshot extends Error {
  constructor() {
    super('The survey changed. Review the latest entries and try again.');
    this.name = 'StaleSnapshot';
  }
}

export class SurveyJournal {
  constructor(
    private readonly storage: JournalStorage,
    readonly plan: SurveyPlan = FIELD_PLAN,
    readonly roster: readonly Observer[] = OBSERVERS,
    readonly registers: readonly Taxonomy[] = TAXONOMIES,
    private readonly clock = () => new Date().toISOString(),
  ) {}

  async snapshot(): Promise<Snapshot> {
    const rows = await this.storage.read();
    const result: Snapshot = { revision: 0, rows, origins: [], observations: [], decisions: [], areas: [], archives: [] };
    for (const { revision, event } of rows) {
      if (revision !== result.revision + 1) throw new Error('The survey journal has a missing revision.');
      result.revision = revision;
      switch (event.kind) {
        case 'origin': result.origins.push(event.data); break;
        case 'observation': result.observations.push(event.data); break;
        case 'decision': result.decisions.push(event.data); break;
        case 'area': result.areas.push(event.data); break;
        case 'archive': result.archives.push(event.data); break;
        default: throw new Error('The survey journal contains an unknown entry.');
      }
    }
    return result;
  }

  review(state: Snapshot, visitId: string) {
    return evaluateVisit(this.plan, visitId, state.observations, state.decisions);
  }

  coverage(state: Snapshot, visitId: string) {
    return calculateCoverage(this.plan, visitId, state.observations, state.decisions);
  }

  /** Current accepted-area whole-quadrat feasible range for a visit. */
  coverageRange(state: Snapshot, visitId: string): CoverageRange {
    return calculateCoverageRange(this.plan, visitId, state.observations, state.decisions, state.areas);
  }

  /** Current feasible range for one taxon in a visit. */
  taxonRange(state: Snapshot, visitId: string, taxonId: string): SpeciesRange {
    const report = this.coverageRange(state, visitId);
    const taxon = report.species.find((item) => item.taxonId === taxonId);
    if (!taxon) throw new Error(`Unknown target taxon: ${taxonId}`);
    return taxon;
  }

  /** Multi-station field board projection for frequent dashboard refreshes. */
  board(state: Snapshot, query?: BoardQuery): FieldBoard {
    return fieldBoard(this.plan, state, query);
  }

  private async current(expectedRevision: number) {
    const state = await this.snapshot();
    if (state.revision !== expectedRevision) throw new StaleSnapshot();
    return state;
  }

  private async save(revision: number, event: Event) {
    if (!await this.storage.append(revision, [event])) throw new StaleSnapshot();
  }

  async mark(expectedRevision: number, quadratId: string, fix: Fix): Promise<Origin> {
    const state = await this.current(expectedRevision);
    const quadrat = requiredById(this.plan.quadrats, quadratId, 'quadrat');
    if (state.origins.some((origin) => origin.quadratId === quadratId)) throw new Error('This quadrat is already marked.');
    const origin = confirmOrigin(quadrat, fix, `origin-${state.revision + 1}`);
    await this.save(state.revision, { kind: 'origin', data: origin });
    return origin;
  }

  async observe(expectedRevision: number, draft: ObservationDraft): Promise<Observation> {
    const state = await this.current(expectedRevision);
    const data = recordObservation(this.plan, this.roster, this.registers, state.origins, draft,
      `observation-${state.revision + 1}`, this.clock());
    await this.save(state.revision, { kind: 'observation', data });
    return data;
  }

  /** Record one field-measured stratum area (a singleton batch). */
  async recordArea(expectedRevision: number, draft: AreaMeasurementDraft): Promise<AreaMeasurement> {
    const state = await this.current(expectedRevision);
    const data = recordAreaMeasurement(
      this.plan, this.roster, state.origins, draft,
      `area-${state.revision + 1}`, this.clock(), draft.batchId ?? `area-batch-${state.revision + 1}`,
    );
    await this.save(state.revision, { kind: 'area', data });
    return data;
  }

  /**
   * Append a batch of area measurements (and/or corrections) in one
   * compare-and-append journal write. Every draft is validated against the
   * same snapshot before anything is stored, so a bad row rejects the whole
   * batch and the revision advances only by the accepted entries.
   */
  async recordAreas(
    expectedRevision: number, drafts: readonly AreaMeasurementDraft[],
    options: { batchId?: string } = {},
  ): Promise<AreaMeasurement[]> {
    if (!Array.isArray(drafts) || drafts.length === 0) {
      throw new Error('An area batch must contain at least one measurement.');
    }
    const state = await this.current(expectedRevision);
    const batchId = options.batchId ?? `area-batch-${state.revision + 1}`;
    const enteredAt = this.clock();
    const events: Event[] = drafts.map((draft, index) => {
      const id = `area-${state.revision + index + 1}`;
      const data = recordAreaMeasurement(this.plan, this.roster, state.origins,
        { ...draft, batchId: draft.batchId ?? batchId }, id, enteredAt, batchId);
      return { kind: 'area', data };
    });
    if (!await this.storage.append(state.revision, events)) throw new StaleSnapshot();
    return events.map((event) => event.data as AreaMeasurement);
  }

  /**
   * Append a mixed batch of supplementary readings and area adjustments that
   * arrived together. Entries keep journal order and receive consecutive
   * revisions; the whole batch is one compare-and-append.
   */
  async recordBatch(
    expectedRevision: number, entries: readonly JournalBatchEntry[],
  ): Promise<JournalBatchResult> {
    if (!Array.isArray(entries) || entries.length === 0) {
      throw new Error('A batch must contain at least one entry.');
    }
    const state = await this.current(expectedRevision);
    const enteredAt = this.clock();
    const events: Event[] = entries.map((entry, index) => {
      const revisionId = state.revision + index + 1;
      if (entry.kind === 'observation') {
        const data = recordObservation(this.plan, this.roster, this.registers, state.origins,
          entry.draft, `observation-${revisionId}`, enteredAt);
        return { kind: 'observation', data };
      }
      const batchId = entry.draft.batchId ?? `batch-${state.revision + 1}`;
      const data = recordAreaMeasurement(this.plan, this.roster, state.origins,
        { ...entry.draft, batchId }, `area-${revisionId}`, enteredAt, batchId);
      return { kind: 'area', data };
    });
    if (!await this.storage.append(state.revision, events)) throw new StaleSnapshot();
    return {
      revision: state.revision + events.length,
      events,
      areas: events.filter((event): event is { kind: 'area'; data: AreaMeasurement } => event.kind === 'area')
        .map((event) => event.data),
      observations: events.filter((event): event is { kind: 'observation'; data: Observation } => event.kind === 'observation')
        .map((event) => event.data),
    };
  }

  // Descriptive aliases for the batch intake vocabulary.
  async recordAreaBatch(expectedRevision: number, drafts: readonly AreaMeasurementDraft[]): Promise<AreaMeasurement[]> {
    return this.recordAreas(expectedRevision, drafts);
  }

  async recordAreaMeasurements(expectedRevision: number, drafts: readonly AreaMeasurementDraft[]): Promise<AreaMeasurement[]> {
    return this.recordAreas(expectedRevision, drafts);
  }

  async addAreas(expectedRevision: number, drafts: readonly AreaMeasurementDraft[]): Promise<AreaMeasurement[]> {
    return this.recordAreas(expectedRevision, drafts);
  }

  async appendAreas(expectedRevision: number, drafts: readonly AreaMeasurementDraft[]): Promise<AreaMeasurement[]> {
    return this.recordAreas(expectedRevision, drafts);
  }

  /** Query alias matching the `coverage(state, visitId)` naming family. */
  getCoverageRange(state: Snapshot, visitId: string): CoverageRange {
    return this.coverageRange(state, visitId);
  }

  rangeForVisit(state: Snapshot, visitId: string): CoverageRange {
    return this.coverageRange(state, visitId);
  }

  async appendBatch(expectedRevision: number, entries: readonly JournalBatchEntry[]): Promise<JournalBatchResult> {
    return this.recordBatch(expectedRevision, entries);
  }

  async decide(expectedRevision: number, draft: DecisionDraft): Promise<Decision> {
    const state = await this.current(expectedRevision);
    const cell = this.review(state, draft.visitId).find((candidate) => candidate.cellId === draft.cellId);
    if (!cell) throw new Error('This cell is outside the selected visit.');
    const data = approveDecision(this.plan, this.roster, cell, draft, `decision-${state.revision + 1}`, this.clock());
    await this.save(state.revision, { kind: 'decision', data });
    return data;
  }

  async archive(expectedRevision: number, visitId: string): Promise<Archive> {
    const state = await this.current(expectedRevision);
    const data = assembleArchive(this.plan, state.origins, state.observations, state.decisions, state.areas,
      this.registers, this.roster, visitId, state.revision, this.clock(), `archive-${state.revision + 1}`);
    await this.save(state.revision, { kind: 'archive', data });
    return data;
  }
}
