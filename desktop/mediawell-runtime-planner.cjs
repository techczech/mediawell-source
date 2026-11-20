'use strict';
// Offline planning only. Inputs come from trusted main-process adapters, never renderer paths.
const crypto = require('node:crypto');
const ROLES = Object.freeze({ embedding: 'local_search', transcription: 'local_speech', generation: 'local_generation' });
const FORMATS = Object.freeze({ embedding: 'sentence-transformers', transcription: 'parakeet-mlx', generation: 'mlx-vlm' });
const PURPOSES = Object.freeze({ base: 'Open and manage the library', local_search: 'Encode text and images for semantic search', local_speech: 'Transcribe audio into timed text', local_generation: 'Generate answers from evidence' });
const isBytes = n => Number.isSafeInteger(n) && n >= 0;
const isHash = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
function canonical(value) {
    if (Array.isArray(value))
        return '[' + value.map(canonical).join(',') + ']';
    if (value && typeof value === 'object')
        return '{' + Object.keys(value).sort().filter(k => value[k] !== undefined).map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
    return JSON.stringify(value);
}
const identity = value => crypto.createHash('sha256').update(canonical(value)).digest('hex');
function requireThat(ok, why) { if (!ok)
    throw new TypeError(why); }
function safeRelative(name) { return typeof name === 'string' && name.length > 0 && !name.includes('\\') && !name.includes('\0') && name.split('/').every(p => p && p !== '.' && p !== '..'); }
function sourceURL(value) {
    try {
        const u = new URL(value);
        return u.protocol === 'https:' && !u.username && !u.password && !u.hash;
    }
    catch {
        return false;
    }
}
function optionalBytes(value) { requireThat(value == null || isBytes(value), 'Invalid byte metadata'); return value ?? null; }
function compatibleWheelTag(tag, target) {
    const [python, abi, platform] = tag.split('-');
    const interpreter = python === 'py3' || python === 'py312' || python === 'cp312' || /^cp3[0-9]+$/.test(python) && abi === 'abi3' && Number(python.slice(2)) <= 312;
    if (!interpreter || !['none', 'abi3', 'cp312'].includes(abi))
        return false;
    if (platform === 'any')
        return abi === 'none';
    const mac = /^macosx_(\d+)_(\d+)_(arm64|universal2)$/.exec(platform);
    return Boolean(mac && versionAtLeast(target.minimum_os, mac[1] + '.' + mac[2]));
}
function buildMediaWellRuntimeCatalog({ manifest, models, modelManifests = {}, bundledArtifacts = null, engineContract }) {
    requireThat(manifest?.schema_version === 1 && isHash(manifest.lock_sha256), 'Unsupported runtime manifest or lock hash');
    requireThat(manifest.target?.os === 'darwin' && manifest.target?.architecture === 'arm64' && manifest.target?.python_abi === 'cp312' && /^\d+\.\d+$/.test(manifest.target.minimum_os), 'Unsupported runtime target');
    requireThat(typeof engineContract === 'string' && engineContract.length > 0, 'Missing engine contract');
    requireThat(manifest.groups?.base && Array.isArray(manifest.artifacts), 'Missing base closure');
    const artifacts = [], names = new Set(), filenames = new Set();
    for (const a of manifest.artifacts) {
        requireThat(typeof a.name === 'string' && !names.has(a.name) && typeof a.version === 'string', 'Conflicting package pins');
        requireThat(safeRelative(a.filename) && !filenames.has(a.filename), 'Conflicting artifact filename');
        requireThat(isHash(a.sha256), 'Invalid artifact hash');
        requireThat(sourceURL(a.source) && isBytes(a.download_bytes), 'Missing exact wheel source/bytes');
        requireThat(Array.isArray(a.tags) && a.tags.length > 0 && a.tags.every(t => typeof t === 'string'), 'Missing artifact ABI tags');
        requireThat(a.tags.some(t => compatibleWheelTag(t, manifest.target)), 'Wheel ABI or platform incompatible with target');
        requireThat(Array.isArray(a.groups) && a.groups.length > 0 && a.groups.every(g => Object.hasOwn(manifest.groups, g) && manifest.groups[g].packages.includes(a.name)), 'Incoherent package closure');
        names.add(a.name);
        filenames.add(a.filename);
        const row = { kind: 'wheel', name: a.name, version: a.version, filename: a.filename, source: a.source, sha256: a.sha256, downloadBytes: a.download_bytes, installedBytes: optionalBytes(a.installed_bytes), tags: [...a.tags].sort(), groups: [...new Set(a.groups)].sort(), ownership: a.ownership, purpose: [...a.groups].sort().map(g => PURPOSES[g]).join('; ') };
        requireThat(typeof row.ownership === 'string' && row.ownership.length > 0, 'Missing artifact ownership');
        row.id = identity(row);
        artifacts.push(row);
    }
    for (const [group, definition] of Object.entries(manifest.groups)) {
        requireThat(Object.hasOwn(PURPOSES, group) && Array.isArray(definition.packages) && new Set(definition.packages).size === definition.packages.length, 'Invalid group closure');
        for (const name of definition.packages)
            requireThat(artifacts.some(a => a.name === name && a.groups.includes(group)), 'Incomplete package closure: ' + name);
        for (const [name, version] of Object.entries(definition.roots || {}))
            requireThat(artifacts.some(a => a.name === name && a.version === version && a.groups.includes(group)), 'Conflicting root pin');
    }
    const modelIdentities = {};
    for (const [role, model] of Object.entries(models)) {
        requireThat(Object.hasOwn(ROLES, role) && typeof model.repo === 'string' && /^[a-f0-9]{40}$/.test(model.revision) && Array.isArray(model.files) && model.files.length > 0 && model.files.every(safeRelative) && new Set(model.files).size === model.files.length, 'Invalid pinned model identity');
        const metadata = modelManifests[role];
        if (metadata) {
            requireThat(metadata.repo === model.repo && metadata.revision === model.revision && metadata.format === FORMATS[role], 'Mismatched model identity or loader format');
            requireThat(Array.isArray(metadata.files) && new Set(metadata.files.map(f => f.filename)).size === metadata.files.length && metadata.files.every(f => model.files.includes(f.filename)), 'Invalid model file manifest');
        }
        modelIdentities[role] = { repo: model.repo, revision: model.revision, format: FORMATS[role], licence: model.licence ?? null, catalogueEstimateBytes: optionalBytes(model.size_bytes), requiredFiles: [...model.files].sort() };
        for (const filename of [...model.files].sort()) {
            const file = metadata?.files.find(f => f.filename === filename);
            if (file)
                requireThat(isHash(file.sha256) && isBytes(file.download_bytes) && sourceURL(file.source), 'Invalid model file hash/source/bytes');
            const row = { kind: 'model', role, name: model.repo, version: model.revision, repo: model.repo, revision: model.revision, format: FORMATS[role], filename, source: file?.source ?? null, sha256: file?.sha256 ?? null, downloadBytes: file?.download_bytes ?? null, installedBytes: file?.download_bytes ?? null, groups: [ROLES[role]], ownership: 'MediaWell model store (external source remains externally owned)', purpose: model.purpose ?? PURPOSES[ROLES[role]], licence: model.licence ?? null };
            row.id = identity(row);
            artifacts.push(row);
        }
    }
    requireThat(Object.keys(modelManifests).every(r => Object.hasOwn(models, r)), 'Model metadata has no pinned catalogue identity');
    let bundled = null;
    if (bundledArtifacts !== null) {
        requireThat(Array.isArray(bundledArtifacts) && ['python', 'uv', 'ffmpeg', 'ffprobe'].every(k => bundledArtifacts.some(a => a.bundleRole === k)), 'Incomplete bundled artifact contract');
        bundled = bundledArtifacts.map(a => {
            requireThat(['python', 'uv', 'ffmpeg', 'ffprobe'].includes(a.bundleRole) && typeof a.name === 'string' && typeof a.version === 'string' && typeof a.purpose === 'string' && sourceURL(a.source) && safeRelative(a.filename) && isHash(a.sha256) && isBytes(a.regularBytes), 'Invalid bundled artifact identity');
            const row = { ...a, kind: 'bundled', ownership: 'MediaWell bundled resources', groups: ['base'] };
            row.id = identity(row);
            return row;
        }).sort((a, b) => a.id.localeCompare(b.id));
        requireThat(new Set(bundled.map(a => a.filename)).size === bundled.length, 'Duplicate bundled file');
    }
    const catalog = { bundledArtifacts: bundled, schemaVersion: 1, engineContract, target: structuredClone(manifest.target), lockSha256: manifest.lock_sha256, groups: Object.keys(manifest.groups).sort(), models: modelIdentities, artifacts: artifacts.sort((a, b) => a.id.localeCompare(b.id)) };
    catalog.id = identity(catalog);
    return catalog;
}
function sumBytes(parts) {
    const knownLowerBound = parts.reduce((s, n) => s + (isBytes(n) ? n : 0), 0);
    requireThat(Number.isSafeInteger(knownLowerBound), 'Byte sum exceeds safe integer range');
    return { exact: parts.every(isBytes) ? knownLowerBound : null, knownLowerBound };
}
function versionAtLeast(actual, minimum) {
    if (typeof actual !== 'string' || !/^\d+(\.\d+){1,2}$/.test(actual))
        return false;
    const a = actual.split('.').map(Number), b = minimum.split('.').map(Number);
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
        if ((a[i] || 0) !== (b[i] || 0))
            return (a[i] || 0) > (b[i] || 0);
    }
    return true;
}
function remoteCompatible(role, d, catalog) {
    const v = d.verification;
    if (!d.endpointIdentity || !d.authorityRevision || d.consent !== true || v?.state !== 'verified' || v.endpointIdentity !== d.endpointIdentity || v.authorityRevision !== d.authorityRevision)
        return false;
    if (d.provider === 'worker')
        return Boolean(catalog.models[role]) && v.protocol === catalog.engineContract && (role !== 'embedding' || v.dimensions === 768) && v.roles?.includes(role) && v.models?.[role]?.repo === catalog.models[role]?.repo && v.models?.[role]?.revision === catalog.models[role]?.revision;
    return d.provider === 'ollama' && role === 'generation' && typeof d.model === 'string' && d.model.length > 0 && isHash(d.digest) && v.model === d.model && v.digest === d.digest && v.capabilities?.includes('generation');
}
function planMediaWellRuntime(input) {
    const { catalog, inventory, computer, disk } = input;
    requireThat(catalog?.schemaVersion === 1 && Array.isArray(catalog.artifacts) && inventory && computer && disk, 'Missing planner snapshots');
    requireThat(Array.isArray(input.roles) && input.roles.every(r => Object.hasOwn(ROLES, r)), 'Unknown selected role');
    const retainedGroups = [...new Set(input.retainedGroups ?? [])].sort();
    requireThat(retainedGroups.every(group => catalog.groups.includes(group)), 'Unknown retained package group');
    const roles = [...new Set(input.roles)].sort(), destinations = Object.fromEntries(roles.map(r => [r, input.destinations?.[r] ?? { provider: 'unconfigured' }]));
    const reasons = [], groups = new Set(['base', ...retainedGroups]), rolePlans = {}, modelInventory = {};
    const reason = (code, detail, severity = 'uncertainty', role) => reasons.push({ code, detail, severity, ...(role ? { role } : {}) });
    const supported = computer.os === catalog.target.os && computer.architecture === catalog.target.architecture && computer.pythonAbi === catalog.target.python_abi && versionAtLeast(computer.osVersion, catalog.target.minimum_os);
    if (!supported)
        reason('unsupported-client', 'Requires darwin arm64, the pinned Python ABI and target macOS floor. A remote destination does not add client support.', 'blocking');
    if (disk.writable !== true || typeof disk.destinationRootId !== 'string' || !disk.destinationRootId)
        reason('destination-not-writable', 'An explicit writable MultiWell destination must be checked.', 'blocking');
    if (inventory.catalogId !== catalog.id)
        reason('inventory-stale', 'Inventory belongs to a different artifact catalogue. Rescan before preparation.', 'blocking');
    for (const role of roles) {
        const d = destinations[role];
        if (d.provider === 'local') {
            groups.add(ROLES[role]);
            rolePlans[role] = { provider: 'local', state: 'requires-preparation', group: ROLES[role] };
            if (!catalog.groups.includes(ROLES[role]) || !catalog.models[role])
                reason('role-contract-missing', 'The pinned package closure or model identity is missing.', 'blocking', role);
            const backend = role === 'embedding' ? 'cpu' : 'mlx';
            if (!computer.backends?.includes(backend))
                reason('backend-unavailable', 'Required backend capability has not been established: ' + backend, 'blocking', role);
            reason('memory-unqualified', 'Physical memory and pressure are observations; no model/workload-specific memory threshold is qualified.', 'uncertainty', role);
        }
        else {
            const ok = remoteCompatible(role, d, catalog);
            rolePlans[role] = { provider: d.provider, state: ok ? 'verified-remote' : 'blocked', endpointIdentity: d.endpointIdentity ?? null, capabilities: ok ? [...(d.verification.capabilities || [role])] : [] };
            if (!ok)
                reason('remote-unverified', 'Choose an existing supported destination and recheck its role/model identity and Settings transfer authority.', 'blocking', role);
        }
    }
    const bundledEntries = (catalog.bundledArtifacts || []).map(a => {
        const reuse = inventory.catalogId === catalog.id && inventory.entries.find(e => e.artifactId === a.id && e.state === 'compatible' && e.ownership === 'mediawell' && e.layout === 'installed' && e.sha256 === a.sha256 && e.regularBytes === a.regularBytes);
        return { ...a, inventoryState: reuse ? 'compatible' : 'absent', verifiedReuse: reuse || null };
    });
    const bundledInventory = { state: catalog.bundledArtifacts === null ? 'unknown' : bundledEntries.every(e => e.verifiedReuse) ? 'compatible' : 'partial', components: bundledEntries };
    if (bundledInventory.state === 'unknown')
        reason('bundled-manifest-unknown', 'Complete bundled Python runtime and media-tool file identities are not established by the wheel manifest.');
    else if (bundledInventory.state !== 'compatible')
        reason('bundled-artifact-unavailable', 'Required bundled artifacts need exact-hash verification; this planner cannot fetch or repair the app bundle.', 'blocking');
    const selected = catalog.artifacts.filter(a => a.kind === 'wheel' ? a.groups.some(g => groups.has(g)) : roles.includes(a.role) && destinations[a.role].provider === 'local');
    const network = [], installed = [], archives = [], networkKeys = new Set(), installedKeys = new Set(), archiveKeys = new Set();
    const observationsByContent = new Map();
    for (const a of selected) {
        if (!a.sha256 || inventory.catalogId !== catalog.id)
            continue;
        const matches = (inventory.entries || []).filter(e => e.artifactId === a.id && e.state === 'compatible' && e.sha256 === a.sha256 && e.regularBytes === a.downloadBytes && ['mediawell', 'approved-cache', 'user-selected'].includes(e.ownership));
        const key = a.kind + ':' + a.sha256 + ':' + a.downloadBytes;
        observationsByContent.set(key, [...(observationsByContent.get(key) || []), ...matches]);
    }
    const components = selected.map(a => {
        const observations = inventory.catalogId === catalog.id ? (inventory.entries || []).filter(e => e.artifactId === a.id) : [];
        // Inventory is a trusted read-only adapter's snapshot, not a renderer assertion.
        const matches = observationsByContent.get(a.kind + ':' + a.sha256 + ':' + a.downloadBytes) || [];
        const inPlace = matches.find(e => a.kind === 'model' && e.ownership === 'mediawell' && e.rootId === disk.destinationRootId && e.layout === 'installed');
        const reuse = inPlace || matches[0];
        const key = a.sha256 ? `${a.kind}:${a.sha256}:${a.downloadBytes}` : a.id;
        const addInstalled = inPlace ? 0 : a.installedBytes;
        if (!networkKeys.has(key)) {
            networkKeys.add(key);
            network.push(reuse ? 0 : a.downloadBytes);
        }
        if (!installedKeys.has(key)) {
            installedKeys.add(key);
            installed.push(addInstalled);
        }
        if (a.kind === 'wheel' && !archiveKeys.has(key)) {
            archiveKeys.add(key);
            archives.push(a.downloadBytes);
        }
        if (a.kind === 'model' && !isHash(a.sha256))
            reason('model-manifest-unknown', `Required file ${a.filename} has no exact pinned file hash/length; catalogue size is only an estimate.`, 'uncertainty', a.role);
        return { ...a, storageKey: key, inventoryState: reuse ? 'compatible' : observations[0]?.state === 'compatible' ? 'incompatible' : observations[0]?.state ?? 'absent', verifiedReuse: reuse ? { rootId: reuse.rootId, ownership: reuse.ownership, provenance: reuse.provenance ?? null, relativePath: reuse.relativePath ?? null, regularBytes: reuse.regularBytes, allocatedBytes: reuse.allocatedBytes ?? null, inPlace: Boolean(inPlace) } : null, missingNetworkBytes: reuse ? 0 : a.downloadBytes, additionalInstalledBytes: addInstalled };
    });
    // Shared model bytes use a content-addressed store, independently of environment activation.
    for (const role of roles.filter(r => destinations[r].provider === 'local')) {
        const files = components.filter(a => a.kind === 'model' && a.role === role), count = files.filter(a => a.verifiedReuse).length;
        modelInventory[role] = { state: count === files.length && files.length ? 'compatible' : count ? 'partial' : files.some(a => a.inventoryState === 'changed') ? 'changed' : files.some(a => a.inventoryState === 'incompatible') ? 'incompatible' : files.some(a => a.inventoryState === 'checking') ? 'checking' : files.some(a => a.inventoryState === 'found') ? 'found' : 'absent', verifiedFiles: count, requiredFiles: files.length, environmentActivated: false };
    }
    const networkBytes = sumBytes(network), additionalInstalledBytes = sumBytes(installed), stagingArchiveBytes = sumBytes(archives);
    const peakAdditionalBytes = sumBytes([...installed, ...archives, disk.scratchBytes, disk.allocationOverheadBytes]);
    const peakTotalWithRetainedBytes = sumBytes([...(peakAdditionalBytes.exact === null ? [null, peakAdditionalBytes.knownLowerBound] : [peakAdditionalBytes.exact]), disk.retainedActiveBytes]);
    if (additionalInstalledBytes.exact === null)
        reason('installed-size-unknown', 'Expanded artifact sizes have not been measured.');
    if (peakAdditionalBytes.exact === null)
        reason('peak-size-unknown', 'Expanded sizes, scratch or filesystem allocation overhead are unmeasured.');
    if (!isBytes(disk.freeBytes))
        reason('disk-free-unknown', 'Destination free space needs a fresh measurement.');
    else if (disk.freeBytes < peakAdditionalBytes.knownLowerBound)
        reason('disk-insufficient', 'Free space is below even the known additional peak lower bound.', 'blocking');
    const state = reasons.some(r => r.severity === 'blocking') ? 'blocked' : reasons.length ? 'unqualified' : 'planned';
    const recheckBeforeApply = ['rehash reused files and revalidate candidate ancestry', 'revalidate catalogue, lock, engine contract and destination selection', 'remeasure writable destination, free space and allocation/scratch requirements', 'recheck platform, ABI, backend and workload memory qualification', 'reverify remote identity and existing Settings consent/credential authority', 'qualify staged environment and idle activation boundary; retain active runtime'];
    return { schemaVersion: 1, id: identity({ contract: 'mediawell-runtime-plan/1', catalog, roles, destinations, retainedGroups, inventory, computer, disk }), catalogId: catalog.id, groups: [...groups].sort(), roles: rolePlans, components, bundledInventory, modelInventory, networkBytes, additionalInstalledBytes, stagingArchiveBytes, peakAdditionalBytes, peakTotalWithRetainedBytes, retainedActiveBytes: isBytes(disk.retainedActiveBytes) ? disk.retainedActiveBytes : null, storagePolicy: 'Copy wheel archives into owned staging; compose a fresh environment; stage unique model blobs by hash; retain active environment. Free bytes already exclude existing files.', memory: { physicalBytes: computer.memoryBytes ?? null, pressure: computer.memoryPressure ?? null, qualification: roles.some(r => destinations[r].provider === 'local') ? 'unknown' : 'no-local-inference-selected' }, state, canPrepare: state === 'planned', ready: false, libraryAvailable: supported && computer.libraryAvailable === true, reasons, alternatives: ['defer', 'explicit-remote-destination'], recheckBeforeApply };
}
module.exports = { buildMediaWellRuntimeCatalog, planMediaWellRuntime, identity, safeRelative };
