import { useState } from 'react';
import { Share, Text, View } from 'react-native';
import type { Coverage } from '../coverage/summary';
import type { CoverageRange } from '../coverage/range';
import { formatRange } from '../coverage/range';
import type { Snapshot, SurveyJournal } from '../journal/survey';
import { Action, Panel, Picker } from './controls';
import { ui } from './theme';

function percent(value: number | null) {
  return value == null ? 'No estimate' : `${value.toFixed(1)}%`;
}

function RangeView({ range }: { range: CoverageRange }) {
  return <View style={ui.separator}>
    <Text style={ui.bold}>Whole-quadrat possible range · area basis: {range.areaSource}</Text>
    {range.species.map((taxon) => <View key={taxon.taxonId} style={ui.stack}>
      <Text style={ui.text}>
        {taxon.taxonId} · {formatRange(taxon)}
        {taxon.estimate == null ? '' : ` · area-weighted estimate ${taxon.estimate.toFixed(1)}%`}
      </Text>
      {taxon.strata.map((layer) => <Text key={layer.stratumId} style={ui.text}>
        {layer.label} · {layer.area} area ({(layer.share * 100).toFixed(0)}% of station) · {layer.areaSource}
        {' · '}{layer.hasSample ? `${layer.sampleCount} sample${layer.sampleCount === 1 ? '' : 's'}, mean ${percent(layer.mean)}` : 'no effective sample — kept as unknown'}
      </Text>)}
      {taxon.unsampledStrata.length > 0 && <Text style={ui.notice}>
        Missing layers are not zero: their area can add up to {taxon.unsampledArea.toFixed(1)} area units of cover.
      </Text>}
      <Text style={ui.text}>
        Largest layer {taxon.largestLabel} ({taxon.largestArea}) · {taxon.largestHasSample ? 'sampled' : 'unsampled'}
      </Text>
    </View>)}
  </View>;
}

function CoverageView({ coverage, range }: { coverage: Coverage; range?: CoverageRange }) {
  return <>
    <Text style={ui.bold}>{coverage.effectiveCells} of {coverage.plannedCells} planned cells effective</Text>
    <Text style={ui.text}>Missing · {coverage.missingCells.join(', ') || 'none'}</Text>
    <Text style={ui.text}>Unresolved · {coverage.unresolvedCells.join(', ') || 'none'}</Text>
    {coverage.species.map((species) => <View key={species.taxonId} style={ui.separator}>
      <Text style={ui.bold}>{species.taxonId} · {percent(species.percent)}</Text>
      {species.strata.map((layer) => <Text key={layer.stratumId} style={ui.text}>
        {layer.stratumId} · {layer.samples.length} cells · {percent(layer.mean)} · weight {layer.weight}
      </Text>)}
    </View>)}
    {range && <RangeView range={range} />}
  </>;
}

export function ReportingScreen({ visitId, journal, state, busy, onSave, onError }: {
  visitId: string; journal: SurveyJournal; state: Snapshot; busy: boolean;
  onSave: () => void; onError: (message: string) => void;
}) {
  const [archiveId, setArchive] = useState<string>();
  const archives = state.archives.filter((item) => item.coverage.visitId === visitId);
  const selected = archives.find((item) => item.id === archiveId);
  const coverage = journal.coverage(state, visitId);
  const range = journal.coverageRange(state, visitId);
  const hasReadings = state.observations.some((entry) => entry.visitId === visitId);

  async function share() {
    if (!selected) return;
    try {
      await Share.share({ message: JSON.stringify(selected, null, 2) });
    } catch (error) {
      onError(error instanceof Error ? error.message : 'Unable to open the share sheet.');
    }
  }

  return <>
    <Text style={ui.title}>Coverage and evidence</Text>
    <Panel>
      <Text style={ui.subtitle}>Current visit estimate</Text>
      <CoverageView coverage={coverage} range={range} />
      <Action label="Archive this visit" disabled={busy || !hasReadings} onPress={onSave} />
    </Panel>
    <Panel>
      <Text style={ui.subtitle}>Saved evidence</Text>
      {archives.length === 0 ? <Text style={ui.text}>No archives for this visit yet.</Text>
        : <Picker label="Open archive" choices={archives.map((item) => ({ id: item.id, label: item.id }))}
          value={archiveId} onChange={setArchive} />}
      {selected && <>
        <Text style={ui.text}>{selected.createdAt} · through revision {selected.throughRevision}</Text>
        <Text style={ui.text}>{selected.origin.id} · {selected.observations.length} raw readings · {selected.decisions.length} decisions · {selected.areas.length} area measurements</Text>
        <CoverageView coverage={selected.coverage} range={selected.range} />
        <Action label="Share evidence JSON" onPress={() => { void share(); }} />
      </>}
    </Panel>
  </>;
}
