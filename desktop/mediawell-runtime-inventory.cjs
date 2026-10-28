'use strict';
// No directory discovery, imports, execution, repairs or writes. Explicit files only.
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { identity, safeRelative } = require('./mediawell-runtime-planner.cjs');
const OWNERSHIP = new Set(['mediawell', 'approved-cache', 'user-selected']);
async function realAncestors(absolute) {
    const parsed = path.parse(absolute);
    let cursor = parsed.root;
    for (const part of absolute.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
        cursor = path.join(cursor, part);
        const stat = await fs.lstat(cursor);
        if (stat.isSymbolicLink() || !stat.isDirectory())
            throw new Error('Candidate ancestry is not a real directory');
    }
}
const fingerprint = s => ({ device: s.dev.toString(), inode: s.ino.toString(), size: s.size.toString(), mtimeNs: s.mtimeNs.toString(), ctimeNs: s.ctimeNs.toString() });
async function scanMediaWellRuntimeCandidates({ catalog, roots, candidates, previous, verifyHashes = true }) {
    if (!catalog?.id || !Array.isArray(roots) || !Array.isArray(candidates))
        throw new TypeError('Explicit catalogue, roots and candidates required');
    if (new Set(roots.map(r => r.id)).size !== roots.length)
        throw new TypeError('Duplicate approved root identity');
    const entries = [];
    for (const candidate of candidates) {
        const entry = { artifactId: candidate.artifactId, rootId: candidate.rootId, relativePath: candidate.relativePath, layout: candidate.layout ?? 'archive', state: 'incompatible', ownership: null, provenance: null };
        let handle;
        try {
            const root = roots.find(r => r.id === candidate.rootId), artifact = [...catalog.artifacts, ...(catalog.bundledArtifacts || [])].find(a => a.id === candidate.artifactId);
            if (!root || !OWNERSHIP.has(root.ownership) || !root.provenance || typeof root.path !== 'string' || !path.isAbsolute(root.path) || path.resolve(root.path) !== root.path)
                throw new Error('Root is not explicitly approved');
            entry.ownership = root.ownership;
            entry.provenance = root.provenance;
            if (!artifact || !safeRelative(candidate.relativePath) || !['archive', 'installed'].includes(entry.layout))
                throw new Error('Invalid artifact or relative candidate path');
            if (candidate.kind === 'environment')
                throw new Error('Discovered environments cannot be adopted or executed');
            const target = path.join(root.path, candidate.relativePath);
            await realAncestors(path.dirname(target));
            const stat = await fs.lstat(target, { bigint: true });
            if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1n)
                throw new Error('Candidate is not an independent regular file');
            handle = await fs.open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
            const before = await handle.stat({ bigint: true });
            if (identity(fingerprint(stat)) !== identity(fingerprint(before)))
                throw new Error('Candidate changed while opening');
            if (before.size > BigInt(Number.MAX_SAFE_INTEGER))
                throw new Error('Candidate length exceeds exact byte range');
            entry.regularBytes = Number(before.size);
            entry.allocatedBytes = before.blocks == null ? null : Number(before.blocks) * 512;
            entry.fingerprint = fingerprint(before);
            const expectedBytes = artifact.kind === 'bundled' ? artifact.regularBytes : artifact.downloadBytes;
            if (!verifyHashes || !artifact.sha256 || expectedBytes == null) {
                entry.state = 'found';
                entry.reason = 'File presence is not hash-verified compatibility';
            }
            else {
                const digest = crypto.createHash('sha256');
                for await (const chunk of handle.createReadStream({ autoClose: false }))
                    digest.update(chunk);
                entry.sha256 = digest.digest('hex');
                const after = await handle.stat({ bigint: true });
                const current = await fs.lstat(target, { bigint: true });
                await realAncestors(path.dirname(target));
                const prior = previous?.catalogId === catalog.id ? previous.entries.find(e => e.artifactId === entry.artifactId && e.rootId === entry.rootId && e.relativePath === entry.relativePath) : null;
                if (identity(fingerprint(before)) !== identity(fingerprint(after)) || identity(fingerprint(before)) !== identity(fingerprint(current)) || current.isSymbolicLink() || prior?.fingerprint && (identity(prior.fingerprint) !== identity(entry.fingerprint) || prior.sha256 !== entry.sha256)) {
                    entry.state = 'changed';
                    entry.reason = 'Candidate differs from the inventory snapshot; recheck before any preparation';
                }
                else if (entry.sha256 !== artifact.sha256 || entry.regularBytes !== expectedBytes) {
                    entry.state = 'incompatible';
                    entry.reason = 'Exact pinned hash or file length does not match';
                }
                else
                    entry.state = 'compatible';
            }
        }
        catch (error) {
            entry.state = error.code === 'ENOENT' ? 'absent' : 'incompatible';
            entry.reason = error.code === 'ENOENT' ? 'Explicit candidate is absent' : error.code ? 'Candidate cannot be safely read (' + error.code + ')' : error.message;
        }
        finally {
            if (handle)
                await handle.close();
        }
        entries.push(entry);
    }
    const rootPolicyId = identity([...roots].sort((a, b) => a.id.localeCompare(b.id)));
    const snapshot = { schemaVersion: 1, catalogId: catalog.id, rootPolicyId, entries };
    snapshot.id = identity(snapshot);
    return snapshot;
}
module.exports = { scanMediaWellRuntimeCandidates };
