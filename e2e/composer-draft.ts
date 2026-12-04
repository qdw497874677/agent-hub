import { expect, type Locator } from '@playwright/test';

/**
 * 输入框里此刻的草稿原文。
 * 专注对话的输入框是富文本编辑器（contenteditable），没有 value：读编辑器自己写回的原文
 * （和发送、存草稿用的是同一个换算）；画布卡片上的还是 textarea，直接读 value。
 */
export const draftText = (box: Locator): Promise<string> =>
  box.evaluate((element) => {
    const read = (element as HTMLElement & { composerText?: () => string }).composerText;
    return typeof read === 'function' ? read() : (element as HTMLTextAreaElement).value;
  });

/** 等价于 textarea 上的 `toHaveValue(text)`：带重试，直到草稿原文正好是 text。 */
export async function expectDraft(box: Locator, text: string | RegExp, options?: { timeout?: number }): Promise<void> {
  await expect(box).toBeAttached(options);
  if (typeof text === 'string') await expect.poll(() => draftText(box), options).toBe(text);
  else await expect.poll(() => draftText(box), options).toMatch(text);
}
