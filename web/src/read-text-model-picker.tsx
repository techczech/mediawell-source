import { useState } from 'react';
import type { OfferedModel, TaskSpec } from './tasks-api';

type ModelRef = TaskSpec['model'];
const keyOf = (model: ModelRef) => `${model.source}:${model.id}`;
const SOURCE_NAMES: Record<string, string> = {
  'mlx-recognition': 'MLX-VLM', lmstudio: 'LM Studio', ollama: 'Ollama', polyscriptor: 'Polyscriptor', transkribus: 'Transkribus',
};

export function ReadTextModelPicker({ offers, model, change, unavailableName }: {
  offers: OfferedModel[]; model: ModelRef; change: (model: ModelRef) => void; unavailableName: string;
}) {
  const [wanted, setWanted] = useState('');
  const chosen = offers.find(offer => keyOf(offer) === keyOf(model));
  const connectionOf = (offer: OfferedModel) => offer.recognition_connection?.id ?? (offer.runs === 'leaves-this-mac' ? offer.source : '');
  const connections = new Map(offers.filter(offer => connectionOf(offer)).map(offer => [
    connectionOf(offer), {
      label: offer.recognition_connection
        ? offer.source === 'polyscriptor' ? `${offer.recognition_connection.label} · Polyscriptor` : offer.recognition_connection.label
        : offer.provider ?? offer.source,
      remote: offer.runs === 'leaves-this-mac',
    },
  ]));
  const connection = chosen ? connectionOf(chosen) : connections.has(wanted) ? wanted : '';
  const visible = offers.filter(offer => connectionOf(offer) === connection);
  return <>
    {connections.size > 0 && <label>Connection<select value={connection} onChange={event => {
      setWanted(event.target.value);
      change({ source: '', id: '' });
    }}>
      <option value="">Models on this Mac</option>
      {[...connections].map(([id, row]) => <option key={id} value={id}>{row.label}{row.remote ? ' · Leaves this Mac' : ''}</option>)}
    </select></label>}
    <label>Model<select value={keyOf(model)} onChange={event => {
      const offer = visible.find(row => keyOf(row) === event.target.value);
      if (offer) change({ source: offer.source, id: offer.id });
    }}>
      <option value=":" disabled>Choose a model</option>
      {!!model.id && !chosen && <option value={keyOf(model)}>{unavailableName}</option>}
      {visible.map(offer => <option key={keyOf(offer)} value={keyOf(offer)} disabled={!!offer.recognition_connection && !!offer.issue}>
        {offer.name} · {offer.recognition_connection?.engine ?? SOURCE_NAMES[offer.source] ?? offer.source} · {offer.runs === 'this-mac' ? 'this Mac' : 'Leaves this Mac'}{offer.issue ? ` · ${offer.issue}` : ''}
      </option>)}
    </select></label>
    {chosen?.recognition_connection && <p>{['Full pages', ...chosen.recognition_connection.material, ...chosen.recognition_connection.scripts].join(' · ')}</p>}
  </>;
}
