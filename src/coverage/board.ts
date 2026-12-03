import type { SurveyPlan, Visit } from '../design/plan';
import type { Snapshot } from '../journal/survey';
import { inspectProgress, type VisitStage } from '../operations/progress';
import { verifyArchive, type ArchiveVerification } from './archive';
import { calculateCoverageRange, type CoverageRange, type SpeciesRange } from './range';

export type BoardQuery = { visitId?: string };

export type BoardAlert = {
  code: string;
  severity: 'attention' | 'advisory';
  message: string;
  taxonId?: string;
  stratumIds?: string[];
};

export type BoardTaxonBand = {
  taxonId: string;
  low: number;
  high: number;
  width: number;
  estimate: number | null;
  largestStratumId: string;
  largestLabel: string;
  largestHasSample: boolean;
  unsampledStrata: string[];
};

export type BoardVisitSummary = {
  visit: Visit;
  stage: VisitStage;
  outstandingReview: number;
  range: CoverageRange;
};

export type StationBoardRow = {
  quadratId: string;
  siteLabel: string;
  visitId: string;
  visitLabel: string;
  observedOn: string;
  marked: boolean;
  stage: VisitStage;
  outstandingReview: number;
  missingCells: number;
  rawRecords: number;
  range: CoverageRange | undefined;
  bands: BoardTaxonBand[];
  visits: BoardVisitSummary[];
  latestArchive?: {
    id: string;
    throughRevision: number;
    createdAt: string;
    range: CoverageRange;
    verification: ArchiveVerification;
  };
  archiveStale: boolean;
  alerts: BoardAlert[];
};

export type FieldBoard = {
  revision: number;
  stations: StationBoardRow[];
  stationCount: number;
  /** Taxon bands whose feasible interval is still open. */
  openBands: number;
  /** Stations where the largest-area layer lacks a sample for at least one taxon. */
  largestLayerMissing: number;
  attentionAlerts: number;
};

function latestVisit(plan: SurveyPlan, quadratId: string, preferredId?: string): Visit | undefined {
  const visits = plan.visits.filter((visit) => visit.quadratId === quadratId);
  if (preferredId) {
    const preferred = visits.find((visit) => visit.id === preferredId);
    if (preferred) return preferred;
  }
  return [...visits].sort((a, b) =>
    a.observedOn.localeCompare(b.observedOn) || a.id.localeCompare(b.id))[visits.length - 1];
}

function toBand(taxon: SpeciesRange): BoardTaxonBand {
  return {
    taxonId: taxon.taxonId,
    low: taxon.low,
    high: taxon.high,
    width: taxon.width,
    estimate: taxon.estimate,
    largestStratumId: taxon.largestStratumId,
    largestLabel: taxon.largestLabel,
    largestHasSample: taxon.largestHasSample,
    unsampledStrata: taxon.unsampledStrata,
  };
}

function latestArchiveFor(state: Snapshot, visitId: string) {
  const archives = state.archives.filter((archive) => archive.coverage.visitId === visitId);
  return archives.reduce<Snapshot['archives'][number] | undefined>((previous, archive) =>
    !previous || archive.throughRevision > previous.throughRevision ? archive : previous, undefined);
}

function newerVisitEntries(state: Snapshot, visitId: string, throughRevision: number): number {
  return state.rows.filter((row) => row.revision > throughRevision
    && (row.event.kind === 'observation' || row.event.kind === 'decision' || row.event.kind === 'area')
    && row.event.data.visitId === visitId).length;
}

/** Board row for one station (quadrat), anchored at the chosen or latest visit. */
export function stationBoard(
  plan: SurveyPlan, state: Snapshot, quadratId: string, visitId?: string,
): StationBoardRow {
  const quadrat = plan.quadrats.find((item) => item.id === quadratId);
  if (!quadrat) throw new Error(`Unknown quadrat: ${quadratId}`);
  const visit = latestVisit(plan, quadratId, visitId);
  const visits = plan.visits.filter((item) => item.quadratId === quadratId);
  const progress = visit ? inspectProgress(plan, state, visit.id) : undefined;

  const visitSummaries: BoardVisitSummary[] = visits.map((item) => {
    const itemProgress = inspectProgress(plan, state, item.id);
    return {
      visit: item,
      stage: itemProgress.stage,
      outstandingReview: itemProgress.outstandingReview,
      range: calculateCoverageRange(plan, item.id, state.observations, state.decisions, state.areas),
    };
  });

  const range = visit
    ? calculateCoverageRange(plan, visit.id, state.observations, state.decisions, state.areas)
    : undefined;
  const bands = range ? range.species.map(toBand) : [];
  const alerts: BoardAlert[] = [];

  if (visit) {
    for (const band of bands) {
      if (band.largestHasSample === false) {
        alerts.push({
          code: 'largest-stratum-unsampled',
          severity: 'attention',
          taxonId: band.taxonId,
          stratumIds: [band.largestStratumId],
          message: `The largest layer (${band.largestLabel}) has no effective ${band.taxonId} sample; its area still belongs to the station and the range stays open.`,
        });
      } else if (band.width > 1e-9) {
        alerts.push({
          code: 'open-range',
          severity: 'advisory',
          taxonId: band.taxonId,
          stratumIds: band.unsampledStrata,
          message: `${band.taxonId} cover can still range ${band.low.toFixed(1)}–${band.high.toFixed(1)}% while ${band.unsampledStrata.join(', ')} lack effective samples.`,
        });
      }
    }
    if ((progress?.outstandingReview ?? 0) > 0) {
      alerts.push({
        code: 'disputed-readings',
        severity: 'attention',
        message: `${progress!.outstandingReview} cell(s) have unresolved disagreements; a reading leaving the effective set widens the range.`,
      });
    }
  } else {
    alerts.push({ code: 'no-visit', severity: 'advisory', message: 'No scheduled visit for this station.' });
  }

  const filed = visit ? latestArchiveFor(state, visit.id) : undefined;
  let archiveStale = false;
  let latestArchive: StationBoardRow['latestArchive'];
  if (filed) {
    const verification = verifyArchive(filed);
    archiveStale = newerVisitEntries(state, filed.coverage.visitId, filed.throughRevision) > 0;
    latestArchive = {
      id: filed.id,
      throughRevision: filed.throughRevision,
      createdAt: filed.createdAt,
      range: filed.range ?? verification.range,
      verification,
    };
    if (archiveStale) {
      alerts.push({
        code: 'filed-before-new-evidence',
        severity: 'advisory',
        message: `Filed report ${filed.id} predates new readings, reviews or area adjustments; the filed caliber stays frozen.`,
      });
    }
    if (!verification.coverageMatches || !verification.rangeMatches) {
      alerts.push({
        code: 'archive-mismatch',
        severity: 'attention',
        message: `Filed report ${filed.id} no longer reproduces from its saved inputs.`,
      });
    }
  }

  return {
    quadratId,
    siteLabel: quadrat.label,
    visitId: visit?.id ?? '',
    visitLabel: visit?.label ?? 'No visit',
    observedOn: visit?.observedOn ?? '',
    marked: progress?.marked ?? false,
    stage: progress?.stage ?? 'unmarked',
    outstandingReview: progress?.outstandingReview ?? 0,
    missingCells: progress?.remaining ?? 0,
    rawRecords: progress?.rawRecords ?? 0,
    range,
    bands,
    visits: visitSummaries,
    ...(latestArchive ? { latestArchive } : {}),
    archiveStale,
    alerts,
  };
}

/**
 * Project the current accepted-area ranges for every station. Pure and cheap
 * enough to recompute on every dashboard refresh after a batch commit.
 */
export function fieldBoard(plan: SurveyPlan, state: Snapshot, query: BoardQuery = {}): FieldBoard {
  const stations = plan.quadrats.map((quadrat) => stationBoard(plan, state, quadrat.id, query.visitId));
  return {
    revision: state.revision,
    stations,
    stationCount: stations.length,
    openBands: stations.reduce((total, row) => total + row.bands.filter((band) => band.width > 1e-9).length, 0),
    largestLayerMissing: stations.filter((row) => row.bands.some((band) => !band.largestHasSample)).length,
    attentionAlerts: stations.reduce((total, row) => total + row.alerts.filter((alert) => alert.severity === 'attention').length, 0),
  };
}
