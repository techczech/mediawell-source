import type { MediaWellRuntimeCatalog, MediaWellOwnership, MediaWellInventorySnapshot } from './mediawell-runtime-planner.cjs';
/** Main process establishes ownership/approval. An arbitrary renderer-provided root is not approval. */
export interface MediaWellCandidateRoot {
    id: string;
    path: string;
    ownership: MediaWellOwnership;
    provenance: string;
}
export interface MediaWellArtifactCandidate {
    rootId: string;
    relativePath: string;
    artifactId: string;
    layout: 'archive' | 'installed';
    kind?: 'artifact' | 'environment';
}
export function scanMediaWellRuntimeCandidates(input: {
    catalog: MediaWellRuntimeCatalog;
    roots: MediaWellCandidateRoot[];
    candidates: MediaWellArtifactCandidate[];
    previous?: MediaWellInventorySnapshot;
    verifyHashes?: boolean;
}): Promise<MediaWellInventorySnapshot & {
    schemaVersion: 1;
    id: string;
}>;
