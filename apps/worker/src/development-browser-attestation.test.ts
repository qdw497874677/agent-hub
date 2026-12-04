import { strict as assert } from 'node:assert';
import { test } from 'node:test';
type Row = { pid: number; parent: number; ns: number[]; start: string; name: string; seccomp: string; args: string[] };
type ProcessInfo = { processInfo: Array<{ type: string; id: number }> };
type AttestGeneration = (browser: { isConnected(): boolean }, session: { send(method: string): Promise<ProcessInfo> }, readProcesses: () => Promise<Map<number, Row>>, timeoutMs: number) => Promise<void>;
const { attestGeneration } = await import(new URL('../../../integrations/t3-browser/sandbox/attest-browser.mjs', import.meta.url).href) as { attestGeneration: AttestGeneration };
function snapshot(seccomp = '2', browserStart = '1'): Map<number, Row> {
  const make = (pid: number, parent: number, name: string, ns: number[], start = '1', sec = '2', args: string[] = []): Row => ({ pid, parent, name, ns, start, seccomp: sec, args });
  const id = process.pid;
  return new Map([
    make(id, 1, 'node', [id]), make(900001, id, 'bwrap', [900001]), make(900002, 900001, 'bwrap', [900002]),
    make(900003, 900002, 'chromium', [900003, 10], browserStart, '2', ['--remote-debugging-pipe']),
    make(900004, 900003, 'chromium', [900004, 20], '1', seccomp),
  ].map(row => [row.pid, row]));
}
const info = (renderers: number[]) => ({ processInfo: [{ type: 'browser', id: 10 }, ...renderers.map(id => ({ type: 'renderer', id }))] });
const connected = { isConnected: () => true };

test('attestation retries only unstable inventory, requires stable pair', async () => {
  let calls = 0;
  const session = { send: async () => info(++calls === 1 ? [21] : [20]) };
  await attestGeneration(connected, session, async () => snapshot(), 500);
  assert.equal(calls, 4);
});

test('attestation rejects persistent instability and hard sandbox failure', async () => {
  let calls = 0;
  await assert.rejects(attestGeneration(connected, { send: async () => info([++calls % 2 ? 20 : 21]) }, async () => snapshot(), 120), /unstable renderer generation/);
  calls = 0;
  await assert.rejects(attestGeneration(connected, { send: async () => { calls++; return info([20]); } }, async () => snapshot('0'), 500), /renderer sandbox mismatch/);
  assert.equal(calls, 2);
});

test('attestation pins browser identity across retries', async () => {
  let calls = 0, reads = 0;
  await assert.rejects(attestGeneration(connected, { send: async () => info(++calls === 1 ? [21] : [20]) }, async () => snapshot('2', ++reads <= 2 ? '1' : '2'), 500), /browser generation changed/);
});
