import { visitLayout, type SurveyPlan } from '../design/plan';
import type { Observation } from '../observations/readings';
import { evaluateVisit, type Decision } from '../review/decisions';
import {
  resolveAreaBasis,
  type AreaMeasurement,
  type AreaSlice,
  type AreaSource,
  type ResolvedArea,
} from './area';

export type RangeSample = { cellId: string; observationId: string; percent: number };

/** One stratum's contribution to the whole-quadrat feasible cover interval. */
export type StratumRange = {
  stratumId: string;
  label: string;
  weight: number;
  area: number;
  areaSource: AreaSource;
  measurementId?: string;
  /** Share of the station's total accepted area, 0..1. */
  share: number;
  /** True when the stratum has at least one effective sample for this taxon. */
  hasSample: boolean;
  sampleCount: number;
  /** Mean cover over the stratum's effective samples, or null when unsampled. */
  mean: number | null;
  samples: RangeSample[];
  /** Lower bound contribution to whole-quadrat cover, in percentage points. */
  low: number;
  /** Upper bound contribution to whole-quadrat cover, in percentage points. */
  high: number;
};

/** The feasible cover range for one target taxon across the whole quadrat. */
export type SpeciesRange = {
  taxonId: string;
  /** Minimum possible whole-quadrat cover percent (unsampled layers contribute 0). */
  low: number;
  /** Maximum possible whole-quadrat cover percent (unsampled layers may be 100%). */
  high: number;
  /** Interval width in percentage points; shrinks when a layer gains a sample. */
  width: number;
  /** Area-weighted mean over sampled layers, renormalized over sampled area. Null with no samples. */
  estimate: number | null;
  /** Alias of `estimate` for callers that name the central point estimate `point`. */
  point: number | null;
  /** Midpoint of the feasible interval; null when the interval is entirely unconstrained? Never: always numeric. */
  midpoint: number;
  totalArea: number;
  sampledArea: number;
  unsampledArea: number;
  unsampledStrata: string[];
  /** The layer with the largest accepted area — it always stays in the station total. */
  largestStratumId: string;
  largestLabel: string;
  largestArea: number;
  largestHasSample: boolean;
  strata: StratumRange[];
};

/** Whole-visit area-range report, one row per target taxon. */
export type CoverageRange = {
  visitId: string;
  totalArea: number;
  /** Aggregate provenance of the area basis: uniform source or `mixed`. */
  areaSource: AreaSource | 'mixed';
  species: SpeciesRange[];
  /** Alias kept for narrative callers that read `report.taxa`. */
  taxa: SpeciesRange[];
};

/** Aliases for callers that name the report after its question. */
export type VisitRangeReport = CoverageRange;
export type TaxonRange = SpeciesRange;
export type RangeReport = CoverageRange;

export type RangeAreaInput = readonly (AreaMeasurement | AreaSlice)[] | undefined;

/**
 * Calculate the possible cover range for every target taxon of a visit using
 * the currently accepted stratum areas.
 *
 * For a sampled layer the effective sample mean is treated as its known cover
 * (sample validity comes from the same review evaluation as the point report,
 * so a reading that exits through a reopened dispute removes the layer's
 * sample and widens the band again). An unsampled layer keeps its full area in
 * the quadrat denominator and may hold any cover in [0, 100]; it is never
 * turned into a zero. The interval is therefore
 *
 *   low  = Σ_sampled (area_i / totalArea) * mean_i
 *   high = low + Σ_unsampled (area_i / totalArea) * 100
 *
 * Adding a late effective sample to a previously unsampled layer moves that
 * layer from the uncertainty band into the known sum and narrows the interval.
 */
export function calculateCoverageRange(
  plan: SurveyPlan,
  visitId: string,
  observations: readonly Observation[],
  decisions: readonly Decision[],
  areas?: RangeAreaInput,
): CoverageRange {
  const { quadrat, cells } = visitLayout(plan, visitId);
  const review = evaluateVisit(plan, visitId, observations, decisions);
  const effective = new Map(
    review.flatMap(({ cellId, effective: entry }) => (entry ? [[cellId, entry] as const] : [])),
  );
  const basis = resolveAreaBasis(plan, visitId, areas);
  const totalArea = basis.reduce((total, layer) => total + layer.area, 0);
  if (!Number.isFinite(totalArea) || totalArea <= 0) {
    throw new Error('The visit stratum areas must sum to a positive area.');
  }
  const largest = [...basis].sort((a, b) => b.area - a.area || a.stratumId.localeCompare(b.stratumId))[0]!;

  const species = plan.targetTaxa.map((taxonId): SpeciesRange => {
    const strata = basis.map((layer): StratumRange => {
      const layerCells = cells.filter((cell) => cell.stratumId === layer.stratumId);
      const samples: RangeSample[] = layerCells.flatMap(({ id: cellId }) => {
        const entry = effective.get(cellId);
        const reading = entry?.readings.find((item) => item.taxonId === taxonId);
        return entry && reading ? [{ cellId, observationId: entry.id, percent: reading.percent }] : [];
      });
      const sum = samples.reduce((total, row) => total + row.percent, 0);
      const mean = samples.length > 0 ? sum / samples.length : null;
      const share = layer.area / totalArea;
      const hasSample = mean !== null;
      return {
        stratumId: layer.stratumId,
        label: layer.label,
        weight: layer.weight,
        area: layer.area,
        areaSource: layer.source,
        ...(layer.measurementId ? { measurementId: layer.measurementId } : {}),
        share,
        hasSample,
        sampleCount: samples.length,
        mean,
        samples,
        low: hasSample ? share * (mean ?? 0) : 0,
        high: hasSample ? share * (mean ?? 0) : share * 100,
      };
    });

    const low = strata.reduce((total, layer) => total + layer.low, 0);
    const high = strata.reduce((total, layer) => total + layer.high, 0);
    const sampledArea = strata.reduce((total, layer) => total + (layer.hasSample ? layer.area : 0), 0);
    const unsampledArea = totalArea - sampledArea;
    const estimate = sampledArea > 0
      ? strata.reduce((total, layer) => total + (layer.hasSample ? (layer.mean ?? 0) * layer.area : 0), 0)
        / sampledArea
      : null;
    const largestRow = strata.find((layer) => layer.stratumId === largest.stratumId);
    return {
      taxonId,
      low,
      high,
      width: high - low,
      estimate,
      point: estimate,
      midpoint: (low + high) / 2,
      totalArea,
      sampledArea,
      unsampledArea,
      unsampledStrata: strata.filter((layer) => !layer.hasSample).map((layer) => layer.stratumId),
      largestStratumId: largest.stratumId,
      largestLabel: largest.label,
      largestArea: largest.area,
      largestHasSample: largestRow?.hasSample ?? false,
      strata,
    };
  });

  const sources = new Set<AreaSource>(basis.map((layer) => layer.source));
  const areaSource: CoverageRange['areaSource'] = sources.size === 1 ? [...sources][0]! : 'mixed';
  return { visitId, totalArea, areaSource, species, taxa: species };
}

/** Range for a single target taxon; throws for a taxon outside the plan. */
export function calculateTaxonRange(
  plan: SurveyPlan,
  visitId: string,
  taxonId: string,
  observations: readonly Observation[],
  decisions: readonly Decision[],
  areas?: RangeAreaInput,
): SpeciesRange {
  const report = calculateCoverageRange(plan, visitId, observations, decisions, areas);
  const taxon = report.species.find((item) => item.taxonId === taxonId);
  if (!taxon) throw new Error(`Unknown target taxon: ${taxonId}`);
  return taxon;
}

// Descriptive aliases for callers that use the feature vocabulary directly.
export const coverageRange = calculateCoverageRange;
export const calculateAreaCoverageRange = calculateCoverageRange;
export const calculateAreaRange = calculateCoverageRange;
export const computeCoverageRange = calculateCoverageRange;
export const areaCoverageRange = calculateCoverageRange;
export const calculateCoverageInterval = calculateCoverageRange;
export const calculateFeasibleRange = calculateCoverageRange;
export const calculateWholeQuadratRange = calculateCoverageRange;
export const coverageInterval = calculateCoverageRange;

// Single-taxon aliases.
export const rangeForTaxon = calculateTaxonRange;
export const getTaxonRange = calculateTaxonRange;
export const taxonCoverageRange = calculateTaxonRange;
export const computeTaxonRange = calculateTaxonRange;

export function findTaxonRange(report: CoverageRange, taxonId: string): SpeciesRange | undefined {
  return report.species.find((item) => item.taxonId === taxonId) ?? report.taxa.find((item) => item.taxonId === taxonId);
}

/** Human-readable band, e.g. `38.5–68.5%`; collapses to one value when narrowed. */
export function formatRange(
  taxon: { low: number; high: number; width: number }, digits = 1,
): string {
  const fmt = (value: number) => value.toFixed(digits);
  if (taxon.width <= 10 ** -digits / 2) return `${fmt(taxon.low)}%`;
  return `${fmt(taxon.low)}–${fmt(taxon.high)}%`;
}

export type { ResolvedArea };
