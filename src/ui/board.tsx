import { useMemo, useState } from 'react';
import { Share, Text, TextInput, View } from 'react-native';
import type { SurveyPlan } from '../design/plan';
import { boardTable } from '../evidence/delimited';
import type { Snapshot, SurveyJournal } from '../journal/survey';
import { fieldBoard, type StationBoardRow } from '../coverage/board';
import { resolveAreaBasis, type AreaMeasurementDraft } from '../coverage/area';
import { formatRange } from '../coverage/range';
import { Action, Panel, Picker } from './controls';
import { ui } from './theme';

type Run = (operation: () => Promise<unknown>, success: string) => Promise<boolean>;

export function BoardScreen({ plan, state, journal, visitId, busy, onRun, onRefresh, onError }: {
  plan: SurveyPlan;
  state: Snapshot;
  journal: SurveyJournal;
  visitId: string;
  busy: boolean;
  onRun: Run;
  onRefresh: () => void;
  onError: (message: string) => void;
}) {
  const board = useMemo(() => fieldBoard(plan, state, { visitId }), [plan, state, visitId]);
  const shareBoard = () => {
    void Share.share({ message: boardTable(board) }).catch((error: unknown) =>
      onError(error instanceof Error ? error.message : 'Unable to share the board table.'));
  };
  return <>
    <Panel>
      <Text style={ui.title}>Field board</Text>
      <Text style={ui.text}>
        Current accepted areas and whole-quadrat possible ranges across {board.stationCount} stations.
        The board recomputes after every batch commit; missing layers stay in the area total as unknown.
      </Text>
      <Text style={ui.bold}>
        Revision {board.revision} · {board.openBands} open bands · {board.largestLayerMissing} stations with an unsampled largest layer · {board.attentionAlerts} attention alerts
      </Text>
      <View style={ui.row}>
        <Action label="Refresh board" onPress={onRefresh} />
        <Action label="Share board CSV" disabled={board.stations.length === 0} onPress={shareBoard} />
      </View>
    </Panel>
    {board.stations.map((station) => <StationCard key={station.quadratId} station={station} />)}
    <AreaBatchForm key={visitId} plan={plan} state={state} journal={journal} visitId={visitId}
      busy={busy} onRun={onRun} onError={onError} />
  </>;
}

function StationCard({ station }: { station: StationBoardRow }) {
  const filedBand = station.latestArchive?.range.species[0];
  return <Panel>
    <Text style={ui.subtitle}>{station.siteLabel} · {station.visitLabel}</Text>
    <Text style={ui.text}>{station.visitId} · {station.observedOn || 'no date'} · {station.stage}</Text>
    <Text style={ui.text}>
      {station.rawRecords} raw records · {station.outstandingReview} unresolved · {station.missingCells} cells still missing
      {station.marked ? ' · origin marked' : ' · origin missing'}
    </Text>
    {station.bands.map((band) => <View key={band.taxonId} style={ui.separator}>
      <Text style={ui.bold}>
        {band.taxonId} · possible {formatRange({ low: band.low, high: band.high, width: band.width }, 1)}
        {band.estimate == null ? '' : ` · estimate ${band.estimate.toFixed(1)}%`}
      </Text>
      <Text style={ui.text}>
        Largest layer {band.largestLabel} · {band.largestHasSample ? 'has a valid sample' : 'NO valid sample — its area still counts'}
      </Text>
      {band.unsampledStrata.length > 0 &&
        <Text style={ui.notice}>Unsampled layers: {band.unsampledStrata.join(', ')}</Text>}
    </View>)}
    {station.latestArchive && <Text style={ui.text}>
      Filed {station.latestArchive.id} · through #{station.latestArchive.throughRevision}
      {filedBand ? ` · filed ${formatRange(filedBand, 1)}` : ''}
      {station.latestArchive.verification.rangeMatches && station.latestArchive.verification.coverageMatches
        ? ' · reproduces from saved inputs' : ' · verification mismatch'}
    </Text>}
    {station.alerts.map((alert, index) => <Text key={`${alert.code}-${index}`}
      style={alert.severity === 'attention' ? ui.notice : ui.text}>
      {alert.code}: {alert.message}
    </Text>)}
  </Panel>;
}

function AreaBatchForm({ plan, state, journal, visitId, busy, onRun, onError }: {
  plan: SurveyPlan;
  state: Snapshot;
  journal: SurveyJournal;
  visitId: string;
  busy: boolean;
  onRun: Run;
  onError: (message: string) => void;
}) {
  const basis = useMemo(() => resolveAreaBasis(plan, visitId, state.areas), [plan, visitId, state.areas]);
  const observers = journal.roster.filter((member) => member.role === 'observer');
  const [measuredBy, setMeasuredBy] = useState(observers[0]?.id ?? 'mei');
  const [areas, setAreas] = useState<Record<string, string>>(() =>
    Object.fromEntries(basis.map((layer) => [layer.stratumId, String(layer.area)])));
  const [batchNote, setBatchNote] = useState('');

  async function submit() {
    const drafts: AreaMeasurementDraft[] = basis.flatMap((layer) => {
      const raw = (areas[layer.stratumId] ?? '').trim();
      if (!raw) return [];
      return [{ visitId, stratumId: layer.stratumId, area: raw, measuredBy, note: batchNote.trim() || undefined }];
    });
    if (drafts.length === 0) {
      onError('Enter at least one positive area for the batch.');
      return;
    }
    const revision = state.revision;
    const ok = await onRun(
      () => journal.recordAreas(revision, drafts),
      `Saved ${drafts.length} area measurement${drafts.length === 1 ? '' : 's'} as one batch.`,
    );
    if (ok) setBatchNote('');
  }

  return <Panel>
    <Text style={ui.subtitle}>Area adjustment batch · {visitId}</Text>
    <Text style={ui.text}>Edit the accepted area of each layer; submitting appends one atomic batch. Later values supersede earlier ones in the live board; filed archives keep their own slice.</Text>
    <Picker label="Measured by" choices={observers.map((member) => ({ id: member.id, label: member.name }))}
      value={measuredBy} onChange={setMeasuredBy} />
    {basis.map((layer) => <View key={layer.stratumId} style={ui.stack}>
      <Text style={ui.label}>{layer.label} · current {layer.area} ({layer.source})</Text>
      <TextInput accessibilityLabel={`Area for ${layer.stratumId}`} style={ui.input}
        keyboardType="decimal-pad" value={areas[layer.stratumId] ?? ''}
        onChangeText={(value) => setAreas((current) => ({ ...current, [layer.stratumId]: value }))}
        placeholder="Square metres" />
    </View>)}
    <TextInput accessibilityLabel="Batch note" style={ui.input} value={batchNote}
      onChangeText={setBatchNote} placeholder="Batch note (optional)" />
    <Action label={`Submit area batch (${basis.length} layers)`} disabled={busy}
      onPress={() => { void submit(); }} />
  </Panel>;
}
