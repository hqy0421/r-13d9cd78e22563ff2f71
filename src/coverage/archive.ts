import { requiredById, visitLayout, type SurveyPlan } from '../design/plan';
import type { Origin } from '../marking/origin';
import type { Observation } from '../observations/readings';
import type { Decision } from '../review/decisions';
import type { Observer, Taxonomy } from '../taxonomy/register';
import { calculateCoverage, type Coverage } from './summary';
import { calculateCoverageRange, type CoverageRange } from './range';
import type { AreaMeasurement } from './area';

export type Archive = {
  format: 'quadratfield/1';
  id: string;
  createdAt: string;
  throughRevision: number;
  plan: SurveyPlan;
  origin: Origin;
  observations: readonly Observation[];
  decisions: readonly Decision[];
  /** The accepted area slice for this visit at filing time (the original caliber). */
  areas: readonly AreaMeasurement[];
  registers: readonly Taxonomy[];
  roster: readonly Observer[];
  coverage: Coverage;
  /** Whole-quadrat feasible range computed with the frozen area slice. */
  range: CoverageRange;
  /** Compatibility aliases for callers that name the filed range differently. */
  areaRange?: CoverageRange;
  coverageRange?: CoverageRange;
};

export function assembleArchive(
  plan: SurveyPlan, origins: readonly Origin[], observations: readonly Observation[],
  decisions: readonly Decision[], areas: readonly AreaMeasurement[], registers: readonly Taxonomy[],
  roster: readonly Observer[], visitId: string, throughRevision: number, createdAt: string, id: string,
): Archive {
  const { visit, quadrat } = visitLayout(plan, visitId);
  const origin = origins.find((candidate) => candidate.quadratId === quadrat.id);
  if (!origin) throw new Error('Mark the quadrat before archiving a visit.');
  const visitObservations = observations.filter((item) => item.visitId === visitId);
  if (visitObservations.length === 0) throw new Error('Record a reading before archiving this visit.');
  const visitDecisions = decisions.filter((item) => item.visitId === visitId);
  const visitAreas = areas.filter((item) => item.visitId === visitId);
  const registerIds = new Set(visitObservations.map((item) => item.taxonomyId));
  const members = new Set([...visitObservations.map((item) => item.observerId), ...visitDecisions.map((item) => item.reviewerId)]);
  const coverage = calculateCoverage(plan, visitId, visitObservations, visitDecisions);
  const range = calculateCoverageRange(plan, visitId, visitObservations, visitDecisions, visitAreas);
  return {
    format: 'quadratfield/1', id, createdAt, throughRevision,
    plan: { ...plan, quadrats: [quadrat], visits: [visit] }, origin, observations: visitObservations,
    decisions: visitDecisions, areas: visitAreas,
    registers: [...registerIds].map((key) => requiredById(registers, key, 'register')),
    roster: [...members].map((key) => requiredById(roster, key, 'team member')),
    coverage, range, areaRange: range, coverageRange: range,
  };
}

/**
 * Recompute a filed report from its own frozen inputs. Archived results keep
 * their original caliber even when later area corrections arrive; this is the
 * check that a handed-out result can still be reproduced at any time.
 */
export function reproduceArchive(archive: Archive): { coverage: Coverage; range: CoverageRange } {
  return {
    coverage: calculateCoverage(
      archive.plan, archive.coverage.visitId, archive.observations, archive.decisions,
    ),
    range: calculateCoverageRange(
      archive.plan, archive.coverage.visitId, archive.observations, archive.decisions, archive.areas,
    ),
  };
}

/** Deterministic JSON comparison for plain journal data. */
export function sameJournalJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export type ArchiveVerification = {
  archiveId: string;
  coverageMatches: boolean;
  rangeMatches: boolean;
  areas: number;
  coverage: Coverage;
  range: CoverageRange;
};

export function verifyArchive(archive: Archive): ArchiveVerification {
  const reproduced = reproduceArchive(archive);
  return {
    archiveId: archive.id,
    coverageMatches: sameJournalJson(reproduced.coverage, archive.coverage),
    rangeMatches: sameJournalJson(reproduced.range, archive.range),
    areas: archive.areas.length,
    coverage: reproduced.coverage,
    range: reproduced.range,
  };
}
