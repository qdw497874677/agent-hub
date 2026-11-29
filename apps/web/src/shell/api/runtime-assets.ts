import { call } from './http.ts';

export interface RuntimeAssetRelease {
  id: string;
  name: string;
  runtimeVersion: string;
  pluginVersion: string | null;
  installable: boolean;
  activation: 'unsupported';
}

export interface MachineRuntimeAssets {
  releases: RuntimeAssetRelease[];
  available: boolean;
  reason?: string;
  installed: readonly string[];
  operation: { id: string; releaseId: string; state: 'installing' | 'installed' | 'failed' | 'interrupted'; reason?: string } | null;
}

const workerPath = (workerId: string) => `/api/workers/${encodeURIComponent(workerId)}/runtime-assets`;
export const runtimeAssetsApi = {
  catalog: (currentAccount: () => boolean) => call<{ releases: RuntimeAssetRelease[] }>('/api/admin/runtime-assets', undefined, undefined, currentAccount),
  machine: (workerId: string, currentAccount: () => boolean) => call<MachineRuntimeAssets>(workerPath(workerId), undefined, undefined, currentAccount),
  install: (workerId: string, input: { requestId: string; releaseId: string }, currentAccount: () => boolean) =>
    call<MachineRuntimeAssets>(workerPath(workerId), { method: 'POST', body: JSON.stringify(input) }, 202, currentAccount)
};
