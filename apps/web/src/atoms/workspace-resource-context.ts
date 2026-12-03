import { createContext, useContext } from 'react';
import type { WorkspaceResource } from './workspace-resource.ts';

/** Optional: chat surfaces outside a workspace keep their original behavior. */
export const WorkspaceResourceContext = createContext<((resource: WorkspaceResource) => void) | null>(null);
export const useOpenWorkspaceResource = () => useContext(WorkspaceResourceContext);
