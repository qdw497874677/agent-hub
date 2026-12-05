import type { SessionDto } from '../shell/api.ts';
import { api } from '../shell/api.ts';
import { IMAGE_TYPES, nextId, type Draft, type SlashCommand } from './attachments.ts';
import { hostCommands, mergeCommands, type ComposerCommandHost, type ComposerCommand } from './commands-host.ts';

/** `/` 命令：都是界面上已有的动作，只是给键盘一条近路。 */
export function sessionCommands(
  session: SessionDto,
  extra: readonly SlashCommand[] = [],
  /** 「分叉」此刻为什么不能用（比如这一轮还在跑）；null = 能用。 */
  forkBlocked: string | null = null,
  canInterrupt = true,
  host: ComposerCommandHost = {}
): ComposerCommand[] {
  return mergeCommands(hostCommands({ ...host, forkBlocked: forkBlocked ?? host.forkBlocked, ...(canInterrupt ? { onInterrupt: () => api.interrupt(session.id) } : {}) }), extra.filter(command => canInterrupt || command.name !== 'interrupt'));
}


/** 浏览器 File → Draft。粘贴的截图没有名字，给它一个。 */
export async function readDraft(file: File): Promise<Draft> {
  const url = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error('读不出文件'));
    reader.readAsDataURL(file);
  });
  const data = url.slice(url.indexOf(',') + 1);
  const image = IMAGE_TYPES.includes(file.type);
  const name = file.name === '' || file.name === 'image.png' ? `paste-${Date.now()}.${file.type.split('/')[1] ?? 'bin'}` : file.name;
  return {
    kind: image ? 'image' : 'file',
    id: nextId(),
    name,
    mimeType: file.type === '' ? 'application/octet-stream' : file.type,
    data,
    bytes: file.size,
    ...(image ? { preview: url } : {})
  };
}
