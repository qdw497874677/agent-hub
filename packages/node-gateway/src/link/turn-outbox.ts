import { createHash } from 'node:crypto';
import { mkdirSync, openSync, closeSync, lstatSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { workerTurnReceiptV1Schema, workerTurnStartedV1Schema } from '@agent-hub/contract';
import type { ServerToWorker, WorkerToServer } from '@agent-hub/contract';

type Receipt = Extract<WorkerToServer, { type: 'turn_receipt_v1' }>;
type Started = Extract<WorkerToServer, { type: 'turn_started_v1' }>;
type Ack = Extract<ServerToWorker, { kind: 'turn_receipt_ack_v1' }>;
type Key = Pick<Ack, 'sessionId' | 'startAttemptId' | 'dispatchAttemptId' | 'deliveryId'>;
const LIMIT = 64;
const NAMESPACE_LIMIT = 64;

/** Durable reservations are never recycled after an uncertain execution. */
export class TurnOutbox {
  private readonly db: DatabaseSync;
  constructor(root: string, url: string, workerId: string) {
    const authority = new URL(url);
    if (!['ws:', 'wss:'].includes(authority.protocol)) throw new Error('invalid hub URL');
    const namespace = createHash('sha256').update(JSON.stringify([authority.protocol, authority.host, authority.pathname, workerId])).digest('hex');
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const stat = lstatSync(root);
    if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())) throw new Error('receipt directory must be private and owned by worker');
    const file = join(root, `${namespace}.sqlite`);
    try { lstatSync(file); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      // Serialize namespace allocation. A crash while holding this lock fails
      // closed rather than risking unbounded namespace databases or eviction.
      const lock = join(root, '.namespace-allocation.lock');
      const fd = openSync(lock, 'wx', 0o600);
      try {
        const files = readdirSync(root).filter((name) => /^[a-f0-9]{64}\.sqlite$/.test(name));
        if (!files.includes(`${namespace}.sqlite`)) {
          if (files.length >= NAMESPACE_LIMIT) throw new Error('receipt namespace capacity exhausted');
          closeSync(openSync(file, 'wx', 0o600));
        }
      } finally { closeSync(fd); unlinkSync(lock); }
    }
    const fileStat = lstatSync(file);
    if (!fileStat.isFile() || (fileStat.mode & 0o077) !== 0 || (process.getuid && fileStat.uid !== process.getuid())) throw new Error('receipt database must be private and owned by worker');
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS receipts (session_id TEXT NOT NULL, start_id TEXT NOT NULL, dispatch_id TEXT NOT NULL, delivery_id TEXT NOT NULL, frame TEXT, PRIMARY KEY(session_id,start_id,dispatch_id,delivery_id)); CREATE TABLE IF NOT EXISTS steer_claims (message_id TEXT PRIMARY KEY);');
    this.db.exec('CREATE TABLE IF NOT EXISTS turn_starts (session_id TEXT NOT NULL, start_id TEXT NOT NULL, dispatch_id TEXT NOT NULL, delivery_id TEXT NOT NULL, frame TEXT NOT NULL, PRIMARY KEY(session_id,start_id,dispatch_id,delivery_id))');
  }
  reserve(key: Key): 'reserved' | 'full' | 'duplicate' {
    if (Buffer.byteLength(JSON.stringify(key)) > 2048) return 'full';
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const count = this.db.prepare('SELECT count(*) AS n FROM receipts').get() as { n: number };
      const duplicate = this.db.prepare('SELECT 1 FROM receipts WHERE delivery_id = ?').get(key.deliveryId);
      const sessionBusy = this.db.prepare('SELECT 1 FROM receipts WHERE session_id = ? AND frame IS NULL').get(key.sessionId);
      if (duplicate || sessionBusy || count.n >= LIMIT) { this.db.exec('ROLLBACK'); return duplicate ? 'duplicate' : 'full'; }
      this.db.prepare('INSERT INTO receipts VALUES (?, ?, ?, ?, NULL)').run(key.sessionId, key.startAttemptId, key.dispatchAttemptId, key.deliveryId);
      this.db.exec('COMMIT');
      return 'reserved';
    } catch (error) { try { this.db.exec('ROLLBACK'); } catch {} throw error; }
  }
  complete(key: Key, event: Receipt['event'], endedAt?: number): Receipt {
    const base = { type: 'turn_receipt_v1', sessionId: key.sessionId, startAttemptId: key.startAttemptId, dispatchAttemptId: key.dispatchAttemptId, event };
    const timed = endedAt === undefined ? null : workerTurnReceiptV1Schema.safeParse({ ...base, endedAt });
    // Optional telemetry must never make an otherwise valid terminal receipt fail.
    const frame = timed?.success ? timed.data : workerTurnReceiptV1Schema.parse(base);
    if (event.deliveryId !== key.deliveryId) throw new Error('receipt delivery mismatch');
    const result = this.db.prepare('UPDATE receipts SET frame = ? WHERE session_id = ? AND start_id = ? AND dispatch_id = ? AND delivery_id = ? AND frame IS NULL').run(JSON.stringify(frame), key.sessionId, key.startAttemptId, key.dispatchAttemptId, key.deliveryId);
    if (result.changes !== 1) throw new Error('receipt reservation missing or already completed');
    return frame;
  }
  pending(): Receipt[] {
    return this.db.prepare('SELECT frame FROM receipts WHERE frame IS NOT NULL ORDER BY rowid').all().map((row) => workerTurnReceiptV1Schema.parse(JSON.parse(row['frame'] as string)));
  }
  started(key: Key, startedAt: number): Started {
    const frame = workerTurnStartedV1Schema.parse({ type: 'turn_started_v1', ...key, startedAt });
    // This independent outbox survives an earlier terminal ACK. The invocation
    // already happened; persistence failure is allowed to lose timing evidence.
    const count = this.db.prepare('SELECT count(*) AS n FROM turn_starts').get() as { n: number };
    if (count.n >= LIMIT) throw new Error('turn start receipt capacity exhausted');
    this.db.prepare('INSERT OR IGNORE INTO turn_starts VALUES (?, ?, ?, ?, ?)').run(key.sessionId, key.startAttemptId, key.dispatchAttemptId, key.deliveryId, JSON.stringify(frame));
    return frame;
  }
  pendingStarts(): Started[] {
    return this.db.prepare('SELECT frame FROM turn_starts ORDER BY rowid').all().map(row => workerTurnStartedV1Schema.parse(JSON.parse(row['frame'] as string)));
  }
  ackStart(key: Key): void {
    this.db.prepare('DELETE FROM turn_starts WHERE session_id=? AND start_id=? AND dispatch_id=? AND delivery_id=?').run(key.sessionId, key.startAttemptId, key.dispatchAttemptId, key.deliveryId);
  }
  hasDelivery(deliveryId: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM receipts WHERE delivery_id = ?').get(deliveryId);
  }
  hasActive(key:Key):boolean {
    return !!this.db.prepare('SELECT 1 FROM receipts WHERE session_id=? AND start_id=? AND dispatch_id=? AND delivery_id=? AND frame IS NULL').get(key.sessionId,key.startAttemptId,key.dispatchAttemptId,key.deliveryId);
  }
  hasSteerClaim(messageId:string):boolean {
    return !!this.db.prepare('SELECT 1 FROM steer_claims WHERE message_id=?').get(messageId);
  }
  claimSteer(messageId:string):'claimed'|'duplicate'|'full' {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const count=this.db.prepare('SELECT count(*) AS n FROM steer_claims').get() as {n:number};
      if (this.db.prepare('SELECT 1 FROM steer_claims WHERE message_id=?').get(messageId)) {this.db.exec('ROLLBACK');return 'duplicate';}
      if (count.n>=10000) {this.db.exec('ROLLBACK');return 'full';}
      this.db.prepare('INSERT INTO steer_claims VALUES (?)').run(messageId);this.db.exec('COMMIT');return 'claimed';
    } catch (error) {try {this.db.exec('ROLLBACK');} catch {} throw error;}
  }
  ack(key: Key): void {
    this.db.prepare('DELETE FROM receipts WHERE session_id = ? AND start_id = ? AND dispatch_id = ? AND delivery_id = ? AND frame IS NOT NULL').run(key.sessionId, key.startAttemptId, key.dispatchAttemptId, key.deliveryId);
  }
  close(): void { this.db.close(); }
}
