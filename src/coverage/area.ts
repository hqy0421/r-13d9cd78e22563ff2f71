import { requiredById, visitLayout, type SurveyPlan, type Stratum } from '../design/plan';
import type { Origin } from '../marking/origin';
import { requireQualified, type Observer } from '../taxonomy/register';

/**
 * Where a visit's layer area comes from.
 * - `measured`: a field area measurement in the journal is the current accepted value.
 * - `planned`: the plan's configured `Stratum.area` is used.
 * - `weight`: no area figure exists, so the configured combine weight is used as
 *   a relative area share (the original reporting caliber).
 */
export type AreaSource = 'measured' | 'planned' | 'weight';

/**
 * An immutable field measurement of one stratum's area during one visit.
 * Area is stored in square metres and stays unit-agnostic in the range math:
 * only relative shares matter. Later measurements for the same visit and
 * stratum supersede earlier ones in live projections (journal order is
 * authoritative); archived reports keep the slice they were filed with.
 */
export type AreaMeasurement = {
  id: string;
  visitId: string;
  quadratId: string;
  stratumId: string;
  area: number;
  measuredBy: string;
  enteredAt: string;
  batchId: string;
  note?: string;
};

export type AreaMeasurementDraft = {
  visitId: string;
  stratumId: string;
  area: number | string;
  measuredBy: string;
  note?: string;
  batchId?: string;
};

/** A minimal area input accepted by the pure range calculator. */
export type AreaSlice = { stratumId: string; area: number };

export type ResolvedArea = {
  stratumId: string;
  label: string;
  weight: number;
  area: number;
  source: AreaSource;
  measurementId?: string;
  enteredAt?: string;
  batchId?: string;
};

export function parseArea(value: number | string): number {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error('A stratum area must be a positive number.');
    }
    return value;
  }
  const trimmed = value.trim();
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(trimmed)) {
    throw new Error('Enter a positive area in square metres.');
  }
  const area = Number(trimmed);
  if (!Number.isFinite(area) || area <= 0) {
    throw new Error('A stratum area must be a positive number.');
  }
  return area;
}

/**
 * Validate an area draft against the plan, origin and crew register and build
 * the immutable journal event data. Mirrors `recordObservation` gatekeeping.
 */
export function recordAreaMeasurement(
  plan: SurveyPlan, roster: readonly Observer[], origins: readonly Origin[],
  draft: AreaMeasurementDraft, id: string, enteredAt: string, batchId?: string,
): AreaMeasurement {
  const { visit, quadrat } = visitLayout(plan, draft.visitId);
  const stratum = requiredById(plan.strata, draft.stratumId, 'stratum');
  if (!quadrat.cells.some((cell) => cell.stratumId === stratum.id)) {
    throw new Error(`Stratum ${stratum.id} is not part of quadrat ${quadrat.id}.`);
  }
  const origin = origins.find((candidate) => candidate.quadratId === quadrat.id);
  if (!origin) throw new Error('Mark the quadrat origin before recording an area measurement.');
  requireQualified(roster, draft.measuredBy, 'observer', visit.observedOn);
  const area = parseArea(draft.area);
  const resolvedBatch = batchId ?? draft.batchId ?? id;
  const note = draft.note?.trim() ? draft.note.trim() : undefined;
  return {
    id, visitId: visit.id, quadratId: quadrat.id, stratumId: stratum.id, area,
    measuredBy: draft.measuredBy, enteredAt, batchId: resolvedBatch, ...(note ? { note } : {}),
  };
}

/** The strata that actually occur in a quadrat, in plan order. */
export function quadratStrata(plan: SurveyPlan, quadratId: string): Stratum[] {
  const quadrat = requiredById(plan.quadrats, quadratId, 'quadrat');
  return plan.strata.filter((stratum) => quadrat.cells.some((cell) => cell.stratumId === stratum.id));
}

function isMeasurement(value: AreaMeasurement | AreaSlice): value is AreaMeasurement {
  return typeof (value as AreaMeasurement).visitId === 'string'
    && typeof (value as AreaMeasurement).measuredBy === 'string';
}

/**
 * Resolve the currently accepted area for every stratum of a visit's quadrat.
 * Journal-order later measurements win per (visit, stratum); otherwise the
 * planned area is used, and finally the configured weight as a relative share.
 * Accepts full `AreaMeasurement` rows or plain `{ stratumId, area }` slices.
 */
export function resolveAreaBasis(
  plan: SurveyPlan, visitId: string, areas?: readonly (AreaMeasurement | AreaSlice)[],
): ResolvedArea[] {
  const { visit, quadrat } = visitLayout(plan, visitId);
  const layers = quadratStrata(plan, quadrat.id);
  const measurements = (areas ?? []).filter(isMeasurement).filter((item) => item.visitId === visit.id);
  const slices = (areas ?? []).filter((item): item is AreaSlice => !isMeasurement(item));

  const latest = new Map<string, AreaMeasurement>();
  for (const measurement of measurements) {
    if (layers.some((layer) => layer.id === measurement.stratumId)) {
      latest.set(measurement.stratumId, measurement); // later array entry wins
    }
  }
  const overrides = new Map<string, number>();
  for (const slice of slices) {
    if (layers.some((layer) => layer.id === slice.stratumId)) {
      overrides.set(slice.stratumId, parseArea(slice.area));
    }
  }

  return layers.map((stratum): ResolvedArea => {
    const measurement = latest.get(stratum.id);
    const override = overrides.get(stratum.id);
    if (measurement) {
      return {
        stratumId: stratum.id, label: stratum.label, weight: stratum.weight,
        area: measurement.area, source: 'measured', measurementId: measurement.id,
        enteredAt: measurement.enteredAt, batchId: measurement.batchId,
      };
    }
    if (override != null) {
      return { stratumId: stratum.id, label: stratum.label, weight: stratum.weight, area: override, source: 'measured' };
    }
    if (typeof stratum.area === 'number' && Number.isFinite(stratum.area) && stratum.area > 0) {
      return { stratumId: stratum.id, label: stratum.label, weight: stratum.weight, area: stratum.area, source: 'planned' };
    }
    return { stratumId: stratum.id, label: stratum.label, weight: stratum.weight, area: stratum.weight, source: 'weight' };
  });
}

/** Backwards-friendly alias used by callers that think of the basis as "accepted areas". */
export const acceptedAreas = resolveAreaBasis;

/** Vocabulary aliases for the stored area record. */
export type StratumArea = AreaMeasurement;
export type AreaRecord = AreaMeasurement;
export type MeasuredArea = AreaMeasurement;
export type StratumAreaDraft = AreaMeasurementDraft;
export const recordStratumArea = recordAreaMeasurement;
export const createAreaMeasurement = recordAreaMeasurement;
export const parseStratumArea = parseArea;

/** List every area adjustment for a visit in journal order with the winning flag. */
export function areaAdjustmentHistory(
  areas: readonly AreaMeasurement[], visitId: string,
): (AreaMeasurement & { superseded: boolean; current: boolean })[] {
  const visitAreas = areas.filter((item) => item.visitId === visitId);
  const latestByStratum = new Map<string, string>();
  for (const item of visitAreas) latestByStratum.set(item.stratumId, item.id);
  return visitAreas.map((item) => {
    const current = latestByStratum.get(item.stratumId) === item.id;
    return { ...item, current, superseded: !current };
  });
}
