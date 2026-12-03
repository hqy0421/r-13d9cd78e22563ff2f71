// Barrel for the measured-area + coverage-range feature. The canonical
// implementation lives in `./area` (area records and accepted-area resolution)
// and `./range` (whole-quadrat feasible intervals).
export * from './area';
export {
  calculateCoverageRange,
  calculateTaxonRange,
  coverageRange,
  calculateAreaCoverageRange,
  calculateAreaRange,
  computeCoverageRange,
  areaCoverageRange,
  calculateCoverageInterval,
  calculateFeasibleRange,
  calculateWholeQuadratRange,
  coverageInterval,
  rangeForTaxon,
  getTaxonRange,
  taxonCoverageRange,
  computeTaxonRange,
  findTaxonRange,
  formatRange,
} from './range';
export type {
  CoverageRange,
  SpeciesRange,
  VisitRangeReport,
  TaxonRange,
  RangeReport,
  StratumRange,
  RangeSample,
  RangeAreaInput,
} from './range';
export { fieldBoard, stationBoard } from './board';
export type { FieldBoard, StationBoardRow, BoardQuery, BoardAlert, BoardTaxonBand, BoardVisitSummary } from './board';
