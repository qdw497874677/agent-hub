import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, opendirSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, join, parse, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';

export interface ManagedRuntimeAssetState {
  readonly installed: readonly string[];
  readonly operation: { readonly id: string; readonly releaseId: string; readonly state: 'installing' | 'installed' | 'failed' | 'interrupted'; readonly reason?: string } | null;
}

type Artifact = { packageName: string; url: string; integrity: string; entry: string };
type Operation = NonNullable<ManagedRuntimeAssetState['operation']>;
type LockOwner = { pid: number; start: string; operation: Operation; stage: string };
const MAX_DOWNLOAD = 512 * 1024 * 1024;
const MAX_UNPACK = 512 * 1024 * 1024;
const MAX_ENTRY = 384 * 1024 * 1024;
const MAX_REQUESTS = 1024;
const ENTRY = 'package/bin/opencode';
const RELEASE = 'opencode-2.4.2';
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function validateArtifact(id: string, artifact: Artifact | null): artifact is Artifact {
  if (id !== RELEASE || !artifact || artifact.entry !== ENTRY) return false;
  const match = /^@opencode\/cli-linux-(x64|arm64)$/.exec(artifact.packageName);
  if (!match) return false;
  const suffix = `linux-${match[1]}`;
  if (artifact.url !== `https://registry.npmjs.org/@opencode/cli-${suffix}/-/cli-${suffix}-2.4.2.tgz`) return false;
  if (!/^sha512-[A-Za-z0-9+/]{86}==$/.test(artifact.integrity)) return false;
  return Buffer.from(artifact.integrity.slice(7), 'base64').length === 64;
}
function snapshot(artifact: Artifact): Artifact {
  return { packageName: artifact.packageName, url: artifact.url, integrity: artifact.integrity, entry: artifact.entry };
}

// All parents must be real directories: never follow a link into an unrelated tree.
function ensureDirectory(path: string, create: boolean): void {
  const absolute = resolve(path);
  const parts = absolute.slice(parse(absolute).root.length).split('/').filter(Boolean);
  let current = parse(absolute).root;
  for (const part of parts) {
    current = join(current, part);
    try { if (!lstatSync(current).isDirectory()) throw new Error('unsafe directory'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !create) throw error;
      try { mkdirSync(current, { mode: 0o700 }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
      if (!lstatSync(current).isDirectory()) throw new Error('unsafe directory');
    }
  }
}

function json<T>(path: string): T | null {
  try { const s = lstatSync(path); if (!s.isFile() || s.size > 16_384) return null; return JSON.parse(readFileSync(path, 'utf8')) as T; } catch { return null; }
}
function readOperation(path: string): Operation | null {
  return parseOperation(json<Operation>(path));
}
function parseOperation(value: Operation | null | undefined): Operation | null {
  if (!value || typeof value.id !== 'string' || !ID.test(value.id) || value.releaseId !== RELEASE || !['installing', 'installed', 'failed', 'interrupted'].includes(value.state) || (value.reason !== undefined && (typeof value.reason !== 'string' || value.reason.length > 300))) return null;
  return value;
}
function atomicJson(path: string, value: unknown): void {
  const temp = join(dirname(path), `.tmp-${randomUUID()}`);
  try { writeFileSync(temp, JSON.stringify(value), { flag: 'wx', mode: 0o600 }); renameSync(temp, path); }
  finally { rmSync(temp, { force: true }); }
}
function hashFile(path: string): string {
  const hash = createHash('sha256');
  const fd = openSync(path, 'r');
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let count: number;
    do { count = readSync(fd, buffer); hash.update(buffer.subarray(0, count)); } while (count !== 0);
    return hash.digest('hex');
  } finally { closeSync(fd); }
}
function fingerprint(path: string): string | null {
  try {
    const s = lstatSync(path, { bigint: true });
    if (!s.isFile() || s.size <= 0n || s.size > BigInt(MAX_ENTRY)) return null;
    return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
  } catch { return null; }
}

// Linux process start-time prevents mistaking a reused PID for the lock owner.
function processStart(pid: number): string | null {
  try { const stat = readFileSync(`/proc/${pid}/stat`, 'utf8'); return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null; } catch { return null; }
}
function ownerGone(holder: { pid: number; start: string }): boolean {
  const start = processStart(holder.pid);
  if (start !== null) return start !== holder.start;
  try { process.kill(holder.pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
}

async function extract(response: Response, artifact: Artifact, target: string): Promise<string> {
  if (!response.ok || !response.body || response.redirected) throw new Error('download failed or redirected');
  const length = response.headers.get('content-length');
  if (length && (!/^\d+$/.test(length) || Number(length) > MAX_DOWNLOAD)) throw new Error('download too large');
  const digest = createHash('sha512');
  let downloaded = 0;
  const input = Readable.fromWeb(response.body as import('node:stream/web').ReadableStream<Uint8Array>);
  input.on('error', () => {}); // Cancellation after parser rejection must not escape as an uncaught stream error.
  async function* verifyStream() {
    for await (const part of input) {
      const chunk = Buffer.from(part as Uint8Array);
      downloaded += chunk.length;
      if (downloaded > MAX_DOWNLOAD) throw new Error('download too large');
      digest.update(chunk);
      yield chunk;
    }
  }
  const source = Readable.from(verifyStream());
  source.on('error', () => {});
  const gunzip = createGunzip();
  gunzip.on('error', () => {});
  const archive = source.compose(gunzip);
  archive.on('error', () => {});
  const file = await open(target, 'wx', 0o700);
  let pending = Buffer.alloc(0), remaining = 0, padding = 0, unpacked = 0, found = false, writing = false, endBlocks = 0;
  const binaryHash = createHash('sha256');
  try {
    for await (const part of archive) {
      pending = Buffer.concat([pending, part as Buffer]);
      unpacked += (part as Buffer).length;
      if (unpacked > MAX_UNPACK) throw new Error('archive too large');
      while (pending.length) {
        if (remaining) {
          const n = Math.min(remaining, pending.length);
          if (writing) { const data = pending.subarray(0, n); await file.writeFile(data); binaryHash.update(data); }
          pending = pending.subarray(n); remaining -= n;
          continue;
        }
        if (padding) { const n = Math.min(padding, pending.length); pending = pending.subarray(n); padding -= n; continue; }
        if (pending.length < 512) break;
        const header = pending.subarray(0, 512); pending = pending.subarray(512);
        if (header.every((byte) => byte === 0)) { endBlocks++; continue; }
        if (endBlocks) throw new Error('invalid archive ending');
        const field = (start: number, end: number) => header.subarray(start, end).toString('utf8').split('\0')[0] ?? '';
        const octal = (value: string): number => { const v = value.trim(); if (!/^[0-7]+$/.test(v)) throw new Error('invalid tar number'); return parseInt(v, 8); };
        const expected = octal(field(148, 156));
        let sum = 0; for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : header[i]!;
        if (sum !== expected) throw new Error('invalid tar checksum');
        const name = [field(345, 500), field(0, 100)].filter(Boolean).join('/');
        const size = octal(field(124, 136));
        const type = header[156];
        if (type !== 0 && type !== 48 && type !== 53) throw new Error('unsupported tar entry');
        if (type === 53 && size !== 0) throw new Error('invalid directory');
        if (!name.startsWith('package/') || name.split('/').some((part) => part === '..' || part === '.')) throw new Error('unsafe tar path');
        writing = name === ENTRY;
        if (writing) {
          if (found || type === 53 || size === 0 || size > MAX_ENTRY) throw new Error('invalid executable entry');
          found = true;
        }
        remaining = size; padding = (512 - size % 512) % 512;
      }
    }
    if (!found || remaining || padding || pending.length || endBlocks < 2) throw new Error('incomplete archive');
    if (`sha512-${digest.digest('base64')}` !== artifact.integrity) throw new Error('integrity mismatch');
    return binaryHash.digest('hex');
  } finally { input.destroy(); archive.destroy(); await file.close(); }
}

export function createManagedRuntimeAssets(options: { root: string; artifactFor: (releaseId: string) => Artifact | null; fetch?: typeof globalThis.fetch }): { status(): ManagedRuntimeAssetState; begin(input: { requestId: string; releaseId: string }): ManagedRuntimeAssetState } {
  const root = resolve(options.root), locks = join(root, 'lock'), recovery = join(root, 'recovery');
  const operationPath = join(root, 'operation.json'), requests = join(root, 'requests'), versions = join(root, 'versions');
  const requestPath = (id: string) => join(requests, `${createHash('sha256').update(id).digest('hex')}.json`);
  const persist = (operation: Operation) => { atomicJson(requestPath(operation.id), operation); atomicJson(operationPath, operation); };
  const owner = { pid: process.pid, start: processStart(process.pid) };
  // The Worker OS account and its private root are trusted. Rehash only when inode metadata changes.
  const verified = new Map<string, { fingerprint: string; sha256: string }>();
  function verifyFile(file: string, sha256: string): boolean {
    if (!/^[a-f0-9]{64}$/.test(sha256)) return false;
    const before = fingerprint(file);
    if (!before) return false;
    const cached = verified.get(file);
    if (cached?.fingerprint === before && cached.sha256 === sha256) return true;
    const actual = hashFile(file);
    const after = fingerprint(file);
    if (before !== after || actual !== sha256) { verified.delete(file); return false; }
    verified.set(file, { fingerprint: before, sha256 });
    return true;
  }
  let ownLock = false;
  let uncertain: Operation | null = null;
  function recover(): void {
    if (!existsSync(locks) || ownLock) return;
    const holder = json<LockOwner>(join(locks, 'owner.json'));
    if (!holder || !Number.isSafeInteger(holder.pid) || holder.pid <= 0 || !holder.start || !ownerGone(holder)) return;
    try { mkdirSync(recovery, { mode: 0o700 }); } catch { return; }
    try {
      const check = json<LockOwner>(join(locks, 'owner.json'));
      if (!check || check.pid !== holder.pid || check.start !== holder.start || !ownerGone(check)) return;
      const operation = parseOperation(check.operation);
      if (!operation || operation.state !== 'installing' || !/^\.stage-[a-f0-9-]{36}$/.test(check.stage)) return;
      persist({ ...operation, state: 'interrupted', reason: 'worker stopped during installation' });
      rmSync(join(root, check.stage), { recursive: true, force: true });
      rmSync(locks, { recursive: true, force: true });
    } finally { rmSync(recovery, { recursive: true, force: true }); }
  }
  function status(): ManagedRuntimeAssetState {
    if (!existsSync(root)) return { installed: [], operation: null };
    ensureDirectory(root, false);
    recover();
    const installed: string[] = [];
    if (existsSync(versions)) {
      ensureDirectory(versions, false);
      const candidate = options.artifactFor(RELEASE);
      if (validateArtifact(RELEASE, candidate)) {
        const fixed = snapshot(candidate);
        const name = createHash('sha256').update(JSON.stringify({ releaseId: RELEASE, artifact: fixed })).digest('hex');
        const dir = join(versions, name);
        try {
          ensureDirectory(dir, false);
          const receipt = json<{ releaseId: string; sha256: string; artifact: Artifact }>(join(dir, 'receipt.json'));
          const file = join(dir, 'opencode');
          if (receipt && receipt.releaseId === RELEASE && receipt.artifact && JSON.stringify(snapshot(receipt.artifact)) === JSON.stringify(fixed) && verifyFile(file, receipt.sha256)) installed.push(receipt.releaseId);
        } catch { /* A corrupt version is not installed. */ }
      }
    }
    const recorded = readOperation(operationPath);
    const holder = json<LockOwner>(join(locks, 'owner.json'));
    const lockOperation = parseOperation(holder?.operation);
    const operation = uncertain ?? (lockOperation && recorded?.id !== lockOperation.id ? lockOperation : recorded ?? lockOperation);
    return { installed, operation };
  }
  function begin(input: { requestId: string; releaseId: string }): ManagedRuntimeAssetState {
    const candidate = options.artifactFor(input.releaseId);
    if (!ID.test(input.requestId) || !validateArtifact(input.releaseId, candidate)) throw new Error('unsupported request or release');
    // Snapshot catalog values so a caller cannot mutate the trusted mapping during download.
    const artifact = snapshot(candidate);
    ensureDirectory(root, true); ensureDirectory(requests, true); ensureDirectory(versions, true);
    recover();
    const old = readOperation(requestPath(input.requestId));
    if (old) {
      if (old.id !== input.requestId || old.releaseId !== input.releaseId) throw new Error('request ID belongs to another release');
      const state = status();
      return { ...state, operation: state.operation?.id === old.id ? state.operation : old };
    }
    if (existsSync(requestPath(input.requestId))) throw new Error('request record requires reconciliation');
    if (uncertain) throw new Error('previous installation requires reconciliation');
    const last = readOperation(operationPath);
    if (!last && existsSync(operationPath)) throw new Error('operation record requires reconciliation');
    if (last?.state === 'interrupted' || (last?.state === 'installing' && !existsSync(locks))) throw new Error('previous installation requires reconciliation');
    if (existsSync(recovery)) throw new Error('recovery in progress');
    try { mkdirSync(locks, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('installation already in progress'); throw error; }
    ownLock = true;
    let durableOwner = false;
    try {
      if (existsSync(recovery)) throw new Error('recovery in progress');
      const claimed = readOperation(requestPath(input.requestId));
      if (claimed) {
        if (claimed.id !== input.requestId || claimed.releaseId !== input.releaseId) throw new Error('request ID belongs to another release');
        rmSync(locks, { recursive: true, force: true }); ownLock = false;
        return { ...status(), operation: claimed };
      }
      if (existsSync(requestPath(input.requestId))) throw new Error('request record requires reconciliation');
      const current = readOperation(operationPath);
      if (!current && existsSync(operationPath)) throw new Error('operation record requires reconciliation');
      if (current?.state === 'interrupted' || current?.state === 'installing') throw new Error('previous installation requires reconciliation');
      const dir = opendirSync(requests);
      let count = 0;
      try { while (dir.readSync()) { if (++count >= MAX_REQUESTS) throw new Error('request history limit reached'); } }
      finally { dir.closeSync(); }
      if (!owner.start) throw new Error('cannot identify lock owner');
      const operation: Operation = { id: input.requestId, releaseId: input.releaseId, state: 'installing' };
      const stageName = `.stage-${randomUUID()}`;
      atomicJson(join(locks, 'owner.json'), { ...owner, operation, stage: stageName });
      durableOwner = true;
      persist(operation);
      // Compute ACK before scheduling: a synchronous status error cannot release a running job's lock.
      const ack = { ...status(), operation };
      const stage = join(root, stageName);
      void Promise.resolve().then(async () => {
        let published = false;
        try {
          mkdirSync(stage, { mode: 0o700 });
          const response = await (options.fetch ?? globalThis.fetch)(artifact.url, { redirect: 'error', signal: AbortSignal.timeout(10 * 60_000) });
          const sha256 = await extract(response, artifact, join(stage, 'opencode'));
          atomicJson(join(stage, 'receipt.json'), { releaseId: input.releaseId, artifact, sha256 });
          const destination = join(versions, createHash('sha256').update(JSON.stringify({ releaseId: input.releaseId, artifact })).digest('hex'));
          if (existsSync(destination)) {
            const receipt = json<{ sha256: string }>(join(destination, 'receipt.json'));
            ensureDirectory(destination, false);
            if (!receipt || receipt.sha256 !== sha256 || !verifyFile(join(destination, 'opencode'), sha256)) throw new Error('existing version is corrupt');
            rmSync(stage, { recursive: true, force: true });
          } else renameSync(stage, destination);
          published = true;
          const publishedFile = join(destination, 'opencode');
          const publishedFingerprint = fingerprint(publishedFile);
          if (publishedFingerprint) verified.set(publishedFile, { fingerprint: publishedFingerprint, sha256 });
          persist({ ...operation, state: 'installed' });
        } catch {
          if (published) throw new Error('publication outcome requires reconciliation');
          rmSync(stage, { recursive: true, force: true });
          persist({ ...operation, state: 'failed', reason: 'download or verification failed' });
        }
        rmSync(locks, { recursive: true, force: true }); ownLock = false;
      }).catch(() => {
        // Keep the durable lock if outcome or persistence is ambiguous. Never silently retry.
        uncertain = { ...operation, state: 'interrupted', reason: 'installation outcome requires reconciliation' };
      });
      return ack;
    } catch (error) {
      if (durableOwner) uncertain = { id: input.requestId, releaseId: input.releaseId, state: 'interrupted', reason: 'installation outcome requires reconciliation' };
      else { rmSync(locks, { recursive: true, force: true }); ownLock = false; }
      throw error;
    }
  }
  // Filesystem and transport details can include private paths or credentials; do not leak them to RPC callers.
  return {
    status() { try { return status(); } catch { throw new Error('managed runtime status unavailable'); } },
    begin(input) { try { return begin(input); } catch { throw new Error('managed runtime request could not be completed'); } }
  };
}
