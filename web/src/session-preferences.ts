export type Preferences = { dark: boolean; dimensions: number; includeFrames: boolean; bindings: Record<string, string> };
export type PreferenceChange = { key: keyof Preferences; before: unknown; after: unknown; at: string };
export type PreferenceSnapshot = { prefs: Preferences; history: PreferenceChange[] };
export const defaultPreferences = (): PreferenceSnapshot => ({ prefs: { dark: false, dimensions: 768, includeFrames: true, bindings: {} }, history: [] });
export function supportedShortcutKey(key:string){return (Array.from(key).length===1&&!/\p{C}/u.test(key))||/^(?:enter|escape|tab|backspace|delete|insert|home|end|pageup|pagedown|arrowup|arrowdown|arrowleft|arrowright|f(?:[1-9]|1[0-9]|2[0-4]))$/.test(key)}
