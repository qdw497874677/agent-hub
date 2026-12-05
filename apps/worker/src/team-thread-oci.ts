import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { isAbsolute, normalize } from 'node:path';
import { promisify } from 'node:util';
import { createAcpRuntime } from '@agent-hub/adapter-acp';
import { unavailable } from '@agent-hub/domain';
import type { AgentRuntime, TeamThreadEnvironment } from '@agent-hub/domain';

// This is operator configuration, not data supplied by the hub. Only provision
// dedicated images and volumes; Docker daemon access is itself privileged.
type Entry = TeamThreadEnvironment & { readonly workspaceRoot: string };
const tupleKeys = ['teamId', 'projectId', 'workspaceId', 'workerId', 'agentId', 'model', 'imageId', 'volumeName'] as const;
const keys = [...tupleKeys, 'workspaceRoot'] as const;
const entrypoint = '/opt/agent-hub/team-thread-acp';
const docker = '/usr/bin/docker';
// /dev/null cannot contain a config.json or credential helper (Docker may warn).
const dockerPrefix = ['--host', 'unix:///var/run/docker.sock', '--config', '/dev/null'];
const cleanEnv = { PATH: '/usr/bin:/bin', HOME: '/nonexistent' };
const exec = promisify(execFile);

async function inspect(kind: 'image' | 'volume', name: string): Promise<Record<string, unknown>> {
  const { stdout } = await exec(docker, [...dockerPrefix, kind, 'inspect', name], {
    cwd: '/', env: cleanEnv, timeout: 10_000, maxBuffer: 1024 * 1024
  });
  const result: unknown = JSON.parse(stdout);
  if (!Array.isArray(result) || result.length !== 1 || !object(result[0])) throw new Error('invalid inspect');
  return result[0];
}
function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function parse(raw: string | undefined, workerId: string): Entry[] | undefined {
  if (!raw || raw.length > 65536) return undefined;
  try {
    const entries: unknown = JSON.parse(raw);
    if (!Array.isArray(entries) || entries.length < 1 || entries.length > 32) return undefined;
    const parsed: Entry[] = [];
    for (const item of entries) {
      if (!object(item) || Object.keys(item).length !== keys.length || !keys.every((key) => typeof item[key] === 'string' && (item[key] as string).length > 0 && (item[key] as string).length <= 2048)) return undefined;
      const entry = item as unknown as Entry;
      if (entry.workerId !== workerId || !/^sha256:[a-f0-9]{64}$/.test(entry.imageId)
        || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{1,127}$/.test(entry.volumeName)
        || !isAbsolute(entry.workspaceRoot) || normalize(entry.workspaceRoot) !== entry.workspaceRoot || entry.workspaceRoot === '/') return undefined;
      if (parsed.some((previous) => previous.volumeName === entry.volumeName || tupleKeys.every((key) => previous[key] === entry[key]))) return undefined;
      parsed.push(entry);
    }
    return parsed;
  } catch { return undefined; }
}

async function verify(entry: Entry): Promise<boolean> {
  try {
    const [volume, image, root] = await Promise.all([inspect('volume', entry.volumeName), inspect('image', entry.imageId), realpath(entry.workspaceRoot)]);
    const labels = volume['Labels'];
    const options = volume['Options'];
    const config = image['Config'];
    if (volume['Name'] !== entry.volumeName || volume['Driver'] !== 'local' || !object(labels)
      || labels['agent-hub.team-id'] !== entry.teamId || labels['agent-hub.project-id'] !== entry.projectId
      || labels['agent-hub.workspace-id'] !== entry.workspaceId || labels['agent-hub.worker-id'] !== entry.workerId
      || (options !== null && (!object(options) || Object.keys(options).length !== 0))
      || typeof volume['Mountpoint'] !== 'string' || root !== entry.workspaceRoot
      || await realpath(volume['Mountpoint']) !== root) return false;
    if (image['Id'] !== entry.imageId || !object(config)) return false;
    const volumes = config['Volumes'];
    if (volumes !== null && volumes !== undefined && (!object(volumes) || Object.keys(volumes).length !== 0)) return false;
    const env = config['Env'];
    if (env !== null && env !== undefined && (!Array.isArray(env) || env.some((v: unknown) => v !== 'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'))) return false;
    if (!Array.isArray(config['Entrypoint']) || config['Entrypoint'].length !== 1 || config['Entrypoint'][0] !== entrypoint) return false;
    if (config['Cmd'] !== null && config['Cmd'] !== undefined && (!Array.isArray(config['Cmd']) || config['Cmd'].length !== 0)) return false;
    // HEALTHCHECK and ONBUILD are executable image configuration, not approved ACP.
    if (config['Healthcheck'] || (Array.isArray(config['OnBuild']) && config['OnBuild'].length)) return false;
    return true;
  } catch { return false; }
}

export function createTeamThreadOciBackend(rawConfig: string | undefined, workerId: string): {
  readyEnvironments(): Promise<readonly { environment: TeamThreadEnvironment; workspaceRoot: string }[]>;
  resolve(input: { readonly environment: TeamThreadEnvironment; readonly workspaceRoot: string }): Promise<AgentRuntime | null>;
} | undefined {
  const entries = parse(rawConfig, workerId);
  if (!entries) return undefined;
  return {
    async readyEnvironments() {
      const ready: { environment: TeamThreadEnvironment; workspaceRoot: string }[] = [];
      for (const { workspaceRoot, ...environment } of entries) {
        if (await verify({ ...environment, workspaceRoot })) ready.push({ environment, workspaceRoot });
      }
      return ready;
    },
    async resolve({ environment, workspaceRoot }) {
      const entry = entries.find((candidate) => candidate.workspaceRoot === workspaceRoot && tupleKeys.every((key) => candidate[key] === environment[key]));
      if (!entry || !await verify(entry)) return null;
      const name = `agent-hub-thread-${randomUUID()}`;
      const cleanup = (): void => {
        // --rm handles normal exit; explicit removal covers broken transports and agents ignoring EOF.
        const remove = (): void => { void exec(docker, [...dockerPrefix, 'rm', '-f', name], { cwd: '/', env: cleanEnv, timeout: 10_000 }).catch(() => {}); };
        remove();
        const timer = setTimeout(remove, 4000); timer.unref();
      };
      const runtime = createAcpRuntime({
        id: entry.agentId, label: 'Isolated team thread', command: docker,
        args: [...dockerPrefix, 'run', '--rm', '-i', '--name', name, '--pull=never',
          '--network=none', '--ipc=private', '--user=65532:65532', '--read-only',
          '--security-opt=no-new-privileges', '--cap-drop=ALL', '--pids-limit=128', '--memory=512m', '--cpus=1',
          '--tmpfs', '/tmp:rw,nosuid,nodev,noexec,size=64m', '--tmpfs', '/home:rw,nosuid,nodev,noexec,size=16m',
          '--env', 'HOME=/home', '--workdir', '/workspace', '--mount', `type=volume,source=${entry.volumeName},target=/workspace,volume-nocopy`,
          '--entrypoint', entrypoint, entry.imageId],
        models: [entry.model], defaultModel: entry.model
      }, { isolatedProcess: { cwd: '/', env: cleanEnv, acpCwd: '/workspace', onTransportClosed: cleanup, requireReportedModel: entry.model } });
      let started = false;
      return {
        descriptor: runtime.descriptor,
        async start(spec) {
          if (started || spec.workspaceRoot !== entry.workspaceRoot || spec.resume || spec.branch || spec.requireModelResume || spec.tools || spec.assets || spec.mcp || spec.provider
            || Object.keys(spec.options).length !== 1 || spec.options['model'] !== entry.model) {
            return { ok: false, error: unavailable('Isolated team thread configuration unavailable') };
          }
          started = true;
          if (!await verify(entry)) return { ok: false, error: unavailable('Isolated team thread configuration unavailable') };
          const result = await runtime.start(spec);
          if (!result.ok) return result;
          const session = result.value;
          return { ok: true, value: {
            sessionId: session.sessionId,
            prompt: session.prompt.bind(session), interrupt: session.interrupt.bind(session), events: session.events.bind(session),
            adopt: session.adopt.bind(session), options: session.options.bind(session),
            nativeSessionRef: () => session.nativeSessionRef?.() ?? null,
            dispose: async () => { cleanup(); await session.dispose(); },
            changeOption: async (id, value) => id === 'model' && value === entry.model
              ? session.changeOption(id, value) : { ok: false, error: unavailable('Isolated agent option is fixed') }
          } };
        }
      };
    }
  };
}
