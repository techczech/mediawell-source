import type { ReactNode } from 'react';
import { ArrowRight, HardDrive, Laptop } from 'lucide-react';

export function copySize(bytes: number) {
  const [unit, scale] = bytes >= 1e9 ? ['GB', 1e9] as const : bytes >= 1e6 ? ['MB', 1e6] as const : bytes >= 1e3 ? ['KB', 1e3] as const : ['bytes', 1] as const;
  return `${Number((bytes / scale).toFixed(1)).toLocaleString('en-GB')} ${unit}`;
}

export function CopySetup({ title, bytes, settings, destination, space, actions }: {
  title: string; bytes?: number; settings: () => void; destination?: ReactNode; space: ReactNode; actions: ReactNode;
}) {
  return <div className="kc-setup">
    <div className="kc-source">
      <h2 className="mw-name" title={title}>{title}</h2>
      <p data-part="why">The copy opens when the original disk is not connected. Your original files stay where they are.</p>
      <div className="kc-flow">
        <div><HardDrive aria-hidden="true" /><span><b>Original disk</b><span>Stays as it is</span></span></div>
        <ArrowRight aria-hidden="true" />
        <div><Laptop aria-hidden="true" /><span><b>Copy on this Mac</b>{bytes !== undefined && <span>{copySize(bytes)}</span>}</span></div>
      </div>
      <p data-part="where">Stored in MultiWell storage on this Mac. <button className="fo-textbtn" onClick={settings}>Change in Settings</button></p>
      {destination}
      <p className="kc-meta">New files added to the original are copied when you choose Update the copy.</p>
    </div>
    <aside className="kc-space" aria-label="Space on this Mac">
      <h3>Space on this Mac</h3>
      {space}
      {actions}
    </aside>
  </div>;
}

export function CopySpace({ needed, free, verb }: { needed: number; free: number; verb: 'Keep a copy' | 'Update the copy' }) {
  const maximum = Math.max(free, needed, 1);
  const short = free < needed;
  return <div className={`kc-capacity${short ? ' kc-low' : ''}`} data-part="space">
    <p role="status"><b>Needs {copySize(needed)}.</b> {copySize(free)} is free on this Mac.{short && ` ${verb} is unavailable until space is free.`}</p>
    {[['Free', free], ['Needs', needed]].map(([label, value]) => <div className="kc-bar" key={label} aria-hidden="true">
      <span>{label}</span><span className="kc-track"><span style={{ width: `${Number(value) / maximum * 100}%` }} /></span><span>{copySize(Number(value))}</span>
    </div>)}
  </div>;
}
