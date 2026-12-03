// Coverage domain barrel: the original point coverage, the measured-area
// whole-quadrat feasible range, the multi-station board and archive audit.
export { calculateCoverage } from './summary';
export type { Coverage, SpeciesCoverage, StratumCoverage } from './summary';

export * from './areas';

export { assembleArchive, reproduceArchive, verifyArchive, sameJournalJson } from './archive';
export type { Archive, ArchiveVerification } from './archive';

export { campaignRollup, effortForVisits } from './dashboard';
export type {
  CampaignRollup,
  CampaignVisit,
  CampaignFilter,
  SurveyMetric,
  FieldEffort,
} from './dashboard';
