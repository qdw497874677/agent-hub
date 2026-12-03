// Small local fallback: no translation service or T3 application runtime required.
export type MFunctionType = (message: string) => string;
export const msg = (message: string, _options?: unknown): string => message;
const messages: Record<string, string> = {
  'Connecting...': '正在连接…', 'Read-only': '只读', 'You have control': '你正在控制',
  'Agent has control': 'Agent 正在控制', 'Another viewer has control': '其他查看者正在控制',
  'Watching': '正在查看', 'Release control': '释放控制权', 'Take control': '取得控制权',
  'Browser page': '浏览器页面', 'Press Shift+Escape to leave the browser page.': '按 Shift+Escape 离开网页。',
  'Page select options': '页面选项', 'Browser connection was refused.': '浏览器连接被拒绝。',
  'Reconnect': '重新连接', 'Try again': '重试', 'Browser dialog': '浏览器对话框',
  'Dismiss': '取消', 'Accept': '确定', 'Take control to respond.': '取得控制权后可回复。',
  'Dialog response': '对话框回复', 'Username': '用户名', 'Password': '密码',
  'Choose files for the page': '为页面选择文件', 'The page asks for files.': '页面请求选择文件。',
  'The page asks for a file.': '页面请求选择一个文件。', 'Cancel': '取消',
  'Choose files': '选择文件', 'Choose file': '选择文件', 'PDF document': 'PDF 文档',
  'Could not send the files to the page': '无法向页面发送文件', 'The page copied text': '页面已复制文字',
  'Copy': '复制', 'Save': '保存',
};
export const mFallback: MFunctionType = (message) => messages[message] ?? message;
