// core/app.js — DSH 飞行记录仪核心门面（单例）
// 把 state / hooks / 工具函数 / 渲染入口聚合为一个稳定对象，供 features 模块统一消费。
// 该模块本身即单例：任何 `import { app }` 拿到的都是同一个实例，彻底替换原全局 app 单例。
import { state, on, STATUS_LABEL, apiFetch } from './state.js';
import { toast, esc, fmtDuration, fmtTokens, liveDuration, elapsedMsOf, calcTokenRate, liveTokenRate, fmtTokenRate } from './utils.js';
import { modelShortName } from '../data/events.js';
import { renderRuns, renderProjectBar } from '../render/sidebar.js';
import { renderMeta } from '../render/detail.js';
import { renderRight } from '../render/views.js';
import { fetchRuns, fetchRuntimeConfig, setProjectFilter } from '../data/store.js';

export const app = {
  // 状态与钩子
  state,
  on,
  // 状态文案
  STATUS_LABEL,
  // 网络 / 提示 / 格式化工具
  apiFetch,
  toast,
  esc,
  fmtDuration,
  fmtTokens,
  liveDuration,
  elapsedMsOf,
  calcTokenRate,
  liveTokenRate,
  fmtTokenRate,
  // 数据派生
  modelShortName,
  // 渲染入口
  renderRuns,
  renderProjectBar,
  renderMeta,
  renderRight,
  // 数据流
  fetchRuns,
  fetchRuntimeConfig,
  setProjectFilter,
};

