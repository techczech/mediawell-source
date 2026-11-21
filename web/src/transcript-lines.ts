// A transcript as lines a person can follow and click. Accepts what MultiWell holds or a person links: the
// library's "[mm:ss] text" lines, WebVTT and SRT cues, and plain "mm:ss text" lines. Text without any time is kept
// as untimed lines (shown, not clickable). Everything is returned as plain strings; nothing is interpreted as markup.
export type TranscriptLine = { at: number | null; speaker: string | null; text: string };

const MAX_SECONDS = 31_536_000;
const seconds = (hours: string | undefined, minutes: string, whole: string) => Number(hours ?? 0) * 3600 + Number(minutes) * 60 + Number(whole);
const CUE = /^(?:(\d{1,3}):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?\s+-->\s+/;
const BRACKET = /^\[(?:(\d{1,3}):)?(\d{1,2}):(\d{2})\]\s*(.*)$/;
const PLAIN = /^(?:(\d{1,3}):)?(\d{1,2}):(\d{2})\s+(\S.*)$/;
const SPEAKER = /^([A-Z][\p{L}\p{N} .'’-]{0,30}):\s+(\S.*)$/u;

function line(at: number | null, raw: string): TranscriptLine | null {
  const text = raw.trim();
  if (!text) return null;
  const speaker = at !== null ? SPEAKER.exec(text) : null;
  return { at: at !== null && at <= MAX_SECONDS ? at : null, speaker: speaker ? speaker[1] : null, text: speaker ? speaker[2] : text };
}

export function parseTranscript(body: string): TranscriptLine[] {
  const webvtt = /^WEBVTT(?:\s|$)/.test(body);
  const rows = body.replace(/\r\n?/g, '\n').split('\n');
  const out: TranscriptLine[] = [];
  let timed = false, cue: { at: number; text: string[] } | null = null;
  const flush = () => { if (cue) { const made = line(cue.at, cue.text.join(' ')); if (made) out.push(made); cue = null; } };
  for (const raw of rows) {
    const row = raw.trim();
    const timing = CUE.exec(row);
    if (timing) { flush(); timed = true; cue = { at: seconds(timing[1], timing[2], timing[3]) + Number((timing[4] ?? '').padEnd(3, '0')) / 1000, text: [] }; continue; }
    if (cue) { if (!row) flush(); else if (webvtt || !/^\d+$/.test(row) || cue.text.length) cue.text.push(row); continue; }
    if (/^(WEBVTT|NOTE|STYLE|REGION)\b/.test(row)) continue;
    const mark = BRACKET.exec(row) ?? PLAIN.exec(row);
    if (mark) { timed = true; const made = line(seconds(mark[1], mark[2], mark[3]), mark[4]); if (made) out.push(made); continue; }
    if (!row || /^\d+$/.test(row)) continue;
    // Once times are present, an untimed row continues the line above it.
    if (timed && out.length) out[out.length - 1].text += ' ' + row;
    else { const made = line(null, row); if (made) out.push(made); }
  }
  flush();
  return out;
}

/** Index of the line being spoken at `time`: the last timed line that has started. -1 before the first. */
export function currentLine(lines: readonly TranscriptLine[], time: number): number {
  let found = -1;
  for (let i = 0; i < lines.length; i++) { const at = lines[i].at; if (at === null) continue; if (at <= time + 0.25) found = i; else break; }
  return found;
}
