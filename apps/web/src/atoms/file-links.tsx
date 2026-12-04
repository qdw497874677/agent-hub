import { createContext, useContext } from 'react';
import type { FileTarget } from './tool-format.ts';

/**
 * 对话里工具参数的文件路径可点：专注视图提供「工作目录根 + 打开到文件页」。
 * 没有提供者（画布窗口、分叉前继承的对话）就不可点。
 */
export interface FileLinks {
  readonly root: string | null;
  readonly open: (target: FileTarget) => void;
  /** Only supplied when the source workspace is unambiguous and a resource host exists. */
  readonly openDocument?: ((target: FileTarget) => void) | undefined;
  /** 打开会话改动；没有就不给行内改动底下的「在改动中打开」按钮。 */
  readonly openChanges?: ((path: string | null) => void) | undefined;
}

export const FileLinksContext = createContext<FileLinks | null>(null);

export function useFileLinks(): FileLinks | null {
  return useContext(FileLinksContext);
}
