// The Chinese of the interface, by its English (see ../index.ts). One file per part of it; a text
// used in several parts is in common.ts. `npm run i18n` lists what is missing.
//
// Written plainly, as one would say it: 你, not 您; no slang; full-width punctuation in Chinese
// sentences, none at the end of a button or label; a space between Chinese and Latin letters or
// digits. Names of products, commands, files, keys and settings of other tools stay as they are.
//
// The same thing is called the same everywhere:
//   bot 机器人 · agent 代理 · chat 对话 · group chat 群聊 · turn 一轮 · project 项目 · skill 技能
//   routine 例行任务 · preview 预览 · dev server 开发服务器 · terminal 终端 · changes 改动
//   isolated workspace 独立工作区 · branch 分支 · commit 提交 · merge 合并 · revert 撤回 · sync 同步
//   permission 权限 · approve 批准 · reject 拒绝 · sandbox 沙箱 · rule 规则 · allowlist 允许名单
//   model 模型 · provider 服务商 · effort 思考强度 · context 上下文 · token token · prompt 提示词
//   Super-agent 超级代理 · Router 调度员 · Worker 执行者 · Trigger 触发事件 · thread 线索
//   Watchdog 巡查员 · direct routing 直达 · chain of recall 回查 · speculative fix 预先修复
//   subscribe (to a thread) 订阅 · watch (of the Watchdog) 观察 · GitHub channel GitHub 渠道
//   role description 角色描述 · policy 策略
//   background job 后台任务 · sub-task 子任务 · full duplex 边做边聊 · draft (outward action) 待发草稿
//   model gateway 模型网关 · audit log 操作记录 · engine 引擎 · plugin 插件 · hand off 交接
import type { Dictionary } from '..';
import { builtInTexts, gitDates } from './builtin';
import { chat } from './chat';
import { common } from './common';
import { computer } from './computer';
import { guide } from './guide';
import { manage } from './manage';
import { server } from './server';
import { settings } from './settings';
import { superagent } from './superagent';

/** By part, so that a test can tell when two parts disagree. */
export const parts: Record<string, Dictionary> = { common, chat, computer, guide, manage, settings, superagent };
export const texts: Dictionary = Object.assign({}, ...Object.values(parts));
export { builtInTexts, gitDates, server };
