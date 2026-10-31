import type { Registry, MenuDecl } from '@app-patterns/commands';
import type { Schema, SettingsState, CommandsAdapter } from '@app-patterns/settings';
export type ShellContext = { selected: boolean; available: string[]; disabled?: Record<string, string> };
export const registry: Registry<string, ShellContext>;
export const menus: MenuDecl<string>[];
export const schema: Schema;
export const windowSchema: Schema;
export const commandAdapter: CommandsAdapter;
export function values(state: SettingsState): { dark: boolean; dimensions: number; includeFrames: boolean; inference_mode: 'local' | 'remote'; remote_url: string; remote_consent: boolean; transcription_route:'inherit'|'local'|'worker'|'ollama'; embedding_route:'inherit'|'local'|'worker'|'ollama'; generation_route:'inherit'|'local'|'worker'|'ollama'; transcription_consent:boolean; embedding_consent:boolean; generation_consent:boolean; ollama_url:string; ollama_model:string; ollama_digest:string };
export function settingsWriteRule(input: { before: SettingsState; next: SettingsState }): { reject: string } | undefined;
export function workerAddress(value: string): string | null;
export function normaliseWorkerAddress(value: string): string;
export function legacyChord(value: string): string;
export type ContentVerb = 'research/search' | 'research/operations' | 'research/results/{id}' | 'research/results/{id}/markdown' | 'research/results/{id}/control' | 'recordings/{id}/source' | 'desktop/import/analyse' | 'desktop/import/preview' | 'desktop/import' | 'desktop/import/cancel' | 'desktop/process' | 'desktop/export' | 'browse/associations' | 'browse/associations/remove';
export const contentVerbs: Record<string, ContentVerb>;
export const commandKinds: Record<string, { kind: string; verb?: string; reason?: string }>;

export function makeCommandContext(input: {available: string[]; selected: boolean; query: string; busy: boolean; desktop?: any; extraDisabled?: Record<string, string>}): ShellContext;

export const inferenceKeys: string[];
