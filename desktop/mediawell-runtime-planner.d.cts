/** Main-process-only offline planning contract. No Settings tokens or renderer paths. */
export type MediaWellRole = 'embedding' | 'transcription' | 'generation';
export type MediaWellGroup = 'base' | 'local_search' | 'local_speech' | 'local_generation';
export type MediaWellInventoryState = 'absent' | 'found' | 'checking' | 'compatible' | 'partial' | 'incompatible' | 'changed';
export type MediaWellOwnership = 'mediawell' | 'approved-cache' | 'user-selected';
export interface MediaWellByteTotal {
    exact: number | null;
    knownLowerBound: number;
}
export interface MediaWellTarget {
    os: 'darwin';
    architecture: 'arm64';
    python_abi: 'cp312';
    minimum_os: string;
}
export interface MediaWellWheelManifest {
    schema_version: 1;
    target: MediaWellTarget;
    lock_sha256: string;
    groups: Partial<Record<MediaWellGroup, {
        packages: string[];
        roots?: Record<string, string>;
    }>>;
    artifacts: Array<{
        name: string;
        version: string;
        filename: string;
        source: string;
        sha256: string;
        download_bytes: number;
        installed_bytes: number | null;
        tags: string[];
        ownership: string;
        groups: MediaWellGroup[];
    }>;
}
export interface MediaWellPinnedModel {
    repo: string;
    revision: string;
    files: string[];
    licence?: string;
    purpose?: string;
    size_bytes?: number;
}
export interface MediaWellModelFileManifest {
    repo: string;
    revision: string;
    format: 'sentence-transformers' | 'parakeet-mlx' | 'mlx-vlm';
    files: Array<{
        filename: string;
        source: string;
        sha256: string;
        download_bytes: number;
    }>;
}
/** Complete file-level native bundle inventory, including Python libraries, supplied by a later build. */
export interface MediaWellBundledFile {
    bundleRole: 'python' | 'uv' | 'ffmpeg' | 'ffprobe';
    name: string;
    version: string;
    purpose: string;
    source: string;
    filename: string;
    sha256: string;
    regularBytes: number;
}
export interface MediaWellArtifact {
    id: string;
    kind: 'wheel' | 'model';
    name: string;
    version: string;
    filename: string;
    source: string | null;
    sha256: string | null;
    downloadBytes: number | null;
    installedBytes: number | null;
    groups: MediaWellGroup[];
    ownership: string;
    purpose: string;
    role?: MediaWellRole;
    repo?: string;
    revision?: string;
    format?: string;
    licence?: string | null;
    tags?: string[];
}
export interface MediaWellRuntimeCatalog {
    schemaVersion: 1;
    id: string;
    engineContract: string;
    target: MediaWellTarget;
    lockSha256: string;
    groups: MediaWellGroup[];
    models: Partial<Record<MediaWellRole, {
        repo: string;
        revision: string;
        format: string;
        licence: string | null;
        catalogueEstimateBytes: number | null;
        requiredFiles: string[];
    }>>;
    artifacts: MediaWellArtifact[];
    bundledArtifacts: Array<MediaWellBundledFile & {
        id: string;
        kind: 'bundled';
        ownership: string;
        groups: MediaWellGroup[];
    }> | null;
}
export interface MediaWellInventoryEntry {
    artifactId: string;
    rootId: string;
    relativePath?: string;
    layout?: 'archive' | 'installed';
    state: MediaWellInventoryState;
    ownership: MediaWellOwnership | null;
    provenance?: string | null;
    reason?: string;
    sha256?: string;
    regularBytes?: number;
    allocatedBytes?: number | null;
    fingerprint?: {
        device: string;
        inode: string;
        size: string;
        mtimeNs: string;
        ctimeNs: string;
    };
}
export interface MediaWellInventorySnapshot {
    schemaVersion?: 1;
    id?: string;
    catalogId: string;
    rootPolicyId?: string;
    entries: MediaWellInventoryEntry[];
}
/** Already resolved/tested by existing Settings/worker/Ollama authority; no network occurs here. */
export interface MediaWellDestination {
    provider: 'local' | 'worker' | 'ollama' | 'unconfigured';
    endpointIdentity?: string;
    authorityRevision?: string;
    consent?: boolean;
    model?: string;
    digest?: string;
    verification?: {
        state: 'verified' | 'changed' | 'unavailable' | 'testing';
        endpointIdentity: string;
        authorityRevision: string;
        protocol?: string;
        dimensions?: number;
        roles?: MediaWellRole[];
        models?: Partial<Record<MediaWellRole, {
            repo: string;
            revision: string;
        }>>;
        model?: string;
        digest?: string;
        capabilities?: string[];
    };
}
export interface MediaWellComputerSnapshot {
    os: string;
    architecture: string;
    osVersion: string;
    pythonAbi: string;
    backends: string[];
    memoryBytes?: number | null;
    memoryPressure?: string | null;
    /** Existing separately qualified library availability; file presence cannot establish this. */
    libraryAvailable: boolean;
}
export interface MediaWellDiskSnapshot {
    destinationRootId: string;
    writable: boolean;
    freeBytes: number | null;
    retainedActiveBytes: number | null;
    /** Fresh measurements for this exact storage strategy. Unknown is null, never an assumed zero. */
    scratchBytes: number | null;
    allocationOverheadBytes: number | null;
}
export interface MediaWellRuntimePlanInput {
    catalog: MediaWellRuntimeCatalog;
    roles: MediaWellRole[];
    destinations: Partial<Record<MediaWellRole, MediaWellDestination>>;
    inventory: MediaWellInventorySnapshot;
    computer: MediaWellComputerSnapshot;
    disk: MediaWellDiskSnapshot;
}
export interface MediaWellReuse {
    rootId: string;
    ownership: MediaWellOwnership;
    provenance: string | null;
    relativePath: string | null;
    regularBytes: number;
    allocatedBytes: number | null;
    inPlace: boolean;
}
export interface MediaWellRuntimePlan {
    schemaVersion: 1;
    id: string;
    catalogId: string;
    groups: MediaWellGroup[];
    roles: Partial<Record<MediaWellRole, {
        provider: string;
        state: 'requires-preparation' | 'verified-remote' | 'blocked';
        group?: MediaWellGroup;
        endpointIdentity?: string | null;
        capabilities?: string[];
    }>>;
    components: Array<MediaWellArtifact & {
        storageKey: string;
        inventoryState: MediaWellInventoryState;
        verifiedReuse: MediaWellReuse | null;
        missingNetworkBytes: number | null;
        additionalInstalledBytes: number | null;
    }>;
    bundledInventory: {
        state: 'unknown' | 'compatible' | 'partial';
        components: Array<MediaWellBundledFile & {
            id: string;
            kind: 'bundled';
            inventoryState: 'compatible' | 'absent';
            verifiedReuse: MediaWellInventoryEntry | null;
        }>;
    };
    modelInventory: Partial<Record<MediaWellRole, {
        state: MediaWellInventoryState;
        verifiedFiles: number;
        requiredFiles: number;
        environmentActivated: false;
    }>>;
    networkBytes: MediaWellByteTotal;
    additionalInstalledBytes: MediaWellByteTotal;
    stagingArchiveBytes: MediaWellByteTotal;
    peakAdditionalBytes: MediaWellByteTotal;
    peakTotalWithRetainedBytes: MediaWellByteTotal;
    retainedActiveBytes: number | null;
    storagePolicy: string;
    memory: {
        physicalBytes: number | null;
        pressure: string | null;
        qualification: 'unknown' | 'no-local-inference-selected';
    };
    state: 'blocked' | 'unqualified' | 'planned';
    canPrepare: boolean;
    ready: false;
    libraryAvailable: boolean;
    reasons: Array<{
        code: string;
        detail: string;
        severity: 'blocking' | 'uncertainty';
        role?: MediaWellRole;
    }>;
    alternatives: string[];
    recheckBeforeApply: string[];
}
export function buildMediaWellRuntimeCatalog(input: {
    manifest: MediaWellWheelManifest;
    models: Partial<Record<MediaWellRole, MediaWellPinnedModel>>;
    modelManifests?: Partial<Record<MediaWellRole, MediaWellModelFileManifest>>;
    bundledArtifacts?: MediaWellBundledFile[] | null;
    engineContract: string;
}): MediaWellRuntimeCatalog;
export function planMediaWellRuntime(input: MediaWellRuntimePlanInput): MediaWellRuntimePlan;
export function identity(value: unknown): string;
export function safeRelative(value: unknown): boolean;
