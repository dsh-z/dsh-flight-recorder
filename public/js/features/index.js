// features/index.js — DSH 飞行记录仪：扩展功能统一注册入口
// 由 app 启动流程调用 registerFeatures() 挂载全部钩子，再用 refreshAllFeatures() 补一次首屏绘制。
import { app } from '../core/app.js';
import { registerRerunBudget, refreshRerunBudget } from './rerun-budget.js';
import { registerCompare, paintCompare } from './compare.js';
import { registerProjectActions, refreshProjectActions } from './project-actions.js';
import { registerHealth, refreshHealth } from './health.js';

/**
 * 注册全部扩展功能钩子。
 * app 未就绪时直接抛错（不再静默跳过，避免功能整体失效却无迹可寻）。
 */
export function registerFeatures() {
  if (!app || !app.state) throw new Error('DSH app 未就绪');
  registerRerunBudget();
  registerCompare();
  registerProjectActions();
  registerHealth();
}

/** 全量重绘一次扩展功能（首屏 / 手动刷新时使用）。 */
export function refreshAllFeatures() {
  refreshRerunBudget();
  paintCompare();
  refreshProjectActions();
  refreshHealth();
}
