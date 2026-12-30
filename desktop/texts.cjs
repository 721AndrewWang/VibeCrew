'use strict';
// The desktop shell's own texts in Chinese, by their English (the page's are in web/src/i18n).

const ZH = {
  'Open Crew': '打开 Crew',
  'Open in Browser': '在浏览器中打开',
  'Start at Login (in Background)': '登录时启动（在后台）',
  'View Server Log': '查看服务日志',
  'Quit (the server runs in another process and keeps working)': '退出（服务在另一个进程里，会继续运行）',
  'Quit Crew (stops all bots)': '退出 Crew（会停止所有机器人）',
  'Hide Window': '隐藏窗口',
  Quit: '退出',
  Edit: '编辑',
  Undo: '撤销',
  Redo: '重做',
  Cut: '剪切',
  Copy: '复制',
  Paste: '粘贴',
  'Select All': '全选',
  View: '显示',
  Reload: '重新加载',
  'Developer Tools': '开发者工具',
  'Actual Size': '实际大小',
  'Zoom In': '放大',
  'Zoom Out': '缩小',
  'Toggle Full Screen': '切换全屏',
  'Starting Crew...': '正在启动 Crew…',
  'Restarting...': '正在重启…',
  'The server exited unexpectedly. Restarting...': '服务意外退出，正在重启…',
  'The Crew server keeps exiting unexpectedly': 'Crew 服务反复意外退出',
  'Port {port} is used by another program, and no free port was found': '端口 {port} 被其他程序占用，也没找到空闲的端口',
  'Crew server files not found': '找不到 Crew 的服务文件',
  'The Crew server took too long to start': 'Crew 服务启动太久',
  'The Crew server failed to start': 'Crew 服务启动失败',
  'Crew is still running in the background': 'Crew 仍在后台运行',
  'The window is hidden. Reopen it from the tray icon.': '窗口已隐藏，可以从托盘图标重新打开。',
  'Bots and scheduled tasks keep working. Reopen or quit from the tray icon.': '机器人和例行任务会继续工作。可以从托盘图标重新打开或退出。',
  'Could not change the login item': '没能修改登录启动项',
  'The old VibeCrew is still running': '旧版 VibeCrew 还在运行',
  'VibeCrew has been renamed to Crew. Quit the old VibeCrew from its tray menu first, then open Crew.': 'VibeCrew 已改名为 Crew。请先从托盘菜单退出旧的 VibeCrew，再打开 Crew。',
};

/** 'zh' or 'en' for the choice in Settings ('' follows the system's language). */
function resolveLang(choice, system) {
  if (choice === 'zh' || choice === 'en') return choice;
  return /^zh(?![a-z])/i.test(system || '') ? 'zh' : 'en';
}

function translate(lang, text, vars = {}) {
  return ((lang === 'zh' && ZH[text]) || text).replace(/\{(\w+)\}/g, (all, k) => (k in vars ? String(vars[k]) : all));
}

module.exports = { ZH, resolveLang, translate };
