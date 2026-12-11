// The example vaults that ship with the app. One is open at a time; the native record names which.
export type ExampleKind='teaching'|'newspaper';
export const EXAMPLE_VAULTS: { kind: ExampleKind; name: string; short: string }[]=[
  { kind: 'teaching',name: 'Synthetic teaching example',short: 'synthetic teaching example' },
  { kind: 'newspaper',name: 'Old newspaper photographs, 1890–1946',short: 'old newspaper photographs' },
];
/** The name of an example for its card and label; a record from before there were two is the teaching example. */
export const exampleName=(kind: ExampleKind|null|undefined): string => (EXAMPLE_VAULTS.find(example => example.kind===(kind??'teaching'))??EXAMPLE_VAULTS[0]).name;
