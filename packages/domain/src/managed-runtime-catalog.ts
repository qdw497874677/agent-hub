/** Built-in executable releases are not ordinary assets or automatic session attachments. */
export const MANAGED_OPENCODE_RELEASE = 'opencode-2.4.2';
export const MANAGED_OPENCODE_SLIM_RELEASE = 'opencode-2.4.2-omo-slim-3.0.8';

export interface ManagedRuntimeRelease {
  readonly id: string;
  readonly name: string;
  readonly runtimeVersion: string;
  readonly pluginVersion: string | null;
  readonly installable: boolean;
  readonly activation: 'unsupported';
}

export const MANAGED_RUNTIME_RELEASES: readonly ManagedRuntimeRelease[] = Object.freeze([
  Object.freeze({ id: MANAGED_OPENCODE_RELEASE, name: 'OpenCode 2.4.2', runtimeVersion: '2.4.2', pluginVersion: null,
    installable: true, activation: 'unsupported' as const }),
  Object.freeze({ id: MANAGED_OPENCODE_SLIM_RELEASE, name: 'OpenCode 2.4.2 + omo-slim 3.0.8', runtimeVersion: '2.4.2', pluginVersion: '3.0.8',
    installable: false, activation: 'unsupported' as const })
]);

const PLATFORM_INTEGRITY = {
  'linux-x64': 'sha512-ixF2h06p99LEAreP0DRTqX2IgBLkKNbnRNNrBk0a40k48SVx3l0YxcJOHdoujiXWm97K4LjWXQ7fCS0nHw2lXA==',
  'linux-arm64': 'sha512-OCK0FwedJUQyY2oafpnSau6Fmd9KkLvkq6f2h2Lh6DFiRSh6FIutbbBicQbgJVlzgWJxG9B33sjmE4TBuw/xYQ=='
} as const;

export function managedRuntimeArtifactFor(releaseId: string, platform: keyof typeof PLATFORM_INTEGRITY) {
  if (releaseId !== MANAGED_OPENCODE_RELEASE) return null;
  return {
    packageName: `@opencode/cli-${platform}`,
    url: `https://registry.npmjs.org/@opencode/cli-${platform}/-/cli-${platform}-2.4.2.tgz`,
    integrity: PLATFORM_INTEGRITY[platform],
    entry: 'package/bin/opencode'
  } as const;
}
