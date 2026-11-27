import { useState } from 'react';
import type { OfferedModel, TaskSpec, WithheldModel } from './tasks-api';

type ModelRef = TaskSpec['model'];
const keyOf = (model: ModelRef) => `${model.source}:${model.id}`;
const SOURCE_NAMES: Record<string, string> = {
  'mlx-recognition': 'MLX-VLM', lmstudio: 'LM Studio', ollama: 'Ollama', polyscriptor: 'Polyscriptor', transkribus: 'Transkribus',
};

export function ReadTextModelPicker({ offers, model, change, unavailableName, withheld, localOnlyLocked }: {
  offers: OfferedModel[]; withheld: WithheldModel[]; localOnlyLocked?: boolean; model: ModelRef; change: (model: ModelRef) => void; unavailableName: string;
}) {
  const [wanted, setWanted] = useState<string | null>(null);
  const chosen = offers.find(offer => keyOf(offer) === keyOf(model));
  const connectionOf = (offer: OfferedModel) => offer.recognition_connection?.id ?? (offer.runs === 'leaves-this-mac' ? offer.source : 'local');
  const connections = new Map(offers.map(offer => {
    const id = connectionOf(offer);
    return [id, {
      label: id === 'local' ? 'Models on this Mac' : offer.recognition_connection?.label ?? offer.provider ?? offer.source,
      remote: offer.runs === 'leaves-this-mac',
    }];
  }));
  const defaultConnection = connections.size === 1 && !connections.has('local') ? connections.keys().next().value : '';
  const connection = chosen ? connectionOf(chosen) : wanted && connections.has(wanted) ? wanted : defaultConnection ?? '';
  const visible = offers.filter(offer => connectionOf(offer) === connection);
  const withheldConnections = new Map(withheld.map(offer => [offer.connection.id, offer.connection.label]));
  const policy = localOnlyLocked ? 'this vault stays Local only' : 'this vault is Local only';
  return <>
    <label>Connection<select value={connection} onChange={event => {
      setWanted(event.target.value);
      change({ source: '', id: '' });
    }}>
      <option value="" disabled>Choose a connection</option>
      {[...connections].map(([id, row]) => <option key={id} value={id}>{row.label}{id === 'local' ? '' : row.remote ? ' · leaves this Mac' : ' · this Mac'}</option>)}
      {[...withheldConnections].map(([id, label]) => <option key={id} value={id} disabled>{label} · leaves this Mac — not offered while {policy}</option>)}
    </select></label>
    {withheldConnections.size > 0 && <p>{localOnlyLocked ? 'This vault stays Local only' : 'This vault is Local only'}, so {withheldConnections.size === 1
      ? '1 connection that leaves this Mac cannot be chosen here.' : `${withheldConnections.size} connections that leave this Mac cannot be chosen here.`}</p>}
    <label>Model<select value={keyOf(model)} disabled={!connection && !model.id} onChange={event => {
      const offer = visible.find(row => keyOf(row) === event.target.value);
      if (offer) change({ source: offer.source, id: offer.id });
    }}>
      <option value=":" disabled>{connection ? 'Choose a model' : 'Choose a connection first'}</option>
      {!!model.id && !chosen && <option value={keyOf(model)} disabled>{unavailableName}</option>}
      {visible.map(offer => <option key={keyOf(offer)} value={keyOf(offer)} disabled={!!offer.issue}>
        {offer.name} · {offer.recognition_connection?.engine ?? SOURCE_NAMES[offer.source] ?? offer.provider ?? offer.source}{offer.issue ? ` · ${offer.issue}` : ''}
      </option>)}
    </select></label>
    {chosen?.recognition_connection && <p>{['Reads full pages', ...chosen.recognition_connection.material, ...chosen.recognition_connection.scripts].join(' · ')}</p>}
  </>;
}
