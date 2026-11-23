import { useState } from 'react';
import type { OfferedModel, TaskSpec } from './tasks-api';

type ModelRef = TaskSpec['model'];
const keyOf = (model: ModelRef) => `${model.source}:${model.id}`;
const SOURCE_NAMES: Record<string, string> = {
  'mlx-recognition': 'MLX-VLM', lmstudio: 'LM Studio', ollama: 'Ollama', polyscriptor: 'Polyscriptor',
};

export function ReadTextModelPicker({ offers, model, change, unavailableName }: {
  offers: OfferedModel[]; model: ModelRef; change: (model: ModelRef) => void; unavailableName: string;
}) {
  const [wanted, setWanted] = useState('');
  const chosen = offers.find(offer => keyOf(offer) === keyOf(model));
  const connections = new Map(offers.flatMap(offer => offer.recognition_connection
    ? [[offer.recognition_connection.id, offer.recognition_connection] as const] : []));
  const connection = chosen?.recognition_connection?.id ?? (connections.has(wanted) ? wanted : '');
  const visible = offers.filter(offer => (offer.recognition_connection?.id ?? '') === connection);
  return <>
    {connections.size > 0 && <label>Connection<select value={connection} onChange={event => {
      setWanted(event.target.value);
      change({ source: '', id: '' });
    }}>
      <option value="">Models on this Mac</option>
      {[...connections.values()].map(row => <option key={row.id} value={row.id}>{row.label} · Polyscriptor</option>)}
    </select></label>}
    <label>Model<select value={keyOf(model)} onChange={event => {
      const offer = visible.find(row => keyOf(row) === event.target.value);
      if (offer) change({ source: offer.source, id: offer.id });
    }}>
      <option value=":" disabled>Choose a local model</option>
      {!!model.id && !chosen && <option value={keyOf(model)}>{unavailableName}</option>}
      {visible.map(offer => <option key={keyOf(offer)} value={keyOf(offer)} disabled={!!offer.recognition_connection && !!offer.issue}>
        {offer.name} · {offer.recognition_connection?.engine ?? SOURCE_NAMES[offer.source] ?? offer.source} · this Mac{offer.issue ? ` · ${offer.issue}` : ''}
      </option>)}
    </select></label>
    {chosen?.recognition_connection && <p>{['Full pages', ...chosen.recognition_connection.material, ...chosen.recognition_connection.scripts].join(' · ')}</p>}
  </>;
}
