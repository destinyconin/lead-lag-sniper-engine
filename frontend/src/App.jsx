import React, { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  ArrowDownRight,
  ArrowUpRight,
  BarChart2,
  Check,
  Cpu,
  CreditCard,
  DollarSign,
  Grid,
  Layers,
  Lock,
  LogOut,
  Menu,
  Moon,
  PauseCircle,
  Percent,
  PlayCircle,
  Plus,
  Power,
  Radar,
  RefreshCw,
  Search,
  Shield,
  Sliders,
  Sun,
  Terminal,
  Trash2,
  TrendingUp,
  User,
  Users,
  Wallet,
  Wifi,
  X,
  Zap,
} from 'lucide-react';
import MarketSentimentChart from './components/MarketSentimentChart';
import EquityChart from './components/EquityChart';
import ManualDirectionalPanel from './components/ManualDirectionalPanel';
import { AuthModal, MembershipCenterView, AdminSystemView } from './components/UserMembershipViews';
import {
  formatLocalDateTime,
  formatLocalMonthDayTime,
  formatLocalTime,
  formatLocalTimeMs,
  getClientTimezoneOffsetLabel,
  getClientTimezoneTooltip,
} from './utils/clientTime';

const STRATEGY_STATE_PIPELINES = {
  LEAD_LAG: [
    { key: 'IDLE', step: '1', label: '空闲监控', desc: '监听价差脉冲' },
    { key: 'SIGNALED', step: '2', label: '信号锁定', desc: '同步互斥加锁' },
    { key: 'SUBMITTED', step: '3', label: '保留价报单', desc: '发射限价IOC' },
    { key: 'RECONCILE', step: '4', label: '回报对账', desc: '私有流核验' },
    { key: 'HOLDING', step: '5', label: '持仓监控', desc: '事件驱动巡检' },
    { key: 'EXITING', step: '6', label: '平仓执行', desc: '撤单与重试' },
    { key: 'CLOSED', step: '7', label: '盈亏核算', desc: '异步队列落库' },
    { key: 'COOLDOWN', step: '8', label: '防抖冷却', desc: '抑制尾随重入' },
  ],
  LONG_SHORT_GRID: [
    { key: 'ANCHOR', step: '1', label: '中枢铺网', desc: '建立双向档位' },
    { key: 'WATCH', step: '2', label: '双向巡航', desc: '跌破接多·涨破开空' },
    { key: 'ENTERING', step: '3', label: '限价建仓', desc: 'IOC吃单成交' },
    { key: 'HOLDING', step: '4', label: '挂单守护', desc: 'Maker止盈·破网止损' },
    { key: 'EXITING', step: '5', label: '平仓结算', desc: '止盈或硬止损' },
    { key: 'RECENTER', step: '6', label: '套利闭环', desc: '空仓漂移重锚' },
  ],
  REVERSE_GRID: [
    { key: 'ANCHOR', step: '1', label: '中枢待锁', desc: '涨破L1锁多·跌破S1锁空' },
    { key: 'LOCKED', step: '2', label: '底仓锁向', desc: 'Q/Q\'底仓·逆向格套利' },
    { key: 'PYRAMID', step: '3', label: '递减加仓', desc: '50%·30%·10%金字塔' },
    { key: 'TRAILING', step: '4', label: '组移动止盈', desc: '均价保底·0.8%回撤' },
    { key: 'EXITING', step: '5', label: '全平对账', desc: '顶格或残仓清零' },
    { key: 'COOLDOWN', step: '6', label: '冷却重锚', desc: '止盈30m·止损1h' },
  ],
  TREND_GRID: [
    { key: 'DEADZONE', step: '1', label: '死区观察', desc: '过滤震荡噪音' },
    { key: 'BREAKOUT', step: '2', label: '首格突破', desc: 'L1·S1顺势开仓' },
    { key: 'PYRAMID', step: '3', label: '金字塔加仓', desc: 'L2..Ln递减顺加' },
    { key: 'PROTECT', step: '4', label: '保本锁利', desc: '条件止损上移' },
    { key: 'TRAILING', step: '5', label: '追踪收割', desc: '回撤批量止盈' },
    { key: 'COOLDOWN', step: '6', label: '空仓重锚', desc: '冷却后重建中枢' },
  ],
  MANUAL_DIR_GRID: [
    { key: 'STANDBY', step: '1', label: '暂停待命', desc: '等待手动开多/空' },
    { key: 'LOCKED', step: '2', label: '手动建仓', desc: '一键开多/开空' },
    { key: 'PYRAMID', step: '3', label: '顺势加仓', desc: 'L2..Ln或S2..Sn' },
    { key: 'TRAILING', step: '4', label: '移动止盈', desc: '组回撤锁定利润' },
    { key: 'EXITING', step: '5', label: '全平对账', desc: '顶格或残仓清零' },
    { key: 'PAUSED', step: '6', label: '止盈/损暂停', desc: '等待下次手动点击' },
  ],
};

function resolveStrategyStateMachine(cfg, tel) {
  const st = cfg?.strategy_type || tel?.strategy_type || 'LEAD_LAG';
  const pipeline = STRATEGY_STATE_PIPELINES[st] || STRATEGY_STATE_PIPELINES.LEAD_LAG;
  const rawState = tel?.state || 'IDLE';
  const grid = tel?.grid || null;
  const levels = Array.isArray(grid?.levels) ? grid.levels : [];
  const precRaw = cfg?.price_precision ?? 4;
  const refPx = Number(tel?.follower_mid || grid?.center_price || 0);
  const prec = refPx > 0 && refPx < 0.0005 ? Math.max(8, precRaw) : precRaw;
  const fmtPx = (v) => (Number(v) > 0 ? Number(v).toFixed(prec) : '--');
  const fmtSigned = (v) => {
    const n = Number(v || 0);
    return `${n >= 0 ? '+' : '-'}$${Math.abs(n).toFixed(2)}`;
  };

  if (st === 'LEAD_LAG') {
    const isUncertain = rawState === 'EXIT_UNCERTAIN';
    const activeKey = isUncertain ? 'EXITING' : rawState;
    const activeIdx = Math.max(0, pipeline.findIndex((p) => p.key === activeKey));
    const pushGapMs = Math.round(Number(tel?.follower_age_ms ?? 0));
    const jumpPct = Number(tel?.instant_jump_pct ?? 0);
    const targetPct = (cfg?.min_jump_pct ?? 0.006) * 100;
    return {
      strategyType: st,
      pipeline,
      activeKey,
      activeIdx,
      isUncertain,
      gridColsClass: 'grid-cols-2 sm:grid-cols-4 lg:grid-cols-8',
      subtitle: `净利 ≥ ${((cfg?.take_profit_pct ?? 0.0025) * 100).toFixed(2)}% · 窗口 ${cfg?.window_ms ?? 150}ms · 脉冲阈值 ${targetPct.toFixed(2)}%`,
      metrics: [
        { label: '对数基差', value: `${Number(tel?.basis_bps ?? 0).toFixed(1)} bp`, tone: 'main' },
        {
          label: '瞬时脉冲 / 阈值',
          value: `${jumpPct.toFixed(2)}% / ${targetPct.toFixed(2)}%`,
          tone: Math.abs(jumpPct) >= targetPct ? 'emerald' : 'main',
        },
        { label: '动态收敛 β', value: `${Number(tel?.estimated_beta ?? cfg?.beta_coeff ?? 0.88).toFixed(2)}`, tone: 'main' },
        {
          label: '盘口推送延迟',
          value: `${pushGapMs} ms`,
          tone: pushGapMs > (cfg?.max_book_staleness_ms || 600) ? 'rose' : 'emerald',
        },
      ],
    };
  }

  const openSlots = levels.filter((lv) => lv.status === 'OPEN');
  const enteringSlots = levels.filter((lv) => lv.status === 'ENTERING');
  const exitingSlots = levels.filter((lv) => lv.status === 'EXITING');
  const openLong = Number(grid?.open_long_count ?? openSlots.filter((lv) => lv.side === 'LONG').length);
  const openShort = Number(grid?.open_short_count ?? openSlots.filter((lv) => lv.side === 'SHORT').length);
  const makerTpCount = openSlots.filter((lv) => lv.maker_tp_live).length;
  const condSlCount = openSlots.filter((lv) => lv.cond_sl_live).length;
  const centerPx = Number(grid?.center_price || 0);
  const cycles = Number(grid?.completed_cycles || 0);
  const gridNetPnl = Number(grid?.grid_net_pnl || 0);
  const stepPct = ((cfg?.grid_step_pct ?? 0.006) * 100).toFixed(2);
  const tpPct = ((cfg?.grid_take_profit_pct ?? 0.0065) * 100).toFixed(2);
  const slPct = ((cfg?.grid_stop_loss_pct ?? 0.03) * 100).toFixed(2);
  const rngPct = ((cfg?.grid_range_pct ?? 0.035) * 100).toFixed(1);

  let activeKey = pipeline[0].key;
  let subtitle = '';
  let metrics = [];

  if (st === 'LONG_SHORT_GRID') {
    if (exitingSlots.length > 0) activeKey = 'EXITING';
    else if (enteringSlots.length > 0) activeKey = 'ENTERING';
    else if (openLong + openShort > 0) activeKey = 'HOLDING';
    else if (centerPx > 0 && levels.length > 0) activeKey = 'WATCH';
    else activeKey = 'ANCHOR';

    subtitle = `传统震荡 · 步长 ${stepPct}% · 止盈 ${tpPct}% · 区间 ±${rngPct}% · 止损 ${slPct}%`;
    metrics = [
      { label: '网格中枢价', value: fmtPx(centerPx), tone: 'main' },
      { label: '活跃槽位 (多/空)', value: `${openLong} 多 / ${openShort} 空`, tone: openLong + openShort > 0 ? 'emerald' : 'main' },
      { label: '交易所保护单', value: `Maker止盈 ${makerTpCount} · 条件止损 ${condSlCount}`, tone: makerTpCount + condSlCount > 0 ? 'sky' : 'dim' },
      { label: `套利闭环 (${cycles}轮)`, value: fmtSigned(gridNetPnl), tone: gridNetPnl >= 0 ? 'emerald' : 'rose' },
    ];
  } else if (st === 'REVERSE_GRID') {
    const lockedMode = String(grid?.locked_mode || 'NONE');
    const groupTrailActive = Boolean(grid?.group_trail_active);
    const deepDipBeActive = Boolean(grid?.deep_dip_breakeven_active);
    const groupVwap = Number(grid?.group_vwap || 0);
    const groupFloor = Number(grid?.group_floor_price || 0);
    const fullTpPx = Number(grid?.full_tp_price || 0);
    const globalSlPx = Number(grid?.global_sl_price || 0);
    const cyclePhase = String(grid?.cycle_phase || 'ACTIVE');
    const cdRemSec = Number(grid?.restart_cooldown_rem_sec || 0);
    const liveTrailPx =
      lockedMode === 'LONG'
        ? Number(grid?.long_trail_stop_price || 0)
        : lockedMode === 'SHORT'
        ? Number(grid?.short_trail_stop_price || 0)
        : 0;
    const hasPyrOpen = openSlots.some((lv) => lv.role === 'PYRAMID');

    if (cyclePhase === 'COOLDOWN' || cdRemSec > 0) activeKey = 'COOLDOWN';
    else if (exitingSlots.length > 0 || cyclePhase === 'PENDING_RECONCILE') activeKey = 'EXITING';
    else if (groupTrailActive) activeKey = 'TRAILING';
    else if (hasPyrOpen) activeKey = 'PYRAMID';
    else if (lockedMode === 'LONG' || lockedMode === 'SHORT') activeKey = 'LOCKED';
    else activeKey = 'ANCHOR';

    const lockLabel = lockedMode === 'LONG' ? '多头模式(锁定)' : lockedMode === 'SHORT' ? '空头模式(锁定)' : '待锁定方向';
    const nLvls = Math.max(1, Math.round(Number(cfg?.grid_levels ?? 5) || 5));
    const rawTrig = Number(cfg?.rev_trail_start_level ?? 2);
    const effTrigLvl = rawTrig <= 0 || rawTrig > nLvls ? nLvls : Math.round(rawTrig);
    const retrPctVal = Number(grid?.trail_retracement_pct ?? cfg?.rev_trail_retracement_pct ?? 0.008) * 100;
    const tpCdMin = Number(grid?.tp_cooldown_min ?? cfg?.rev_tp_cooldown_min ?? 30);
    const slCdMin = Number(grid?.sl_cooldown_min ?? cfg?.rev_sl_cooldown_min ?? 60);
    const dynPipeline = pipeline.map((stItem) => {
      if (stItem.key === 'TRAILING') {
        return { ...stItem, desc: `过L${effTrigLvl}/S${effTrigLvl}·回撤${retrPctVal.toFixed(2)}%` };
      }
      if (stItem.key === 'COOLDOWN') {
        return { ...stItem, desc: `止盈${tpCdMin}m·止损${slCdMin}m` };
      }
      return stItem;
    });
    subtitle = `${lockLabel} · 步长 ${stepPct}% · 过L${effTrigLvl}/S${effTrigLvl}启移动止盈(${retrPctVal.toFixed(2)}%) · 全局止损 ${slPct}%`;
    metrics = [
      { label: '网格中枢 / 锁定', value: `${fmtPx(centerPx)} · ${lockedMode === 'LONG' ? '多' : lockedMode === 'SHORT' ? '空' : 'NONE'}`, tone: lockedMode !== 'NONE' ? 'emerald' : 'main' },
      { label: '在途槽位 (多/空)', value: `${openLong} 多 / ${openShort} 空`, tone: openLong + openShort > 0 ? 'emerald' : 'main' },
      {
        label: groupTrailActive
          ? 'L/S组追踪线 / 均价'
          : deepDipBeActive
          ? '全局保本止盈 / 全局止损'
          : cdRemSec > 0
          ? '重启冷却倒计时'
          : fullTpPx > 0
          ? '顶格全平 / 全局止损'
          : '追踪触发 / 全局止损',
        value: groupTrailActive
          ? `${fmtPx(liveTrailPx)} (均 ${fmtPx(groupVwap || groupFloor)})`
          : deepDipBeActive && fullTpPx > 0
          ? `${fmtPx(fullTpPx)} (${lockedMode === 'LONG' ? '均价+' : '均价-'}${(Number(grid?.breakeven_buffer_pct || 0.0018) * 100).toFixed(2)}%) / ${fmtPx(globalSlPx)}`
          : cdRemSec > 0
          ? `${Math.ceil(cdRemSec)}s (${grid?.restart_reason === 'GLOBAL_SL_COOLDOWN' ? '止损冷却' : '止盈冷却'})`
          : lockedMode !== 'NONE'
          ? `${fullTpPx > 0 ? fmtPx(fullTpPx) : `${ fmtPx(grid?.trail_trigger_price) }(不封顶)`} / ${fmtPx(globalSlPx)}`
          : `L1/S1 待触发`,
        tone: groupTrailActive ? 'emerald' : deepDipBeActive ? 'teal' : cdRemSec > 0 ? 'amber' : 'sky',
      },
      { label: `套利闭环 (${cycles}轮)`, value: fmtSigned(gridNetPnl), tone: gridNetPnl >= 0 ? 'emerald' : 'rose' },
    ];
    const activeIdxRev = Math.max(0, dynPipeline.findIndex((p) => p.key === activeKey));
    return {
      strategyType: st,
      pipeline: dynPipeline,
      activeKey,
      activeIdx: activeIdxRev,
      isUncertain: rawState === 'EXIT_UNCERTAIN',
      gridColsClass: 'grid-cols-2 sm:grid-cols-3 lg:grid-cols-6',
      subtitle,
      metrics,
    };
  } else if (st === 'TREND_GRID') {
    const hasBeProtected = openSlots.some((lv) => {
      const ep = Number(lv.entry_price || 0);
      const sl = Number(lv.sl_price || 0);
      if (ep <= 0 || sl <= 0) return false;
      return lv.side === 'LONG' ? sl >= ep : sl <= ep;
    });
    const activeTotal = openLong + openShort;
    if (exitingSlots.length > 0) activeKey = 'TRAILING';
    else if (enteringSlots.length > 0) activeKey = activeTotal >= 1 ? 'PYRAMID' : 'BREAKOUT';
    else if (activeTotal > 0) {
      if (hasBeProtected) activeKey = 'PROTECT';
      else if (activeTotal >= 2) activeKey = 'PYRAMID';
      else activeKey = 'BREAKOUT';
    } else if (centerPx > 0) activeKey = 'DEADZONE';
    else activeKey = 'COOLDOWN';

    const trailPx = openLong > 0 ? Number(grid?.long_trail_stop_price || 0) : openShort > 0 ? Number(grid?.short_trail_stop_price || 0) : 0;
    const peakOrTrough = openLong > 0 ? Number(grid?.long_peak_price || 0) : openShort > 0 ? Number(grid?.short_trough_price || 0) : 0;
    subtitle = `顺势突破 · 步长 ${stepPct}% · 死区 ${cfg?.trend_dead_zone_mult ?? 1.25}x · 追踪 ${cfg?.trend_trailing_mult ?? 1.15}x · 首格止损 ${slPct}%`;
    metrics = [
      { label: '突破中枢价', value: fmtPx(centerPx), tone: 'main' },
      { label: '金字塔在途层数', value: `${openLong} 多 / ${openShort} 空`, tone: activeTotal > 0 ? 'violet' : 'main' },
      {
        label: openShort > 0 ? '谷值 / 追踪止盈价' : '峰值 / 追踪止盈价',
        value: trailPx > 0 ? `${fmtPx(peakOrTrough)} / ${fmtPx(trailPx)}` : `条件止损 ${condSlCount} 笔`,
        tone: hasBeProtected ? 'emerald' : 'sky',
      },
      { label: `趋势收割 (${cycles}轮)`, value: fmtSigned(gridNetPnl), tone: gridNetPnl >= 0 ? 'emerald' : 'rose' },
    ];
  } else {
    // MANUAL_DIR_GRID (Manual Directional Choice — identical mechanics to REVERSE_GRID, manual start + auto-pause)
    const lockedMode = String(grid?.locked_mode || 'NONE');
    const groupTrailActive = Boolean(grid?.group_trail_active);
    const deepDipBeActive = Boolean(grid?.deep_dip_breakeven_active);
    const groupVwap = Number(grid?.group_vwap || 0);
    const groupFloor = Number(grid?.group_floor_price || 0);
    const fullTpPx = Number(grid?.full_tp_price || 0);
    const globalSlPx = Number(grid?.global_sl_price || 0);
    const cyclePhase = String(grid?.cycle_phase || 'STANDBY');
    const lastOutcome = String(grid?.last_cycle_outcome || '');
    const liveTrailPx =
      lockedMode === 'LONG'
        ? Number(grid?.long_trail_stop_price || 0)
        : lockedMode === 'SHORT'
        ? Number(grid?.short_trail_stop_price || 0)
        : 0;
    const hasPyrOpen = openSlots.some((lv) => lv.role === 'PYRAMID');

    if (exitingSlots.length > 0 || cyclePhase === 'PENDING_RECONCILE') activeKey = 'EXITING';
    else if (groupTrailActive) activeKey = 'TRAILING';
    else if (hasPyrOpen) activeKey = 'PYRAMID';
    else if (lockedMode === 'LONG' || lockedMode === 'SHORT' || cyclePhase === 'LAUNCHING') activeKey = 'LOCKED';
    else if (lastOutcome === 'TP_STANDBY' || lastOutcome === 'SL_STANDBY' || lastOutcome === 'MANUAL_STANDBY')
      activeKey = 'PAUSED';
    else activeKey = 'STANDBY';

    const lockLabel =
      lockedMode === 'LONG'
        ? '手动开多运行中'
        : lockedMode === 'SHORT'
        ? '手动开空运行中'
        : lastOutcome === 'TP_STANDBY'
        ? '已止盈暂停待命'
        : lastOutcome === 'SL_STANDBY'
        ? '已止损暂停待命'
        : '暂停待命 · 等待手动开仓';
    const retrPctVal = Number(grid?.trail_retracement_pct ?? cfg?.rev_trail_retracement_pct ?? 0.008) * 100;
    subtitle = `多空选择 · ${lockLabel} · 步长 ${stepPct}% · 回撤 ${retrPctVal.toFixed(2)}% · 全局止损 ${slPct}%`;
    metrics = [
      {
        label: '方向状态 / 中枢',
        value: `${lockedMode === 'LONG' ? '做多' : lockedMode === 'SHORT' ? '做空' : '待命'} · ${fmtPx(centerPx)}`,
        tone: lockedMode !== 'NONE' ? 'emerald' : 'main',
      },
      { label: '在途槽位 (多/空)', value: `${openLong} 多 / ${openShort} 空`, tone: openLong + openShort > 0 ? 'emerald' : 'main' },
      {
        label: groupTrailActive
          ? '组追踪止盈 / 均价'
          : deepDipBeActive
          ? '全局保本止盈 / 全局止损'
          : lockedMode !== 'NONE'
          ? '顶格全平 / 全局止损'
          : '手动启动提示',
        value: groupTrailActive
          ? `${fmtPx(liveTrailPx)} (均 ${fmtPx(groupVwap || groupFloor)})`
          : deepDipBeActive && fullTpPx > 0
          ? `${fmtPx(fullTpPx)} / ${fmtPx(globalSlPx)}`
          : lockedMode !== 'NONE'
          ? `${fullTpPx > 0 ? fmtPx(fullTpPx) : '不封顶追踪'} / ${fmtPx(globalSlPx)}`
          : lastOutcome === 'TP_STANDBY'
          ? '上轮已止盈 · 等手动点击'
          : lastOutcome === 'SL_STANDBY'
          ? '上轮已止损 · 等手动点击'
          : '等待点击开多 / 开空',
        tone: groupTrailActive ? 'emerald' : deepDipBeActive ? 'teal' : lockedMode !== 'NONE' ? 'sky' : 'dim',
      },
      { label: `已结算 (${cycles}轮)`, value: fmtSigned(gridNetPnl), tone: gridNetPnl >= 0 ? 'emerald' : 'rose' },
    ];
  }

  const activeIdx = Math.max(0, pipeline.findIndex((p) => p.key === activeKey));
  return {
    strategyType: st,
    pipeline,
    activeKey,
    activeIdx,
    isUncertain: rawState === 'EXIT_UNCERTAIN',
    gridColsClass: 'grid-cols-2 sm:grid-cols-3 lg:grid-cols-6',
    subtitle,
    metrics,
  };
}

const STATE_LABEL_MAP = {
  IDLE: '空闲监控',
  SIGNALED: '信号锁定',
  SUBMITTED: '保留价报单',
  RECONCILE: '回报对账',
  HOLDING: '持仓监控',
  EXITING: '平仓执行',
  EXIT_UNCERTAIN: '平仓核验中',
  CLOSED: '盈亏核算',
  COOLDOWN: '防抖冷却',
  GRID_WATCH: '网格巡航中',
  GRID_HOLDING: '网格持仓中',
  ENTRY_PENDING: '买一/卖一挂单中',
  MANUAL_STANDBY: '待命 · 手动开仓',
};

const STRATEGY_LABEL_MAP = {
  LEAD_LAG: '脉冲狙击',
  LONG_SHORT_GRID: '传统网格',
  REVERSE_GRID: '多空震荡',
  TREND_GRID: '顺势网格',
  MANUAL_DIR_GRID: '多空选择',
};

const STRATEGY_WORKSPACE_TABS = [
  {
    id: 'REVERSE_GRID',
    label: '多空震荡网格',
    shortLabel: '多空震荡',
    tagline: '涨破锁多 · 跌破锁空',
    desc: '涨破 L1 锁定多头、跌破 S1 锁定空头，逆向震荡逐格 Maker 挂单止盈 + 顺势加仓组移动止盈 + 深跌全局保本',
    icon: Layers,
    activeCls: 'bg-teal-600 text-white shadow-sm',
    badgeCls: 'bg-teal-500/15 text-teal-700 dark:text-teal-300',
  },
  {
    id: 'MANUAL_DIR_GRID',
    label: '多空一键开仓',
    shortLabel: '一键多空',
    tagline: 'OKX前100池一键开多/空',
    desc: '内置 OKX 市值前 100 合约池（美股 + 加密），仅手动一键开多/开空建仓，止盈/止损后自动暂停待命',
    icon: Activity,
    activeCls: 'bg-indigo-600 text-white shadow-sm',
    badgeCls: 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-300',
  },
  {
    id: 'TREND_GRID',
    label: '顺势突破网格',
    shortLabel: '顺势突破',
    tagline: '涨破追多 · 追踪止盈',
    desc: '涨破死区/布林带上轨追多、跌破下轨追空，递减金字塔重底仓 + 利弗莫尔保本上移止损 + 移动追踪止盈',
    icon: TrendingUp,
    activeCls: 'bg-violet-600 text-white shadow-sm',
    badgeCls: 'bg-violet-500/15 text-violet-700 dark:text-violet-300',
  },
  {
    id: 'LONG_SHORT_GRID',
    label: '传统震荡网格',
    shortLabel: '传统网格',
    tagline: '跌破接多 · 涨破开空',
    desc: '中心价格上下对称铺网，跌破买多、涨破开空，逐格 Maker 挂单固定止盈捕获箱体震荡收益',
    icon: Grid,
    activeCls: 'bg-sky-600 text-white shadow-sm',
    badgeCls: 'bg-sky-500/15 text-sky-700 dark:text-sky-300',
  },
  {
    id: 'LEAD_LAG',
    label: '跨所脉冲狙击',
    shortLabel: '脉冲狙击',
    tagline: '高频价差毫秒狙击',
    desc: '监听领先交易所毫秒级瞬时脉冲，跟随所滑点保留价 IOC 狙击 + 动态收敛 β 退出',
    icon: Zap,
    activeCls: 'bg-[#0f1419] text-white dark:bg-gradient-to-r dark:from-[#ebd0a3] dark:to-[#c69854] dark:text-[#12100d] shadow-sm',
    badgeCls: 'bg-slate-500/15 text-sub',
  },
];

const STRATEGY_WORKSPACE_ID_SET = new Set(STRATEGY_WORKSPACE_TABS.map((t) => t.id));

const EXCHANGE_SHORT_LABEL_MAP = {
  okx: 'OKX',
  binanceusdm: '币安',
  bybit: 'Bybit',
  gate: 'Gate.io',
  bitget: 'Bitget',
  krakenfutures: 'Kraken',
  futu: '富途牛牛',
  moomoo: 'moomoo',
  ibkr: 'IBKR盈透',
  schwab: 'Schwab嘉信',
};

const EXCHANGE_SELECT_OPTIONS = [
  { id: 'okx', label: 'OKX Swap (欧易永续)', group: 'crypto' },
  { id: 'binanceusdm', label: 'Binance USDM (币安合约)', group: 'crypto' },
  { id: 'bybit', label: 'Bybit Unified (Bybit永续)', group: 'crypto' },
  { id: 'gate', label: 'Gate.io Futures (芝麻开门)', group: 'crypto' },
  { id: 'bitget', label: 'Bitget Futures (Bitget合约)', group: 'crypto' },
  { id: 'krakenfutures', label: 'Kraken Futures (Kraken合约)', group: 'crypto' },
  { id: 'futu', label: '富途牛牛 (Futu OpenD 证券)', group: 'broker' },
  { id: 'moomoo', label: 'moomoo (Moomoo OpenD 国际)', group: 'broker' },
  { id: 'ibkr', label: 'IBKR (盈透证券 TWS/Web API)', group: 'broker' },
  { id: 'schwab', label: 'Charles Schwab (嘉信理财 API)', group: 'broker' },
];

const TRADITIONAL_BROKER_IDS = new Set(['futu', 'moomoo', 'ibkr', 'schwab']);

const isUsdEquityItem = (symbol, exchangeId) => {
  const ex = String(exchangeId || '').toLowerCase();
  const s = String(symbol || '').toUpperCase();
  return TRADITIONAL_BROKER_IDS.has(ex) || s.endsWith('/USD') || s.startsWith('US.');
};

const formatBrokerNativeSymbol = (symbol, exchangeId) => {
  const ex = String(exchangeId || 'okx').toLowerCase();
  const raw = String(symbol || '').toUpperCase();
  const base = raw.replace(/^US\./, '').split(':')[0].split('/')[0];
  const normBase = base === 'BRKB' ? 'BRK.B' : base;
  if (ex === 'futu' || ex === 'moomoo') return `US.${normBase}`;
  if (ex === 'ibkr' || ex === 'schwab') return normBase;
  if (ex === 'okx') return `${base === 'ANT' ? 'ANTHROPIC' : base}-USDT-SWAP`;
  return raw;
};

const isGridStrategyType = (st) =>
  st === 'LONG_SHORT_GRID' || st === 'REVERSE_GRID' || st === 'TREND_GRID' || st === 'MANUAL_DIR_GRID';

const calcPyramidWeights = (count, decayEnabled = true) => {
  const n = Math.max(1, Math.min(30, Math.round(Number(count) || 1)));
  if (!decayEnabled || n === 1) return Array.from({ length: n }, () => 1 / n);
  const presets = {
    2: [0.6, 0.4],
    3: [0.5, 0.3, 0.2],
    4: [0.38, 0.27, 0.2, 0.15],
    5: [0.3, 0.24, 0.19, 0.15, 0.12],
  };
  if (presets[n]) return presets[n];
  const raw = Array.from({ length: n }, (_, i) => 0.65 ** i);
  const total = raw.reduce((a, b) => a + b, 0);
  return raw.map((w) => w / total);
};

const suggestLinkedGridRange = (levels, stepRatio) => {
  const n = Math.max(1, Math.min(30, Math.round(Number(levels) || 3)));
  const step = Math.max(0.0005, Number(stepRatio) || 0.006);
  const span = n * step;
  const buffered = Math.max(span * 1.15, span + 0.005);
  // Round up cleanly to nearest 0.1% (0.001)
  return Math.min(0.8, Math.ceil(buffered * 1000) / 1000);
};

const DEFAULT_REV_L_PCTS = [100, 70, 40, 100, 0];
const DEFAULT_REV_S_PCTS = [40, 40, 40, 40, 40];

const parseLevelPctArray = (rawStr, count, fallbackArr, minFirst = 0) => {
  const n = Math.max(1, Math.min(30, Math.round(Number(count) || 1)));
  const out = [];
  if (rawStr !== undefined && rawStr !== null && String(rawStr).trim() !== '') {
    String(rawStr)
      .trim()
      .split(/[,;，；\s]+/)
      .forEach((tok) => {
        const clean = tok.replace('%', '').trim();
        if (!clean) return;
        const v = Number(clean);
        if (Number.isFinite(v)) {
          out.push(Math.max(0, Math.min(1000, Number(v.toFixed(2)))));
        }
      });
  }
  const base = out.length > 0 ? out : [...fallbackArr];
  base[0] = Math.max(minFirst, base[0]);
  while (base.length < n) {
    base.push(base[base.length - 1]);
  }
  return base.slice(0, n);
};

const buildGridPreviewAndDiagnostics = (cfg, okxMinNotional = 0, followerMid = 0) => {
  const n = Math.max(1, Math.min(30, Math.round(Number(cfg.grid_levels ?? 3) || 3)));
  const step = Math.max(0.0001, Number(cfg.grid_step_pct ?? 0.008) || 0.008);
  const tp = Math.max(0.0001, Number(cfg.grid_take_profit_pct ?? 0.0085) || 0.0085);
  const rng = Math.max(0.001, Number(cfg.grid_range_pct ?? 0.028) || 0.028);
  const sl = Math.max(0.002, Number(cfg.grid_stop_loss_pct ?? 0.038) || 0.038);
  const lev = Math.max(1, Number(cfg.leverage ?? 5) || 5);
  const orderUsdt = Math.max(1, Number(cfg.order_usdt ?? 10) || 10);
  const dzMult = Math.max(0.5, Number(cfg.trend_dead_zone_mult ?? 1.25) || 1.25);
  const st = cfg.strategy_type || 'LONG_SHORT_GRID';
  const isTrendLike = st === 'TREND_GRID';
  const isRev = st === 'REVERSE_GRID' || st === 'MANUAL_DIR_GRID';
  const decay = Boolean(cfg.trend_pyramid_decay ?? true);
  const usePo = Boolean(cfg.use_post_only_tp ?? true);
  const effRtFee = usePo && st !== 'TREND_GRID' ? 0.0007 : 0.001;

  const totalSpan = n * step;
  const revLPcts = parseLevelPctArray(cfg.rev_l_pcts, n, DEFAULT_REV_L_PCTS, 1);
  const revSPcts = parseLevelPctArray(cfg.rev_s_pcts, n, DEFAULT_REV_S_PCTS, 0);
  const revCPct = Math.max(0, Math.min(1000, Number(cfg.rev_c_pct ?? 100)));
  const rawRevStart = Number(cfg.rev_trail_start_level ?? 2);
  const revEffTrigLvl = rawRevStart <= 0 || rawRevStart > n ? n : Math.round(rawRevStart);
  const revCapAtMax = (cfg.rev_max_level_mode || 'CAP_TP') === 'CAP_TP' && revEffTrigLvl < n && n >= 2;

  let legs = [];
  let sideBudget = orderUsdt * n;
  if (isRev) {
    // Build combined preview of Q/L2..Ln and C/S1..Sn active non-zero legs
    const pyrEnd = revCapAtMax ? n - 1 : n;
    for (let i = 1; i <= pyrEnd; i += 1) {
      const pct = revLPcts[i - 1];
      if (pct <= 0) continue;
      const legUsdt = Number(((orderUsdt * pct) / 100).toFixed(2));
      legs.push({
        slot: i === 1 ? 'Q(L1)' : `L${i}`,
        levelIdx: i,
        weightPct: pct,
        usdt: legUsdt,
        mrDistPct: i * step,
        clippedInMr: false,
        belowMin: okxMinNotional > 0 && legUsdt < okxMinNotional * 1.02,
      });
    }
    if (revCPct > 0) {
      const cUsdt = Number(((orderUsdt * revCPct) / 100).toFixed(2));
      legs.push({
        slot: 'C',
        levelIdx: 0,
        weightPct: revCPct,
        usdt: cUsdt,
        mrDistPct: 0,
        clippedInMr: false,
        belowMin: okxMinNotional > 0 && cUsdt < okxMinNotional * 1.02,
      });
    }
    for (let i = 1; i <= n; i += 1) {
      const pct = revSPcts[i - 1];
      if (pct <= 0) continue;
      const legUsdt = Number(((orderUsdt * pct) / 100).toFixed(2));
      legs.push({
        slot: `S${i}`,
        levelIdx: i,
        weightPct: pct,
        usdt: legUsdt,
        mrDistPct: i * step,
        clippedInMr: false,
        belowMin: okxMinNotional > 0 && legUsdt < okxMinNotional * 1.02,
      });
    }
    // Max simultaneous single-side exposure = max(dip exposure Q+C+S1..Sn+un-trailed L, trend pyramid Q+L2..L_{end})
    const oscSumPct =
      revLPcts[0] +
      revCPct +
      revSPcts.reduce((a, b) => a + b, 0) +
      revLPcts.slice(1, Math.max(1, revEffTrigLvl - 1)).reduce((a, b) => a + b, 0);
    const trendSumPct = revLPcts.slice(0, pyrEnd).reduce((a, b) => a + b, 0);
    sideBudget = (orderUsdt * Math.max(oscSumPct, trendSumPct)) / 100;
  } else {
    const weights = isTrendLike ? calcPyramidWeights(n, decay) : Array.from({ length: n }, () => 1 / n);
    legs = weights.map((w, idx) => {
      const levelIdx = idx + 1;
      const legUsdt = isTrendLike && decay ? Number((sideBudget * w).toFixed(2)) : Number(orderUsdt.toFixed(2));
      const mrDistPct = levelIdx * step;
      const clippedInMr = st !== 'TREND_GRID' && levelIdx > 1 && mrDistPct > rng + 1e-6;
      const belowMin = okxMinNotional > 0 && legUsdt < okxMinNotional * 1.02;
      return {
        slot: `L${levelIdx}`,
        levelIdx,
        weightPct: Number((w * 100).toFixed(1)),
        usdt: legUsdt,
        mrDistPct,
        clippedInMr,
        belowMin,
      };
    });
  }
  if (legs.length === 0) {
    legs.push({ slot: 'L1', levelIdx: 1, weightPct: 100, usdt: orderUsdt, mrDistPct: step, clippedInMr: false, belowMin: false });
  }
  const sideMargin = sideBudget / lev;

  const activeMrLegs = legs.filter((l) => !l.clippedInMr);
  const thinnestLeg = legs.reduce((minL, l) => (l.usdt < minL.usdt ? l : minL), legs[0]);
  // Exact worst-case Global SL loss for REVERSE_GRID (all dip slots + Q + any un-trailed pyramid legs stopping at S_n*(1-sl))
  let revWorstLoss = 0;
  if (isRev) {
    const gslRatio = Math.max(0.05, 1 - n * step) * Math.max(0.05, 1 - sl);
    // Q at 1 + step
    const qNotional = (orderUsdt * revLPcts[0]) / 100;
    revWorstLoss += qNotional * Math.max(0, (1 + step - gslRatio) / (1 + step) + 0.001);
    // Any L2..L_{trig-1} that could open before trailing starts and ride down to Global SL
    for (let i = 2; i < revEffTrigLvl; i += 1) {
      const u = (orderUsdt * (revLPcts[i - 1] || 0)) / 100;
      const ep = 1 + i * step;
      revWorstLoss += u * Math.max(0, (ep - gslRatio) / ep + 0.001);
    }
    // C at 1.0
    if (revCPct > 0) {
      const u = (orderUsdt * revCPct) / 100;
      revWorstLoss += u * Math.max(0, 1 - gslRatio + 0.001);
    }
    // S1..Sn at 1 - i*step
    for (let i = 1; i <= n; i += 1) {
      const u = (orderUsdt * (revSPcts[i - 1] || 0)) / 100;
      const ep = Math.max(0.05, 1 - i * step);
      revWorstLoss += u * Math.max(0, (ep - gslRatio) / ep + 0.001);
    }
  }
  const worstSlLossUsdt =
    st === 'TREND_GRID'
      ? Number((orderUsdt * n * calcPyramidWeights(n, decay)[0] * Math.min(sl, dzMult * step) + sideBudget * 0.001).toFixed(2))
      : isRev
      ? Number(revWorstLoss.toFixed(2))
      : Number(
          (
            activeMrLegs.reduce((acc, l) => acc + l.usdt * Math.max(0, sl - l.mrDistPct), 0) +
            activeMrLegs.reduce((acc, l) => acc + l.usdt, 0) * 0.001
          ).toFixed(2)
        );
  const slRoePct = Number((sl * lev * 100).toFixed(1));
  const minWeightRatio = Math.max(0.0001, (thinnestLeg?.weightPct || 100) / 100);
  const minSuggestedOrderUsdt =
    okxMinNotional > 0 && isRev
      ? Math.ceil((okxMinNotional * 1.08) / minWeightRatio)
      : okxMinNotional > 0 && isTrendLike && decay
      ? Math.ceil((okxMinNotional * 1.08) / (n * Math.min(...calcPyramidWeights(n, decay))))
      : okxMinNotional > 0
      ? Math.ceil(okxMinNotional * 1.08)
      : 0;

  const alerts = [];
  if (st !== 'TREND_GRID' && !isRev && totalSpan > rng + 1e-6) {
    alerts.push({
      severity: 'error',
      msg: `层数×间距 (${n}×${(step * 100).toFixed(2)}%=${(totalSpan * 100).toFixed(2)}%) 超出区间总跨度 ±${(
        rng * 100
      ).toFixed(2)}%，外层 ${n - activeMrLegs.length} 格会被裁切不铺`,
    });
  }
  if (st !== 'TREND_GRID' && !isRev && tp < step - 1e-6) {
    alerts.push({
      severity: 'error',
      msg: `单格止盈 (${(tp * 100).toFixed(2)}%) 低于每格间距 (${(step * 100).toFixed(2)}%)，存在止盈倒挂`,
    });
  }
  if (st !== 'TREND_GRID' && !isRev && tp <= effRtFee) {
    alerts.push({
      severity: 'error',
      msg: `单格止盈 (${(tp * 100).toFixed(2)}%) 未覆盖双边手续费 (${(effRtFee * 100).toFixed(2)}%)`,
    });
  }
  if (isRev && step <= effRtFee) {
    alerts.push({
      severity: 'error',
      msg: `每格间距 (${(step * 100).toFixed(2)}%) 未覆盖双边手续费 (${(effRtFee * 100).toFixed(2)}%)，逆向格卖出一格将净亏损`,
    });
  }
  if (st === 'LONG_SHORT_GRID' && sl <= rng + 1e-6) {
    alerts.push({
      severity: 'error',
      msg: `破网硬止损 (${(sl * 100).toFixed(2)}%) ≤ 区间总跨度 (±${(rng * 100).toFixed(2)}%)，未出区间即强平`,
    });
  }
  if (isRev && sl <= step + 1e-6) {
    alerts.push({
      severity: 'error',
      msg: `全局止损距离 (${(sl * 100).toFixed(2)}%) ≤ 每格间距 (${(step * 100).toFixed(2)}%)，距离 S${n}/L${n} 过近易误扫清仓`,
    });
  }
  if (isRev && revEffTrigLvl > 2 && revLPcts.slice(1, revEffTrigLvl - 1).some((p) => p > 0)) {
    alerts.push({
      severity: 'warn',
      msg: `当前设为穿过 L${revEffTrigLvl}/S${revEffTrigLvl} 才启动移动止盈：若行情冲至 L2~L${revEffTrigLvl - 1} 加仓后未触及 L${revEffTrigLvl} 即掉头回落，高位顺势加仓单将无追踪保护并与下方 C/S 抄底仓叠加（若不想高位叠加，可将 L2~L${revEffTrigLvl - 1} 设为 0% 或改回 L2 启动）`,
    });
  }
  if (isRev && n >= 2 && revLPcts[1] > revLPcts[0]) {
    alerts.push({
      severity: 'warn',
      msg: `顺势档 L2 (${revLPcts[1]}%) 高于底仓 L1 (${revLPcts[0]}%) 属倒金字塔加仓，会显著抬高整组加权均价`,
    });
  }
  if (isTrendLike && dzMult * step > rng + 1e-6) {
    alerts.push({
      severity: 'warn',
      msg: `顺势死区 (${(dzMult * step * 100).toFixed(2)}%) 超出区间 (±${(rng * 100).toFixed(2)}%)`,
    });
  } else if (isTrendLike && (dzMult > 2.0 + 1e-6 || dzMult * step > Math.max(0.018, step * 2.2) + 1e-6)) {
    alerts.push({
      severity: 'warn',
      msg: `顺势死区 (${dzMult}x = ${(dzMult * step * 100).toFixed(2)}%) 偏宽，低波行情易难触发（建议 1.0x~1.5x；开启布林带确认后引擎会自动按 BBW 收敛首格）`,
    });
  }
  if (slRoePct > 35) {
    alerts.push({
      severity: 'warn',
      msg: `${lev}x 杠杆折算保证金硬止损达 ${slRoePct.toFixed(1)}% (>35%)，单边极端行情回撤偏大`,
    });
  }
  if (okxMinNotional > 0 && thinnestLeg.usdt < okxMinNotional * 1.02) {
    alerts.push({
      severity: 'error',
      msg: `最薄单层 ${thinnestLeg.slot} (${thinnestLeg.usdt.toFixed(1)}U) 低于 OKX 实时最小开仓额 (${okxMinNotional.toFixed(
        2
      )}U)${minSuggestedOrderUsdt > orderUsdt ? `，建议单格金额 ≥ ${minSuggestedOrderUsdt}U` : ''}`,
    });
  }

  return {
    n,
    step,
    tp,
    rng,
    sl,
    lev,
    totalSpan,
    sideBudget,
    sideMargin,
    legs,
    activeMrCount: activeMrLegs.length,
    thinnestLeg,
    worstSlLossUsdt,
    slRoePct,
    okxMinNotional,
    minSuggestedOrderUsdt,
    followerMid,
    alerts,
  };
};

const strategyBadgeClass = (st, active = false) => {
  if (st === 'TREND_GRID') {
    return active ? 'bg-violet-500 text-white' : 'bg-violet-500/15 text-violet-600 dark:text-violet-300';
  }
  if (st === 'MANUAL_DIR_GRID') {
    return active ? 'bg-indigo-600 text-white' : 'bg-indigo-500/15 text-indigo-600 dark:text-indigo-300';
  }
  if (st === 'REVERSE_GRID') {
    return active ? 'bg-teal-500 text-white' : 'bg-teal-500/15 text-teal-600 dark:text-teal-300';
  }
  if (st === 'LONG_SHORT_GRID') {
    return active ? 'bg-sky-500 text-white' : 'bg-sky-500/15 text-sky-600 dark:text-sky-400';
  }
  return active ? 'bg-white/15 text-white' : 'surface-subtle text-sub';
};

const GRID_MODE_LABEL_MAP = {
  LONG_SHORT: '多空双开网格',
  LONG_ONLY: '仅做多网格',
  SHORT_ONLY: '仅做空网格',
};

const DIRECTION_LABEL_MAP = {
  BOTH: '多空双向',
  LONG_ONLY: '仅限做多',
  SHORT_ONLY: '仅限做空',
};

const EXIT_BADGE_MAP = {
  TAKE_PROFIT: {
    text: '目标止盈',
    cls: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/30',
  },
  TRAILING_TP: {
    text: '追踪止盈',
    cls: 'bg-teal-500/10 text-teal-600 dark:text-teal-400 border-teal-500/30',
  },
  REVERSAL_SL: {
    text: '反转止损',
    cls: 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/30',
  },
  HARD_SL: {
    text: '硬性止损',
    cls: 'bg-rose-500/10 text-rose-600 dark:text-rose-400 border-rose-500/30',
  },
  TIMEOUT: {
    text: '超时平仓',
    cls: 'surface-subtle text-sub',
  },
  KILL_SWITCH: {
    text: '熔断强平',
    cls: 'bg-red-500/15 text-red-600 dark:text-red-400 border-red-500/40',
  },
  GRID_TP: {
    text: '网格止盈',
    cls: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/30',
  },
  GRID_TRAIL_TP: {
    text: '组移动止盈',
    cls: 'bg-teal-500/15 text-teal-600 dark:text-teal-300 border-teal-500/30',
  },
  GRID_GROUP_TP: {
    text: '顶格全平止盈',
    cls: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-300 border-emerald-500/40',
  },
  GRID_BREAKEVEN_TP: {
    text: '全局保本止盈',
    cls: 'bg-teal-500/15 text-teal-600 dark:text-teal-300 border-teal-500/35',
  },
  GRID_GLOBAL_SL: {
    text: '全局止损清仓',
    cls: 'bg-rose-500/15 text-rose-600 dark:text-rose-300 border-rose-500/40',
  },
  GRID_SL: {
    text: '网格止损',
    cls: 'bg-rose-500/10 text-rose-600 dark:text-rose-400 border-rose-500/30',
  },
  GRID_SL_BREACHED: {
    text: '挂止损击穿急平',
    cls: 'bg-rose-500/15 text-rose-600 dark:text-rose-300 border-rose-500/40',
  },
  GRID_SL_FAILOVER: {
    text: '条件止损兜底平仓',
    cls: 'bg-rose-500/15 text-rose-600 dark:text-rose-300 border-rose-500/40',
  },
  GRID_RECONCILE_RESIDUAL: {
    text: '对账残仓清零',
    cls: 'bg-sky-500/15 text-sky-600 dark:text-sky-300 border-sky-500/35',
  },
  TREND_TRAIL_TP: {
    text: '顺势追踪止盈',
    cls: 'bg-teal-500/15 text-teal-600 dark:text-teal-300 border-teal-500/30',
  },
  TREND_SL: {
    text: '顺势硬止损',
    cls: 'bg-rose-500/10 text-rose-600 dark:text-rose-400 border-rose-500/30',
  },
  TREND_BE_SL: {
    text: '浮盈保本止损',
    cls: 'bg-sky-500/10 text-sky-600 dark:text-sky-300 border-sky-500/30',
  },
  MANUAL_CLOSE: {
    text: '手动平仓',
    cls: 'surface-subtle text-sub',
  },
};

function PercentNumberInput({
  valueRatio,
  defaultRatio = 0,
  scale = 100,
  decimals = 2,
  step = '0.05',
  min,
  max,
  onChangeRatio,
  className = 'input-field font-mono',
}) {
  const [focused, setFocused] = useState(false);
  const [draft, setDraft] = useState('');
  const formatted = ((Number(valueRatio ?? defaultRatio) || 0) * scale).toFixed(decimals);

  return (
    <input
      type="number"
      step={step}
      min={min}
      max={max}
      value={focused ? draft : formatted}
      onFocus={() => {
        setFocused(true);
        setDraft(formatted);
      }}
      onChange={(e) => {
        const raw = e.target.value;
        setDraft(raw);
        if (raw !== '' && raw !== '-' && raw !== '.') {
          const parsed = Number(raw);
          if (Number.isFinite(parsed)) {
            onChangeRatio(Number((parsed / scale).toFixed(decimals + 4)));
          }
        }
      }}
      onBlur={() => {
        setFocused(false);
      }}
      className={className}
    />
  );
}

export default function App() {
  const [theme, setTheme] = useState(() => localStorage.getItem('sniper_theme') || 'light');
  const [activeTab, setActiveTab] = useState('radar');
  const [selectedSymbol, setSelectedSymbol] = useState('XRP/USDT:USDT');
  const selectedSymbolRef = useRef('XRP/USDT:USDT');
  selectedSymbolRef.current = selectedSymbol;
  const wsRef = useRef(null);
  const [wsConnected, setWsConnected] = useState(false);

  useEffect(() => {
    const root = document.documentElement;
    root.setAttribute('data-theme', theme);
    if (theme === 'dark') {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
    localStorage.setItem('sniper_theme', theme);
  }, [theme]);

  const [snapshot, setSnapshot] = useState({
    ts: 0,
    trading_mode: 'SHADOW',
    feed_source: 'HIGH_FREQ_SIM',
    live_status: {
      binance_ws_connected: false,
      okx_ws_connected: false,
      follower_has_api_key: false,
      follower_exchange_name: 'OKX Swap (欧易永续)',
      leader_exchange_name: 'Binance USDM (币安合约)',
      last_ws_error: '',
    },
    last_order_rtt_ms: 24.5,
    risk: {
      kill_switch_active: false,
      trading_mode: 'SHADOW',
      feed_source: 'AUTO',
      max_daily_loss_usdt: 150,
      max_consecutive_losses: 5,
      max_concurrent_positions: 2,
      max_exposure_usdt: 1500,
      latency_circuit_breaker_ms: 250,
      auto_disable_rolling_trades: 8,
      cooldown_ms: 500,
      shadow_base_latency_ms: 26,
      shadow_latency_jitter_ms: 12,
      shadow_adverse_selection_prob: 0.25,
    },
    exchange_health: {},
    telemetry: {},
    active_positions: [],
    position_pnl_summary: {
      total_positions: 0,
      profit_count: 0,
      loss_count: 0,
      flat_count: 0,
      total_profit_usdt: 0,
      total_loss_usdt: 0,
      net_unrealized_usdt: 0,
      total_notional_usdt: 0,
      net_unrealized_pct: 0,
    },
    radar_series: {},
    logs: [],
    reality_gap: {
      shadow_trades: 0,
      shadow_win_rate_pct: 72.0,
      shadow_fill_rate_pct: 68.0,
      shadow_net_pnl_usdt: 0,
      projected_live_fill_rate_pct: 12.5,
      projected_live_win_rate_pct: 51.0,
      breakeven_win_rate_pct: 64.3,
      colocation_gap_ms: 22.0,
      mainstream_verdict: '极难盈利 (做市商专线 <2ms 垄断，逆向选择严重)',
      altcoin_verdict: '具备边际 (中小市值合约 + 二线执行所滞后达 80~250ms)',
    },
    stats: {
      total_signals: 0,
      ioc_filled_count: 0,
      ioc_missed_count: 0,
      reconciled_count: 0,
      win_count: 0,
      loss_count: 0,
      win_rate_pct: 0,
      fill_rate_pct: 0,
      profit_factor: 0,
      total_gross_pnl: 0,
      total_fees: 0,
      total_net_pnl: 0,
      daily_net_pnl: 0,
      consecutive_losses: 0,
      equity_curve: [],
      recent_trades: [],
      stats_reset_at_ms: 0,
    },
  });

  const [strategies, setStrategies] = useState([]);
  const [strategyDraft, setStrategyDraft] = useState(null);

  // Monotonic snapshot ordering guard: prevents stale in-flight or buffered WS frames
  // (and out-of-order REST responses) from reverting newer UI state after any button click!
  const latestSnapMetaRef = useRef({ bootId: '', rev: -1, seq: -1 });
  const applyIncomingSnapshot = useCallback((nextSnap, source = 'ws') => {
    if (!nextSnap || typeof nextSnap !== 'object') return false;
    const nextBootId = String(nextSnap.engine_boot_id || '');
    const hasMeta =
      nextSnap.state_rev !== undefined &&
      nextSnap.snapshot_seq !== undefined &&
      Number.isFinite(Number(nextSnap.state_rev)) &&
      Number.isFinite(Number(nextSnap.snapshot_seq));
    const nextRev = hasMeta ? Number(nextSnap.state_rev) : -1;
    const nextSeq = hasMeta ? Number(nextSnap.snapshot_seq) : -1;
    const cur = latestSnapMetaRef.current;

    if (source === 'reset') {
      latestSnapMetaRef.current = { bootId: nextBootId, rev: nextRev, seq: nextSeq };
      setSnapshot(nextSnap);
      return true;
    }

    // Engine restarted or switched tenant (guest <-> user): always accept and re-anchor watermark
    if (nextBootId && cur.bootId && nextBootId !== cur.bootId) {
      latestSnapMetaRef.current = { bootId: nextBootId, rev: nextRev, seq: nextSeq };
      setSnapshot(nextSnap);
      return true;
    }

    if (hasMeta && cur.rev >= 0) {
      if (nextRev < cur.rev) {
        return false;
      }
      if (nextRev === cur.rev) {
        if (source === 'ws' ? nextSeq <= cur.seq : nextSeq < cur.seq) {
          return false;
        }
      }
    }

    if (hasMeta) {
      latestSnapMetaRef.current = {
        bootId: nextBootId || cur.bootId,
        rev: Math.max(cur.rev, nextRev),
        seq: nextRev > cur.rev ? nextSeq : Math.max(cur.seq, nextSeq),
      };
    }
    setSnapshot(nextSnap);
    return true;
  }, []);

  const applyRestSnapshotAndStrategies = useCallback(
    (data) => {
      if (!data || typeof data !== 'object') return false;
      const accepted = data.snapshot ? applyIncomingSnapshot(data.snapshot, 'rest') : true;
      if (accepted && Array.isArray(data.strategies)) {
        setStrategies(data.strategies);
      }
      return accepted;
    },
    [applyIncomingSnapshot]
  );
  const [unsavedNavPrompt, setUnsavedNavPrompt] = useState(null);
  const [savingDraftOnSwitch, setSavingDraftOnSwitch] = useState(false);
  const [catalog, setCatalog] = useState([]);
  const [exchanges, setExchanges] = useState([]);
  const [riskForm, setRiskForm] = useState(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedSector, setSelectedSector] = useState('ALL');
  const [selectedExchangeFilter, setSelectedExchangeFilter] = useState('ALL');
  const [toast, setToast] = useState(null);
  const [logFilter, setLogFilter] = useState('ALL');
  const [analyticsSymbolFilter, setAnalyticsSymbolFilter] = useState('ALL');
  const [analyticsStrategyFilter, setAnalyticsStrategyFilter] = useState('ALL');
  const [showRunningOnly, setShowRunningOnly] = useState(true);
  const [marketSentiment, setMarketSentiment] = useState(null);
  const [sentimentLoading, setSentimentLoading] = useState(false);

  // User Auth & Membership State
  const [authToken, setAuthToken] = useState(() => localStorage.getItem('sniper_auth_token') || '');
  const [currentUser, setCurrentUser] = useState(null);
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [authModalMode, setAuthModalMode] = useState('login');
  const [urlInviteCode, setUrlInviteCode] = useState('');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [preflightResult, setPreflightResult] = useState(null);
  const [preflightLoading, setPreflightLoading] = useState(false);
  const [syncingPositions, setSyncingPositions] = useState(false);
  const [closingPosKey, setClosingPosKey] = useState('');
  const [resettingStats, setResettingStats] = useState(false);
  const [refreshingBalance, setRefreshingBalance] = useState(false);
  const [confirmResetStats, setConfirmResetStats] = useState(false);
  const [batchLoading, setBatchLoading] = useState(false);
  const [batchConfirmApply, setBatchConfirmApply] = useState(false);
  const [batchReport, setBatchReport] = useState(null);
  const [autoLinkGridParams, setAutoLinkGridParams] = useState(true);
  const [batchForm, setBatchForm] = useState({
    strategy_filter: 'REVERSE_GRID',
    only_running: false,
    order_usdt_str: '',
    leverage_str: '',
    grid_levels_str: '',
    grid_step_pct_str: '',
    grid_take_profit_pct_str: '',
    grid_range_pct_str: '',
    grid_stop_loss_pct_str: '',
    trend_dead_zone_mult_str: '',
    trend_trailing_mult_str: '',
    use_post_only_tp_mode: 'keep',
    sl_trigger_px_type_mode: 'keep',
    rev_max_level_mode_mode: 'keep',
    rev_breakeven_start_level_mode: 'keep',
    ll_take_profit_pct_str: '',
    ll_stop_loss_pct_str: '',
    ll_direction_mode: 'keep',
    auto_fix_anomalies: true,
    auto_link_batch: true,
  });

  const toastTimerRef = useRef(null);

  const showToast = useCallback((rawMsg, type = 'info') => {
    const fieldNameMap = {
      order_usdt: '下单名义金额(USDT)',
      leverage: '合约杠杆倍数',
      price_precision: '价格精度',
      qty_precision: '数量精度',
      min_qty: '最小下单量',
      grid_levels: '单边网格层数',
      grid_step_pct: '每格触发间距',
      grid_take_profit_pct: '单格止盈目标',
      grid_range_pct: '区间总跨度',
      grid_stop_loss_pct: '破网硬止损阈值',
      sl_trigger_px_type: '止损触发价类型',
      window_ms: '脉冲检测窗口',
      min_jump_pct: '最小脉冲幅度',
      take_profit_pct: '目标净止盈',
      stop_loss_pct: '最大硬性止损',
    };
    let safeMsg = '操作提示';
    if (typeof rawMsg === 'string' && rawMsg.trim()) {
      safeMsg = rawMsg.trim();
    } else if (Array.isArray(rawMsg)) {
      const parts = rawMsg
        .map((item) => {
          if (typeof item === 'string') return item;
          if (item && typeof item === 'object') {
            const loc = Array.isArray(item.loc) ? item.loc[item.loc.length - 1] : '';
            const label = fieldNameMap[loc] || loc || '参数';
            return `${label}: ${item.msg || '格式或范围无效'}`;
          }
          return '';
        })
        .filter(Boolean);
      safeMsg = parts.length ? `参数校验未通过（${parts.join('；')}）` : '请求参数校验未通过，请检查输入项';
    } else if (rawMsg && typeof rawMsg === 'object') {
      const inner = rawMsg.detail ?? rawMsg.message ?? rawMsg.error;
      if (typeof inner === 'string' && inner.trim()) {
        safeMsg = inner.trim();
      } else if (Array.isArray(inner)) {
        safeMsg = `参数校验未通过（${inner.map((x) => x?.msg || '').filter(Boolean).join('；') || '请检查输入'}）`;
      } else {
        safeMsg = '操作失败，请检查参数后重试';
      }
    }
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast({ msg: String(safeMsg), type });
    toastTimerRef.current = setTimeout(() => setToast(null), 4200);
  }, []);

  const authHeaders = useMemo(() => {
    return authToken ? { Authorization: `Bearer ${authToken}` } : {};
  }, [authToken]);

  const authFetch = useCallback(
    (url, options = {}) => {
      const mergedHeaders = { ...(options.headers || {}), ...authHeaders };
      return fetch(url, { ...options, headers: mergedHeaders });
    },
    [authHeaders]
  );

  const [quickManualLaunchingKey, setQuickManualLaunchingKey] = useState('');
  const [togglingSymbolKey, setTogglingSymbolKey] = useState('');
  const [symbolPauseConfirmSym, setSymbolPauseConfirmSym] = useState('');
  const [batchPauseLoading, setBatchPauseLoading] = useState(false);
  const [batchPausePopover, setBatchPausePopover] = useState(null); // null | 'pause' | 'resume'
  const [activeStrategyTab, setActiveStrategyTab] = useState(() => {
    try {
      const saved = localStorage.getItem('sniper_active_strategy_tab');
      if (saved && STRATEGY_WORKSPACE_ID_SET.has(saved)) return saved;
    } catch {}
    return 'REVERSE_GRID';
  });
  const [strategyListSearch, setStrategyListSearch] = useState('');
  const [strategyStatusFilter, setStrategyStatusFilter] = useState('ALL'); // ALL | RUNNING | HOLDING | PAUSED
  const [checkedStrategySymbols, setCheckedStrategySymbols] = useState(() => new Set());
  const [showStrategyBatchDrawer, setShowStrategyBatchDrawer] = useState(false);
  const [syncParamsConfirm, setSyncParamsConfirm] = useState(false);
  const [syncingParamsToBatch, setSyncingParamsToBatch] = useState(false);
  const [killSwitchLoading, setKillSwitchLoading] = useState(false);
  const [tradingActionLoading, setTradingActionLoading] = useState('');
  const [savingSymbol, setSavingSymbol] = useState(false);
  const [deletingSymbol, setDeletingSymbol] = useState('');
  const [addingSymbol, setAddingSymbol] = useState(false);
  const [recenteringSymbol, setRecenteringSymbol] = useState('');
  const [savingRisk, setSavingRisk] = useState(false);
  const [exchangeBusyId, setExchangeBusyId] = useState('');
  const [adoptingSymbol, setAdoptingSymbol] = useState('');
  const [analyticsPauseConfirmSym, setAnalyticsPauseConfirmSym] = useState('');
  const [clearCredConfirmExId, setClearCredConfirmExId] = useState('');

  useEffect(() => {
    latestSnapMetaRef.current = { bootId: '', rev: -1, seq: -1 };
  }, [authToken]);

  useEffect(() => {
    if (!analyticsPauseConfirmSym) return undefined;
    const t = setTimeout(() => setAnalyticsPauseConfirmSym(''), 6000);
    return () => clearTimeout(t);
  }, [analyticsPauseConfirmSym]);

  useEffect(() => {
    if (!clearCredConfirmExId) return undefined;
    const t = setTimeout(() => setClearCredConfirmExId(''), 6000);
    return () => clearTimeout(t);
  }, [clearCredConfirmExId]);

  const handleToggleSymbolPause = useCallback(
    async (symbol, nextIsRunning, closePositions = false) => {
      if (!authToken || !currentUser) {
        setAuthModalMode('login');
        setAuthModalOpen(true);
        return;
      }
      if (nextIsRunning && snapshot.risk?.trading_mode === 'LIVE' && !currentUser.can_use_live) {
        showToast('启用实盘策略运行需开通 VIP 会员', 'error');
        setActiveTab('membership');
        return;
      }
      setTogglingSymbolKey(symbol);
      try {
        const res = await fetch('/api/symbol/toggle-pause', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders },
          body: JSON.stringify({
            symbol,
            is_running: Boolean(nextIsRunning),
            close_positions: Boolean(closePositions),
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data?.ok === false) {
          showToast(data?.detail || data?.message || '操作失败', 'error');
          return;
        }
        const accepted = applyRestSnapshotAndStrategies(data);
        if (accepted && Array.isArray(data.strategies)) {
          // Sync draft's is_running if user is currently viewing this symbol so it doesn't show stale flag
          setStrategyDraft((prev) =>
            prev && prev.symbol === symbol
              ? {
                  ...prev,
                  is_running: Boolean(nextIsRunning),
                  auto_disabled_reason: nextIsRunning ? null : prev.auto_disabled_reason || '用户手动暂停新开仓',
                }
              : prev
          );
        }
        setSymbolPauseConfirmSym('');
        showToast(data.message || (nextIsRunning ? `${symbol} 已启用` : `${symbol} 已暂停`), 'success');
      } catch (e) {
        showToast(`操作异常: ${e.message}`, 'error');
      } finally {
        setTogglingSymbolKey('');
      }
    },
    [authToken, currentUser, authHeaders, showToast, snapshot.risk?.trading_mode, applyRestSnapshotAndStrategies]
  );

  const handleBatchTogglePause = useCallback(
    async (nextIsRunning, closePositions = false, targetSymbols = null) => {
      if (!authToken || !currentUser) {
        setAuthModalMode('login');
        setAuthModalOpen(true);
        return;
      }
      if (nextIsRunning && snapshot.risk?.trading_mode === 'LIVE' && !currentUser.can_use_live) {
        showToast('一键启用实盘策略需开通 VIP 会员', 'error');
        setActiveTab('membership');
        return;
      }
      setBatchPauseLoading(true);
      try {
        const bodyPayload = {
          is_running: Boolean(nextIsRunning),
          close_positions: Boolean(closePositions),
        };
        if (Array.isArray(targetSymbols) && targetSymbols.length > 0) {
          bodyPayload.symbols = targetSymbols;
        }
        const res = await fetch('/api/symbols/batch-toggle-pause', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders },
          body: JSON.stringify(bodyPayload),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data?.ok === false) {
          showToast(data?.detail || data?.message || '批量操作失败', 'error');
          return;
        }
        const accepted = applyRestSnapshotAndStrategies(data);
        if (accepted && Array.isArray(data.strategies)) {
          setStrategyDraft((prev) => {
            if (!prev) return prev;
            if (!bodyPayload.symbols || bodyPayload.symbols.includes(prev.symbol)) {
              return { ...prev, is_running: Boolean(nextIsRunning) };
            }
            return prev;
          });
        }
        setBatchPausePopover(null);
        setSymbolPauseConfirmSym('');
        showToast(data.message || (nextIsRunning ? '已一键启用' : '已一键暂停'), 'success');
      } catch (e) {
        showToast(`批量操作异常: ${e.message}`, 'error');
      } finally {
        setBatchPauseLoading(false);
      }
    },
    [authToken, currentUser, authHeaders, showToast, snapshot.risk?.trading_mode, applyRestSnapshotAndStrategies]
  );

  const handleQuickManualDirLaunch = useCallback(
    async (symbol, side) => {
      if (!authToken || !currentUser) {
        setAuthModalMode('login');
        setAuthModalOpen(true);
        return;
      }
      if (snapshot.risk?.trading_mode === 'LIVE' && !currentUser.can_use_live) {
        showToast('实盘一键开仓需开通 VIP 会员', 'error');
        setActiveTab('membership');
        return;
      }
      const key = `${symbol}:${side}`;
      setQuickManualLaunchingKey(key);
      try {
        const res = await fetch('/api/manual-dir/launch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders },
          body: JSON.stringify({
            side,
            symbols: [symbol],
            entry_mode: 'BBO_LIMIT',
            sync_template: false,
            takeover_paused_other: false,
            dry_run: false,
            auto_snap_min_notional: true,
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data?.ok) {
          showToast(data?.detail || data?.error || data?.message || '开仓失败', 'error');
          return;
        }
        applyRestSnapshotAndStrategies(data);
        showToast(data.message || `${symbol} 一键${side === 'LONG' ? '挂买一开多' : '挂卖一开空'}已触发`, 'success');
      } catch (e) {
        showToast(`请求失败: ${e.message}`, 'error');
      } finally {
        setQuickManualLaunchingKey('');
      }
    },
    [authToken, currentUser, authHeaders, showToast, snapshot.risk?.trading_mode, applyRestSnapshotAndStrategies]
  );

  const handleQuickManualDirCancel = useCallback(
    async (symbol) => {
      if (!authToken || !currentUser) {
        setAuthModalMode('login');
        setAuthModalOpen(true);
        return;
      }
      setQuickManualLaunchingKey(`${symbol}:CANCEL`);
      try {
        const res = await fetch('/api/manual-dir/close', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders },
          body: JSON.stringify({ symbols: [symbol] }),
        });
        const data = await res.json().catch(() => ({}));
        applyRestSnapshotAndStrategies(data);
        showToast(data?.message || `已撤单 ${symbol}`, data?.ok === false ? 'error' : 'info');
      } catch (e) {
        showToast(`撤单失败: ${e.message}`, 'error');
      } finally {
        setQuickManualLaunchingKey('');
      }
    },
    [authToken, currentUser, authHeaders, showToast, applyRestSnapshotAndStrategies]
  );

  const openAuthModal = useCallback((mode = 'login') => {
    setAuthModalMode(mode);
    setAuthModalOpen(true);
  }, []);

  const ensureServerInLiveMode = useCallback(
    async (tk) => {
      if (!tk) return;
      try {
        const res = await fetch('/api/mode/enter-live', {
          method: 'POST',
          headers: { Authorization: `Bearer ${tk}` },
        });
        if (res.ok) {
          const data = await res.json();
          if (data.risk) setRiskForm(data.risk);
          if (data.snapshot) applyIncomingSnapshot(data.snapshot, 'rest');
        }
      } catch (e) {
        // ignore
      }
    },
    [applyIncomingSnapshot]
  );

  const refreshCurrentUser = useCallback(
    async (tokenOverride) => {
      const tk = tokenOverride !== undefined ? tokenOverride : authToken;
      if (!tk) {
        setCurrentUser(null);
        return null;
      }
      try {
        const res = await fetch('/api/auth/me', {
          headers: { Authorization: `Bearer ${tk}` },
        });
        if (res.ok) {
          const data = await res.json();
          if (data.authenticated && data.user) {
            setCurrentUser(data.user);
            await ensureServerInLiveMode(tk);
            return data.user;
          }
          // Explicitly unauthenticated (expired or password changed)
          setCurrentUser(null);
          setAuthToken('');
          localStorage.removeItem('sniper_auth_token');
          showToast('登录凭证已过期或密码已更新，请重新登录', 'info');
          return null;
        }
        if (res.status === 401 || res.status === 403) {
          setCurrentUser(null);
          setAuthToken('');
          localStorage.removeItem('sniper_auth_token');
          return null;
        }
        // Transient 502/503/504 server restart: preserve token & session!
        return null;
      } catch (e) {
        // Transient network hiccup: preserve localStorage token!
        return null;
      }
    },
    [authToken, ensureServerInLiveMode, showToast]
  );

  useEffect(() => {
    refreshCurrentUser();
  }, [refreshCurrentUser]);

  // Capture ?invite=CODE referral link on initial page load
  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      const params = new URLSearchParams(window.location.search);
      const inv = (params.get('invite') || params.get('ref') || '').trim().toUpperCase();
      if (inv) {
        setUrlInviteCode(inv);
        if (!localStorage.getItem('sniper_auth_token')) {
          setAuthModalMode('register');
          setAuthModalOpen(true);
        }
      }
    } catch {
      // ignore
    }
  }, []);

  const handleAuthSuccess = useCallback(
    async (token, user, message) => {
      setAuthToken(token);
      localStorage.setItem('sniper_auth_token', token);
      setCurrentUser(user);
      await ensureServerInLiveMode(token);
      showToast(message || `欢迎登录，${user.username}（已进入实盘系统）`, 'success');
    },
    [ensureServerInLiveMode, showToast]
  );

  const handleLogout = useCallback(async () => {
    setAuthToken('');
    localStorage.removeItem('sniper_auth_token');
    setCurrentUser(null);
    setExchanges([]);
    setStrategies([]);
    setStrategyDraft(null);
    setUnsavedNavPrompt(null);
    setRiskForm(null);
    setPreflightResult(null);
    setBatchReport(null);
    setBatchConfirmApply(false);
    if (activeTab === 'admin' || activeTab === 'exchanges') {
      setActiveTab('radar');
    }
    showToast('您已安全退出当前浏览器会话（后台已配置的实盘策略仍将在服务器上继续运行）', 'info');
  }, [activeTab, showToast]);

  const fetchInitialData = useCallback(async () => {
    try {
      const hdrs = authToken ? { Authorization: `Bearer ${authToken}` } : {};
      const radarQs = selectedSymbolRef.current
        ? `?radar_symbol=${encodeURIComponent(selectedSymbolRef.current)}`
        : '';
      const requests = [
        fetch('/api/symbols', { headers: hdrs }).then((r) => r.json()),
        fetch('/api/risk', { headers: hdrs }).then((r) => r.json()),
        fetch(`/api/stats${radarQs}`, { headers: hdrs }).then((r) => r.json()),
        authToken
          ? fetch('/api/exchanges', { headers: hdrs }).then((r) => (r.ok ? r.json() : { exchanges: [] }))
          : Promise.resolve({ exchanges: [] }),
      ];
      const [symRes, riskRes, statRes, exRes] = await Promise.all(requests);
      if (statRes.stats) applyIncomingSnapshot(statRes, 'rest');
      if (symRes.strategies) {
        const curMeta = latestSnapMetaRef.current;
        const symBoot = String(symRes.engine_boot_id || '');
        const symRev = Number.isFinite(Number(symRes.state_rev)) ? Number(symRes.state_rev) : -1;
        const symIsStale =
          symRev >= 0 && curMeta.rev >= 0 && (!symBoot || !curMeta.bootId || symBoot === curMeta.bootId) && symRev < curMeta.rev;
        if (!symIsStale) {
          setStrategies(symRes.strategies);
        }
        if (symRes.strategies.length > 0 && !symRes.strategies.some((s) => s.symbol === selectedSymbolRef.current)) {
          setSelectedSymbol(symRes.strategies[0].symbol);
        }
      }
      if (symRes.catalog) setCatalog(symRes.catalog);
      setExchanges(exRes.exchanges || []);
      if (riskRes.risk) setRiskForm(riskRes.risk);
    } catch (err) {
      console.error('Initial load error:', err);
    }
  }, [authToken, applyIncomingSnapshot]);

  useEffect(() => {
    fetchInitialData();
  }, [fetchInitialData]);

  // Live-sync contract running status & auto_disabled_reason from WebSocket snapshots
  useEffect(() => {
    const breakdown = snapshot?.stats?.symbol_pnl_breakdown;
    if (!Array.isArray(breakdown) || breakdown.length === 0) return;
    const bySym = new Map();
    for (const row of breakdown) {
      if (row && row.symbol && row.is_monitored) {
        bySym.set(row.symbol, row);
      }
    }
    if (bySym.size === 0) return;
    setStrategies((prev) => {
      if (!Array.isArray(prev) || prev.length === 0) return prev;
      let mutated = false;
      const next = prev.map((item) => {
        const b = bySym.get(item.symbol);
        if (!b) return item;
        const nextRunning = Boolean(b.is_running);
        const nextReason =
          typeof b.auto_disabled_reason === 'string'
            ? b.auto_disabled_reason || null
            : item.auto_disabled_reason || null;
        if (Boolean(item.is_running) !== nextRunning || (item.auto_disabled_reason || null) !== nextReason) {
          mutated = true;
          return { ...item, is_running: nextRunning, auto_disabled_reason: nextReason };
        }
        return item;
      });
      return mutated ? next : prev;
    });
  }, [snapshot?.stats?.symbol_pnl_breakdown]);

  // Real-time VIP expiration watcher: immediately sync user & stopped strategies when VIP expires mid-session
  const vipExpiryHandledRef = useRef(0);
  const wsOwnerCanUseLive = snapshot?.owner_vip_status?.can_use_live;
  useEffect(() => {
    if (!authToken || !currentUser || currentUser.is_admin) return;
    if (currentUser.can_use_live && wsOwnerCanUseLive === false) {
      const expKey = Number(currentUser.vip_expires_at || 1);
      if (vipExpiryHandledRef.current !== expKey) {
        vipExpiryHandledRef.current = expKey;
        showToast('您的 VIP 会员已到期，所有运行中的策略已自动停止，交易系统已锁定；请续费或使用积分兑换会员', 'error');
        refreshCurrentUser();
        fetchInitialData();
      }
    }
  }, [authToken, currentUser, wsOwnerCanUseLive, refreshCurrentUser, fetchInitialData, showToast]);

  useEffect(() => {
    if (!authToken || !currentUser || currentUser.is_admin || !currentUser.can_use_live) return undefined;
    const expSec = Number(currentUser.vip_expires_at || 0);
    if (expSec <= 0) return undefined;
    const msLeft = expSec * 1000 - Date.now();
    // Only arm a timer when expiry is within 24 hours (avoids 32-bit setTimeout overflow)
    if (msLeft > 86400 * 1000) return undefined;
    const delay = Math.max(1200, msLeft + 1500);
    const timer = setTimeout(() => {
      if (vipExpiryHandledRef.current !== expSec) {
        vipExpiryHandledRef.current = expSec;
        showToast('您的 VIP 会员已到期，所有运行中的策略已自动停止，交易系统已锁定；请续费或使用积分兑换会员', 'error');
        refreshCurrentUser();
        fetchInitialData();
      }
    }, delay);
    return () => clearTimeout(timer);
  }, [authToken, currentUser, refreshCurrentUser, fetchInitialData, showToast]);

  const fetchMarketSentiment = useCallback(async (forceRefresh = false) => {
    setSentimentLoading(true);
    try {
      const url = forceRefresh ? '/api/market/sentiment?refresh=true' : '/api/market/sentiment';
      const res = await fetch(url);
      if (res.ok) {
        const data = await res.json();
        setMarketSentiment(data);
      }
    } catch (err) {
      console.error('Market sentiment fetch error:', err);
    } finally {
      setSentimentLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchMarketSentiment(false);
    const timer = setInterval(() => {
      if (typeof document === 'undefined' || !document.hidden) {
        fetchMarketSentiment(false);
      }
    }, 180000);
    return () => clearInterval(timer);
  }, [fetchMarketSentiment]);

  useEffect(() => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN && selectedSymbol) {
      try {
        ws.send(JSON.stringify({ type: 'select_symbol', symbol: selectedSymbol }));
      } catch {}
    }
  }, [selectedSymbol]);

  useEffect(() => {
    let ws = null;
    let reconnectTimer = null;
    let pingTimer = null;
    let unmounted = false;

    const connect = () => {
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const params = new URLSearchParams();
      if (authToken) params.set('token', authToken);
      if (selectedSymbolRef.current) params.set('radar_symbol', selectedSymbolRef.current);
      const qsStr = params.toString();
      const wsUrl = `${proto}//${window.location.host}/ws/dashboard${qsStr ? `?${qsStr}` : ''}`;
      ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      ws.onopen = () => {
        if (!unmounted) {
          setWsConnected(true);
          if (selectedSymbolRef.current) {
            try {
              ws.send(JSON.stringify({ type: 'select_symbol', symbol: selectedSymbolRef.current }));
            } catch {}
          }
          if (pingTimer) clearInterval(pingTimer);
          pingTimer = setInterval(() => {
            try {
              if (ws && ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: 'ping' }));
              }
            } catch {}
          }, 25000);
        }
      };

      let latestPendingData = null;
      let latestPendingRaw = null;
      let sessionRevoked = false;
      const flushPendingRaw = () => {
        if (latestPendingRaw && !unmounted) {
          try {
            latestPendingData = JSON.parse(latestPendingRaw);
          } catch {}
          latestPendingRaw = null;
        }
      };

      const handleVisibilityChange = () => {
        const hiddenNow = typeof document !== 'undefined' && document.hidden;
        try {
          if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'visibility', hidden: !!hiddenNow }));
          }
        } catch {}
        if (!unmounted && !hiddenNow) {
          flushPendingRaw();
          if (latestPendingData && latestPendingData.type !== 'session_revoked') {
            applyIncomingSnapshot(latestPendingData, 'ws');
          }
          latestPendingData = null;
        }
      };
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', handleVisibilityChange);
      }

      ws.onmessage = (ev) => {
        if (unmounted) return;
        try {
          if (typeof document !== 'undefined' && document.hidden) {
            // Hidden tab: buffer raw payload only; skip JSON.parse + React re-render entirely
            latestPendingRaw = ev.data;
            return;
          }
          const data = JSON.parse(ev.data);
          if (data && data.type === 'session_revoked') {
            sessionRevoked = true;
            localStorage.removeItem('sniper_auth_token');
            setAuthToken('');
            setCurrentUser(null);
            showToast('登录状态已失效（账号被禁用/删除或密码已重置），请重新登录', 'error');
            return;
          }
          latestPendingData = null;
          latestPendingRaw = null;
          applyIncomingSnapshot(data, 'ws');
        } catch (e) {
          console.error('WS parse error:', e);
        }
      };

      ws.onclose = () => {
        if (pingTimer) {
          clearInterval(pingTimer);
          pingTimer = null;
        }
        if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
          document.removeEventListener('visibilitychange', handleVisibilityChange);
        }
        if (wsRef.current === ws) wsRef.current = null;
        if (!unmounted && !sessionRevoked) {
          setWsConnected(false);
          reconnectTimer = setTimeout(connect, 1500);
        }
      };

      ws.onerror = () => {
        ws.close();
      };
    };

    connect();
    return () => {
      unmounted = true;
      if (pingTimer) clearInterval(pingTimer);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (wsRef.current === ws) wsRef.current = null;
      if (ws) ws.close();
    };
  }, [authToken, applyIncomingSnapshot]);

  const handleKillSwitch = async () => {
    if (killSwitchLoading) return;
    const nextState = !snapshot.risk?.kill_switch_active;
    setKillSwitchLoading(true);
    try {
      const res = await fetch(`/api/risk/kill-switch?active=${nextState}`, {
        method: 'POST',
        headers: { ...authHeaders },
      });
      if (res.ok) {
        const kData = await res.json().catch(() => ({}));
        if (kData.snapshot) applyIncomingSnapshot(kData.snapshot, 'rest');
        if (kData.risk) {
          setRiskForm(kData.risk);
        } else {
          const riskRes = await fetch('/api/risk', { headers: { ...authHeaders } }).then((r) => r.json());
          if (riskRes.risk) setRiskForm(riskRes.risk);
        }
        showToast(
          nextState ? '全局紧急熔断已启动，所有挂单已撤销并暂停开仓' : '全局紧急熔断已解除，恢复毫秒级监控',
          nextState ? 'error' : 'success'
        );
      } else {
        const err = await res.json().catch(() => ({}));
        showToast(err.detail || '操作失败，请先登录或确认会员权限', 'error');
      }
    } catch {
      showToast('熔断请求异常，请检查网络连接', 'error');
    } finally {
      setKillSwitchLoading(false);
    }
  };

  const handleModeToggle = async (newMode) => {
    if (newMode === 'LIVE' && !currentUser) {
      showToast('注册并登录账号后才能看到实盘系统', 'error');
      openAuthModal('register');
      return;
    }
    const updated = { ...(riskForm || snapshot.risk), trading_mode: newMode };
    setRiskForm(updated);
    const res = await fetch('/api/risk/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify(updated),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      showToast(err.detail || '切换通道失败', 'error');
      return;
    }
    const data = await res.json();
    if (data.risk) setRiskForm(data.risk);
    if (data.snapshot) {
      applyIncomingSnapshot(data.snapshot, 'rest');
    } else {
      const radarQs = selectedSymbolRef.current
        ? `?radar_symbol=${encodeURIComponent(selectedSymbolRef.current)}`
        : '';
      const statRes = await fetch(`/api/stats${radarQs}`, { headers: { ...authHeaders } }).then((r) => r.json());
      if (statRes.stats) applyIncomingSnapshot(statRes, 'rest');
    }
    const exRes = await fetch('/api/exchanges', { headers: { ...authHeaders } }).then((r) => r.json());
    if (exRes.exchanges) setExchanges(exRes.exchanges);

    if (newMode === 'SHADOW') {
      showToast('已切换至「影子模拟盘」：使用高频脉冲仿真流与延迟模拟撮合', 'success');
    } else if (currentUser?.can_use_live) {
      showToast('已切换至「实盘通道」：VIP 会员已生效，已载入真实盘口价格与实盘执行器', 'success');
    } else {
      showToast('已进入「实盘通道」预览真实行情：开通 VIP 会员后即可绑定 API 并启动实盘自动交易', 'info');
    }
  };

  const handleStartTrading = async () => {
    if (tradingActionLoading) return;
    if (snapshot.risk?.trading_mode === 'LIVE') {
      if (!currentUser) {
        showToast('请先注册并登录账号', 'error');
        openAuthModal('login');
        return;
      }
      if (!currentUser.can_use_live) {
        showToast('注册用户开通 VIP 会员后才可以使用实盘交易系统，请先开通会员', 'error');
        setActiveTab('membership');
        return;
      }
    }
    setTradingActionLoading('start');
    try {
      const res = await fetch('/api/trading/start', {
        method: 'POST',
        headers: { ...authHeaders },
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        if (data.snapshot) applyIncomingSnapshot(data.snapshot, 'rest');
        if (data.require_login) {
          showToast(data.message || '请先注册并登录账号', 'error');
          openAuthModal('login');
          return;
        }
        if (data.require_vip) {
          showToast(data.message, 'error');
          setActiveTab('membership');
          return;
        }
        if (authToken) {
          const exRes = await fetch('/api/exchanges', { headers: { ...authHeaders } }).then((r) =>
            r.ok ? r.json() : {}
          );
          if (exRes.exchanges) setExchanges(exRes.exchanges);
        }
        showToast(data.message, data.ok ? 'success' : 'error');
      } else {
        showToast(data.detail || data.message || '启动交易失败，请稍后重试', 'error');
      }
    } catch {
      showToast('启动交易请求异常，请检查网络连接', 'error');
    } finally {
      setTradingActionLoading('');
    }
  };

  const handleStopTrading = async () => {
    if (tradingActionLoading) return;
    setTradingActionLoading('stop');
    try {
      const res = await fetch('/api/trading/stop', { method: 'POST', headers: { ...authHeaders } });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        if (data.snapshot) applyIncomingSnapshot(data.snapshot, 'rest');
        showToast(data.message || '已停止自动交易', 'info');
      } else {
        showToast(data.detail || data.message || '停止交易失败', 'error');
      }
    } catch {
      showToast('停止交易请求异常，请检查网络连接', 'error');
    } finally {
      setTradingActionLoading('');
    }
  };

  const handleInjectPulse = async (side, jump_pct, follower_scenario, labelText) => {
    if (snapshot.risk?.trading_mode === 'LIVE') {
      showToast('实盘通道禁止注入虚拟脉冲数据，请先切换至「影子模拟盘」', 'error');
      return;
    }
    const res = await fetch('/api/pulse/inject', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        symbol: selectedSymbol,
        side,
        jump_pct,
        follower_scenario,
      }),
    });
    if (res.ok) {
      showToast(`已向 ${selectedSymbol} 触发「${labelText}」行情序列`, 'info');
    }
  };

  const handleSaveSymbol = async (cfg, customSuccessMsg = '') => {
    if (!cfg || !cfg.symbol) {
      showToast('未选中有效合约，无法保存策略参数', 'error');
      return false;
    }
    const orderUsdt = Number(cfg.order_usdt);
    if (!Number.isFinite(orderUsdt) || orderUsdt <= 0) {
      showToast('保存失败：下单名义金额 (USDT) 必须大于 0', 'error');
      return false;
    }
    const leverage = Math.round(Number(cfg.leverage ?? 5));
    if (!Number.isFinite(leverage) || leverage < 1 || leverage > 50) {
      showToast('保存失败：合约杠杆倍数需在 1 ~ 50 倍之间', 'error');
      return false;
    }
    const rawPricePrec = Number(cfg.price_precision);
    const rawQtyPrec = Number(cfg.qty_precision);
    const sanitizedCfg = {
      ...cfg,
      exchange_id: cfg.exchange_id || 'okx',
      order_usdt: orderUsdt,
      leverage,
      price_precision: Math.min(12, Math.max(0, Math.round(Number.isFinite(rawPricePrec) ? rawPricePrec : 4))),
      qty_precision: Math.min(12, Math.max(0, Math.round(Number.isFinite(rawQtyPrec) ? rawQtyPrec : 2))),
      min_qty: Math.max(0.00000001, Number(cfg.min_qty) || 0.1),
      grid_levels: Math.min(30, Math.max(1, Math.round(Number(cfg.grid_levels ?? 5) || 5))),
      grid_step_pct: Math.min(0.5, Math.max(0.0001, Number(cfg.grid_step_pct ?? 0.008) || 0.008)),
      grid_take_profit_pct: Math.min(0.5, Math.max(0.0001, Number(cfg.grid_take_profit_pct ?? 0.0085) || 0.0085)),
      grid_range_pct: Math.min(0.8, Math.max(0.001, Number(cfg.grid_range_pct ?? 0.046) || 0.046)),
      grid_stop_loss_pct: Math.min(0.9, Math.max(0.002, Number(cfg.grid_stop_loss_pct ?? 0.038) || 0.038)),
      sl_trigger_px_type: cfg.sl_trigger_px_type === 'last' ? 'last' : 'mark',
      rev_l_pcts: cfg.rev_l_pcts ?? '100,70,40,100,0',
      rev_s_pcts: cfg.rev_s_pcts ?? '40,40,40,40,40',
      rev_c_pct: Number.isFinite(Number(cfg.rev_c_pct)) ? Number(cfg.rev_c_pct) : 100,
      rev_tp_cooldown_min: Number.isFinite(Number(cfg.rev_tp_cooldown_min)) ? Number(cfg.rev_tp_cooldown_min) : 30,
      rev_sl_cooldown_min: Number.isFinite(Number(cfg.rev_sl_cooldown_min)) ? Number(cfg.rev_sl_cooldown_min) : 120,
      rev_trail_start_level: Number.isFinite(Number(cfg.rev_trail_start_level)) ? Number(cfg.rev_trail_start_level) : 2,
      rev_trail_retracement_pct: Number.isFinite(Number(cfg.rev_trail_retracement_pct))
        ? Number(cfg.rev_trail_retracement_pct)
        : 0.008,
      rev_max_level_mode: cfg.rev_max_level_mode === 'TRAIL_ONLY' ? 'TRAIL_ONLY' : 'CAP_TP',
      rev_breakeven_start_level: Number.isFinite(Number(cfg.rev_breakeven_start_level))
        ? Math.max(0, Math.min(30, Math.round(Number(cfg.rev_breakeven_start_level))))
        : 2,
    };
    setSavingSymbol(true);
    try {
      const res = await fetch('/api/symbol/update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify(sanitizedCfg),
      });
      if (res.ok) {
        const data = await res.json();
        applyRestSnapshotAndStrategies(data);
        setStrategyDraft((prev) => (prev && prev.symbol === sanitizedCfg.symbol ? null : prev));
        if (
          activeTab === 'watchlist' &&
          STRATEGY_WORKSPACE_ID_SET.has(sanitizedCfg.strategy_type) &&
          sanitizedCfg.strategy_type !== activeStrategyTab &&
          sanitizedCfg.strategy_type !== 'MANUAL_DIR_GRID'
        ) {
          setActiveStrategyTab(sanitizedCfg.strategy_type);
          try {
            localStorage.setItem('sniper_active_strategy_tab', sanitizedCfg.strategy_type);
          } catch {}
        }
        if (data.warning) {
          showToast(
            customSuccessMsg
              ? `${customSuccessMsg}（${data.warning}）`
              : `已保存 ${sanitizedCfg.symbol}（提示：${data.warning}）`,
            'info'
          );
        } else {
          showToast(customSuccessMsg || `已保存并立即激活 ${sanitizedCfg.symbol} 策略参数`, 'success');
        }
        return true;
      }
      const err = await res.json().catch(() => ({}));
      showToast(err.detail || err.error || '保存策略失败，实盘通道需 VIP 会员权限', 'error');
      return false;
    } catch (e) {
      showToast('保存请求失败，请检查网络连接后重试', 'error');
      return false;
    } finally {
      setSavingSymbol(false);
    }
  };

  const handleDeleteSymbol = async (sym) => {
    if (!sym || deletingSymbol) return;
    setDeletingSymbol(sym);
    try {
      const res = await fetch(`/api/symbol/${encodeURIComponent(sym)}`, {
        method: 'DELETE',
        headers: { ...authHeaders },
      });
      if (res.ok) {
        const data = await res.json();
        applyRestSnapshotAndStrategies(data);
        setStrategyDraft((prev) => (prev && prev.symbol === sym ? null : prev));
        setCheckedStrategySymbols((prev) => {
          if (!prev.has(sym)) return prev;
          const next = new Set(prev);
          next.delete(sym);
          return next;
        });
        if (selectedSymbol === sym && Array.isArray(data.strategies) && data.strategies.length > 0) {
          const nextSameStrat = data.strategies.find((s) => (s.strategy_type || 'LEAD_LAG') === activeStrategyTab);
          setSelectedSymbol((nextSameStrat || data.strategies[0]).symbol);
        }
        showToast(`已移除监控合约 ${sym}`, 'info');
      } else {
        const err = await res.json().catch(() => ({}));
        showToast(err.detail || '当前合约存在在途状态或权限不足，无法移除', 'error');
      }
    } catch {
      showToast('移除合约请求异常，请检查网络连接', 'error');
    } finally {
      setDeletingSymbol('');
    }
  };

  const hasSymOpenPos = useCallback(
    (sym) => {
      if (!sym) return false;
      const hasPos = (snapshot?.active_positions || []).some(
        (p) => p && p.symbol === sym && Number(p.qty ?? p.contracts ?? 1) > 0
      );
      const tg = snapshot?.telemetry?.[sym]?.grid;
      const gCnt = (Number(tg?.open_long_count) || 0) + (Number(tg?.open_short_count) || 0);
      return hasPos || gCnt > 0 || snapshot?.telemetry?.[sym]?.state === 'HOLDING';
    },
    [snapshot?.active_positions, snapshot?.telemetry]
  );

  const handleAddSymbolByCode = async (rawSymbolInput, explicitExchangeId = '', targetStrategyType = '') => {
    if (addingSymbol) return;
    const target = (rawSymbolInput || searchQuery).trim();
    if (!target) {
      showToast('请输入或选择要添加的标的代号（如 BTC、SOL、NVDA、TSLA、SPY）', 'error');
      return;
    }
    const effExId = explicitExchangeId || (selectedExchangeFilter !== 'ALL' ? selectedExchangeFilter : '');
    const effTargetStrat =
      targetStrategyType && STRATEGY_WORKSPACE_ID_SET.has(targetStrategyType)
        ? targetStrategyType
        : activeStrategyTab && activeStrategyTab !== 'MANUAL_DIR_GRID'
        ? activeStrategyTab
        : '';
    setAddingSymbol(true);
    try {
      const qs = `/api/symbol/verify?symbol=${encodeURIComponent(target)}${
        effExId ? `&exchange_id=${encodeURIComponent(effExId)}` : ''
      }`;
      const verifyResp = await fetch(qs, {
        headers: { ...authHeaders },
      });
      const vRes = await verifyResp.json().catch(() => ({}));
      if (!verifyResp.ok || !vRes || vRes.verified === false) {
        showToast(
          vRes?.error || vRes?.detail || `无法添加标的「${target}」：未在当前所选交易所/券商找到该标的，请检查代号`,
          'error'
        );
        return;
      }
      if (vRes.already_monitored || strategies.some((s) => s.symbol === vRes.symbol)) {
        const existingCfg = strategies.find((s) => s.symbol === vRes.symbol);
        if (existingCfg) {
          const existingStrat = existingCfg.strategy_type || 'LEAD_LAG';
          if (effTargetStrat && existingStrat !== effTargetStrat) {
            const isProtected = Boolean(existingCfg.is_running) || hasSymOpenPos(vRes.symbol);
            if (isProtected) {
              showToast(
                `${vRes.symbol.replace(':USDT', '')} 当前在「${STRATEGY_LABEL_MAP[existingStrat] || existingStrat}」运行或持仓中，为防策略冲突已保护跳过；如需迁移请先在原策略暂停并空仓`,
                'error'
              );
              return;
            }
            const nextCfg = {
              ...existingCfg,
              strategy_type: effTargetStrat,
              exchange_id: effExId || existingCfg.exchange_id || 'okx',
              is_running: true,
              auto_disabled_reason: null,
            };
            const moved = await handleSaveSymbol(
              nextCfg,
              `已将空仓暂停的 ${vRes.symbol.replace(':USDT', '')} 迁入「${STRATEGY_LABEL_MAP[effTargetStrat] || effTargetStrat}」并激活`
            );
            if (moved) {
              setSelectedSymbol(vRes.symbol);
              setSearchQuery('');
            }
            return;
          }
          if (effExId && existingCfg.exchange_id !== effExId) {
            await handleSaveSymbol(
              { ...existingCfg, exchange_id: effExId },
              `已将 ${vRes.symbol} 的执行通道切换为 [${effExId.toUpperCase()}]`
            );
          } else {
            showToast(`标的 ${vRes.symbol.replace(':USDT', '')} 已在本策略列表中，已为您直接定位并选中`, 'info');
          }
        }
        setSelectedSymbol(vRes.symbol);
        setSearchQuery('');
        return;
      }
      const defaultStrat = effTargetStrat || vRes.recommended_strategy_type || 'REVERSE_GRID';
      const defaultOrderUsdt = Number(vRes.recommended_order_usdt) > 0 ? Number(vRes.recommended_order_usdt) : 10;
      const targetExId = vRes.recommended_exchange_id || effExId || 'okx';
      const defaultLeverage = Number(vRes.recommended_leverage) > 0 ? Number(vRes.recommended_leverage) : 5;
      const defaultGridSide = vRes.recommended_grid_side_mode || 'LONG_SHORT';
      const recGrid = vRes.recommended_grid_params || {};
      const newCfg = {
        symbol: vRes.symbol,
        exchange_id: targetExId,
        strategy_type: defaultStrat,
        direction: defaultGridSide === 'LONG_ONLY' ? 'LONG_ONLY' : 'BOTH',
        order_usdt: defaultOrderUsdt,
        leverage: defaultLeverage,
        window_ms: 150,
        min_jump_pct: 0.006,
        adaptive_z_score: 3.0,
        lag_confirm_max_pct: 0.001,
        take_profit_pct: 0.0025,
        stop_loss_pct: 0.0035,
        reversal_stop_ratio: 0.5,
        trailing_stop_enabled: true,
        trailing_retracement_pct: 0.0008,
        max_hold_ms: 1500,
        slippage_pct: recGrid.slippage_pct ?? 0.0005,
        beta_coeff: 0.88,
        auto_beta_enabled: true,
        require_volume_confirm: true,
        use_post_only_tp: recGrid.use_post_only_tp ?? true,
        sl_trigger_px_type: recGrid.sl_trigger_px_type || 'mark',
        max_signal_age_ms: 80,
        max_book_staleness_ms: 600,
        contract_size: 1.0,
        min_qty: vRes.recommended_precision?.min_qty ?? 0.1,
        qty_precision: Math.min(12, Math.max(0, Number(vRes.recommended_precision?.qty_precision ?? 2))),
        price_precision: Math.min(12, Math.max(0, Number(vRes.recommended_precision?.price_precision ?? 4))),
        grid_side_mode: defaultGridSide,
        grid_levels: recGrid.grid_levels ?? 5,
        grid_step_pct: recGrid.grid_step_pct ?? 0.008,
        grid_take_profit_pct: recGrid.grid_take_profit_pct ?? 0.0085,
        grid_range_pct: recGrid.grid_range_pct ?? 0.046,
        grid_stop_loss_pct: defaultStrat === 'TREND_GRID' ? 0.03 : recGrid.grid_stop_loss_pct ?? 0.038,
        grid_recenter_enabled: recGrid.grid_recenter_enabled ?? true,
        trend_dead_zone_mult: 1.25,
        trend_trailing_mult: 1.25,
        trend_pyramid_decay: true,
        trend_use_bb_breakout: true,
        bbw_timeframe: '15m',
        bbw_squeeze_percentile: 20.0,
        rev_l_pcts: recGrid.rev_l_pcts ?? '100,70,40,100,0',
        rev_s_pcts: recGrid.rev_s_pcts ?? '40,40,40,40,40',
        rev_c_pct: recGrid.rev_c_pct ?? 100,
        rev_tp_cooldown_min: recGrid.rev_tp_cooldown_min ?? 30,
        rev_sl_cooldown_min: recGrid.rev_sl_cooldown_min ?? 120,
        rev_trail_start_level: recGrid.rev_trail_start_level ?? 2,
        rev_trail_retracement_pct: recGrid.rev_trail_retracement_pct ?? 0.008,
        rev_max_level_mode: recGrid.rev_max_level_mode || 'CAP_TP',
        rev_breakeven_start_level: recGrid.rev_breakeven_start_level ?? 2,
        is_running: true,
      };
      const stratCn = STRATEGY_LABEL_MAP[defaultStrat] || defaultStrat;
      const saved = await handleSaveSymbol(
        newCfg,
        vRes.warning
          ? `已添加 ${vRes.symbol} 到「${stratCn}」（${vRes.warning}）`
          : `已成功添加 ${vRes.symbol.replace(':USDT', '')} 到「${stratCn}」并激活`
      );
      if (saved) {
        setSelectedSymbol(vRes.symbol);
        setSearchQuery('');
      }
    } catch (e) {
      showToast(`添加合约「${target}」失败，请检查代号或网络后重试`, 'error');
    } finally {
      setAddingSymbol(false);
    }
  };

  const handleSaveExchange = async (ex) => {
    if (!currentUser) {
      showToast('请先注册并登录账号', 'error');
      openAuthModal('login');
      return;
    }
    if (!currentUser.can_use_live) {
      showToast('注册用户开通 VIP 会员后才可绑定与使用实盘 API，请先开通会员', 'error');
      setActiveTab('membership');
      return;
    }
    const busyKey = `save:${ex.exchange_id}`;
    if (exchangeBusyId) return;
    setExchangeBusyId(busyKey);
    try {
      const res = await fetch('/api/exchanges/update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify(ex),
      });
      if (res.ok) {
        const data = await res.json();
        setExchanges(data.exchanges);
        if (data.snapshot) applyIncomingSnapshot(data.snapshot, 'rest');
        const ver = data.verify_result;
        if (ver) {
          if (ver.ok) {
            showToast(`${ex.display_name}: ${ver.auth_message}`, 'success');
          } else if (ver.auth_status !== 'UNCONFIGURED') {
            showToast(`${ex.display_name}: ${ver.auth_message}`, 'error');
          } else {
            showToast(`已更新 ${ex.display_name} 费率与角色配置`, 'info');
          }
        } else {
          showToast(`已更新 ${ex.display_name} 接口与费率配置`, 'success');
        }
      } else {
        const err = await res.json().catch(() => ({}));
        showToast(err.detail || '保存失败，请确认已开通 VIP 会员', 'error');
      }
    } catch {
      showToast('保存交易所配置请求失败，请检查网络', 'error');
    } finally {
      setExchangeBusyId('');
    }
  };

  const handleVerifyExchange = async (exchangeId, displayName) => {
    if (!currentUser?.can_use_live) {
      showToast('注册用户开通 VIP 会员后才可验证实盘 API 通道，请先开通会员', 'error');
      setActiveTab('membership');
      return;
    }
    if (exchangeBusyId) return;
    setExchangeBusyId(`verify:${exchangeId}`);
    showToast(`正在连接 ${displayName} 验证 API 密钥与账户权限...`, 'info');
    try {
      const res = await fetch(`/api/exchanges/verify?exchange_id=${encodeURIComponent(exchangeId)}`, {
        method: 'POST',
        headers: { ...authHeaders },
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        if (data.exchanges) setExchanges(data.exchanges);
        if (data.snapshot) applyIncomingSnapshot(data.snapshot, 'rest');
        const ver = data.verify_result;
        if (ver) {
          showToast(`${displayName}: ${ver.auth_message}`, ver.ok ? 'success' : 'error');
        }
      } else {
        showToast(data.detail || `验证 ${displayName} 失败`, 'error');
      }
    } catch {
      showToast(`连接 ${displayName} 异常，请检查网络`, 'error');
    } finally {
      setExchangeBusyId('');
    }
  };

  const handleSwitchOkxAccountMode = async (exchangeId = 'okx', acctLv = '2') => {
    if (!currentUser?.can_use_live) {
      showToast('需开通 VIP 会员后才可切换交易所账户模式', 'error');
      return;
    }
    if (exchangeBusyId) return;
    setExchangeBusyId(`mode:${exchangeId}`);
    showToast('正在调用 OKX 官方接口切换账户模式为单币种保证金模式...', 'info');
    try {
      const res = await fetch(
        `/api/exchanges/switch-account-mode?exchange_id=${encodeURIComponent(exchangeId)}&acct_lv=${encodeURIComponent(acctLv)}`,
        { method: 'POST', headers: { ...authHeaders } }
      );
      if (res.ok) {
        const data = await res.json();
        if (data.exchanges) setExchanges(data.exchanges);
        if (data.snapshot) applyIncomingSnapshot(data.snapshot, 'rest');
        const sw = data.switch_result;
        showToast(sw?.message || '账户模式操作完成', sw?.ok ? 'success' : 'error');
      } else {
        const err = await res.json().catch(() => ({}));
        showToast(err.detail || '切换账户模式失败', 'error');
      }
    } catch {
      showToast('切换账户模式请求失败，请检查网络', 'error');
    } finally {
      setExchangeBusyId('');
    }
  };

  const handleRecenterGrid = async (symbol) => {
    if (!symbol || recenteringSymbol) return;
    setRecenteringSymbol(symbol);
    try {
      const res = await fetch(`/api/symbol/grid-recenter?symbol=${encodeURIComponent(symbol)}`, {
        method: 'POST',
        headers: { ...authHeaders },
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        if (data.snapshot) applyIncomingSnapshot(data.snapshot, 'rest');
        showToast(data.message || '网格中枢已重锚', 'success');
      } else {
        showToast(data.detail || '重锚网格失败', 'error');
      }
    } catch {
      showToast('重锚网格请求失败，请检查网络', 'error');
    } finally {
      setRecenteringSymbol('');
    }
  };

  const handleSyncPositions = async () => {
    if (!authToken) {
      openAuthModal('login');
      return;
    }
    setSyncingPositions(true);
    try {
      const res = await fetch('/api/positions/sync', {
        method: 'POST',
        headers: { ...authHeaders },
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.ok !== false) {
        applyRestSnapshotAndStrategies(data);
        const cnt = Number(data.synced_count || 0);
        const rec = Number(data.recovered_count || 0);
        showToast(
          cnt > 0
            ? `已同步交易所 ${cnt} 笔在途持仓` + (rec > 0 ? `（新接管 ${rec} 笔至策略监控）` : '')
            : '同步完成：当前交易所无未平仓持仓',
          'success'
        );
      } else {
        showToast(data.error || data.detail || '同步交易所持仓失败，请先确认已配置有效 API', 'error');
      }
    } finally {
      setSyncingPositions(false);
    }
  };

  const handleRefreshBalance = async () => {
    if (!authToken) {
      openAuthModal('login');
      return;
    }
    if (refreshingBalance) return;
    setRefreshingBalance(true);
    try {
      const res = await fetch('/api/exchanges/refresh-balance', {
        method: 'POST',
        headers: { ...authHeaders },
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.ok !== false) {
        if (data.snapshot) applyIncomingSnapshot(data.snapshot, 'rest');
        if (data.exchanges) setExchanges(data.exchanges);
        const avail = Number(
          data.usdt_avail_usdt ?? data.snapshot?.live_status?.usdt_avail_usdt ?? 0
        );
        showToast(`可用余额已刷新：${avail.toFixed(2)} U`, 'success');
      } else {
        showToast(data.auth_message || data.detail || '刷新可用余额失败，请检查交易所连接', 'error');
      }
    } catch {
      showToast('刷新可用余额失败，请检查网络连接', 'error');
    } finally {
      setRefreshingBalance(false);
    }
  };

  useEffect(() => {
    if (!confirmResetStats) return undefined;
    const t = setTimeout(() => setConfirmResetStats(false), 6000);
    return () => clearTimeout(t);
  }, [confirmResetStats]);

  const handleResetStats = async () => {
    if (!authToken || !currentUser) {
      openAuthModal('login');
      return;
    }
    setResettingStats(true);
    try {
      const radarQs = selectedSymbolRef.current
        ? `?radar_symbol=${encodeURIComponent(selectedSymbolRef.current)}`
        : '';
      const res = await fetch(`/api/stats/reset${radarQs}`, {
        method: 'POST',
        headers: { ...authHeaders },
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.ok !== false) {
        if (data.snapshot) applyIncomingSnapshot(data.snapshot, 'rest');
        setConfirmResetStats(false);
        showToast(data.message || '已一键清零统计数据并从 0 重新开始统计', 'success');
      } else {
        showToast(data.detail || data.message || '清零统计失败，请稍后重试', 'error');
      }
    } catch (e) {
      showToast('清零统计请求失败，请检查网络连接', 'error');
    } finally {
      setResettingStats(false);
    }
  };

  const [pausingSymbol, setPausingSymbol] = useState('');

  const handlePauseAndCloseSymbol = async (item) => {
    const sym = item?.symbol;
    if (!sym || pausingSymbol) return;
    setAnalyticsPauseConfirmSym('');
    setPausingSymbol(sym);
    try {
      const res = await fetch('/api/symbol/pause-close', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ symbol: sym }),
      });
      const data = await res.json().catch(() => ({}));
      const accepted = applyRestSnapshotAndStrategies(data);
      if (accepted) {
        setStrategyDraft((prev) =>
          prev && prev.symbol === sym
            ? { ...prev, is_running: false, auto_disabled_reason: '用户手动暂停运行并平仓撤单' }
            : prev
        );
        if (showRunningOnly && analyticsSymbolFilter === sym) {
          setAnalyticsSymbolFilter('ALL');
        }
      }
      if (res.ok && data.ok !== false) {
        showToast(data.message || `已暂停 ${sym}`, 'success');
      } else {
        showToast(data.message || data.detail || `暂停 ${sym} 失败，请检查持仓`, 'error');
      }
    } catch (e) {
      showToast('暂停请求异常，请稍后重试', 'error');
    } finally {
      setPausingSymbol('');
    }
  };

  const handleClosePosition = async (pos) => {
    if (!pos?.symbol) return;
    const posKey = `${pos.symbol}:${pos.side || 'LONG'}:${pos.grid_slot_id || ''}`;
    if (closingPosKey === posKey) return;
    setClosingPosKey(posKey);
    try {
      const res = await fetch('/api/positions/close', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({
          symbol: pos.symbol,
          side: pos.side || 'LONG',
          slot_id: pos.grid_slot_id || null,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        applyRestSnapshotAndStrategies(data);
        showToast(data.message || `已触发平仓 ${pos.symbol}`, 'success');
      } else {
        showToast(data.detail || '平仓失败', 'error');
      }
    } catch (e) {
      showToast('平仓请求异常，请稍后重试', 'error');
    } finally {
      setClosingPosKey('');
    }
  };

  const handleAdoptGridPosition = async (symbol) => {
    if (!symbol || adoptingSymbol) return;
    setAdoptingSymbol(symbol);
    try {
      const res = await fetch('/api/positions/adopt-grid', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ symbol }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        const accepted = applyRestSnapshotAndStrategies(data);
        if (accepted && Array.isArray(data.strategies)) {
          setStrategyDraft(null);
        }
        setSelectedSymbol(symbol);
        showToast(data.message || `已将 ${symbol} 纳入多空网格策略`, 'success');
      } else {
        showToast(data.detail || '纳入策略失败', 'error');
      }
    } catch (e) {
      showToast('请求失败，请检查网络', 'error');
    } finally {
      setAdoptingSymbol('');
    }
  };

  const formatPositionPrice = (px, sym) => {
    const val = Number(px || 0);
    if (!val || !Number.isFinite(val)) return '--';
    const matched = strategies.find((s) => s.symbol === sym);
    let prec = Number(matched?.price_precision ?? 4);
    if (val < 0.0001) prec = Math.max(prec, 10);
    else if (val < 0.01) prec = Math.max(prec, 6);
    prec = Math.min(12, Math.max(0, Math.round(prec)));
    return val.toFixed(prec);
  };

  const formatTradePrice = useCallback(
    (px, sym) => {
      const val = Number(px || 0);
      if (!val || !Number.isFinite(val)) return '--';
      const matched = strategies.find((s) => s.symbol === sym);
      const basePrec = Number(matched?.price_precision ?? 4);
      let maxPrec = Math.max(basePrec + 2, 6);
      if (val < 0.0001) maxPrec = Math.max(basePrec + 2, 10);
      else if (val < 0.01) maxPrec = Math.max(basePrec + 2, 8);
      else if (val >= 100) maxPrec = Math.max(basePrec + 1, 4);
      maxPrec = Math.min(12, Math.max(2, Math.round(maxPrec)));
      // Strip IEEE-754 floating-point trailing noise (e.g. 0.1154050000000001 -> 0.115405)
      return Number(val.toFixed(maxPrec)).toString();
    },
    [strategies]
  );

  const handleRunPreflight = async () => {
    if (!authToken) {
      openAuthModal('login');
      return;
    }
    setPreflightLoading(true);
    try {
      const res = await fetch('/api/exchanges/preflight', {
        method: 'POST',
        headers: { ...authHeaders },
      });
      if (res.ok) {
        const data = await res.json();
        setPreflightResult(data);
        showToast(
          data.ok ? '实盘只读预检通过：所有启用合约均具备真实下单条件' : '实盘只读预检发现阻断项，请查看下方诊断报告',
          data.ok ? 'success' : 'error'
        );
      } else {
        const err = await res.json().catch(() => ({}));
        showToast(err.detail || '预检请求失败', 'error');
      }
    } finally {
      setPreflightLoading(false);
    }
  };

  useEffect(() => {
    if (!batchConfirmApply) return undefined;
    const t = setTimeout(() => setBatchConfirmApply(false), 6000);
    return () => clearTimeout(t);
  }, [batchConfirmApply]);

  const handleBatchSymbols = async (action = 'validate', overridePayload = null, targetSymbols = null) => {
    if (!authToken || !currentUser) {
      openAuthModal('login');
      return;
    }
    if (action === 'apply' && snapshot.risk?.trading_mode === 'LIVE' && !currentUser.can_use_live) {
      showToast('批量修改实盘策略参数需开通 VIP 会员', 'error');
      setActiveTab('membership');
      return;
    }
    const bFilter =
      activeStrategyTab && activeStrategyTab !== 'MANUAL_DIR_GRID'
        ? activeStrategyTab
        : batchForm.strategy_filter || 'ALL_GRID';
    const isLeadLagBatch = bFilter === 'LEAD_LAG';
    const isTrendOnlyBatch = bFilter === 'TREND_GRID';
    const isReverseOnlyBatch = bFilter === 'REVERSE_GRID' || bFilter === 'MANUAL_DIR_GRID';
    const isOscOnlyBatch = bFilter === 'LONG_SHORT_GRID' || isReverseOnlyBatch;
    const showRevBatchFields = bFilter === 'ALL_GRID' || isReverseOnlyBatch;
    const payload = overridePayload
      ? {
          action,
          strategy_filter: bFilter,
          only_running: Boolean(batchForm.only_running),
          auto_fix_anomalies: false,
          ...overridePayload,
        }
      : {
          action,
          strategy_filter: bFilter,
          only_running: Boolean(batchForm.only_running),
          auto_fix_anomalies: Boolean(batchForm.auto_fix_anomalies),
        };
    if (Array.isArray(targetSymbols) && targetSymbols.length > 0 && !payload.symbols) {
      payload.symbols = targetSymbols;
    }
    if (action === 'apply' && !overridePayload) {
      const ordU = Number(batchForm.order_usdt_str);
      if (batchForm.order_usdt_str !== '' && Number.isFinite(ordU) && ordU >= 5) {
        payload.order_usdt = Number(ordU.toFixed(2));
      }
      const levVal = Math.round(Number(batchForm.leverage_str));
      if (batchForm.leverage_str !== '' && Number.isFinite(levVal) && levVal >= 1 && levVal <= 50) {
        payload.leverage = levVal;
      }
      if (isLeadLagBatch) {
        if (['BOTH', 'LONG_ONLY', 'SHORT_ONLY'].includes(batchForm.ll_direction_mode)) {
          payload.direction = batchForm.ll_direction_mode;
        }
        const llTp = Number(batchForm.ll_take_profit_pct_str);
        if (batchForm.ll_take_profit_pct_str !== '' && Number.isFinite(llTp) && llTp > 0) {
          payload.take_profit_pct = Number((llTp / 100).toFixed(6));
        }
        const llSl = Number(batchForm.ll_stop_loss_pct_str);
        if (batchForm.ll_stop_loss_pct_str !== '' && Number.isFinite(llSl) && llSl > 0) {
          payload.stop_loss_pct = Number((llSl / 100).toFixed(6));
        }
      } else {
        const lvls = Math.round(Number(batchForm.grid_levels_str));
        if (batchForm.grid_levels_str !== '' && Number.isFinite(lvls) && lvls >= 1 && lvls <= 30) {
          payload.grid_levels = lvls;
        }
        const stepPct = Number(batchForm.grid_step_pct_str);
        if (batchForm.grid_step_pct_str !== '' && Number.isFinite(stepPct) && stepPct > 0) {
          payload.grid_step_pct = Number((stepPct / 100).toFixed(6));
        }
        if (!isTrendOnlyBatch && !isReverseOnlyBatch) {
          const tpPct = Number(batchForm.grid_take_profit_pct_str);
          if (batchForm.grid_take_profit_pct_str !== '' && Number.isFinite(tpPct) && tpPct > 0) {
            payload.grid_take_profit_pct = Number((tpPct / 100).toFixed(6));
          }
        }
        const rngPct = Number(batchForm.grid_range_pct_str);
        if (batchForm.grid_range_pct_str !== '' && Number.isFinite(rngPct) && rngPct >= 0.1) {
          payload.grid_range_pct = Number((rngPct / 100).toFixed(4));
        }
        const slPct = Number(batchForm.grid_stop_loss_pct_str);
        if (batchForm.grid_stop_loss_pct_str !== '' && Number.isFinite(slPct) && slPct >= 0.2) {
          payload.grid_stop_loss_pct = Number((slPct / 100).toFixed(6));
        }
        if (!isOscOnlyBatch) {
          const dzMult = Number(batchForm.trend_dead_zone_mult_str);
          if (batchForm.trend_dead_zone_mult_str !== '' && Number.isFinite(dzMult) && dzMult >= 0.5) {
            payload.trend_dead_zone_mult = Number(dzMult.toFixed(3));
          }
          const trailMult = Number(batchForm.trend_trailing_mult_str);
          if (batchForm.trend_trailing_mult_str !== '' && Number.isFinite(trailMult) && trailMult >= 0.3) {
            payload.trend_trailing_mult = Number(trailMult.toFixed(3));
          }
        }
        if (!isTrendOnlyBatch) {
          if (batchForm.use_post_only_tp_mode === 'on') {
            payload.use_post_only_tp = true;
          } else if (batchForm.use_post_only_tp_mode === 'off') {
            payload.use_post_only_tp = false;
          }
        }
        if (batchForm.sl_trigger_px_type_mode === 'mark' || batchForm.sl_trigger_px_type_mode === 'last') {
          payload.sl_trigger_px_type = batchForm.sl_trigger_px_type_mode;
        }
        if (showRevBatchFields) {
          if (batchForm.rev_max_level_mode_mode === 'CAP_TP' || batchForm.rev_max_level_mode_mode === 'TRAIL_ONLY') {
            payload.rev_max_level_mode = batchForm.rev_max_level_mode_mode;
          }
          if (batchForm.rev_breakeven_start_level_mode !== 'keep') {
            const beVal = Math.round(Number(batchForm.rev_breakeven_start_level_mode));
            if (Number.isFinite(beVal) && beVal >= 0 && beVal <= 30) {
              payload.rev_breakeven_start_level = beVal;
            }
          }
        }
      }
    }
    setBatchLoading(true);
    try {
      const res = await fetch('/api/symbols/batch-update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.ok !== false) {
        setBatchReport(data);
        setBatchConfirmApply(false);
        const accepted = applyRestSnapshotAndStrategies(data);
        if (accepted && Array.isArray(data.strategies) && action === 'apply') {
          setStrategyDraft(null);
        }
        showToast(data.message || (action === 'apply' ? '批量参数更新完成' : '存量参数体检完成'), 'success');
      } else {
        showToast(data.detail || data.message || '批量参数操作失败', 'error');
      }
    } catch (e) {
      showToast('请求失败，请检查网络连接', 'error');
    } finally {
      setBatchLoading(false);
    }
  };

  const handleClearExchangeCredentials = async (exchangeId, displayName) => {
    if (!currentUser) {
      showToast('请先登录账号后再清除 API 配置', 'error');
      openAuthModal('login');
      return;
    }
    if (exchangeBusyId) return;
    setClearCredConfirmExId('');
    setExchangeBusyId(`clear:${exchangeId}`);
    try {
      const res = await fetch(`/api/exchanges/clear-credentials?exchange_id=${encodeURIComponent(exchangeId)}`, {
        method: 'POST',
        headers: { ...authHeaders },
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        if (data.exchanges) {
          setExchanges(
            data.exchanges.map((item) => ({
              ...item,
              api_key: '',
              api_secret: '',
              passphrase: '',
            }))
          );
        }
        if (data.snapshot) applyIncomingSnapshot(data.snapshot, 'rest');
        showToast(data.clear_result?.message || `已清除 ${displayName} 保存的 API 数据`, 'info');
      } else {
        showToast(data.detail || `清除 ${displayName} API 失败`, 'error');
      }
    } catch (e) {
      showToast('清除 API 请求失败，请检查网络', 'error');
    } finally {
      setExchangeBusyId('');
    }
  };

  const handleAutoFetchVipFee = async (ex, vipLevel) => {
    const res = await fetch(
      `/api/exchanges/fetch-fees?exchange_id=${encodeURIComponent(ex.exchange_id)}&vip_level=${encodeURIComponent(vipLevel)}`,
      { method: 'POST' }
    ).then((r) => r.json());
    const updated = {
      ...ex,
      vip_level: res.vip_level,
      taker_fee: res.taker_fee,
      maker_fee: res.maker_fee,
    };
    await handleSaveExchange(updated);
    showToast(res.message, 'info');
  };

  const handleSaveRisk = async () => {
    if (!riskForm || savingRisk) return;
    if (!currentUser?.can_use_live) {
      showToast('修改全局实盘风控参数需开通 VIP 会员', 'error');
      setActiveTab('membership');
      return;
    }
    setSavingRisk(true);
    try {
      const res = await fetch('/api/risk/update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify(riskForm),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        if (data.risk) setRiskForm(data.risk);
        if (data.snapshot) applyIncomingSnapshot(data.snapshot, 'rest');
        showToast('全局风控与延迟仿真参数已更新', 'success');
      } else {
        showToast(data.detail || '保存全局风控参数失败', 'error');
      }
    } catch (e) {
      showToast('保存全局风控请求失败，请检查网络', 'error');
    } finally {
      setSavingRisk(false);
    }
  };

  const strategyBySymbol = useMemo(() => {
    const map = {};
    for (const s of strategies) {
      if (s?.symbol) map[s.symbol] = s;
    }
    return map;
  }, [strategies]);

  const filteredCatalog = useMemo(() => {
    const inCurrentTabSet = new Set(
      strategies
        .filter((s) => (s.strategy_type || 'LEAD_LAG') === activeStrategyTab)
        .map((s) => s.symbol)
    );
    const isTradFilter = ['futu', 'moomoo', 'ibkr', 'schwab'].includes(selectedExchangeFilter);
    const list = catalog.filter((item) => {
      const matchesSector = selectedSector === 'ALL' || item.sector === selectedSector;
      const matchesExchange =
        selectedExchangeFilter === 'ALL' ||
        !Array.isArray(item.exchanges) ||
        item.exchanges.includes(selectedExchangeFilter);
      const q = searchQuery.trim().toUpperCase();
      const brokerCodesStr = item.broker_codes ? Object.values(item.broker_codes).join(' ').toUpperCase() : '';
      const matchesQuery =
        !q ||
        item.symbol.includes(q) ||
        item.base.includes(q) ||
        brokerCodesStr.includes(q) ||
        (item.name_cn && item.name_cn.toUpperCase().includes(q));
      return matchesSector && matchesExchange && matchesQuery && !inCurrentTabSet.has(item.symbol);
    });
    return [...list].sort((a, b) => {
      const aOther = strategyBySymbol[a.symbol] ? 1 : 0;
      const bOther = strategyBySymbol[b.symbol] ? 1 : 0;
      if (aOther !== bOther) return aOther - bOther;
      if (isTradFilter || selectedSector === '标普500') {
        return (a.sector === '标普500' ? -1 : 1) - (b.sector === '标普500' ? -1 : 1);
      }
      return 0;
    });
  }, [catalog, strategies, strategyBySymbol, activeStrategyTab, selectedSector, selectedExchangeFilter, searchQuery]);

  const currentStrategyIdx = strategies.findIndex((s) => s.symbol === selectedSymbol);
  const savedCurrentStrategy =
    currentStrategyIdx >= 0 ? strategies[currentStrategyIdx] : strategies[0] || {};
  const currentStrategy = useMemo(() => {
    if (
      strategyDraft &&
      savedCurrentStrategy?.symbol &&
      strategyDraft.symbol === savedCurrentStrategy.symbol
    ) {
      return { ...savedCurrentStrategy, ...strategyDraft };
    }
    return savedCurrentStrategy;
  }, [savedCurrentStrategy, strategyDraft]);

  const unsavedDiffLabels = useMemo(() => {
    if (
      !strategyDraft ||
      !savedCurrentStrategy?.symbol ||
      strategyDraft.symbol !== savedCurrentStrategy.symbol
    ) {
      return [];
    }
    const specs = [
      { key: 'exchange_id', label: '执行通道', kind: 'str', def: 'okx' },
      { key: 'strategy_type', label: '策略模式', kind: 'str', def: 'LEAD_LAG' },
      { key: 'grid_side_mode', label: '网格方向', kind: 'str', def: 'LONG_SHORT' },
      { key: 'direction', label: '狙击方向', kind: 'str', def: 'BOTH' },
      { key: 'is_running', label: '运行启停开关', kind: 'bool', def: true },
      { key: 'order_usdt', label: '每格金额', kind: 'num', def: 10 },
      { key: 'leverage', label: '杠杆倍数', kind: 'num', def: 5 },
      { key: 'grid_levels', label: '网格层数', kind: 'num', def: 5 },
      { key: 'grid_step_pct', label: '每格间距', kind: 'num', def: 0.006 },
      { key: 'grid_take_profit_pct', label: '单格止盈', kind: 'num', def: 0.0065 },
      { key: 'grid_range_pct', label: '重锚/铺网跨度', kind: 'num', def: 0.046 },
      { key: 'grid_stop_loss_pct', label: '止损比例', kind: 'num', def: 0.038 },
      { key: 'grid_recenter_enabled', label: '自动重锚开关', kind: 'bool', def: true },
      { key: 'use_post_only_tp', label: 'Maker止盈开关', kind: 'bool', def: true },
      { key: 'sl_trigger_px_type', label: '止损触发基准', kind: 'str', def: 'mark' },
      { key: 'rev_c_pct', label: '中枢仓位比例', kind: 'num', def: 100 },
      { key: 'rev_l_pcts', label: 'L档仓位配比', kind: 'str', def: '100,70,40,100,0' },
      { key: 'rev_s_pcts', label: 'S档仓位配比', kind: 'str', def: '40,40,40,40,40' },
      { key: 'rev_tp_cooldown_min', label: '止盈冷却时长', kind: 'num', def: 30 },
      { key: 'rev_sl_cooldown_min', label: '止损冷却时长', kind: 'num', def: 120 },
      { key: 'rev_trail_start_level', label: '移动止盈起算档', kind: 'num', def: 2 },
      { key: 'rev_trail_retracement_pct', label: '移动止盈回撤', kind: 'num', def: 0.008 },
      { key: 'rev_max_level_mode', label: '最末档止盈模式', kind: 'str', def: 'CAP_TP' },
      { key: 'rev_breakeven_start_level', label: '全局保本启动档位', kind: 'num', def: 2 },
      { key: 'trend_dead_zone_mult', label: '顺势死区倍数', kind: 'num', def: 1.25 },
      { key: 'trend_trailing_mult', label: '顺势回撤倍数', kind: 'num', def: 1.25 },
      { key: 'bbw_timeframe', label: 'BBW周期', kind: 'str', def: '15m' },
      { key: 'bbw_squeeze_percentile', label: 'BBW压缩分位', kind: 'num', def: 20 },
      { key: 'trend_pyramid_decay', label: '金字塔递减开关', kind: 'bool', def: true },
      { key: 'trend_use_bb_breakout', label: '布林带突破开关', kind: 'bool', def: true },
      { key: 'window_ms', label: '脉冲检测窗口', kind: 'num', def: 150 },
      { key: 'min_jump_pct', label: '主所跳变阈值', kind: 'num', def: 0.006 },
      { key: 'take_profit_pct', label: '狙击止盈', kind: 'num', def: 0.0025 },
      { key: 'stop_loss_pct', label: '狙击止损', kind: 'num', def: 0.0035 },
      { key: 'max_hold_ms', label: '最大持仓时长', kind: 'num', def: 1500 },
      { key: 'slippage_pct', label: '滑点保护', kind: 'num', def: 0.0005 },
      { key: 'lag_confirm_max_pct', label: '滞后确认上限', kind: 'num', def: 0.001 },
      { key: 'trailing_stop_enabled', label: '移动追踪开关', kind: 'bool', def: true },
      { key: 'trailing_retracement_pct', label: '追踪回撤比例', kind: 'num', def: 0.0008 },
      { key: 'require_volume_confirm', label: '量价同向确认', kind: 'bool', def: true },
    ];
    const diffs = [];
    for (const sp of specs) {
      const a = currentStrategy[sp.key] ?? sp.def;
      const b = savedCurrentStrategy[sp.key] ?? sp.def;
      if (sp.kind === 'bool') {
        if (Boolean(a) !== Boolean(b)) diffs.push(sp.label);
      } else if (sp.kind === 'str') {
        if (String(a).trim() !== String(b).trim()) diffs.push(sp.label);
      } else {
        const na = Number(a);
        const nb = Number(b);
        if (Number.isFinite(na) !== Number.isFinite(nb) || Math.abs(na - nb) > 1e-7) {
          diffs.push(sp.label);
        }
      }
    }
    return diffs;
  }, [strategyDraft, currentStrategy, savedCurrentStrategy]);

  const hasUnsavedStrategyChanges = unsavedDiffLabels.length > 0;

  useEffect(() => {
    if (!hasUnsavedStrategyChanges) return undefined;
    const onBeforeUnload = (e) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [hasUnsavedStrategyChanges]);

  const handleDiscardStrategyDraft = useCallback(() => {
    setStrategyDraft(null);
    setUnsavedNavPrompt(null);
    if (savedCurrentStrategy?.symbol) {
      showToast(`已还原 ${savedCurrentStrategy.symbol} 为当前实盘已保存参数`, 'info');
    }
  }, [savedCurrentStrategy?.symbol, showToast]);

  const requestSelectSymbol = useCallback(
    (nextSym) => {
      if (!nextSym || nextSym === selectedSymbol) return;
      if (activeTab === 'watchlist' && hasUnsavedStrategyChanges) {
        setUnsavedNavPrompt({ kind: 'symbol', target: nextSym });
        return;
      }
      setStrategyDraft(null);
      setSelectedSymbol(nextSym);
    },
    [activeTab, hasUnsavedStrategyChanges, selectedSymbol]
  );

  const requestSwitchTab = useCallback(
    (nextTab) => {
      if (!nextTab || nextTab === activeTab) return;
      if (activeTab === 'watchlist' && hasUnsavedStrategyChanges) {
        setUnsavedNavPrompt({ kind: 'tab', target: nextTab });
        return;
      }
      setStrategyDraft(null);
      setActiveTab(nextTab);
    },
    [activeTab, hasUnsavedStrategyChanges]
  );

  const commitSwitchStrategyTab = useCallback(
    (nextStrat) => {
      if (!nextStrat || !STRATEGY_WORKSPACE_ID_SET.has(nextStrat)) return;
      setActiveStrategyTab(nextStrat);
      try {
        localStorage.setItem('sniper_active_strategy_tab', nextStrat);
      } catch {}
      setCheckedStrategySymbols(new Set());
      setStrategyListSearch('');
      setStrategyStatusFilter('ALL');
      setBatchPausePopover(null);
      setSymbolPauseConfirmSym('');
      setShowStrategyBatchDrawer(false);
      setBatchReport(null);
      setSyncParamsConfirm(false);
      setBatchForm((prev) => ({ ...prev, strategy_filter: nextStrat }));
      if (nextStrat !== 'MANUAL_DIR_GRID') {
        const matching = strategies.filter((s) => (s.strategy_type || 'LEAD_LAG') === nextStrat);
        if (matching.length > 0 && !matching.some((s) => s.symbol === selectedSymbolRef.current)) {
          setSelectedSymbol(matching[0].symbol);
        }
      }
    },
    [strategies]
  );

  const requestSwitchStrategyTab = useCallback(
    (nextStrat) => {
      if (!nextStrat || nextStrat === activeStrategyTab) return;
      if (activeTab === 'watchlist' && activeStrategyTab !== 'MANUAL_DIR_GRID' && hasUnsavedStrategyChanges) {
        setUnsavedNavPrompt({ kind: 'strategy_tab', target: nextStrat });
        return;
      }
      setStrategyDraft(null);
      commitSwitchStrategyTab(nextStrat);
    },
    [activeTab, activeStrategyTab, hasUnsavedStrategyChanges, commitSwitchStrategyTab]
  );

  useEffect(() => {
    if (activeTab !== 'watchlist' || activeStrategyTab === 'MANUAL_DIR_GRID') return;
    if (hasUnsavedStrategyChanges) return;
    const matching = strategies.filter((s) => (s.strategy_type || 'LEAD_LAG') === activeStrategyTab);
    if (matching.length > 0 && !matching.some((s) => s.symbol === selectedSymbol)) {
      setSelectedSymbol(matching[0].symbol);
    }
  }, [activeTab, activeStrategyTab, strategies, selectedSymbol, hasUnsavedStrategyChanges]);

  useEffect(() => {
    if (!syncParamsConfirm) return undefined;
    const t = setTimeout(() => setSyncParamsConfirm(false), 6000);
    return () => clearTimeout(t);
  }, [syncParamsConfirm]);

  const handleSyncCurrentParamsToTargets = async (targetSymbols = null) => {
    if (!currentStrategy?.symbol) return;
    if (!authToken || !currentUser) {
      openAuthModal('login');
      return;
    }
    if (snapshot.risk?.trading_mode === 'LIVE' && !currentUser.can_use_live) {
      showToast('批量同步实盘参数需开通 VIP 会员', 'error');
      setActiveTab('membership');
      return;
    }
    const st = activeStrategyTab;
    if (!st || st === 'MANUAL_DIR_GRID') return;
    setSyncingParamsToBatch(true);
    try {
      const payload = {
        action: 'apply',
        strategy_filter: st,
        only_running: false,
        auto_fix_anomalies: false,
        order_usdt: Math.max(5, Number(currentStrategy.order_usdt || 10)),
        leverage: Math.max(1, Math.min(50, Math.round(Number(currentStrategy.leverage || 5)))),
      };
      if (Array.isArray(targetSymbols) && targetSymbols.length > 0) {
        payload.symbols = Array.from(new Set([...targetSymbols, currentStrategy.symbol]));
      }
      if (isGridStrategyType(st)) {
        payload.grid_side_mode = currentStrategy.grid_side_mode || 'LONG_SHORT';
        payload.grid_levels = Math.max(1, Math.min(30, Math.round(Number(currentStrategy.grid_levels || 5))));
        payload.grid_step_pct = Number(currentStrategy.grid_step_pct || 0.008);
        payload.grid_range_pct = Number(currentStrategy.grid_range_pct || 0.046);
        payload.grid_stop_loss_pct = Number(currentStrategy.grid_stop_loss_pct || 0.038);
        payload.sl_trigger_px_type = currentStrategy.sl_trigger_px_type === 'last' ? 'last' : 'mark';
        if (st !== 'TREND_GRID') {
          payload.use_post_only_tp = Boolean(currentStrategy.use_post_only_tp ?? true);
        }
        if (st === 'LONG_SHORT_GRID') {
          payload.grid_take_profit_pct = Number(currentStrategy.grid_take_profit_pct || 0.0085);
        } else if (st === 'TREND_GRID') {
          payload.trend_dead_zone_mult = Number(currentStrategy.trend_dead_zone_mult || 1.25);
          payload.trend_trailing_mult = Number(currentStrategy.trend_trailing_mult || 1.25);
        } else if (st === 'REVERSE_GRID') {
          payload.rev_l_pcts = String(currentStrategy.rev_l_pcts || '100,70,40,100,0');
          payload.rev_s_pcts = String(currentStrategy.rev_s_pcts || '40,40,40,40,40');
          payload.rev_c_pct = Number(currentStrategy.rev_c_pct ?? 100);
          payload.rev_tp_cooldown_min = Number(currentStrategy.rev_tp_cooldown_min ?? 30);
          payload.rev_sl_cooldown_min = Number(currentStrategy.rev_sl_cooldown_min ?? 120);
          payload.rev_trail_start_level = Math.round(Number(currentStrategy.rev_trail_start_level ?? 2));
          payload.rev_trail_retracement_pct = Number(currentStrategy.rev_trail_retracement_pct ?? 0.008);
          payload.rev_max_level_mode = currentStrategy.rev_max_level_mode === 'TRAIL_ONLY' ? 'TRAIL_ONLY' : 'CAP_TP';
          payload.rev_breakeven_start_level = Math.round(Number(currentStrategy.rev_breakeven_start_level ?? 2));
        }
      } else {
        payload.direction = currentStrategy.direction || 'BOTH';
        payload.window_ms = Math.round(Number(currentStrategy.window_ms || 150));
        payload.min_jump_pct = Number(currentStrategy.min_jump_pct || 0.006);
        payload.adaptive_z_score = Number(currentStrategy.adaptive_z_score || 3.0);
        payload.take_profit_pct = Number(currentStrategy.take_profit_pct || 0.0025);
        payload.stop_loss_pct = Number(currentStrategy.stop_loss_pct || 0.0035);
      }
      const res = await fetch('/api/symbols/batch-update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.ok !== false) {
        const accepted = applyRestSnapshotAndStrategies(data);
        if (accepted && Array.isArray(data.strategies)) {
          setStrategyDraft(null);
        }
        setSyncParamsConfirm(false);
        const scopeTxt =
          Array.isArray(targetSymbols) && targetSymbols.length > 0
            ? `已选 ${targetSymbols.length} 个标的`
            : `本策略全部标的`;
        showToast(
          `已将当前参数同步至${scopeTxt}（更新 ${data.updated_count ?? 0} 个${
            (data.open_deferred_count ?? 0) > 0 ? `，${data.open_deferred_count} 个持仓中待空仓生效` : ''
          }）`,
          'success'
        );
      } else {
        showToast(data.detail || data.message || '参数同步失败', 'error');
      }
    } catch (e) {
      showToast(`参数同步异常: ${e.message}`, 'error');
    } finally {
      setSyncingParamsToBatch(false);
    }
  };

  const handleConfirmPromptDiscardAndSwitch = useCallback(() => {
    if (!unsavedNavPrompt) return;
    const { kind, target } = unsavedNavPrompt;
    setStrategyDraft(null);
    setUnsavedNavPrompt(null);
    if (kind === 'symbol') {
      setSelectedSymbol(target);
    } else if (kind === 'tab') {
      setActiveTab(target);
    } else if (kind === 'strategy_tab') {
      commitSwitchStrategyTab(target);
    }
  }, [unsavedNavPrompt, commitSwitchStrategyTab]);

  const handleConfirmPromptSaveAndSwitch = async () => {
    if (!unsavedNavPrompt || savingDraftOnSwitch) return;
    setSavingDraftOnSwitch(true);
    try {
      const ok = await handleSaveSymbol(currentStrategy);
      if (ok) {
        const { kind, target } = unsavedNavPrompt;
        setStrategyDraft(null);
        setUnsavedNavPrompt(null);
        if (kind === 'symbol') {
          setSelectedSymbol(target);
        } else if (kind === 'tab') {
          setActiveTab(target);
        } else if (kind === 'strategy_tab') {
          commitSwitchStrategyTab(target);
        }
      }
    } finally {
      setSavingDraftOnSwitch(false);
    }
  };

  const updateCurrentStrategyField = (patch) => {
    if (!strategies.length || !savedCurrentStrategy?.symbol) return;
    const mergedPatch = { ...patch };
    if (autoLinkGridParams && patch.strategy_type && patch.strategy_type !== currentStrategy.strategy_type) {
      const step = Math.max(0.0005, Number(currentStrategy.grid_step_pct ?? 0.006) || 0.006);
      const curRng = Math.max(0.005, Number(currentStrategy.grid_range_pct ?? 0.035) || 0.035);
      const curSl = Math.max(0.002, Number(currentStrategy.grid_stop_loss_pct ?? 0.038) || 0.038);
      if (
        (patch.strategy_type === 'REVERSE_GRID' || patch.strategy_type === 'MANUAL_DIR_GRID') &&
        curSl <= step + 1e-6
      ) {
        mergedPatch.grid_stop_loss_pct = Number(Math.min(0.9, Math.max(curRng + 0.003, step * 2.5, step + 0.005)).toFixed(4));
      } else if (patch.strategy_type === 'TREND_GRID') {
        mergedPatch.grid_stop_loss_pct = 0.03;
      } else if (
        patch.strategy_type === 'LONG_SHORT_GRID' &&
        curSl <= curRng + 1e-6
      ) {
        mergedPatch.grid_stop_loss_pct = Number(
          Math.min(0.9, Math.ceil((curRng + 0.01) * 1000) / 1000).toFixed(4)
        );
      }
    }
    setStrategyDraft((prev) => {
      const base =
        prev && prev.symbol === savedCurrentStrategy.symbol
          ? { ...savedCurrentStrategy, ...prev }
          : { ...savedCurrentStrategy };
      return { ...base, ...mergedPatch, symbol: savedCurrentStrategy.symbol };
    });
  };

  const updateGridParamWithLinkage = (field, rawVal) => {
    if (!strategies.length) return;
    const base = { ...currentStrategy };
    if (!autoLinkGridParams || !isGridStrategyType(base.strategy_type)) {
      updateCurrentStrategyField({ [field]: rawVal });
      return;
    }
    const patch = { [field]: rawVal };
    const n = field === 'grid_levels' ? Math.max(1, Math.min(30, Math.round(Number(rawVal) || 1))) : Math.max(1, Number(base.grid_levels ?? 5) || 5);
    const step = field === 'grid_step_pct' ? Math.max(0.0005, Number(rawVal) || 0.006) : Math.max(0.0005, Number(base.grid_step_pct ?? 0.006) || 0.006);
    const curTp = Number(base.grid_take_profit_pct ?? 0.0065) || 0.0065;
    const curRng = Number(base.grid_range_pct ?? 0.05) || 0.05;
    const curSl = Number(base.grid_stop_loss_pct ?? 0.08) || 0.08;

    const isCenterAnchoredSl = base.strategy_type === 'LONG_SHORT_GRID';
    const isRevLikeBase = base.strategy_type === 'REVERSE_GRID' || base.strategy_type === 'MANUAL_DIR_GRID';
    if (field === 'grid_levels' || field === 'grid_step_pct') {
      const nextRng = suggestLinkedGridRange(n, step);
      patch.grid_range_pct = nextRng;
      if (field === 'grid_step_pct' || curTp < step) {
        patch.grid_take_profit_pct = Number(Math.min(0.5, Math.max(step + 0.0005, 0.0012)).toFixed(6));
      }
      if (isCenterAnchoredSl && curSl <= nextRng + 1e-6) {
        patch.grid_stop_loss_pct = Number(Math.min(0.9, Math.ceil((nextRng + 0.01) * 1000) / 1000).toFixed(4));
      } else if (isRevLikeBase && curSl <= step + 1e-6) {
        patch.grid_stop_loss_pct = Number(Math.min(0.9, Math.max(nextRng + 0.003, step * 2.5, step + 0.005)).toFixed(4));
      }
    } else if (field === 'grid_stop_loss_pct') {
      const nextSl = Math.max(0.002, Math.min(0.9, Number(rawVal) || 0.05));
      if (isCenterAnchoredSl && curRng >= nextSl - 1e-6) {
        patch.grid_range_pct = Number(Math.max(0.005, Math.floor(nextSl * 0.8 * 1000) / 1000).toFixed(4));
      }
    } else if (field === 'grid_range_pct') {
      const nextRng = Math.max(0.001, Math.min(0.8, Number(rawVal) || 0.05));
      if (isCenterAnchoredSl && curSl <= nextRng + 1e-6) {
        patch.grid_stop_loss_pct = Number(Math.min(0.9, Math.ceil((nextRng + 0.01) * 1000) / 1000).toFixed(4));
      }
    }
    updateCurrentStrategyField(patch);
  };

  const handleAutoAlignCurrentGrid = () => {
    if (!currentStrategy || !isGridStrategyType(currentStrategy.strategy_type)) return;
    const st = currentStrategy.strategy_type;
    const isTrendLike = st === 'TREND_GRID';
    const isCenterAnchoredSl = st === 'LONG_SHORT_GRID';
    const isRevLikeCur = st === 'REVERSE_GRID' || st === 'MANUAL_DIR_GRID';
    const n = Math.max(1, Math.min(30, Math.round(Number(currentStrategy.grid_levels ?? 5) || 5)));
    const step = Math.max(0.0005, Number(currentStrategy.grid_step_pct ?? 0.006) || 0.006);
    const dz = Math.max(0.5, Number(currentStrategy.trend_dead_zone_mult ?? 1.25) || 1.25);
    const minRng = isTrendLike
      ? Math.max(suggestLinkedGridRange(n, step), dz * step * 1.3)
      : suggestLinkedGridRange(n, step);
    const nextRng = Math.min(0.8, Math.ceil(minRng * 1000) / 1000);
    const nextTp = Number(Math.max(Number(currentStrategy.grid_take_profit_pct ?? 0.0065) || 0.0065, step + 0.0005).toFixed(6));
    const curSl = Number(currentStrategy.grid_stop_loss_pct ?? 0.038) || 0.038;
    const nextSl = isCenterAnchoredSl
      ? curSl <= nextRng + 0.002
        ? Number(Math.min(0.9, Math.ceil((nextRng + 0.01) * 1000) / 1000).toFixed(4))
        : curSl
      : isRevLikeCur && curSl <= step + 1e-6
      ? Number(Math.min(0.9, Math.max(nextRng + 0.003, step * 2.5, step + 0.005)).toFixed(4))
      : curSl;
    if (st === 'TREND_GRID') {
      updateCurrentStrategyField({
        grid_range_pct: nextRng,
        grid_stop_loss_pct: nextSl,
      });
      const trailPct = ((Number(currentStrategy.trend_trailing_mult ?? 1.25) || 1.25) * step * 100).toFixed(2);
      showToast(
        `已对齐 ${currentStrategy.symbol}：重锚跨度 ±${(nextRng * 100).toFixed(1)}% · 追踪回撤 ${trailPct}% · 首格止损 ${(nextSl * 100).toFixed(1)}%（请点击保存生效）`,
        'success'
      );
      return;
    }
    updateCurrentStrategyField({
      grid_range_pct: nextRng,
      grid_take_profit_pct: nextTp,
      grid_stop_loss_pct: nextSl,
    });
    showToast(
      `已对齐 ${currentStrategy.symbol}：区间 ±${(nextRng * 100).toFixed(1)}% · 止盈 ${(nextTp * 100).toFixed(2)}% · 止损 ${(nextSl * 100).toFixed(1)}%（请点击保存生效）`,
      'success'
    );
  };

  const updateBatchFieldWithLinkage = (field, value) => {
    setBatchForm((prev) => {
      const next = { ...prev, [field]: value };
      if (!prev.auto_link_batch) return next;
      const lvls = Math.round(Number(next.grid_levels_str));
      const stepPct = Number(next.grid_step_pct_str);
      if ((field === 'grid_levels_str' || field === 'grid_step_pct_str') && Number.isFinite(stepPct) && stepPct > 0) {
        if (field === 'grid_step_pct_str') {
          const curTp = Number(next.grid_take_profit_pct_str);
          if (!Number.isFinite(curTp) || curTp < stepPct) {
            next.grid_take_profit_pct_str = (stepPct + 0.05).toFixed(2);
          }
        }
        if (next.grid_levels_str !== '' && Number.isFinite(lvls) && lvls >= 1 && lvls <= 30) {
          const recRngPct = suggestLinkedGridRange(lvls, stepPct / 100) * 100;
          next.grid_range_pct_str = recRngPct.toFixed(1);
          const curSl = Number(next.grid_stop_loss_pct_str);
          if (next.grid_stop_loss_pct_str !== '' && Number.isFinite(curSl) && curSl <= recRngPct) {
            next.grid_stop_loss_pct_str = (recRngPct + 1.0).toFixed(1);
          }
        }
      } else if (field === 'grid_stop_loss_pct_str') {
        const slPct = Number(value);
        const curRng = Number(next.grid_range_pct_str);
        if (value !== '' && Number.isFinite(slPct) && slPct >= 0.5 && next.grid_range_pct_str !== '' && Number.isFinite(curRng) && curRng >= slPct) {
          next.grid_range_pct_str = Math.max(0.5, Math.floor(slPct * 0.8 * 10) / 10).toFixed(1);
        }
      }
      return next;
    });
  };

  const currentTelemetry = snapshot.telemetry?.[selectedSymbol] || {};
  const stats = snapshot.stats || {};
  const realityGap = snapshot.reality_gap || {};
  const liveStatus = snapshot.live_status || {};

  const formatUsdtSigned = useCallback((val, showPlus = true) => {
    const n = Number(val || 0);
    if (!Number.isFinite(n) || Math.abs(n) < 1e-8) return '$0.0000';
    const abs = Math.abs(n);
    const digits = abs >= 100 ? 2 : abs >= 10 ? 3 : 4;
    const prefix = n > 0 ? (showPlus ? '+$' : '$') : '-$';
    return `${prefix}${abs.toFixed(digits)}`;
  }, []);

  const clientTzLabel = useMemo(() => getClientTimezoneOffsetLabel(), []);
  const clientTzTooltip = useMemo(() => getClientTimezoneTooltip(), []);
  const formatResetTime = useCallback((ms) => formatLocalMonthDayTime(ms), []);

  const positionPnlSummary = useMemo(() => {
    const srv = snapshot.position_pnl_summary || stats.position_pnl_summary;
    if (srv && typeof srv.total_positions === 'number') {
      return srv;
    }
    const list = snapshot.active_positions || [];
    let totalProfit = 0;
    let totalLoss = 0;
    let totalNotional = 0;
    let profitCount = 0;
    let lossCount = 0;
    let flatCount = 0;
    for (const p of list) {
      const notional = Number(p.notional_usdt || 0);
      totalNotional += notional;
      const hasUpl = p.unrealized_usdt !== null && p.unrealized_usdt !== undefined && Number.isFinite(Number(p.unrealized_usdt));
      const upl = hasUpl ? Number(p.unrealized_usdt) : notional * Number(p.unrealized_net_pct || 0);
      if (upl > 1e-9) {
        totalProfit += upl;
        profitCount += 1;
      } else if (upl < -1e-9) {
        totalLoss += upl;
        lossCount += 1;
      } else {
        flatCount += 1;
      }
    }
    const netUpl = totalProfit + totalLoss;
    return {
      total_positions: list.length,
      profit_count: profitCount,
      loss_count: lossCount,
      flat_count: flatCount,
      total_profit_usdt: Number(totalProfit.toFixed(4)),
      total_loss_usdt: Number(totalLoss.toFixed(4)),
      net_unrealized_usdt: Number(netUpl.toFixed(4)),
      total_notional_usdt: Number(totalNotional.toFixed(2)),
      net_unrealized_pct: totalNotional > 0 ? Number(((netUpl / totalNotional) * 100).toFixed(2)) : 0,
    };
  }, [snapshot.position_pnl_summary, snapshot.active_positions, stats.position_pnl_summary]);
  const tradingControl = snapshot.trading_control || {
    trading_active: !snapshot.risk?.kill_switch_active,
    status_code: 'TRADING_ACTIVE',
    status_label: '自动交易运行中',
    status_detail: '正在毫秒级监听主从所价差脉冲',
    scan_ticks_count: 0,
  };
  const isKillActive = snapshot.risk?.kill_switch_active;
  const isLiveMode = Boolean(currentUser) || snapshot.risk?.trading_mode === 'LIVE';
  const isTradingActive = Boolean(tradingControl.trading_active);

  const filteredLogs = (snapshot.logs || []).filter((l) => {
    if (logFilter === 'ALL') return true;
    if (logFilter === 'SIGNAL') return l.level === 'SIGNAL' || l.level === 'FILL' || l.level.startsWith('EXIT');
    if (logFilter === 'MISS') return l.level === 'MISS';
    if (logFilter === 'RISK') return l.level === 'WARN' || l.level === 'CRITICAL';
    return true;
  });

  const resolveTradeStrategyType = useCallback(
    (tr) => {
      if (tr?.strategy_type === 'ADAPTIVE_GRID') {
        return 'REVERSE_GRID';
      }
      if (
        tr?.strategy_type &&
        ['LEAD_LAG', 'LONG_SHORT_GRID', 'REVERSE_GRID', 'TREND_GRID', 'MANUAL_DIR_GRID'].includes(tr.strategy_type)
      ) {
        return tr.strategy_type;
      }
      const symItem =
        (stats.symbol_pnl_breakdown || []).find((s) => s.symbol === tr?.symbol) ||
        strategies.find((s) => s.symbol === tr?.symbol);
      const curSt = symItem?.strategy_type || 'LEAD_LAG';
      const reason = String(tr?.reason || '');
      const idStr = String(tr?.id || '');
      if (reason.startsWith('TREND_')) {
        return 'TREND_GRID';
      }
      if (reason.startsWith('GRID_') || idStr.startsWith('grid-')) {
        return curSt === 'LONG_SHORT_GRID' || curSt === 'REVERSE_GRID' || curSt === 'MANUAL_DIR_GRID'
          ? curSt
          : 'LONG_SHORT_GRID';
      }
      if (['TAKE_PROFIT', 'TRAILING_TP', 'REVERSAL_SL', 'HARD_SL', 'TIMEOUT'].includes(reason)) {
        return 'LEAD_LAG';
      }
      return curSt;
    },
    [stats.symbol_pnl_breakdown, strategies]
  );

  const decoratedRecentTrades = useMemo(() => {
    return (stats.recent_trades || []).map((tr) => {
      const reason = String(tr.reason || '');
      const mSlot = reason.match(/^(.*)_(L\d+|S\d+|Q|QS|C|CS)$/);
      const baseReason = mSlot
        ? mSlot[1]
        : reason.startsWith('GRID_TP_')
        ? 'GRID_TP'
        : reason.startsWith('GRID_SL_')
        ? 'GRID_SL'
        : reason;
      const slotSuffix = mSlot ? mSlot[2] : baseReason !== reason ? reason.split('_').slice(-1)[0] : '';
      const baseBadge = EXIT_BADGE_MAP[baseReason];
      const badge = baseBadge
        ? {
            ...baseBadge,
            text: slotSuffix ? `${baseBadge.text} (${slotSuffix})` : baseBadge.text,
          }
        : { text: reason || '--', cls: 'surface-subtle text-sub' };
      const stType = resolveTradeStrategyType(tr);
      return {
        ...tr,
        _badge: badge,
        _strategyType: stType,
        _strategyLabel: STRATEGY_LABEL_MAP[stType] || stType,
      };
    });
  }, [stats.recent_trades, resolveTradeStrategyType]);

  const filteredRecentTrades = useMemo(() => {
    return decoratedRecentTrades.filter(
      (tr) =>
        (analyticsSymbolFilter === 'ALL' || tr.symbol === analyticsSymbolFilter) &&
        (analyticsStrategyFilter === 'ALL' || tr._strategyType === analyticsStrategyFilter)
    );
  }, [decoratedRecentTrades, analyticsSymbolFilter, analyticsStrategyFilter]);

  const strategyTradeCounts = useMemo(() => {
    const counts = {
      ALL: 0,
      LONG_SHORT_GRID: 0,
      REVERSE_GRID: 0,
      TREND_GRID: 0,
      MANUAL_DIR_GRID: 0,
      LEAD_LAG: 0,
    };
    const backendCounts = stats.strategy_trade_counts;
    if (analyticsSymbolFilter === 'ALL' && backendCounts && typeof backendCounts === 'object') {
      for (const k of Object.keys(counts)) {
        counts[k] = Number(backendCounts[k] || 0);
      }
      return counts;
    }
    if (analyticsSymbolFilter !== 'ALL') {
      const symItem = (stats.symbol_pnl_breakdown || []).find((it) => it?.symbol === analyticsSymbolFilter);
      const recentMatches = decoratedRecentTrades.filter((tr) => tr.symbol === analyticsSymbolFilter);
      if (symItem && Number(symItem.trades || 0) > recentMatches.length && symItem.strategy_type) {
        const tot = Number(symItem.trades || 0);
        counts.ALL = tot;
        if (counts[symItem.strategy_type] !== undefined) {
          counts[symItem.strategy_type] = tot;
        }
        return counts;
      }
    }
    for (const tr of decoratedRecentTrades) {
      if (analyticsSymbolFilter !== 'ALL' && tr.symbol !== analyticsSymbolFilter) continue;
      counts.ALL += 1;
      if (counts[tr._strategyType] !== undefined) {
        counts[tr._strategyType] += 1;
      }
    }
    return counts;
  }, [decoratedRecentTrades, analyticsSymbolFilter, stats.strategy_trade_counts, stats.symbol_pnl_breakdown]);

  const { symbolFilterOptions, strategyFilteredTotalTrades } = useMemo(() => {
    const bySymbol = new Map();
    for (const tr of decoratedRecentTrades) {
      if (analyticsStrategyFilter !== 'ALL' && tr._strategyType !== analyticsStrategyFilter) continue;
      bySymbol.set(tr.symbol, (bySymbol.get(tr.symbol) || 0) + 1);
    }
    for (const item of stats.symbol_pnl_breakdown || []) {
      if (!item?.symbol) continue;
      if (analyticsStrategyFilter !== 'ALL' && item.strategy_type !== analyticsStrategyFilter) continue;
      const fullSymTrades = Number(item.trades || 0);
      const curCnt = bySymbol.get(item.symbol) || 0;
      bySymbol.set(item.symbol, Math.max(curCnt, fullSymTrades));
    }
    let totalMatchingStrategy = 0;
    for (const cnt of bySymbol.values()) {
      totalMatchingStrategy += cnt;
    }
    const backendCounts = stats.strategy_trade_counts;
    if (backendCounts && typeof backendCounts[analyticsStrategyFilter] === 'number') {
      totalMatchingStrategy = Math.max(totalMatchingStrategy, Number(backendCounts[analyticsStrategyFilter] || 0));
    }
    const list = Array.from(bySymbol.entries())
      .map(([symbol, trades]) => ({ symbol, trades }))
      .sort((a, b) => b.trades - a.trades || a.symbol.localeCompare(b.symbol));
    return {
      symbolFilterOptions: list,
      strategyFilteredTotalTrades: totalMatchingStrategy,
    };
  }, [decoratedRecentTrades, stats.symbol_pnl_breakdown, stats.strategy_trade_counts, analyticsStrategyFilter]);

  const filteredTradesSummary = useMemo(() => {
    let wins = 0;
    let losses = 0;
    let netSum = 0;
    for (const tr of filteredRecentTrades) {
      const p = Number(tr.net_pnl || 0);
      netSum += p;
      if (p > 0) wins += 1;
      else if (p < 0) losses += 1;
    }
    return {
      total: filteredRecentTrades.length,
      wins,
      losses,
      net_pnl: Number(netSum.toFixed(4)),
    };
  }, [filteredRecentTrades]);

  useEffect(() => {
    if (!mobileMenuOpen) return undefined;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKeyDown = (e) => {
      if (e.key === 'Escape') setMobileMenuOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [mobileMenuOpen]);

  const navTabs = useMemo(
    () =>
      [
        { id: 'radar', label: '矩阵观察', shortLabel: '观察', icon: Radar, visible: true },
        { id: 'watchlist', label: `策略参数矩阵 (${strategies.length})`, shortLabel: '策略', icon: Sliders, visible: true },
        { id: 'exchanges', label: '交易所与风控', shortLabel: '风控', icon: Shield, visible: Boolean(currentUser) },
        { id: 'analytics', label: '盈亏统计与诊断', shortLabel: '盈亏', icon: BarChart2, visible: true },
        {
          id: 'membership',
          label: currentUser?.is_vip ? '会员中心 (VIP)' : '购买会员 / 解锁实盘',
          shortLabel: '会员',
          icon: CreditCard,
          visible: true,
        },
        {
          id: 'admin',
          label: '后台管理',
          shortLabel: '后台',
          icon: Users,
          visible: Boolean(currentUser?.is_admin),
        },
      ].filter((t) => t.visible),
    [strategies.length, currentUser]
  );

  const mobileBottomTabs = useMemo(() => {
    const coreIds = currentUser
      ? ['radar', 'watchlist', 'analytics', 'exchanges']
      : ['radar', 'watchlist', 'analytics', 'membership'];
    return coreIds.map((id) => navTabs.find((t) => t.id === id)).filter(Boolean);
  }, [navTabs, currentUser]);

  return (
    <div className="min-h-screen flex flex-col">
      {/* Notification Toast */}
      {toast && (
        <div
          className={`fixed bottom-20 left-3 right-3 lg:left-auto lg:bottom-6 lg:right-6 lg:max-w-md z-50 px-4 sm:px-5 py-3 rounded-2xl sm:rounded-full shadow-lg text-xs font-semibold flex items-center gap-2.5 transition-all surface-card ${
            toast.type === 'error'
              ? 'border-rose-500/60 text-rose-600 dark:text-rose-300'
              : toast.type === 'success'
              ? 'border-emerald-500/60 text-emerald-600 dark:text-emerald-300'
              : 'text-main'
          }`}
        >
          {toast.type === 'error' ? (
            <AlertCircle className="w-4 h-4 shrink-0 text-rose-500" strokeWidth={2} />
          ) : (
            <Check className="w-4 h-4 shrink-0 text-emerald-500" strokeWidth={2} />
          )}
          <span className="leading-snug break-words">{toast.msg}</span>
        </div>
      )}

      {/* ==================== TOP HEADER ==================== */}
      <header className="sticky top-0 z-30 neu-header">
        {/* Mobile Ultra-Slim Single-Row Header (< lg, ~56px) */}
        <div className="flex lg:hidden items-center justify-between px-3 h-14 gap-2">
          <button
            type="button"
            onClick={() => requestSwitchTab('radar')}
            className="flex items-center gap-2 min-w-0 text-left"
            title="返回矩阵观察"
          >
            <div className="icon-box w-8 h-8 shrink-0">
              <svg className="w-4 h-4 text-main" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1">
                <path d="M2 12h4l3-8 4 16 3-8h6" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="brand-title-luxury text-[14px] text-main leading-tight truncate">无聊的交易系统</span>
              </div>
              <div className="flex items-center gap-1.5 text-[10px] text-dim leading-none mt-0.5 truncate">
                <span>{navTabs.find((t) => t.id === activeTab)?.shortLabel || '观察'}</span>
                <span>·</span>
                <span className="font-mono">{snapshot.last_order_rtt_ms}ms</span>
                {isLiveMode && liveStatus.follower_auth_status === 'VERIFIED' && (
                  <>
                    <span>·</span>
                    <span
                      className={`font-mono ${
                        Number(liveStatus.usdt_avail_usdt || 0) < 10
                          ? 'text-amber-600 dark:text-amber-400 font-semibold'
                          : 'text-main'
                      }`}
                    >
                      可用 {Number(liveStatus.usdt_avail_usdt || 0) < 10
                        ? Number(liveStatus.usdt_avail_usdt || 0).toFixed(1)
                        : Number(liveStatus.usdt_avail_usdt || 0).toFixed(0)}U
                    </span>
                  </>
                )}
              </div>
            </div>
          </button>

          <div className="flex items-center gap-1.5 shrink-0">
            {/* Compact Status Pill — taps open control drawer */}
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              className={`inline-flex items-center gap-1.5 h-8 px-2.5 rounded-full neu-well text-[11px] font-semibold ${
                isTradingActive
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : tradingControl.status_code === 'AUTH_ERROR' || tradingControl.status_code === 'KILL_SWITCH'
                  ? 'text-rose-600 dark:text-rose-400'
                  : 'text-amber-600 dark:text-amber-400'
              }`}
              title="点击展开交易控制面板"
            >
              <span
                className={`w-2 h-2 rounded-full shrink-0 ${
                  isTradingActive
                    ? 'bg-emerald-500 animate-pulse'
                    : tradingControl.status_code === 'AUTH_ERROR' || tradingControl.status_code === 'KILL_SWITCH'
                    ? 'bg-rose-500'
                    : 'bg-amber-500'
                }`}
              />
              <span>{isKillActive ? '熔断' : isTradingActive ? '运行中' : '已停止'}</span>
            </button>

            <button
              type="button"
              onClick={() => setTheme(theme === 'light' ? 'dark' : 'light')}
              className="w-8 h-8 rounded-full neu-btn flex items-center justify-center text-main shrink-0"
              title={theme === 'light' ? '切换至深色模式' : '切换至明亮模式'}
              aria-label="切换主题"
            >
              {theme === 'light' ? (
                <Moon className="w-3.5 h-3.5 text-slate-700" strokeWidth={1.85} />
              ) : (
                <Sun className="w-3.5 h-3.5 text-amber-400" strokeWidth={1.85} />
              )}
            </button>

            <button
              type="button"
              onClick={() => setMobileMenuOpen((v) => !v)}
              className="relative w-9 h-9 rounded-full neu-btn flex items-center justify-center text-main shrink-0"
              aria-label={mobileMenuOpen ? '关闭菜单' : '打开菜单'}
              aria-expanded={mobileMenuOpen}
            >
              {mobileMenuOpen ? <X className="w-4 h-4" strokeWidth={2.1} /> : <Menu className="w-4 h-4" strokeWidth={2.1} />}
              {!mobileMenuOpen && (
                <span
                  className={`absolute top-1.5 right-1.5 w-1.5 h-1.5 rounded-full ${
                    wsConnected ? 'bg-emerald-500' : 'bg-rose-500'
                  }`}
                />
              )}
            </button>
          </div>
        </div>

        {/* Desktop Full Two-Tier Header (>= lg) */}
        <div className="hidden lg:block">
        {/* Tier 1: Brand Identity | Carved Execution Command Dock | Utility & Account Dock */}
        <div className="max-w-[1520px] mx-auto px-3 sm:px-5 lg:px-6 pt-3 pb-2.5 flex flex-wrap lg:flex-nowrap items-center justify-between gap-2.5 sm:gap-3.5">
          {/* Left: Brand Identity + Sculpted Live Badge */}
          <div className="flex items-center gap-2.5 sm:gap-3 min-w-0">
            <button
              type="button"
              onClick={() => requestSwitchTab('radar')}
              className="group flex items-center gap-2.5 sm:gap-3 min-w-0 text-left rounded-2xl pr-2 py-0.5"
              title="返回矩阵观察"
            >
              <div className="icon-box w-9 h-9 sm:w-10 sm:h-10 group-hover:scale-105">
                <svg className="w-4 h-4 sm:w-5 sm:h-5 text-main" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1">
                  <path d="M2 12h4l3-8 4 16 3-8h6" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <h1 className="brand-title-luxury text-[15px] sm:text-[18px] text-main leading-tight truncate">
                    无聊的交易系统
                  </h1>
                  {currentUser ? (
                    <span
                      className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[10px] sm:text-[11px] font-semibold neu-badge shrink-0"
                      title="配置保存后，即使关闭网页或退出浏览器，服务器仍将7×24小时按您的设置持续运行"
                    >
                      <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse shrink-0" />
                      <span className="text-main">实盘 · 24h托管</span>
                      {!currentUser.can_use_live && (
                        <span className="ml-0.5 px-1.5 py-0.2 rounded-full bg-amber-500/20 text-amber-600 dark:text-amber-300 font-bold">
                          需VIP
                        </span>
                      )}
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-semibold neu-badge text-sub shrink-0">
                      访客预览
                    </span>
                  )}
                </div>
                <p className="text-[11px] text-dim hidden xl:block mt-0.5 truncate tracking-wide">
                  多策略独立网格 · 跨所脉冲狙击 · 毫秒级全周期持仓状态机
                </p>
              </div>
            </button>
          </div>

          {/* Center: Carved Soft-Neumorphic Execution Command Dock */}
          <div className="order-last lg:order-none w-full lg:w-auto flex items-center justify-between lg:justify-center rounded-full neu-well p-1.5 gap-1.5">
            <div
              className={`flex items-center gap-1.5 px-2.5 sm:px-3 h-7 rounded-full text-[11px] sm:text-xs font-semibold min-w-0 ${
                isTradingActive
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : tradingControl.status_code === 'AUTH_ERROR' || tradingControl.status_code === 'KILL_SWITCH'
                  ? 'text-rose-600 dark:text-rose-400'
                  : 'text-amber-600 dark:text-amber-400'
              }`}
              title={tradingControl.status_detail || ''}
            >
              <span
                className={`w-2 h-2 rounded-full shrink-0 ${
                  isTradingActive
                    ? 'bg-emerald-500 animate-ping'
                    : tradingControl.status_code === 'AUTH_ERROR' || tradingControl.status_code === 'KILL_SWITCH'
                    ? 'bg-rose-500'
                    : 'bg-amber-500'
                }`}
              />
              <span className="truncate max-w-[115px] sm:max-w-[165px]">
                {tradingControl.status_label || (isTradingActive ? '运行中' : '已停止')}
              </span>
            </div>

            <div className="h-4 w-px bg-[var(--border-strong)] hidden sm:block shrink-0" />

            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                disabled={Boolean(tradingActionLoading)}
                onClick={handleStartTrading}
                className={`h-7 px-3.5 rounded-full text-xs flex items-center gap-1 whitespace-nowrap disabled:opacity-60 ${
                  isTradingActive
                    ? 'btn-primary-pill'
                    : 'text-sub hover:text-main neu-btn'
                }`}
                title="启动自动交易执行"
              >
                <svg className="w-2.5 h-2.5" viewBox="0 0 24 24" fill="currentColor">
                  <polygon points="5 3 19 12 5 21 5 3" />
                </svg>
                <span>{tradingActionLoading === 'start' ? '启动中...' : '开始'}</span>
              </button>

              <button
                type="button"
                disabled={Boolean(tradingActionLoading)}
                onClick={handleStopTrading}
                className={`h-7 px-3.5 rounded-full text-xs flex items-center gap-1 whitespace-nowrap disabled:opacity-60 ${
                  !isTradingActive
                    ? 'neu-btn text-main'
                    : 'text-sub hover:text-main hover:bg-[var(--bg-hover)]'
                }`}
                title="停止发送新订单，仅保留实时行情监控"
              >
                <svg className="w-2.5 h-2.5" viewBox="0 0 24 24" fill="currentColor">
                  <rect x="5" y="5" width="14" height="14" rx="2" />
                </svg>
                <span>{tradingActionLoading === 'stop' ? '停止中...' : '停止'}</span>
              </button>

              <button
                type="button"
                disabled={killSwitchLoading}
                onClick={handleKillSwitch}
                className={`h-7 px-3.5 rounded-full text-xs flex items-center gap-1 whitespace-nowrap disabled:opacity-60 ${
                  isKillActive
                    ? 'bg-emerald-600 text-white shadow-md hover:bg-emerald-500'
                    : 'neu-btn text-rose-600 dark:text-rose-400'
                }`}
                title="全局紧急熔断：立即撤单平仓并暂停策略"
              >
                <Power className="w-3 h-3" strokeWidth={2.1} />
                <span>{killSwitchLoading ? '处理中...' : isKillActive ? '解熔断' : '熔断'}</span>
              </button>
            </div>
          </div>

          {/* Right: Compact RTT Well + Account Dock + Sculpted Circular Theme Button */}
          <div className="flex items-center gap-2 text-xs shrink-0">
            <div
              className="hidden sm:flex items-center gap-1.5 px-3 h-9 rounded-full neu-well font-mono text-[11px]"
              title={`${snapshot.feed_source === 'LIVE_WS' ? '实盘原生直连' : '50Hz仿真流'} · 报单网络往返延迟 (RTT)`}
            >
              <span className={`w-2 h-2 rounded-full shrink-0 ${wsConnected ? 'bg-emerald-500' : 'bg-rose-500'}`} />
              <Wifi className="w-3.5 h-3.5 text-sub shrink-0" strokeWidth={1.75} />
              <span className="text-main font-bold">{snapshot.last_order_rtt_ms}ms</span>
            </div>

            {currentUser ? (
              <div className="flex items-center gap-1.5 px-2 sm:px-2.5 h-9 rounded-full neu-well max-w-full">
                <button
                  type="button"
                  onClick={() => requestSwitchTab('membership')}
                  className="flex items-center gap-1.5 text-left hover:text-sky-600 dark:hover:text-sky-400 min-w-0 px-1 rounded-full"
                  title="点击进入会员中心"
                >
                  <User className="w-3.5 h-3.5 text-main shrink-0" strokeWidth={1.85} />
                  <span className="font-mono font-bold text-main truncate max-w-[74px] sm:max-w-[120px]">
                    {currentUser.username}
                  </span>
                  <span
                    className={`px-2 py-0.5 rounded-full text-[10px] font-bold shrink-0 ${
                      currentUser.is_vip
                        ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                        : 'bg-amber-500/15 text-amber-600 dark:text-amber-400'
                    }`}
                  >
                    {currentUser.is_vip ? currentUser.vip_label : '未开VIP'}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => openAuthModal('login')}
                  className="px-2.5 py-1 rounded-full text-[10px] neu-btn text-sub hover:text-main shrink-0"
                  title="切换账号"
                >
                  切换
                </button>
                <button
                  type="button"
                  onClick={handleLogout}
                  className="w-7 h-7 rounded-full neu-btn flex items-center justify-center text-dim hover:text-rose-500 shrink-0"
                  title="退出当前账号"
                >
                  <LogOut className="w-3.5 h-3.5" strokeWidth={1.85} />
                </button>
              </div>
            ) : (
              <div className="flex items-center gap-2">
                <button type="button" onClick={() => openAuthModal('login')} className="btn-soft-pill px-4 h-9 text-xs">
                  登录
                </button>
                <button type="button" onClick={() => openAuthModal('register')} className="btn-primary-pill px-4 h-9 text-xs">
                  <Lock className="w-3 h-3" strokeWidth={2} />
                  注册实盘
                </button>
              </div>
            )}

            <button
              type="button"
              onClick={() => setTheme(theme === 'light' ? 'dark' : 'light')}
              className="w-9 h-9 rounded-full neu-btn flex items-center justify-center text-main shrink-0"
              title={theme === 'light' ? '切换至深色模式' : '切换至明亮模式'}
            >
              {theme === 'light' ? (
                <Moon className="w-4 h-4 text-slate-700" strokeWidth={1.85} />
              ) : (
                <Sun className="w-4 h-4 text-amber-400" strokeWidth={1.85} />
              )}
            </button>
          </div>
        </div>

        {/* Tier 2: Carved Pill Navigation Rail (Left) | Porcelain Live Status Strip (Right) */}
        <div className="border-t border-line/60">
          <div className="max-w-[1520px] mx-auto px-3 sm:px-5 lg:px-6 py-2.5 flex flex-col xl:flex-row xl:items-center xl:justify-between gap-2.5">
            <nav
              aria-label="主导航"
              className="inline-flex items-center gap-1.5 p-1.5 rounded-full neu-well overflow-x-auto xl:overflow-visible no-scrollbar max-w-full"
            >
              {navTabs.map((tab) => {
                  const Icon = tab.icon;
                  const active = activeTab === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => requestSwitchTab(tab.id)}
                      className={`nav-tab-pill px-4 py-1.5 text-xs ${
                        active
                          ? 'nav-tab-active btn-primary-pill'
                          : 'text-sub'
                      }`}
                    >
                      <Icon className="w-3.5 h-3.5 shrink-0" strokeWidth={1.85} />
                      {tab.label}
                    </button>
                  );
                })}
            </nav>

            {/* Right Context Strip: Sculpted Live Status Badges OR Shadow Pulse Test Controls */}
            {isLiveMode ? (
              <div className="flex items-center gap-2 overflow-x-auto xl:overflow-visible no-scrollbar text-[11px]">
                <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full neu-well font-semibold whitespace-nowrap shrink-0">
                  <span
                    className={`w-1.5 h-1.5 rounded-full ${
                      liveStatus.binance_ws_connected && liveStatus.okx_ws_connected ? 'bg-emerald-500' : 'bg-amber-500 animate-pulse'
                    }`}
                  />
                  <span className="text-main">
                    BN {liveStatus.binance_ws_connected ? '在线' : '重连'} · OKX {liveStatus.okx_ws_connected ? '在线' : '重连'}
                  </span>
                </span>
                {liveStatus.follower_auth_status === 'VERIFIED' && (
                  <>
                    <span
                      className={`px-3 py-1.5 rounded-full neu-badge whitespace-nowrap shrink-0 ${
                        liveStatus.okx_pos_mode === 'long_short_mode'
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : 'text-amber-600 dark:text-amber-300'
                      }`}
                    >
                      {liveStatus.okx_pos_mode === 'long_short_mode' ? '双向持仓' : '单向持仓'}
                    </span>
                    <span
                      title="OKX 私有 WebSocket 订单/条件单实时推送通道（毫秒级感知 Maker 止盈与条件止损成交）"
                      className={`px-3 py-1.5 rounded-full neu-badge whitespace-nowrap shrink-0 ${
                        liveStatus.okx_private_ws_connected
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : 'text-dim'
                      }`}
                    >
                      私有WS {liveStatus.okx_private_ws_connected ? '在线' : '轮询'}
                    </span>
                    <button
                      type="button"
                      onClick={handleRefreshBalance}
                      disabled={refreshingBalance}
                      title="点击立即刷新 OKX 实时可用 USDT 余额"
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full neu-btn font-mono font-semibold text-main whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-60"
                    >
                      <RefreshCw
                        className={`w-3 h-3 text-sub shrink-0 ${refreshingBalance ? 'animate-spin' : ''}`}
                        strokeWidth={2}
                      />
                      <span>可用 {Number(liveStatus.usdt_avail_usdt || 0).toFixed(2)}U</span>
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={() => requestSwitchTab('exchanges')}
                  title={liveStatus.follower_auth_message || '点击配置执行端 API'}
                  className="px-3 py-1.5 rounded-full neu-btn text-main whitespace-nowrap shrink-0 cursor-pointer max-w-[240px] sm:max-w-[280px] truncate"
                >
                  {liveStatus.follower_auth_status === 'VERIFIED' ? (
                    <span className="inline-flex items-center gap-1.5">
                      <span className="text-emerald-600 dark:text-emerald-400 font-semibold">验证通过</span>
                      <span className="font-mono font-semibold tabular-nums">
                        持仓金额 {Number(positionPnlSummary.total_notional_usdt || 0).toFixed(2)}U
                      </span>
                    </span>
                  ) : (
                    liveStatus.follower_auth_message || '点击配置执行端 API'
                  )}
                </button>
              </div>
            ) : (
              activeTab === 'radar' && (
                <div className="flex flex-wrap items-center gap-1.5 text-[11px] sm:text-xs">
                  <span className="text-dim mr-0.5">脉冲注入 ({selectedSymbol.split('/')[0]}):</span>
                  <button
                    type="button"
                    onClick={() => handleInjectPulse('LONG', 0.0085, 'CONVERGE_TP', '多头拉升收敛止盈')}
                    className="btn-soft-pill px-2.5 sm:px-3 py-1 text-xs text-emerald-600 dark:text-emerald-400"
                  >
                    <ArrowUpRight className="w-3.5 h-3.5" strokeWidth={2} />
                    拉升止盈
                  </button>
                  <button
                    type="button"
                    onClick={() => handleInjectPulse('SHORT', 0.0085, 'CONVERGE_TP', '空头下挫收敛止盈')}
                    className="btn-soft-pill px-2.5 sm:px-3 py-1 text-xs text-rose-600 dark:text-rose-400"
                  >
                    <ArrowDownRight className="w-3.5 h-3.5" strokeWidth={2} />
                    下挫止盈
                  </button>
                  <button
                    type="button"
                    onClick={() => handleInjectPulse('LONG', 0.0082, 'REVERSAL_SL', '主所假突破反转止损')}
                    className="btn-soft-pill px-2.5 sm:px-3 py-1 text-xs text-amber-600 dark:text-amber-400"
                  >
                    <RefreshCw className="w-3 h-3" strokeWidth={2} />
                    反转止损
                  </button>
                  <button
                    type="button"
                    onClick={() => handleInjectPulse('LONG', 0.008, 'MM_WITHDRAW_MISS', '做市商抢先撤单未成交')}
                    className="btn-soft-pill px-2.5 sm:px-3 py-1 text-xs"
                  >
                    <Activity className="w-3.5 h-3.5" strokeWidth={1.75} />
                    撤单未成
                  </button>
                </div>
              )
            )}
          </div>
        </div>
        </div>
      </header>

      {/* ==================== MOBILE HAMBURGER OVERLAY DRAWER (< lg) ==================== */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex justify-end" role="dialog" aria-modal="true" aria-label="移动端控制台菜单">
          {/* Frosted Backdrop */}
          <div
            className="fixed inset-0 bg-black/35 backdrop-blur-sm"
            onClick={() => setMobileMenuOpen(false)}
          />

          {/* Slide-Over Sculpted Ceramic Drawer */}
          <div className="relative z-10 w-[86vw] max-w-[340px] h-full neu-drawer overflow-y-auto p-4 flex flex-col gap-4">
            {/* Drawer Header */}
            <div className="flex items-center justify-between gap-2 pb-2 border-b border-line/60">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="icon-box w-9 h-9 shrink-0">
                  <svg className="w-4 h-4 text-main" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1">
                    <path d="M2 12h4l3-8 4 16 3-8h6" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </div>
                <div className="min-w-0">
                  <div className="brand-title-luxury text-sm text-main truncate">无聊的交易系统</div>
                  <div className="flex items-center gap-1.5 mt-0.5 text-[10px]">
                    <span className={`w-1.5 h-1.5 rounded-full ${currentUser ? 'bg-emerald-500 animate-pulse' : 'bg-amber-500'}`} />
                    <span className="text-sub">{currentUser ? '实盘 · 24h云端托管' : '访客仿真预览'}</span>
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                className="w-9 h-9 rounded-full neu-btn flex items-center justify-center text-main shrink-0"
                aria-label="关闭菜单"
              >
                <X className="w-4 h-4" strokeWidth={2.1} />
              </button>
            </div>

            {/* 1. Execution Command Control Center */}
            <div className="surface-card p-3.5 space-y-3">
              <div className="flex items-center justify-between gap-2 text-xs">
                <div
                  className={`flex items-center gap-1.5 font-semibold min-w-0 ${
                    isTradingActive
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : tradingControl.status_code === 'AUTH_ERROR' || tradingControl.status_code === 'KILL_SWITCH'
                      ? 'text-rose-600 dark:text-rose-400'
                      : 'text-amber-600 dark:text-amber-400'
                  }`}
                >
                  <span
                    className={`w-2 h-2 rounded-full shrink-0 ${
                      isTradingActive
                        ? 'bg-emerald-500 animate-ping'
                        : tradingControl.status_code === 'AUTH_ERROR' || tradingControl.status_code === 'KILL_SWITCH'
                        ? 'bg-rose-500'
                        : 'bg-amber-500'
                    }`}
                  />
                  <span className="truncate">{tradingControl.status_label || (isTradingActive ? '运行中' : '已停止')}</span>
                </div>
                <div className="flex items-center gap-1 px-2.5 py-0.5 rounded-full neu-well font-mono text-[11px] shrink-0">
                  <span className={`w-1.5 h-1.5 rounded-full ${wsConnected ? 'bg-emerald-500' : 'bg-rose-500'}`} />
                  <Wifi className="w-3 h-3 text-sub" strokeWidth={1.75} />
                  <span className="text-main font-bold">{snapshot.last_order_rtt_ms}ms</span>
                </div>
              </div>

              <div className="grid grid-cols-3 gap-2 p-1.5 rounded-2xl neu-well">
                <button
                  type="button"
                  disabled={Boolean(tradingActionLoading)}
                  onClick={handleStartTrading}
                  className={`h-9 rounded-full text-xs font-semibold flex items-center justify-center gap-1 disabled:opacity-60 ${
                    isTradingActive ? 'btn-primary-pill' : 'neu-btn text-sub hover:text-main'
                  }`}
                >
                  <svg className="w-2.5 h-2.5" viewBox="0 0 24 24" fill="currentColor">
                    <polygon points="5 3 19 12 5 21 5 3" />
                  </svg>
                  <span>{tradingActionLoading === 'start' ? '启动中' : '开始'}</span>
                </button>
                <button
                  type="button"
                  disabled={Boolean(tradingActionLoading)}
                  onClick={handleStopTrading}
                  className={`h-9 rounded-full text-xs font-semibold flex items-center justify-center gap-1 disabled:opacity-60 ${
                    !isTradingActive ? 'neu-btn text-main' : 'text-sub hover:text-main'
                  }`}
                >
                  <svg className="w-2.5 h-2.5" viewBox="0 0 24 24" fill="currentColor">
                    <rect x="5" y="5" width="14" height="14" rx="2" />
                  </svg>
                  <span>{tradingActionLoading === 'stop' ? '停止中' : '停止'}</span>
                </button>
                <button
                  type="button"
                  disabled={killSwitchLoading}
                  onClick={handleKillSwitch}
                  className={`h-9 rounded-full text-xs font-semibold flex items-center justify-center gap-1 disabled:opacity-60 ${
                    isKillActive ? 'bg-emerald-600 text-white shadow-md' : 'neu-btn text-rose-600 dark:text-rose-400'
                  }`}
                >
                  <Power className="w-3 h-3" strokeWidth={2.1} />
                  <span>{killSwitchLoading ? '处理中' : isKillActive ? '解熔断' : '熔断'}</span>
                </button>
              </div>
            </div>

            {/* 2. Navigation Menu */}
            <div className="surface-card p-3 space-y-1.5">
              <div className="px-2 pb-1 text-[11px] font-semibold text-dim">功能模块</div>
              {navTabs.map((tab) => {
                const Icon = tab.icon;
                const active = activeTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => {
                      requestSwitchTab(tab.id);
                      setMobileMenuOpen(false);
                    }}
                    className={`w-full flex items-center gap-2.5 px-3.5 py-2.5 rounded-full text-xs font-semibold transition-all ${
                      active ? 'btn-primary-pill justify-start' : 'text-main hover:bg-[var(--bg-hover)]'
                    }`}
                  >
                    <Icon className="w-4 h-4 shrink-0" strokeWidth={1.85} />
                    <span className="truncate">{tab.label}</span>
                  </button>
                );
              })}
            </div>

            {/* 3. Live Exchange Status OR Shadow Pulse Test Controls */}
            {isLiveMode ? (
              <div className="surface-card p-3.5 space-y-2.5 text-[11px]">
                <div className="text-[11px] font-semibold text-dim">实盘通道与连接</div>
                <div className="flex flex-wrap gap-1.5">
                  <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full neu-well font-semibold">
                    <span
                      className={`w-1.5 h-1.5 rounded-full ${
                        liveStatus.binance_ws_connected && liveStatus.okx_ws_connected ? 'bg-emerald-500' : 'bg-amber-500 animate-pulse'
                      }`}
                    />
                    <span className="text-main">
                      BN {liveStatus.binance_ws_connected ? '在线' : '重连'} · OKX {liveStatus.okx_ws_connected ? '在线' : '重连'}
                    </span>
                  </span>
                  {liveStatus.follower_auth_status === 'VERIFIED' && (
                    <>
                      <span
                        className={`px-2.5 py-1 rounded-full neu-badge ${
                          liveStatus.okx_pos_mode === 'long_short_mode'
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : 'text-amber-600 dark:text-amber-300'
                        }`}
                      >
                        {liveStatus.okx_pos_mode === 'long_short_mode' ? '双向持仓' : '单向持仓'}
                      </span>
                      <span
                        className={`px-2.5 py-1 rounded-full neu-badge ${
                          liveStatus.okx_private_ws_connected ? 'text-emerald-600 dark:text-emerald-400' : 'text-dim'
                        }`}
                      >
                        私有WS {liveStatus.okx_private_ws_connected ? '在线' : '轮询'}
                      </span>
                      <button
                        type="button"
                        onClick={handleRefreshBalance}
                        disabled={refreshingBalance}
                        title="点击立即刷新实时可用 USDT 余额"
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full neu-btn font-mono font-semibold text-main cursor-pointer disabled:opacity-60"
                      >
                        <RefreshCw
                          className={`w-3 h-3 text-sub shrink-0 ${refreshingBalance ? 'animate-spin' : ''}`}
                          strokeWidth={2}
                        />
                        <span>可用 {Number(liveStatus.usdt_avail_usdt || 0).toFixed(2)}U</span>
                      </button>
                    </>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => {
                    requestSwitchTab('exchanges');
                    setMobileMenuOpen(false);
                  }}
                  title={liveStatus.follower_auth_message || '点击配置执行端 API'}
                  className="w-full px-3 py-2 rounded-full neu-btn text-main text-left truncate cursor-pointer"
                >
                  {liveStatus.follower_auth_status === 'VERIFIED' ? (
                    <span className="inline-flex items-center gap-1.5">
                      <span className="text-emerald-600 dark:text-emerald-400 font-semibold">验证通过</span>
                      <span className="font-mono font-semibold tabular-nums">
                        持仓金额 {Number(positionPnlSummary.total_notional_usdt || 0).toFixed(2)}U
                      </span>
                    </span>
                  ) : (
                    liveStatus.follower_auth_message || '点击配置执行端 API'
                  )}
                </button>
              </div>
            ) : (
              activeTab === 'radar' && (
                <div className="surface-card p-3.5 space-y-2 text-[11px]">
                  <div className="text-[11px] font-semibold text-dim">脉冲注入测试 ({selectedSymbol.split('/')[0]})</div>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        handleInjectPulse('LONG', 0.0085, 'CONVERGE_TP', '多头拉升收敛止盈');
                        setMobileMenuOpen(false);
                      }}
                      className="btn-soft-pill px-2.5 py-1.5 text-xs text-emerald-600 dark:text-emerald-400"
                    >
                      <ArrowUpRight className="w-3.5 h-3.5" strokeWidth={2} />
                      拉升止盈
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        handleInjectPulse('SHORT', 0.0085, 'CONVERGE_TP', '空头下挫收敛止盈');
                        setMobileMenuOpen(false);
                      }}
                      className="btn-soft-pill px-2.5 py-1.5 text-xs text-rose-600 dark:text-rose-400"
                    >
                      <ArrowDownRight className="w-3.5 h-3.5" strokeWidth={2} />
                      下挫止盈
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        handleInjectPulse('LONG', 0.0082, 'REVERSAL_SL', '主所假突破反转止损');
                        setMobileMenuOpen(false);
                      }}
                      className="btn-soft-pill px-2.5 py-1.5 text-xs text-amber-600 dark:text-amber-400"
                    >
                      <RefreshCw className="w-3 h-3" strokeWidth={2} />
                      反转止损
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        handleInjectPulse('LONG', 0.008, 'MM_WITHDRAW_MISS', '做市商抢先撤单未成交');
                        setMobileMenuOpen(false);
                      }}
                      className="btn-soft-pill px-2.5 py-1.5 text-xs"
                    >
                      <Activity className="w-3.5 h-3.5" strokeWidth={1.75} />
                      撤单未成
                    </button>
                  </div>
                </div>
              )
            )}

            {/* 4. Account Card */}
            <div className="surface-card p-3.5 space-y-2.5 mt-auto">
              {currentUser ? (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      requestSwitchTab('membership');
                      setMobileMenuOpen(false);
                    }}
                    className="w-full flex items-center justify-between gap-2 text-left"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <div className="icon-box w-8 h-8 shrink-0">
                        <User className="w-4 h-4 text-main" strokeWidth={1.85} />
                      </div>
                      <div className="min-w-0">
                        <div className="font-mono font-bold text-xs text-main truncate">{currentUser.username}</div>
                        <span
                          className={`inline-block mt-0.5 px-2 py-0.2 rounded-full text-[10px] font-bold ${
                            currentUser.is_vip
                              ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                              : 'bg-amber-500/15 text-amber-600 dark:text-amber-400'
                          }`}
                        >
                          {currentUser.is_vip ? currentUser.vip_label : '未开VIP'}
                        </span>
                      </div>
                    </div>
                    <span className="text-[11px] text-sub shrink-0">会员中心 →</span>
                  </button>
                  <div className="grid grid-cols-2 gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => {
                        setMobileMenuOpen(false);
                        openAuthModal('login');
                      }}
                      className="btn-soft-pill h-8 text-xs"
                    >
                      切换账号
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setMobileMenuOpen(false);
                        handleLogout();
                      }}
                      className="btn-soft-pill h-8 text-xs text-rose-600 dark:text-rose-400"
                    >
                      <LogOut className="w-3.5 h-3.5" strokeWidth={1.85} />
                      退出登录
                    </button>
                  </div>
                </>
              ) : (
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setMobileMenuOpen(false);
                      openAuthModal('login');
                    }}
                    className="btn-soft-pill h-9 text-xs"
                  >
                    登录
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setMobileMenuOpen(false);
                      openAuthModal('register');
                    }}
                    className="btn-primary-pill h-9 text-xs"
                  >
                    <Lock className="w-3 h-3" strokeWidth={2} />
                    注册实盘
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Auth Login / Register Modal */}
      <AuthModal
        isOpen={authModalOpen}
        onClose={() => setAuthModalOpen(false)}
        initialMode={authModalMode}
        defaultInviteCode={urlInviteCode}
        onAuthSuccess={handleAuthSuccess}
        showToast={showToast}
      />

      {/* ==================== MAIN WORKSPACE ==================== */}
      <main className="flex-1 max-w-[1520px] w-full mx-auto px-3 sm:px-5 lg:px-6 pt-3.5 sm:pt-5 lg:pt-6 pb-24 lg:pb-6 space-y-4 sm:space-y-5">
        {/* VIP REQUIREMENT BANNER WHEN LOGGED IN AS NON-VIP IN LIVE MODE */}
        {isLiveMode && currentUser && !currentUser.can_use_live && (
          <div className="surface-card p-4 sm:p-6 flex flex-wrap items-center justify-between gap-3 sm:gap-4">
            <div className="flex items-center gap-3 sm:gap-3.5 min-w-0">
              <div className="icon-box w-10 h-10 sm:w-12 sm:h-12 shrink-0 text-amber-500">
                <Lock className="w-5 h-5" strokeWidth={1.75} />
              </div>
              <div className="min-w-0">
                <div className="text-sm sm:text-base font-bold text-main">
                  {Number(currentUser.vip_expires_at || 0) > 0
                    ? `当前账号【${currentUser.username}】VIP 会员已到期，运行中的策略已全部自动停止`
                    : `当前账号【${currentUser.username}】尚未开通 VIP 会员`}
                </div>
                <div className="text-xs text-dim mt-1">
                  {Number(currentUser.vip_expires_at || 0) > 0
                    ? '会员到期后交易系统已自动锁定（仍可安全查看或手动平仓）；前往会员中心续费或用积分兑换会员即可立即恢复。'
                    : '您已拥有实盘通道实时行情查看权限；开通 VIP 会员或使用邀请积分兑换后即可绑定交易所 API 并启动实盘自动狙击。'}
                </div>
              </div>
            </div>
            <button onClick={() => setActiveTab('membership')} className="btn-primary-pill w-full sm:w-auto px-6 py-2.5 text-xs">
              {Number(currentUser.vip_expires_at || 0) > 0 ? '续费 / 积分兑换 VIP' : '立即开通 VIP 会员'}
            </button>
          </div>
        )}

        {/* Top 4 KPI Summary Cards (Matching Screenshot 1 Stat Cards 1:1) */}
        {(activeTab === 'radar' || activeTab === 'analytics') && (
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
              <div className="flex flex-wrap items-center gap-2 text-xs text-sub">
                <span className="font-semibold text-main">
                  {isLiveMode ? '实盘核心指标统计' : '模拟核心指标统计'}
                </span>
                <span className="text-[11px] text-dim hidden sm:inline">
                  净收益 · 抢单成交 · 闭环胜率 · 触发信号
                </span>
                {Number(stats.stats_reset_at_ms || 0) > 0 && (
                  <span
                    title={clientTzTooltip}
                    className="px-2 py-0.5 rounded-full text-[10px] font-mono bg-sky-500/10 text-sky-600 dark:text-sky-400 border border-sky-500/20"
                  >
                    统计起点 {formatResetTime(stats.stats_reset_at_ms)} {clientTzLabel}
                  </span>
                )}
              </div>
              {currentUser && (
                <div className="flex items-center gap-1.5">
                  {confirmResetStats ? (
                    <>
                      <button
                        type="button"
                        onClick={handleResetStats}
                        disabled={resettingStats}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold bg-rose-500 text-white hover:bg-rose-600 disabled:opacity-50 transition-colors cursor-pointer"
                      >
                        <RefreshCw className={`w-3.5 h-3.5 ${resettingStats ? 'animate-spin' : ''}`} />
                        {resettingStats ? '清零中...' : '确认清零并重新统计'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmResetStats(false)}
                        disabled={resettingStats}
                        className="px-3 py-1 rounded-full text-xs text-sub neu-btn hover:text-main cursor-pointer"
                      >
                        取消
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmResetStats(true)}
                      disabled={resettingStats}
                      title="一键清零净收益、抢单成交、闭环胜率、触发信号统计并从 0 重新累计（不会平仓或影响在途持仓）"
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium neu-btn text-sub hover:text-main disabled:opacity-50 cursor-pointer"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${resettingStats ? 'animate-spin' : ''}`} />
                      <span>一键刷新清零统计</span>
                    </button>
                  )}
                </div>
              )}
            </div>
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 sm:gap-4 lg:gap-5">
              {/* Card 1: Net PnL */}
              <div className="surface-card p-3 sm:p-5 lg:p-6 flex flex-col sm:flex-row sm:items-center gap-1.5 sm:gap-4 min-w-0">
                <div className="flex items-center gap-2 sm:contents min-w-0">
                  <div className="icon-box w-7 h-7 sm:w-12 sm:h-12 shrink-0">
                    <DollarSign className="w-3.5 h-3.5 sm:w-5 sm:h-5" strokeWidth={1.75} />
                  </div>
                  <div className="sm:hidden text-[11px] font-semibold text-sub leading-tight min-w-0 break-words">
                    {isLiveMode ? '实盘净收益' : '模拟净收益'}
                  </div>
                </div>
                <div className="min-w-0 flex-1">
                  <div
                    className={`text-[17px] sm:text-2xl font-bold font-mono tabular-nums tracking-tight leading-tight break-words ${
                      (stats.total_net_pnl ?? 0) >= 0 ? 'text-emerald-500' : 'text-rose-500'
                    }`}
                  >
                    {(stats.total_net_pnl ?? 0) >= 0
                      ? `+$${Number(stats.total_net_pnl ?? 0).toFixed(2)}`
                      : `-$${Math.abs(Number(stats.total_net_pnl ?? 0)).toFixed(2)}`}
                  </div>
                  <div className="text-[11px] sm:text-xs text-dim mt-1 leading-snug flex flex-wrap items-baseline gap-x-1 gap-y-0.5">
                    <span className="hidden sm:inline">{isLiveMode ? '实盘净收益' : '模拟净收益'}</span>
                    <span className="sm:hidden text-dim">毛利</span>
                    <span className="font-mono whitespace-nowrap">
                      <span className="hidden sm:inline">(毛 </span>
                      {(stats.total_gross_pnl ?? 0) >= 0
                        ? `$${Number(stats.total_gross_pnl ?? 0).toFixed(2)}`
                        : `-$${Math.abs(Number(stats.total_gross_pnl ?? 0)).toFixed(2)}`}
                      <span className="hidden sm:inline">)</span>
                    </span>
                  </div>
                  {positionPnlSummary.total_positions > 0 && (
                    <div className="text-[11px] font-mono mt-0.5 sm:mt-1 leading-snug flex flex-wrap items-baseline gap-x-1 gap-y-0.5">
                      <span className="text-dim font-sans">
                        <span className="sm:hidden">浮盈亏</span>
                        <span className="hidden sm:inline">持仓浮盈亏:</span>
                      </span>
                      <span
                        className={`font-semibold whitespace-nowrap ${
                          positionPnlSummary.net_unrealized_usdt >= 0 ? 'text-emerald-500' : 'text-rose-500'
                        }`}
                      >
                        {formatUsdtSigned(positionPnlSummary.net_unrealized_usdt)}
                      </span>
                    </div>
                  )}
                </div>
              </div>

              {/* Card 2: Fill Rate */}
              <div className="surface-card p-3 sm:p-5 lg:p-6 flex flex-col sm:flex-row sm:items-center gap-1.5 sm:gap-4 min-w-0">
                <div className="flex items-center gap-2 sm:contents min-w-0">
                  <div className="icon-box w-7 h-7 sm:w-12 sm:h-12 shrink-0">
                    <Activity className="w-3.5 h-3.5 sm:w-5 sm:h-5" strokeWidth={1.75} />
                  </div>
                  <div className="sm:hidden text-[11px] font-semibold text-sub leading-tight min-w-0 break-words">
                    抢单成交率
                  </div>
                </div>
                <div className="min-w-0 flex-1">
                  <div className="text-[17px] sm:text-2xl font-bold font-mono tabular-nums tracking-tight text-main leading-tight break-words">
                    {stats.fill_rate_pct ?? 0}%
                  </div>
                  <div className="text-[11px] sm:text-xs text-dim mt-1 leading-snug flex flex-wrap items-baseline gap-x-1 gap-y-0.5">
                    <span className="hidden sm:inline">抢单成交</span>
                    <span className="font-mono whitespace-nowrap">
                      <span className="hidden sm:inline">(</span>
                      {stats.ioc_filled_count ?? 0}成 / {stats.ioc_missed_count ?? 0}撤
                      <span className="hidden sm:inline">)</span>
                    </span>
                  </div>
                </div>
              </div>

              {/* Card 3: Win Rate */}
              <div className="surface-card p-3 sm:p-5 lg:p-6 flex flex-col sm:flex-row sm:items-center gap-1.5 sm:gap-4 min-w-0">
                <div className="flex items-center gap-2 sm:contents min-w-0">
                  <div className="icon-box w-7 h-7 sm:w-12 sm:h-12 shrink-0">
                    <Percent className="w-3.5 h-3.5 sm:w-5 sm:h-5" strokeWidth={1.75} />
                  </div>
                  <div className="sm:hidden text-[11px] font-semibold text-sub leading-tight min-w-0 break-words">
                    闭环胜率
                  </div>
                </div>
                <div className="min-w-0 flex-1">
                  <div className="text-[17px] sm:text-2xl font-bold font-mono tabular-nums tracking-tight text-main leading-tight break-words">
                    {stats.win_rate_pct ?? 0}%
                  </div>
                  <div className="text-[11px] sm:text-xs text-dim mt-1 leading-snug flex flex-wrap items-baseline gap-x-1 gap-y-0.5">
                    <span className="hidden sm:inline">闭环胜率</span>
                    <span className="font-mono whitespace-nowrap">
                      <span className="hidden sm:inline">(</span>
                      {stats.win_count ?? 0}盈 / {stats.loss_count ?? 0}亏
                      <span className="hidden sm:inline">)</span>
                    </span>
                  </div>
                </div>
              </div>

              {/* Card 4: Trigger Signals */}
              <div className="surface-card p-3 sm:p-5 lg:p-6 flex flex-col sm:flex-row sm:items-center gap-1.5 sm:gap-4 min-w-0">
                <div className="flex items-center gap-2 sm:contents min-w-0">
                  <div className="icon-box w-7 h-7 sm:w-12 sm:h-12 shrink-0">
                    <Wallet className="w-3.5 h-3.5 sm:w-5 sm:h-5" strokeWidth={1.75} />
                  </div>
                  <div className="sm:hidden text-[11px] font-semibold text-sub leading-tight min-w-0 break-words">
                    触发信号
                  </div>
                </div>
                <div className="min-w-0 flex-1">
                  <div className="text-[17px] sm:text-2xl font-bold font-mono tabular-nums tracking-tight text-main leading-tight break-words">
                    {stats.total_signals ?? 0}
                  </div>
                  <div className="text-[11px] sm:text-xs text-dim mt-1 leading-snug flex flex-wrap items-baseline gap-x-1 gap-y-0.5">
                    <span className="hidden sm:inline">触发信号 ·</span>
                    <span className="font-mono whitespace-nowrap">
                      {strategies.some((s) => s.strategy_type && s.strategy_type !== 'LEAD_LAG') ||
                      (snapshot.active_positions || []).some((p) => p.grid_slot_id)
                        ? `在途 ${snapshot.position_pnl_summary?.total_positions ?? 0} 仓 (${(snapshot.active_positions || []).length} 槽)`
                        : `在途 ${(snapshot.active_positions || []).length}/${snapshot.risk?.max_concurrent_positions ?? 2} 仓`}
                    </span>
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* ==================== VIEW 1: LIVE RADAR DASHBOARD ==================== */}
        {activeTab === 'radar' && (
          <div className="space-y-4 sm:space-y-5">
            {/* Mobile Quick Coin Jump Strip */}
            {strategies.length > 0 && (
              <div className="sm:hidden flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5">
                {strategies.map((s) => {
                  const active = s.symbol === selectedSymbol;
                  return (
                    <button
                      key={`mob-chip-${s.symbol}`}
                      type="button"
                      onClick={() => setSelectedSymbol(s.symbol)}
                      className={`px-3 py-1 rounded-full text-[11px] font-mono font-bold whitespace-nowrap shrink-0 transition ${
                        active ? 'btn-primary-pill shadow-sm' : 'surface-subtle text-sub'
                      }`}
                    >
                      {s.symbol.split('/')[0]}
                    </button>
                  );
                })}
              </div>
            )}

            {/* Monitored Contracts Grid (Mobile: horizontal snap carousel; Tablet/Desktop: responsive grid) */}
            <div className="flex overflow-x-auto snap-x snap-mandatory gap-3 pb-1 no-scrollbar sm:overflow-visible sm:pb-0 sm:grid sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 sm:gap-4 lg:gap-5">
              {(() => {
                // Pre-aggregate live unrealized PnL per symbol from active_positions in O(N)
                const symUplMap = {};
                for (const p of snapshot.active_positions || []) {
                  const psym = p.symbol;
                  if (!psym) continue;
                  const u =
                    p.unrealized_usdt !== null && p.unrealized_usdt !== undefined && Number.isFinite(Number(p.unrealized_usdt))
                      ? Number(p.unrealized_usdt)
                      : Number(p.notional_usdt || 0) * Number(p.unrealized_net_pct || 0);
                  if (!symUplMap[psym]) symUplMap[psym] = { upl: 0, count: 0 };
                  symUplMap[psym].upl += u;
                  symUplMap[psym].count += 1;
                }

                return strategies.map((s) => {
                  const st = s.strategy_type || 'LEAD_LAG';
                  const t = snapshot.telemetry?.[s.symbol] || {};
                  const grid = t.grid || null;
                  const levels = Array.isArray(grid?.levels) ? grid.levels : [];
                  const isSelected = s.symbol === selectedSymbol;
                  const stateKey = t.state || 'IDLE';
                  const rawPrec = s.price_precision ?? 4;
                  const midPx = Number(t.follower_mid || t.leader_mid || grid?.center_price || 0);
                  const prec = midPx > 0 && midPx < 0.0005 ? Math.max(8, rawPrec) : rawPrec;
                  const fmtPx = (v) => (Number(v) > 0 ? Number(v).toFixed(prec) : '--');
                  const pushGapMs = Math.round(Number(t.follower_age_ms ?? 15));
                  const isStale = pushGapMs > (s.max_book_staleness_ms || 600);
                  const symUpl = symUplMap[s.symbol] || { upl: 0, count: 0 };

                  // Shared grid metrics (zero overhead for LEAD_LAG)
                  const openSlots = levels.filter((lv) => lv.status === 'OPEN');
                  const openLong = Number(grid?.open_long_count ?? openSlots.filter((lv) => lv.side === 'LONG').length);
                  const openShort = Number(grid?.open_short_count ?? openSlots.filter((lv) => lv.side === 'SHORT').length);
                  const openTotal = openLong + openShort;
                  const centerPx = Number(grid?.center_price || 0);
                  const devPct = centerPx > 0 && midPx > 0 ? ((midPx - centerPx) / centerPx) * 100 : 0;
                  const makerTpCnt = openSlots.filter((lv) => lv.maker_tp_live).length;
                  const condSlCnt = openSlots.filter((lv) => lv.cond_sl_live).length;
                  const cycles = Number(grid?.completed_cycles || 0);
                  const gridNetPnl = Number(grid?.grid_net_pnl || 0);
                  const stepPctVal = (s.grid_step_pct ?? 0.006) * 100;
                  const tpPctVal = (s.grid_take_profit_pct ?? 0.0065) * 100;
                  const slPctVal = (s.grid_stop_loss_pct ?? 0.03) * 100;
                  const rangePctVal = (s.grid_range_pct ?? 0.035) * 100;

                  // Status pill tailored per strategy
                  let statusText = !s.is_running ? '已暂停' : STATE_LABEL_MAP[stateKey] || stateKey;
                  let statusCls = !s.is_running
                    ? 'bg-slate-500/15 text-dim'
                    : stateKey === 'IDLE' || stateKey === 'GRID_WATCH'
                    ? 'surface-subtle text-dim'
                    : stateKey === 'HOLDING' || stateKey === 'GRID_HOLDING'
                    ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                    : stateKey === 'EXIT_UNCERTAIN'
                    ? 'bg-rose-500/15 text-rose-600 dark:text-rose-400 animate-pulse'
                    : 'bg-amber-500/15 text-amber-600 dark:text-amber-400';

                  let hasBeLocked = false;
                  if (st === 'TREND_GRID' && openTotal > 0 && s.is_running) {
                    hasBeLocked = openSlots.some((lv) => {
                      const ep = Number(lv.entry_price || 0);
                      const sl = Number(lv.sl_price || 0);
                      return ep > 0 && sl > 0 && (lv.side === 'LONG' ? sl >= ep : sl <= ep);
                    });
                    statusText = hasBeLocked ? '保本锁利中' : openTotal >= 2 ? `顺势${openTotal}层` : '顺势持仓中';
                    statusCls = hasBeLocked
                      ? 'bg-sky-500/15 text-sky-600 dark:text-sky-400'
                      : 'bg-violet-500/15 text-violet-600 dark:text-violet-400';
                  } else if (st === 'MANUAL_DIR_GRID' && s.is_running) {
                    const lkMd = String(grid?.locked_mode || 'NONE');
                    const phMd = String(grid?.cycle_phase || 'STANDBY');
                    const outMd = String(grid?.last_cycle_outcome || '');
                    if (lkMd === 'LONG' || openLong > 0) {
                      statusText = `做多运行 (${openLong}格)`;
                      statusCls = 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-400';
                    } else if (lkMd === 'SHORT' || openShort > 0) {
                      statusText = `做空运行 (${openShort}格)`;
                      statusCls = 'bg-rose-500/15 text-rose-600 dark:text-rose-400';
                    } else if (phMd === 'ENTRY_PENDING' && grid?.pending_entry_order) {
                      const pOrd = grid.pending_entry_order;
                      const pIsLong = pOrd.side === 'LONG';
                      statusText = pIsLong
                        ? `挂买一开多 @ ${fmtPx(pOrd.limit_price)}`
                        : `挂卖一开空 @ ${fmtPx(pOrd.limit_price)}`;
                      statusCls = pIsLong
                        ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30 animate-pulse'
                        : 'bg-rose-500/15 text-rose-600 dark:text-rose-300 border border-rose-500/30 animate-pulse';
                    } else if (phMd === 'PENDING_RECONCILE') {
                      statusText = '平仓对账中';
                      statusCls = 'bg-sky-500/15 text-sky-600 dark:text-sky-400';
                    } else if (outMd === 'TP_STANDBY') {
                      statusText = '已止盈暂停';
                      statusCls = 'bg-teal-500/15 text-teal-700 dark:text-teal-300';
                    } else if (outMd === 'SL_STANDBY') {
                      statusText = '已止损暂停';
                      statusCls = 'bg-amber-500/15 text-amber-700 dark:text-amber-300';
                    } else {
                      statusText = '待命 · 手动开仓';
                      statusCls = 'bg-indigo-500/15 text-indigo-600 dark:text-indigo-300';
                    }
                  }

                  // Strategy-specific card body & footer
                  const renderStrategyBody = () => {
                    if (st === 'LEAD_LAG') {
                      const maxJumpPct = t.max_jump_seen_pct ?? 0;
                      const targetJumpPct = (s.min_jump_pct ?? 0.006) * 100;
                      const jumpProgress = Math.min(100, Math.round((maxJumpPct / Math.max(0.01, targetJumpPct)) * 100));
                      return (
                        <>
                          <div className="grid grid-cols-2 gap-2 sm:gap-2.5 text-xs font-mono">
                            <div className="surface-subtle p-2.5 sm:p-3 min-w-0">
                              <div className="text-[11px] text-dim font-sans">主所 (Binance)</div>
                              <div className="text-main font-bold text-xs sm:text-sm mt-1 tabular-nums break-words leading-tight">
                                {t.leader_mid ? Number(t.leader_mid).toFixed(prec) : '--'}
                              </div>
                            </div>
                            <div className="surface-subtle p-2.5 sm:p-3 min-w-0">
                              <div className="text-[11px] text-dim font-sans">从所 (OKX)</div>
                              <div className="text-main font-bold text-xs sm:text-sm mt-1 tabular-nums break-words leading-tight">
                                {t.follower_mid ? Number(t.follower_mid).toFixed(prec) : '--'}
                              </div>
                            </div>
                          </div>
                          <div className="mt-3 sm:mt-3.5 pt-2.5 sm:pt-3 border-t border-line space-y-1.5">
                            <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-[11px] font-mono text-dim">
                              <span>基差 {t.basis_bps ?? 0}bp</span>
                              <span>
                                峰值 {maxJumpPct.toFixed(2)}%/{targetJumpPct.toFixed(2)}%
                              </span>
                              <span className={isStale ? 'text-rose-500 font-bold' : 'text-emerald-500 font-semibold'}>
                                {pushGapMs}ms
                              </span>
                            </div>
                            <div className="w-full h-1.5 rounded-full surface-subtle overflow-hidden">
                              <div
                                className={`h-full transition-all duration-300 ${
                                  jumpProgress >= 100
                                    ? 'bg-emerald-500'
                                    : jumpProgress >= 50
                                    ? 'bg-amber-500'
                                    : 'bg-[#0f1419] dark:bg-[#d8b170]'
                                }`}
                                style={{ width: `${Math.max(5, jumpProgress)}%` }}
                              />
                            </div>
                          </div>
                        </>
                      );
                    }

                    if (st === 'TREND_GRID') {
                      const l1 = levels.find((lv) => lv.slot_id === 'L1');
                      const s1 = levels.find((lv) => lv.slot_id === 'S1');
                      const dzMult = s.trend_dead_zone_mult ?? 1.25;
                      const trailMult = s.trend_trailing_mult ?? 1.15;
                      const effDzPct = Math.max(0.1, dzMult * stepPctVal);
                      const trailPx =
                        openLong > 0
                          ? Number(grid?.long_trail_stop_price || 0)
                          : openShort > 0
                          ? Number(grid?.short_trail_stop_price || 0)
                          : 0;
                      const activeSlPx = openSlots.length > 0 ? Number(openSlots[0].sl_price || 0) : 0;
                      const breakoutProg =
                        openTotal > 0
                          ? Math.min(100, Math.round((openTotal / Math.max(1, s.grid_levels || 5)) * 100))
                          : Math.min(100, Math.round((Math.abs(devPct) / effDzPct) * 100));

                      return (
                        <>
                          <div className="grid grid-cols-2 gap-2 sm:gap-2.5 text-xs font-mono">
                            <div className="surface-subtle p-2.5 sm:p-3 min-w-0">
                              <div className="flex flex-wrap items-center justify-between gap-1 text-[10px] sm:text-[11px] text-dim font-sans">
                                <span>最新价</span>
                                {centerPx > 0 && (
                                  <span
                                    className={`font-mono shrink-0 ${
                                      devPct >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-500'
                                    }`}
                                  >
                                    {devPct >= 0 ? '+' : ''}
                                    {devPct.toFixed(2)}%
                                  </span>
                                )}
                              </div>
                              <div className="text-main font-bold text-xs sm:text-sm mt-1 tabular-nums break-words leading-tight">{fmtPx(midPx)}</div>
                              <div className="text-[10px] text-dim leading-snug tabular-nums break-words mt-0.5">中枢 {fmtPx(centerPx)}</div>
                            </div>

                            {openTotal > 0 ? (
                              <div className="surface-subtle p-2.5 sm:p-3 min-w-0">
                                <div className="flex flex-wrap items-center justify-between gap-1 text-[10px] sm:text-[11px] text-dim font-sans">
                                  <span>在途 {openLong > 0 ? `多${openLong}层` : `空${openShort}层`}</span>
                                  <span
                                    className={`font-mono font-bold shrink-0 ${
                                      symUpl.upl >= 0 ? 'text-emerald-500' : 'text-rose-500'
                                    }`}
                                  >
                                    {formatUsdtSigned(symUpl.upl)}
                                  </span>
                                </div>
                                <div className="text-main font-bold text-xs sm:text-sm mt-1 tabular-nums break-words leading-tight">
                                  {trailPx > 0 ? fmtPx(trailPx) : fmtPx(activeSlPx)}
                                </div>
                                <div className="text-[10px] text-dim leading-snug break-words mt-0.5">
                                  {trailPx > 0 ? `追踪止盈 · 止损 ${fmtPx(activeSlPx)}` : `条件止损 (${condSlCnt}笔)`}
                                </div>
                              </div>
                            ) : (
                              <div className="surface-subtle p-2.5 sm:p-3 min-w-0">
                                <div className="text-[10px] sm:text-[11px] text-dim font-sans">突破触发位</div>
                                <div className="text-emerald-600 dark:text-emerald-400 font-bold text-[11px] sm:text-xs mt-1 tabular-nums break-words leading-tight">
                                  ↑ {fmtPx(l1?.trigger_price)}
                                </div>
                                <div className="text-rose-500 font-bold text-[11px] sm:text-xs mt-0.5 tabular-nums break-words leading-tight">
                                  ↓ {fmtPx(s1?.trigger_price)}
                                </div>
                              </div>
                            )}
                          </div>

                          <div className="mt-3 sm:mt-3.5 pt-2.5 sm:pt-3 border-t border-line space-y-1.5">
                            <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-[10px] sm:text-[11px] font-mono text-dim">
                              <span>
                                死区 {dzMult}x · 追踪 {trailMult}x
                              </span>
                              <span>
                                {openTotal > 0 ? `层数 ${openTotal}/${s.grid_levels || 5}` : `硬损 ${slPctVal.toFixed(1)}%`}
                              </span>
                              <span className={isStale ? 'text-rose-500 font-bold shrink-0' : 'text-emerald-500 font-semibold shrink-0'}>
                                {pushGapMs}ms
                              </span>
                            </div>
                            <div className="w-full h-1.5 rounded-full surface-subtle overflow-hidden">
                              <div
                                className={`h-full transition-all duration-300 ${
                                  hasBeLocked
                                    ? 'bg-emerald-500'
                                    : openTotal > 0
                                    ? 'bg-violet-500'
                                    : breakoutProg >= 80
                                    ? 'bg-amber-500'
                                    : 'bg-violet-500/75'
                                }`}
                                style={{ width: `${Math.max(5, breakoutProg)}%` }}
                              />
                            </div>
                          </div>
                        </>
                      );
                    }

                    if (st === 'MANUAL_DIR_GRID') {
                      const lkMd = String(grid?.locked_mode || 'NONE');
                      const outMd = String(grid?.last_cycle_outcome || '');
                      const trActive = Boolean(grid?.group_trail_active);
                      const beActive = Boolean(grid?.deep_dip_breakeven_active);
                      const trPx =
                        lkMd === 'LONG'
                          ? Number(grid?.long_trail_stop_price || 0)
                          : lkMd === 'SHORT'
                          ? Number(grid?.short_trail_stop_price || 0)
                          : 0;
                      const isFlatStandby = openTotal === 0 && lkMd === 'NONE';

                      return (
                        <>
                          <div className="grid grid-cols-2 gap-2 sm:gap-2.5 text-xs font-mono">
                            <div className="surface-subtle p-2.5 sm:p-3 min-w-0">
                              <div className="flex flex-wrap items-center justify-between gap-1 text-[10px] sm:text-[11px] text-dim font-sans">
                                <span>最新价</span>
                                {centerPx > 0 && openTotal > 0 && (
                                  <span
                                    className={`font-mono shrink-0 ${
                                      devPct >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-500'
                                    }`}
                                  >
                                    {devPct >= 0 ? '+' : ''}
                                    {devPct.toFixed(2)}%
                                  </span>
                                )}
                              </div>
                              <div className="text-main font-bold text-xs sm:text-sm mt-1 tabular-nums break-words leading-tight">
                                {fmtPx(midPx)}
                              </div>
                              <div className="text-[10px] text-dim leading-snug tabular-nums break-words mt-0.5">
                                {openTotal > 0 ? `中枢 ${fmtPx(centerPx)}` : `单格 ${s.order_usdt}U×${s.leverage}x`}
                              </div>
                            </div>

                            <div className="surface-subtle p-2.5 sm:p-3 min-w-0">
                              {openTotal > 0 ? (
                                <>
                                  <div className="flex flex-wrap items-center justify-between gap-1 text-[10px] sm:text-[11px] text-dim font-sans">
                                    <span>{lkMd === 'SHORT' ? `做空 ${openShort}格` : `做多 ${openLong}格`}</span>
                                    <span
                                      className={`font-mono font-bold shrink-0 ${
                                        symUpl.upl >= 0 ? 'text-emerald-500' : 'text-rose-500'
                                      }`}
                                    >
                                      {formatUsdtSigned(symUpl.upl)}
                                    </span>
                                  </div>
                                  <div className="text-main font-bold text-xs sm:text-sm mt-1 tabular-nums break-words leading-tight">
                                    {trActive && trPx > 0
                                      ? fmtPx(trPx)
                                      : beActive && Number(grid?.full_tp_price || 0) > 0
                                      ? fmtPx(grid?.full_tp_price)
                                      : fmtPx(grid?.global_sl_price)}
                                  </div>
                                  <div className="text-[10px] text-dim leading-snug break-words mt-0.5">
                                    {trActive
                                      ? '组移动止盈激活'
                                      : beActive
                                      ? '全局保本止盈激活'
                                      : `全局止损 · ${cycles}轮`}
                                  </div>
                                </>
                              ) : (
                                <div className="flex flex-col justify-between h-full gap-1.5 font-sans">
                                  <div className="text-[10px] text-dim leading-tight">
                                    {grid?.cycle_phase === 'ENTRY_PENDING' && grid?.pending_entry_order
                                      ? `已挂${grid.pending_entry_order.side === 'LONG' ? '买一价' : '卖一价'} ${fmtPx(grid.pending_entry_order.limit_price)} 排队`
                                      : outMd === 'TP_STANDBY'
                                      ? '已止盈暂停 · 手动再开'
                                      : outMd === 'SL_STANDBY'
                                      ? '已止损暂停 · 手动再开'
                                      : '待命 · 买一/卖一立即挂单'}
                                  </div>
                                  {grid?.cycle_phase === 'ENTRY_PENDING' && grid?.pending_entry_order ? (
                                    <button
                                      type="button"
                                      disabled={quickManualLaunchingKey === `${s.symbol}:CANCEL`}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        handleQuickManualDirCancel(s.symbol);
                                      }}
                                      className="w-full py-1 rounded-md text-[10px] font-bold bg-amber-600 hover:bg-amber-500 text-white disabled:opacity-50 cursor-pointer"
                                    >
                                      {quickManualLaunchingKey === `${s.symbol}:CANCEL` ? '撤单中...' : '撤销挂单'}
                                    </button>
                                  ) : (
                                  <div className="grid grid-cols-2 gap-1.5">
                                    <button
                                      type="button"
                                      disabled={!isFlatStandby || quickManualLaunchingKey === `${s.symbol}:LONG`}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        handleQuickManualDirLaunch(s.symbol, 'LONG');
                                      }}
                                      className="py-1 rounded-md text-[10px] font-bold bg-emerald-600 hover:bg-emerald-500 text-white disabled:opacity-50 cursor-pointer"
                                    >
                                      {quickManualLaunchingKey === `${s.symbol}:LONG` ? '...' : '买一开多'}
                                    </button>
                                    <button
                                      type="button"
                                      disabled={!isFlatStandby || quickManualLaunchingKey === `${s.symbol}:SHORT`}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        handleQuickManualDirLaunch(s.symbol, 'SHORT');
                                      }}
                                      className="py-1 rounded-md text-[10px] font-bold bg-rose-600 hover:bg-rose-500 text-white disabled:opacity-50 cursor-pointer"
                                    >
                                      {quickManualLaunchingKey === `${s.symbol}:SHORT` ? '...' : '卖一开空'}
                                    </button>
                                  </div>
                                  )}
                                </div>
                              )}
                            </div>
                          </div>

                          <div className="mt-3 sm:mt-3.5 pt-2.5 sm:pt-3 border-t border-line space-y-1.5">
                            <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-[10px] sm:text-[11px] font-mono text-dim">
                              <span>
                                步 {stepPctVal.toFixed(2)}% · 全局损 {slPctVal.toFixed(1)}%
                              </span>
                              <span
                                className={
                                  gridNetPnl > 0
                                    ? 'text-emerald-600 dark:text-emerald-400 font-semibold'
                                    : gridNetPnl < 0
                                    ? 'text-rose-500 font-semibold'
                                    : ''
                                }
                              >
                                {cycles > 0 ? `${cycles}轮 ${formatUsdtSigned(gridNetPnl)}` : '止盈/损自动暂停'}
                              </span>
                              <span
                                className={
                                  isStale ? 'text-rose-500 font-bold shrink-0' : 'text-emerald-500 font-semibold shrink-0'
                                }
                              >
                                {pushGapMs}ms
                              </span>
                            </div>
                          </div>
                        </>
                      );
                    }

                    // LONG_SHORT_GRID (传统震荡) & REVERSE_GRID (多空震荡)
                    const isRev = st === 'REVERSE_GRID';
                    const idleLevels = levels.filter((lv) => lv.status === 'IDLE');
                    const armedCount = isRev ? idleLevels.filter((lv) => lv.armed !== false).length : idleLevels.length;
                    const effRange = Math.max(0.1, rangePctVal);
                    // Map deviation [-range, +range] onto [0%, 100%] centered at 50%
                    const posPct = Math.max(2, Math.min(98, 50 + (devPct / effRange) * 50));
                    const nearEdge = Math.abs(devPct) >= effRange * 0.8;

                    return (
                      <>
                        <div className="grid grid-cols-2 gap-2 sm:gap-2.5 text-xs font-mono">
                          <div className="surface-subtle p-2.5 sm:p-3 min-w-0">
                            <div className="flex flex-wrap items-center justify-between gap-1 text-[10px] sm:text-[11px] text-dim font-sans">
                              <span>最新价</span>
                              {centerPx > 0 && (
                                <span
                                  className={`font-mono shrink-0 ${
                                    devPct >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-500'
                                  }`}
                                >
                                  {devPct >= 0 ? '+' : ''}
                                  {devPct.toFixed(2)}%
                                </span>
                              )}
                            </div>
                            <div className="text-main font-bold text-xs sm:text-sm mt-1 tabular-nums break-words leading-tight">{fmtPx(midPx)}</div>
                            <div className="text-[10px] text-dim leading-snug tabular-nums break-words mt-0.5">中枢 {fmtPx(centerPx)}</div>
                          </div>

                          <div className="surface-subtle p-2.5 sm:p-3 min-w-0">
                            <div className="flex flex-wrap items-center justify-between gap-1 text-[10px] sm:text-[11px] text-dim font-sans">
                              <span>{openTotal > 0 ? '在途槽位' : '就绪档位'}</span>
                              {openTotal > 0 ? (
                                <span
                                  className={`font-mono font-bold shrink-0 ${
                                    symUpl.upl >= 0 ? 'text-emerald-500' : 'text-rose-500'
                                  }`}
                                >
                                  {formatUsdtSigned(symUpl.upl)}
                                </span>
                              ) : (
                                <span className="font-mono text-dim shrink-0">{s.grid_levels || 5}层/侧</span>
                              )}
                            </div>
                            <div className="text-main font-bold text-xs sm:text-sm mt-1 leading-tight">
                              {openTotal > 0 ? (
                                <span>
                                  <span className="text-emerald-600 dark:text-emerald-400">多{openLong}</span>
                                  <span className="text-dim mx-1">/</span>
                                  <span className="text-rose-500">空{openShort}</span>
                                </span>
                              ) : (
                                `${armedCount}/${levels.length || (s.grid_levels || 5) * 2} 档`
                              )}
                            </div>
                            <div className="text-[10px] text-dim leading-snug break-words mt-0.5">
                              {isRev
                                ? (() => {
                                    const lk = String(grid?.locked_mode || 'NONE');
                                    const trActive = Boolean(grid?.group_trail_active);
                                    const beActive = Boolean(grid?.deep_dip_breakeven_active);
                                    const trPx =
                                      lk === 'LONG'
                                        ? Number(grid?.long_trail_stop_price || 0)
                                        : lk === 'SHORT'
                                        ? Number(grid?.short_trail_stop_price || 0)
                                        : 0;
                                    const cdSec = Number(grid?.restart_cooldown_rem_sec || 0);
                                    if (cdSec > 0) return `重启冷却 ${Math.ceil(cdSec)}s`;
                                    if (trActive && trPx > 0) return `组追踪 ${fmtPx(trPx)}`;
                                    if (beActive && Number(grid?.full_tp_price || 0) > 0)
                                      return `全局保本 ${fmtPx(grid?.full_tp_price)}`;
                                    if (lk === 'LONG') return `多头锁定 · 全局损 ${fmtPx(grid?.global_sl_price)}`;
                                    if (lk === 'SHORT') return `空头锁定 · 全局损 ${fmtPx(grid?.global_sl_price)}`;
                                    return `待锁方向 · 步长 ${stepPctVal.toFixed(2)}%`;
                                  })()
                                : makerTpCnt > 0
                                ? `Maker挂单 ${makerTpCnt} · ${cycles}轮`
                                : `步长 ${stepPctVal.toFixed(2)}% · ${cycles}轮`}
                            </div>
                          </div>
                        </div>

                        <div className="mt-3 sm:mt-3.5 pt-2.5 sm:pt-3 border-t border-line space-y-1.5">
                          <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-[10px] sm:text-[11px] font-mono text-dim">
                            <span>
                              {isRev
                                ? `步 ${stepPctVal.toFixed(2)}% · 全局损 ${slPctVal.toFixed(1)}%`
                                : `盈 ${tpPctVal.toFixed(2)}% · 损 ${slPctVal.toFixed(1)}%`}
                            </span>
                            <span
                              className={
                                gridNetPnl > 0
                                  ? 'text-emerald-600 dark:text-emerald-400 font-semibold'
                                  : gridNetPnl < 0
                                  ? 'text-rose-500 font-semibold'
                                  : ''
                              }
                            >
                              {cycles > 0 ? `${cycles}轮 ${formatUsdtSigned(gridNetPnl)}` : `区间 ±${rangePctVal.toFixed(1)}%`}
                            </span>
                            <span className={isStale ? 'text-rose-500 font-bold shrink-0' : 'text-emerald-500 font-semibold shrink-0'}>
                              {pushGapMs}ms
                            </span>
                          </div>
                          {/* Center-Anchored Grid Range Gauge */}
                          <div className="relative w-full h-1.5 rounded-full surface-subtle overflow-hidden">
                            <div className="absolute left-1/2 top-0 bottom-0 w-px bg-[var(--text-muted)] opacity-45 z-10" />
                            <div
                              className={`absolute top-0 bottom-0 rounded-full transition-all duration-300 ${
                                nearEdge
                                  ? 'bg-amber-500'
                                  : isRev
                                  ? 'bg-teal-500'
                                  : 'bg-sky-500'
                              }`}
                              style={
                                posPct >= 50
                                  ? { left: '50%', width: `${Math.max(4, posPct - 50)}%` }
                                  : { left: `${posPct}%`, width: `${Math.max(4, 50 - posPct)}%` }
                              }
                            />
                          </div>
                        </div>
                      </>
                    );
                  };

                  return (
                    <div
                      key={s.symbol}
                      onClick={() => setSelectedSymbol(s.symbol)}
                      className={`w-[86vw] max-w-[335px] shrink-0 snap-start sm:w-auto sm:max-w-none surface-card interactive-card p-3.5 sm:p-5 lg:p-5 ${
                        isSelected
                          ? 'ring-2 ring-[#0f1419] dark:ring-[#d8b170]/85 shadow-[0_10px_28px_-8px_rgba(15,23,42,0.16)] dark:shadow-[0_14px_36px_-8px_rgba(216,177,112,0.28)]'
                          : ''
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5 mb-3">
                        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                          <span className="font-mono font-bold text-sm sm:text-base text-main leading-snug break-words">
                            {s.symbol.replace(':USDT', '')}
                          </span>
                          <span
                            className={`text-[10px] px-2 py-0.5 rounded-full font-bold shrink-0 ${strategyBadgeClass(st)}`}
                          >
                            {STRATEGY_LABEL_MAP[st] || st}
                          </span>
                        </div>
                        <span
                          className={`px-2 sm:px-2.5 py-0.5 rounded-full text-[10px] sm:text-[11px] font-semibold shrink-0 ${statusCls}`}
                        >
                          {statusText}
                        </span>
                      </div>

                      {renderStrategyBody()}
                    </div>
                  );
                });
              })()}
            </div>

            {/* Adaptive Multi-Strategy Millisecond Position State Machine */}
            <div className="surface-card p-4 sm:p-6 lg:p-7">
              {(() => {
                const sm = resolveStrategyStateMachine(savedCurrentStrategy, currentTelemetry);
                const toneClsMap = {
                  emerald: 'text-emerald-600 dark:text-emerald-400',
                  rose: 'text-rose-600 dark:text-rose-400',
                  sky: 'text-sky-600 dark:text-sky-400',
                  violet: 'text-violet-600 dark:text-violet-400',
                  dim: 'text-dim',
                  main: 'text-main',
                };
                return (
                  <>
                    <div className="flex flex-wrap items-center justify-between gap-2.5 mb-4 sm:mb-5">
                      <div className="flex flex-wrap items-center gap-2 min-w-0">
                        <div className="icon-box w-8 h-8 border border-line">
                          <Cpu className="w-4 h-4 text-main shrink-0" strokeWidth={1.85} />
                        </div>
                        <h3 className="text-sm sm:text-base font-bold text-main">
                          毫秒级持仓状态机 ({selectedSymbol.replace(':USDT', '')})
                        </h3>
                        <span
                          className={`text-[10px] sm:text-[11px] px-2.5 py-0.5 rounded-full font-bold shrink-0 ${strategyBadgeClass(
                            sm.strategyType
                          )}`}
                        >
                          {STRATEGY_LABEL_MAP[sm.strategyType] || sm.strategyType}
                        </span>
                        {sm.isUncertain && (
                          <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-rose-500/15 text-rose-600 dark:text-rose-400 border border-rose-500/30 animate-pulse">
                            <AlertTriangle className="w-3 h-3" />
                            平仓核验锁仓中
                          </span>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[11px] sm:text-xs text-dim font-mono">
                          {sm.subtitle}
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            const targetStrat = STRATEGY_WORKSPACE_ID_SET.has(sm.strategyType)
                              ? sm.strategyType
                              : 'REVERSE_GRID';
                            commitSwitchStrategyTab(targetStrat);
                            setSelectedSymbol(selectedSymbol);
                            setActiveTab('watchlist');
                          }}
                          className="btn-soft-pill px-2.5 py-1 text-[11px] font-bold text-main flex items-center gap-1 cursor-pointer"
                          title="直达该标的所属策略的独立工作台调整参数"
                        >
                          <Sliders className="w-3 h-3" />
                          <span>调参</span>
                        </button>
                      </div>
                    </div>

                    {/* Strategy-Aware Stage Pipeline */}
                    <div className={`grid ${sm.gridColsClass} gap-2 sm:gap-3`}>
                      {sm.pipeline.map((st, idx) => {
                        const isCurrent = st.key === sm.activeKey;
                        const isPassed = idx < sm.activeIdx;
                        return (
                          <div
                            key={`${sm.strategyType}-${st.key}`}
                            className={`relative rounded-2xl px-2.5 sm:px-3 py-2.5 border transition-all flex flex-col sm:flex-row sm:items-center gap-1.5 sm:gap-2.5 min-w-0 ${
                              isCurrent
                                ? 'bg-[#0f1419] dark:bg-gradient-to-br dark:from-[#2f2518] dark:to-[#16130e] text-white dark:text-[#fbf0dc] border-[#0f1419] dark:border-[#e6c07d]/70 shadow-md dark:shadow-[0_12px_28px_-8px_rgba(230,192,125,0.34)] -translate-y-0.5'
                                : isPassed
                                ? 'surface-subtle interactive-subtle border-emerald-500/30 bg-emerald-500/[0.04]'
                                : 'surface-subtle interactive-subtle'
                            }`}
                          >
                            <div className="flex items-center gap-1.5 sm:contents min-w-0">
                              <div
                                className={`w-6 h-6 sm:w-9 sm:h-9 rounded-lg sm:rounded-xl flex items-center justify-center font-mono text-[10px] sm:text-[11px] font-bold shrink-0 transition ${
                                  isCurrent
                                    ? 'bg-white/15 dark:bg-gradient-to-br dark:from-[#eed3a7] dark:to-[#c69854] text-white dark:text-[#12100d]'
                                    : isPassed
                                    ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                                    : 'bg-[var(--bg-card)] text-sub border border-line'
                                }`}
                              >
                                0{st.step}
                              </div>
                              <div className="sm:hidden flex items-center gap-1.5 min-w-0 flex-1">
                                <span
                                  className={`text-xs font-bold leading-snug break-words ${
                                    isCurrent ? 'text-white dark:text-[#f6ebd7]' : 'text-main'
                                  }`}
                                >
                                  {st.label}
                                </span>
                                {isCurrent && (
                                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-ping shrink-0" />
                                )}
                              </div>
                            </div>
                            <div className="min-w-0 flex-1">
                              <div className="hidden sm:flex items-center gap-1.5">
                                <span
                                  className={`text-xs font-bold leading-snug break-words ${
                                    isCurrent ? 'text-white dark:text-[#f6ebd7]' : 'text-main'
                                  }`}
                                >
                                  {st.label}
                                </span>
                                {isCurrent && (
                                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-ping shrink-0" />
                                )}
                              </div>
                              <div
                                className={`text-[10px] sm:text-[11px] leading-snug break-words sm:mt-0.5 ${
                                  isCurrent ? 'text-white/75 dark:text-[#d9c8ac]/85' : 'text-dim'
                                }`}
                              >
                                {st.desc}
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>

                    {/* Per-Strategy Live State Metrics Strip */}
                    <div className="mt-3 grid grid-cols-2 lg:grid-cols-4 gap-2 sm:gap-2.5">
                      {sm.metrics.map((m) => (
                        <div
                          key={m.label}
                          className="surface-subtle interactive-subtle px-3 py-2 rounded-xl flex flex-col gap-0.5 min-w-0"
                        >
                          <span className="text-[10px] sm:text-[11px] text-dim leading-snug break-words">{m.label}</span>
                          <span
                            className={`text-xs sm:text-sm font-mono font-bold leading-snug break-words ${
                              toneClsMap[m.tone] || 'text-main'
                            }`}
                          >
                            {m.value}
                          </span>
                        </div>
                      ))}
                    </div>
                  </>
                );
              })()}

              {/* Active Position Status Bar: Live Exchange Positions & Strategy Takeover */}
              {((snapshot.active_positions || []).length > 0 || isLiveMode) && (
                <div className="mt-4 sm:mt-5 pt-3.5 sm:pt-4 border-t border-line flex flex-col gap-3 surface-subtle px-3.5 sm:px-5 py-3.5 rounded-2xl">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="font-semibold text-main">
                        实盘在途持仓与策略接管监控 ({(snapshot.active_positions || []).length})
                      </span>
                      <span className="text-[11px] text-slate-500">
                        重启/暂停恢复时自动同步 OKX 持仓并按当前策略参数恢复止盈止损监控
                      </span>
                    </div>
                    {currentUser && (
                      <button
                        type="button"
                        onClick={handleSyncPositions}
                        disabled={syncingPositions}
                        className="px-3.5 py-1.5 rounded-full text-xs font-medium neu-btn text-main disabled:opacity-50 cursor-pointer"
                      >
                        {syncingPositions ? '同步中...' : '同步交易所持仓'}
                      </button>
                    )}
                  </div>

                  {/* Real-Time Unrealized Profit & Loss Total Summary Strip */}
                  <div className="grid grid-cols-2 lg:grid-cols-4 gap-2 sm:gap-2.5">
                    <div className="p-2.5 sm:px-3 sm:py-2 rounded-xl border border-emerald-500/25 bg-emerald-500/[0.06] flex flex-col gap-0.5 min-w-0">
                      <div className="flex flex-wrap items-baseline justify-between gap-x-1.5 gap-y-0.5 text-[11px] text-sub leading-snug">
                        <span>持仓实时盈利总和</span>
                        <span className="font-mono text-[10px] text-emerald-600 dark:text-emerald-400 shrink-0">
                          {positionPnlSummary.profit_count} 仓
                        </span>
                      </div>
                      <div className="text-sm sm:text-base font-bold font-mono tabular-nums text-emerald-500 break-words leading-tight">
                        {formatUsdtSigned(positionPnlSummary.total_profit_usdt)}
                      </div>
                    </div>

                    <div className="p-2.5 sm:px-3 sm:py-2 rounded-xl border border-rose-500/25 bg-rose-500/[0.06] flex flex-col gap-0.5 min-w-0">
                      <div className="flex flex-wrap items-baseline justify-between gap-x-1.5 gap-y-0.5 text-[11px] text-sub leading-snug">
                        <span>持仓实时亏损总和</span>
                        <span className="font-mono text-[10px] text-rose-500 shrink-0">
                          {positionPnlSummary.loss_count} 仓
                        </span>
                      </div>
                      <div
                        className={`text-sm sm:text-base font-bold font-mono tabular-nums break-words leading-tight ${
                          positionPnlSummary.total_loss_usdt < 0 ? 'text-rose-500' : 'text-dim'
                        }`}
                      >
                        {formatUsdtSigned(positionPnlSummary.total_loss_usdt, false)}
                      </div>
                    </div>

                    <div className="p-2.5 sm:px-3 sm:py-2 surface-subtle flex flex-col gap-0.5 min-w-0">
                      <div className="flex flex-wrap items-baseline justify-between gap-x-1.5 gap-y-0.5 text-[11px] text-sub leading-snug">
                        <span>持仓实时净浮盈亏</span>
                        <span
                          className={`font-mono text-[10px] shrink-0 ${
                            positionPnlSummary.net_unrealized_usdt >= 0 ? 'text-emerald-500' : 'text-rose-500'
                          }`}
                        >
                          {positionPnlSummary.net_unrealized_pct >= 0 ? '+' : ''}
                          {Number(positionPnlSummary.net_unrealized_pct || 0).toFixed(2)}%
                        </span>
                      </div>
                      <div
                        className={`text-sm sm:text-base font-bold font-mono tabular-nums break-words leading-tight ${
                          positionPnlSummary.net_unrealized_usdt >= 0 ? 'text-emerald-500' : 'text-rose-500'
                        }`}
                      >
                        {formatUsdtSigned(positionPnlSummary.net_unrealized_usdt)}
                      </div>
                    </div>

                    <div className="p-2.5 sm:px-3 sm:py-2 surface-subtle flex flex-col gap-0.5 min-w-0">
                      <div className="flex flex-wrap items-baseline justify-between gap-x-1.5 gap-y-0.5 text-[11px] text-sub leading-snug">
                        <span>在途持仓总名义</span>
                        <span className="font-mono text-[10px] text-dim shrink-0">
                          {positionPnlSummary.total_positions} 合约
                          {(positionPnlSummary.strategy_slots || 0) > positionPnlSummary.total_positions
                            ? ` / ${positionPnlSummary.strategy_slots} 槽位`
                            : ''}
                        </span>
                      </div>
                      <div className="text-sm sm:text-base font-bold font-mono tabular-nums text-main break-words leading-tight">
                        ${Number(positionPnlSummary.total_notional_usdt || 0).toFixed(2)}
                      </div>
                    </div>
                  </div>

                  {(snapshot.active_positions || []).length === 0 ? (
                    <div className="text-xs text-slate-500 py-1">
                      当前交易所账户暂无在途永续合约持仓（若刚在 OKX 手动开仓，可点击右上角“同步交易所持仓”立即刷新）
                    </div>
                  ) : (
                    <div className="flex flex-col gap-2">
                      {(snapshot.active_positions || []).map((pos) => {
                        const rowKey = `${pos.symbol}:${pos.side}:${pos.grid_slot_id || pos.strategy_type || 'POS'}`;
                        const stratType = pos.strategy_type || (pos.managed_by_strategy ? 'LEAD_LAG' : 'UNMANAGED');
                        const isTrendPos =
                          pos.grid_mode === 'TREND_BREAKOUT' || stratType === 'TREND_GRID';
                        const isReverseOscPos =
                          pos.grid_mode === 'REVERSE_OSCILLATING' || stratType === 'REVERSE_GRID';
                        const stratLabel = isGridStrategyType(stratType)
                          ? `${
                              stratType === 'MANUAL_DIR_GRID'
                                ? '多空选择'
                                : isTrendPos
                                ? '顺势突破'
                                : isReverseOscPos
                                ? '多空震荡'
                                : '传统网格'
                            }${
                              pos.grid_slot_id ? ` · ${pos.grid_slot_id}` : ''
                            }`
                          : stratType === 'LEAD_LAG'
                            ? 'Lead-Lag 狙击'
                            : '交易所未纳管持仓';
                        const netPct = Number(pos.unrealized_net_pct || 0);
                        const hasUplUsdt = pos.unrealized_usdt !== null && pos.unrealized_usdt !== undefined && Number.isFinite(Number(pos.unrealized_usdt));
                        const uplUsdt = hasUplUsdt ? Number(pos.unrealized_usdt) : 0;
                        const isProfit = (hasUplUsdt ? uplUsdt : netPct) >= 0;
                        const hasNotional = Number(pos.notional_usdt || 0) > 0;
                        const hasTp = Number(pos.tp_price || 0) > 0;
                        const hasTrailStop = Number(pos.trail_stop_price || 0) > 0;
                        const hasSl = Number(pos.sl_price || 0) > 0;
                        const hasMark = Number(pos.mark_price || 0) > 0;

                        return (
                          <div
                            key={rowKey}
                            className="flex flex-col xl:flex-row xl:items-center justify-between gap-2.5 px-3 py-2.5 surface-subtle interactive-subtle text-xs font-mono min-w-0"
                          >
                            <div className="flex flex-col gap-2 min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
                                <button
                                  type="button"
                                  onClick={() => setSelectedSymbol(pos.symbol)}
                                  className={`px-2.5 py-1 rounded-full font-semibold font-sans cursor-pointer transition-opacity hover:opacity-85 max-w-full break-words ${
                                    pos.side === 'LONG'
                                      ? 'bg-emerald-600 text-white'
                                      : 'bg-rose-600 text-white'
                                  }`}
                                  title="点击切换到该币种监控视图"
                                >
                                  {pos.symbol.replace(':USDT', '')} · {pos.side === 'LONG' ? '多' : '空'}
                                  {Number(pos.leverage || 0) > 0 ? ` ${Number(pos.leverage)}x` : ''}
                                </button>

                                <span
                                  className={`px-2 py-0.5 rounded-md font-sans text-[11px] font-medium border ${
                                    pos.managed_by_strategy
                                      ? 'bg-sky-500/10 text-sky-600 dark:text-sky-300 border-sky-500/25'
                                      : 'bg-amber-500/10 text-amber-600 dark:text-amber-300 border-amber-500/30'
                                  }`}
                                >
                                  {stratLabel}
                                </span>

                                {pos.recovered && (
                                  <span className="px-2 py-0.5 rounded-md font-sans text-[11px] font-medium bg-indigo-500/10 text-indigo-600 dark:text-indigo-300 border border-indigo-500/25">
                                    已恢复接管
                                  </span>
                                )}

                                {pos.maker_tp_live && (
                                  <span className="px-2 py-0.5 rounded-md font-sans text-[10px] font-semibold bg-emerald-500/12 text-emerald-600 dark:text-emerald-300 border border-emerald-500/25">
                                    Maker挂单止盈
                                  </span>
                                )}

                                {pos.cond_sl_live && (
                                  <span className="px-2 py-0.5 rounded-md font-sans text-[10px] font-semibold bg-amber-500/12 text-amber-600 dark:text-amber-300 border border-amber-500/25">
                                    OKX条件止损
                                  </span>
                                )}
                              </div>

                              <div className="grid grid-cols-2 sm:flex sm:flex-wrap items-center gap-x-3 gap-y-1 text-[11px] sm:text-xs tabular-nums">
                                <span className="text-main break-words">
                                  均价: {formatPositionPrice(pos.entry_price, pos.symbol)}
                                </span>

                                {hasMark && (
                                  <span className="text-slate-500 break-words">
                                    现价: {formatPositionPrice(pos.mark_price, pos.symbol)}
                                  </span>
                                )}

                                {hasNotional && (
                                  <span className="text-main break-words">
                                    名义: {Number(pos.notional_usdt).toFixed(2)}U
                                    {Number(pos.contracts || 0) > 0 ? ` (${Number(pos.contracts)}张)` : ''}
                                  </span>
                                )}

                                {hasTp ? (
                                  <span className="text-emerald-500 font-semibold break-words">
                                    止盈: {formatPositionPrice(pos.tp_price, pos.symbol)}
                                  </span>
                                ) : hasTrailStop ? (
                                  <span className="text-teal-500 font-semibold break-words">
                                    追踪止盈: {formatPositionPrice(pos.trail_stop_price, pos.symbol)}
                                  </span>
                                ) : null}

                                {hasSl && (
                                  <span className="text-rose-500 font-semibold break-words">
                                    止损: {formatPositionPrice(pos.sl_price, pos.symbol)}
                                  </span>
                                )}

                                <span className="text-main col-span-2 sm:col-span-1 break-words">
                                  浮盈:{' '}
                                  <strong className={isProfit ? 'text-emerald-500' : 'text-rose-500'}>
                                    {hasUplUsdt ? `${uplUsdt >= 0 ? '+' : ''}${uplUsdt.toFixed(3)}U ` : ''}
                                    ({netPct >= 0 ? '+' : ''}{(netPct * 100).toFixed(2)}%)
                                  </strong>
                                </span>
                              </div>
                            </div>

                            {currentUser && (
                              <div className="flex flex-wrap items-center gap-2 shrink-0 font-sans">
                                {!pos.managed_by_strategy && (
                                  <button
                                    type="button"
                                    disabled={adoptingSymbol === pos.symbol}
                                    onClick={() => handleAdoptGridPosition(pos.symbol)}
                                    className="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-sky-500/15 text-sky-600 dark:text-sky-300 border border-sky-500/30 hover:bg-sky-500/25 disabled:opacity-50 transition-colors cursor-pointer"
                                  >
                                    {adoptingSymbol === pos.symbol ? '纳入中...' : '+ 纳入网格策略'}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  disabled={closingPosKey === `${pos.symbol}:${pos.side || 'LONG'}:${pos.grid_slot_id || ''}`}
                                  onClick={() => handleClosePosition(pos)}
                                  className="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-rose-500/10 text-rose-500 border border-rose-500/30 hover:bg-rose-500/20 disabled:opacity-50 transition-colors cursor-pointer"
                                >
                                  {closingPosKey === `${pos.symbol}:${pos.side || 'LONG'}:${pos.grid_slot_id || ''}` ? '平仓中...' : '平仓'}
                                </button>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Hourly Crypto vs Traditional Sentiment Chart + Real-Time Terminal Log */}
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 sm:gap-5 items-stretch">
              <div className="lg:col-span-7">
                <MarketSentimentChart
                  sentiment={marketSentiment}
                  loading={sentimentLoading}
                  onRefresh={fetchMarketSentiment}
                  theme={theme}
                />
              </div>

              {/* Real-Time Millisecond Terminal Log — stretches flush to bottom with MarketSentimentChart on desktop */}
              <div className="lg:col-span-5 surface-card lg:relative min-h-[340px] sm:min-h-[380px]">
                <div className="p-4 sm:p-6 flex flex-col h-[340px] sm:h-[380px] lg:h-auto lg:absolute lg:inset-0">
                <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 pb-3 sm:pb-3.5 mb-3 sm:mb-3.5 border-b border-line">
                  <div className="flex items-center gap-2 sm:gap-2.5">
                    <div className="icon-box w-8 h-8 sm:w-9 sm:h-9">
                      <Terminal className="w-4 h-4 text-main" strokeWidth={1.75} />
                    </div>
                    <h3 className="text-sm sm:text-base font-bold text-main">
                      {isLiveMode ? '实盘执行与风控日志' : '毫秒级狙击日志'}
                    </h3>
                    <span
                      title={clientTzTooltip}
                      className="px-1.5 py-0.5 rounded-md text-[10px] font-mono surface-subtle text-dim border border-line"
                    >
                      {clientTzLabel}
                    </span>
                  </div>
                  <div className="flex items-center gap-1 rounded-full surface-subtle p-1 text-[11px] sm:text-xs">
                    {[
                      { id: 'ALL', label: '全部' },
                      { id: 'SIGNAL', label: '成交' },
                      { id: 'MISS', label: '撤单' },
                      { id: 'RISK', label: '风控' },
                    ].map((f) => (
                      <button
                        key={f.id}
                        onClick={() => setLogFilter(f.id)}
                        className={`px-2 sm:px-2.5 py-1 rounded-full font-semibold transition ${
                          logFilter === f.id ? 'surface-card text-main shadow-sm' : 'text-dim hover:text-main'
                        }`}
                      >
                        {f.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="flex-1 min-h-0 overflow-y-auto space-y-2 font-mono text-xs pr-1">
                  {filteredLogs.length === 0 ? (
                    <div className="h-full flex flex-col items-center justify-center text-center py-10 font-sans">
                      <div className="icon-box w-14 h-14 mb-3">
                        <Terminal className="w-6 h-6" strokeWidth={1.6} />
                      </div>
                      <div className="text-sm font-bold text-main">暂无匹配日志记录</div>
                      <div className="text-xs text-dim mt-1">
                        {isLiveMode
                          ? '当前实盘通道等待脉冲信号触发中'
                          : '可等待行情脉冲或点击右上角「脉冲注入」按钮测试'}
                      </div>
                    </div>
                  ) : (
                    filteredLogs.map((log) => {
                      let badgeCls = 'surface-subtle text-sub';
                      if (log.level === 'SIGNAL')
                        badgeCls = 'bg-amber-500/10 border border-amber-500/25 text-amber-700 dark:text-amber-300';
                      else if (log.level === 'FILL')
                        badgeCls = 'bg-sky-500/10 border border-sky-500/25 text-sky-700 dark:text-sky-300';
                      else if (log.level === 'EXIT_WIN')
                        badgeCls =
                          'bg-emerald-500/10 border border-emerald-500/25 text-emerald-700 dark:text-emerald-300';
                      else if (log.level === 'EXIT_LOSS' || log.level === 'CRITICAL')
                        badgeCls = 'bg-rose-500/10 border border-rose-500/25 text-rose-700 dark:text-rose-300';

                      return (
                        <div key={log.id} className={`px-3.5 py-2.5 rounded-2xl leading-relaxed ${badgeCls}`}>
                          <span
                            title={log.ts_ms ? `${formatLocalDateTime(log.ts_ms)} (${clientTzLabel})` : clientTzTooltip}
                            className="text-dim mr-1.5"
                          >
                            [{formatLocalTimeMs(log.ts_ms, log.time)}]
                          </span>
                          <span>{log.message}</span>
                        </div>
                      );
                    })
                  )}
                </div>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* ==================== VIEW 2: UNIFIED STRATEGY-FIRST WORKSPACE MATRIX ==================== */}
        {activeTab === 'watchlist' && (
          <div className="space-y-4">
            {/* TOP HORIZONTAL STRATEGY SWITCHER RIBBON (All 5 Strategies) */}
            <div className="surface-card p-2.5 sm:p-3">
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2">
                {STRATEGY_WORKSPACE_TABS.map((tab) => {
                  const Icon = tab.icon;
                  const isActive = activeStrategyTab === tab.id;
                  const stratSyms = strategies.filter((s) => (s.strategy_type || 'LEAD_LAG') === tab.id);
                  const stratRunning = stratSyms.filter((s) => s.is_running).length;
                  const stratOpen = stratSyms.filter((s) => hasSymOpenPos(s.symbol)).length;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => requestSwitchStrategyTab(tab.id)}
                      className={`text-left px-3 py-2.5 rounded-2xl transition flex flex-col justify-between gap-1.5 cursor-pointer border ${
                        isActive
                          ? `${tab.activeCls} border-transparent`
                          : 'surface-subtle border-line/60 text-main hover:border-line'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1.5 min-w-0">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <Icon className="w-4 h-4 shrink-0" strokeWidth={2} />
                          <span className="font-bold text-xs sm:text-[13px] truncate">{tab.label}</span>
                        </div>
                        {stratOpen > 0 && (
                          <span
                            className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-bold shrink-0 ${
                              isActive
                                ? 'bg-white/20 text-white'
                                : 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                            }`}
                          >
                            <span className="w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse" />
                            {stratOpen}仓
                          </span>
                        )}
                      </div>
                      <div className="flex items-center justify-between gap-1.5 text-[10px]">
                        <span className={`truncate ${isActive ? 'opacity-85' : 'text-dim'}`}>{tab.tagline}</span>
                        <span
                          className={`font-mono font-bold px-1.5 py-0.5 rounded-full shrink-0 ${
                            isActive ? 'bg-black/20 text-white' : tab.badgeCls
                          }`}
                        >
                          {tab.id === 'MANUAL_DIR_GRID'
                            ? stratSyms.length > 0
                              ? `池100·${stratSyms.length}入列`
                              : '池100'
                            : `${stratSyms.length}标的${stratRunning > 0 ? `·${stratRunning}运行` : ''}`}
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* DEDICATED PAGE A: MANUAL DIRECTIONAL ONE-CLICK WORKBENCH */}
            {activeStrategyTab === 'MANUAL_DIR_GRID' ? (
              <ManualDirectionalPanel
                authFetch={authFetch}
                currentUser={currentUser}
                snapshotStateRev={snapshot?.state_rev ?? -1}
                snapshotBootId={snapshot?.engine_boot_id || ''}
                onSyncStrategiesAndSnapshot={applyRestSnapshotAndStrategies}
                showToast={showToast}
                onOpenAuth={openAuthModal}
                onStartTrading={handleStartTrading}
                onClearKillSwitch={async () => {
                  if (snapshot.risk?.kill_switch_active) {
                    await handleKillSwitch();
                  }
                }}
                onRefreshBalance={handleRefreshBalance}
              />
            ) : (() => {
              const activeTabMeta =
                STRATEGY_WORKSPACE_TABS.find((t) => t.id === activeStrategyTab) || STRATEGY_WORKSPACE_TABS[0];
              const ActiveTabIcon = activeTabMeta.icon;
              const tabStrategies = strategies.filter((s) => (s.strategy_type || 'LEAD_LAG') === activeStrategyTab);
              const tabSymbolList = tabStrategies.map((s) => s.symbol);
              const tabOpenCount = tabStrategies.filter((s) => hasSymOpenPos(s.symbol)).length;
              const tabRunningCount = tabStrategies.filter((s) => s.is_running).length;
              const tabPausedCount = tabStrategies.length - tabRunningCount;
              const tabSymSet = new Set(tabSymbolList);
              const checkedTabSymbols = Array.from(checkedStrategySymbols).filter((s) => tabSymSet.has(s));
              const filteredTabStrategies = tabStrategies.filter((item) => {
                if (strategyStatusFilter === 'RUNNING' && !item.is_running) return false;
                if (strategyStatusFilter === 'PAUSED' && item.is_running) return false;
                if (strategyStatusFilter === 'HOLDING' && !hasSymOpenPos(item.symbol)) return false;
                const q = strategyListSearch.trim().toUpperCase();
                if (!q) return true;
                return (
                  item.symbol.toUpperCase().includes(q) ||
                  String(item.exchange_id || '').toUpperCase().includes(q)
                );
              });
              const activeTabHasSelection = Boolean(
                currentStrategy?.symbol &&
                  (savedCurrentStrategy?.strategy_type || 'LEAD_LAG') === activeStrategyTab
              );
              const bFilter = activeStrategyTab;
              const isLeadLagTab = bFilter === 'LEAD_LAG';
              const showBatchFixedTp = bFilter === 'LONG_SHORT_GRID';
              const showBatchTrendTrail = bFilter === 'TREND_GRID';
              const showBatchMakerPo = bFilter === 'LONG_SHORT_GRID' || bFilter === 'REVERSE_GRID';
              const showBatchRevControls = bFilter === 'REVERSE_GRID';
              const quickStarterSymbols = [
                { sym: 'BTC/USDT:USDT', base: 'BTC', tag: '主流币' },
                { sym: 'ETH/USDT:USDT', base: 'ETH', tag: '主流币' },
                { sym: 'SOL/USDT:USDT', base: 'SOL', tag: '公链' },
                { sym: 'XRP/USDT:USDT', base: 'XRP', tag: '主流币' },
                { sym: 'DOGE/USDT:USDT', base: 'DOGE', tag: 'Meme' },
                { sym: 'BNB/USDT:USDT', base: 'BNB', tag: '平台币' },
                { sym: 'SUI/USDT:USDT', base: 'SUI', tag: '新公链' },
                { sym: 'NVDA/USDT:USDT', base: 'NVDA', tag: '美股永续' },
                { sym: 'TSLA/USDT:USDT', base: 'TSLA', tag: '美股永续' },
                { sym: 'SPY/USDT:USDT', base: 'SPY', tag: '标普500' },
              ];

              return (
                <div className="space-y-4">
                  {/* DEDICATED STRATEGY HEADER STRIP (Matches ManualDirectionalPanel 1-Screen Elegance) */}
                  <div className="surface-card p-4 sm:p-5 space-y-3">
                    <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <div className="icon-box w-8 h-8 shrink-0">
                            <ActiveTabIcon className="w-4 h-4 text-main" strokeWidth={2} />
                          </div>
                          <h2 className="text-base sm:text-lg font-bold text-main">{activeTabMeta.label}</h2>
                          <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${activeTabMeta.badgeCls}`}>
                            本策略独立工作台 · 互不干扰其他策略
                          </span>
                        </div>
                        <p className="text-[11px] text-dim mt-1">{activeTabMeta.desc}</p>
                      </div>

                      <div className="flex flex-wrap items-center gap-2 shrink-0">
                        <div className="flex items-center gap-2 px-3 py-1.5 rounded-xl surface-subtle font-mono text-[11px]">
                          <span className="text-dim">本策略</span>
                          <strong className="text-main">{tabStrategies.length} 标的</strong>
                          <span className="text-line">|</span>
                          <span className="text-emerald-600 dark:text-emerald-400 font-bold">{tabRunningCount} 运行</span>
                          <span className="text-dim">{tabPausedCount} 暂停</span>
                          <span className="text-line">|</span>
                          <span className={tabOpenCount > 0 ? 'text-amber-600 dark:text-amber-300 font-bold' : 'text-dim'}>
                            {tabOpenCount} 持仓
                          </span>
                        </div>

                        {tabStrategies.length > 0 && (
                          <button
                            type="button"
                            onClick={() => setShowStrategyBatchDrawer((v) => !v)}
                            className={`px-3.5 py-2 rounded-full text-xs font-bold flex items-center gap-1.5 transition cursor-pointer ${
                              showStrategyBatchDrawer
                                ? 'btn-primary-pill'
                                : 'btn-soft-pill text-main'
                            }`}
                          >
                            <Sliders className="w-3.5 h-3.5" />
                            <span>{showStrategyBatchDrawer ? '收起批量调参' : '本策略批量调参 / 体检'}</span>
                          </button>
                        )}

                        {tabRunningCount > 0 && (
                          <button
                            type="button"
                            disabled={batchPauseLoading}
                            onClick={() => setBatchPausePopover((prev) => (prev === 'pause' ? null : 'pause'))}
                            className={`px-3.5 py-2 rounded-full text-xs font-bold transition flex items-center gap-1 cursor-pointer disabled:opacity-50 ${
                              batchPausePopover === 'pause'
                                ? 'bg-amber-600 text-white shadow-sm'
                                : 'bg-amber-500/12 text-amber-700 dark:text-amber-300 border border-amber-500/30 hover:bg-amber-500/20'
                            }`}
                          >
                            <PauseCircle className="w-3.5 h-3.5 shrink-0" />
                            <span>一键暂停本策略 ({tabRunningCount})</span>
                          </button>
                        )}

                        {tabPausedCount > 0 && (
                          <button
                            type="button"
                            disabled={batchPauseLoading}
                            onClick={() => setBatchPausePopover((prev) => (prev === 'resume' ? null : 'resume'))}
                            className={`px-3.5 py-2 rounded-full text-xs font-bold transition flex items-center gap-1 cursor-pointer disabled:opacity-50 ${
                              batchPausePopover === 'resume'
                                ? 'bg-emerald-600 text-white shadow-sm'
                                : 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30 hover:bg-emerald-500/20'
                            }`}
                          >
                            <PlayCircle className="w-3.5 h-3.5 shrink-0" />
                            <span>一键启用本策略 ({tabPausedCount})</span>
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Scoped Strategy-Only Pause / Resume Confirmation Strip */}
                    {batchPausePopover === 'pause' && (
                      <div className="p-3 rounded-xl border border-amber-500/35 bg-amber-500/10 flex flex-wrap items-center justify-between gap-2 text-xs">
                        <div className="font-bold text-amber-800 dark:text-amber-200">
                          仅暂停「{activeTabMeta.label}」下的 {tabRunningCount} 个运行中合约（不影响其他策略）：
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            disabled={batchPauseLoading}
                            onClick={() => handleBatchTogglePause(false, false, tabSymbolList)}
                            className="px-3 py-1.5 rounded-full font-bold bg-amber-600 hover:bg-amber-500 text-white disabled:opacity-50 cursor-pointer"
                          >
                            {batchPauseLoading ? '处理中...' : '仅暂停新开仓(保留持仓)'}
                          </button>
                          {tabOpenCount > 0 && (
                            <button
                              type="button"
                              disabled={batchPauseLoading}
                              onClick={() => handleBatchTogglePause(false, true, tabSymbolList)}
                              className="px-3 py-1.5 rounded-full font-bold bg-rose-600 hover:bg-rose-500 text-white disabled:opacity-50 cursor-pointer"
                            >
                              {batchPauseLoading ? '处理中...' : `暂停并平仓撤单 (${tabOpenCount}有仓)`}
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => setBatchPausePopover(null)}
                            className="btn-soft-pill px-3 py-1.5 text-xs"
                          >
                            取消
                          </button>
                        </div>
                      </div>
                    )}

                    {batchPausePopover === 'resume' && (
                      <div className="p-3 rounded-xl border border-emerald-500/35 bg-emerald-500/10 flex flex-wrap items-center justify-between gap-2 text-xs">
                        <div className="font-bold text-emerald-800 dark:text-emerald-200">
                          确认一键恢复启用「{activeTabMeta.label}」下的 {tabPausedCount} 个已暂停合约？
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            disabled={batchPauseLoading}
                            onClick={() => handleBatchTogglePause(true, false, tabSymbolList)}
                            className="px-3 py-1.5 rounded-full font-bold bg-emerald-600 hover:bg-emerald-500 text-white disabled:opacity-50 cursor-pointer"
                          >
                            {batchPauseLoading ? '处理中...' : `确认启用全部 (${tabPausedCount}个)`}
                          </button>
                          <button
                            type="button"
                            onClick={() => setBatchPausePopover(null)}
                            className="btn-soft-pill px-3 py-1.5 text-xs"
                          >
                            取消
                          </button>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* COLLAPSIBLE SCOPED BATCH AUDIT & BULK UPDATE DRAWER (Only Shown on Demand!) */}
                  {showStrategyBatchDrawer && tabStrategies.length > 0 && (
                    <div className="surface-card p-4 sm:p-5 space-y-3.5 border border-line">
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div>
                          <div className="flex flex-wrap items-center gap-2">
                            <Sliders className="w-4 h-4 text-main shrink-0" strokeWidth={1.9} />
                            <h3 className="text-sm font-bold text-main">
                              {activeTabMeta.label} · 批量参数体检与一键更新
                            </h3>
                            <span className={`text-[11px] font-bold px-2 py-0.5 rounded-full ${activeTabMeta.badgeCls}`}>
                              {checkedTabSymbols.length > 0
                                ? `作用于左侧已勾选 ${checkedTabSymbols.length} 个标的`
                                : `作用于本策略全部 ${tabStrategies.length} 个标的`}
                            </span>
                          </div>
                          <p className="text-xs text-dim mt-1">
                            仅展示「{activeTabMeta.label}」生效的参数，绝不影响其他策略；批量更新不强平在途持仓，空仓重锚后自动生效。
                          </p>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            onClick={() =>
                              handleBatchSymbols(
                                'validate',
                                null,
                                checkedTabSymbols.length > 0 ? checkedTabSymbols : null
                              )
                            }
                            disabled={batchLoading}
                            className="btn-soft-pill px-3.5 py-2 text-xs font-semibold flex items-center gap-1.5 disabled:opacity-50"
                          >
                            <Shield className="w-3.5 h-3.5" strokeWidth={2} />
                            <span>{batchLoading ? '校验中...' : '一键体检参数'}</span>
                          </button>
                          {!batchConfirmApply ? (
                            <button
                              type="button"
                              onClick={() => setBatchConfirmApply(true)}
                              disabled={batchLoading}
                              className="btn-primary-pill px-3.5 py-2 text-xs font-semibold flex items-center gap-1.5 disabled:opacity-50"
                            >
                              <Check className="w-3.5 h-3.5" strokeWidth={2} />
                              <span>
                                批量更新 ({checkedTabSymbols.length > 0 ? `已选${checkedTabSymbols.length}` : `全${tabStrategies.length}`})
                              </span>
                            </button>
                          ) : (
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() =>
                                  handleBatchSymbols(
                                    'apply',
                                    null,
                                    checkedTabSymbols.length > 0 ? checkedTabSymbols : null
                                  )
                                }
                                disabled={batchLoading}
                                className="px-3.5 py-2 rounded-full text-xs font-bold bg-emerald-600 hover:bg-emerald-500 text-white transition flex items-center gap-1.5 disabled:opacity-50"
                              >
                                <Check className="w-3.5 h-3.5" strokeWidth={2} />
                                <span>{batchLoading ? '更新中...' : '确认批量更新'}</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => setBatchConfirmApply(false)}
                                disabled={batchLoading}
                                className="btn-soft-pill px-3 py-2 text-xs font-semibold"
                              >
                                取消
                              </button>
                            </div>
                          )}
                        </div>
                      </div>

                      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2.5 items-end">
                        <div className="min-w-0">
                          <label className="block text-[11px] font-semibold text-dim mb-1">
                            {isLeadLagTab ? '单笔名义金额 (USDT)' : '单格名义金额 (USDT)'}
                          </label>
                          <input
                            type="number"
                            step="5"
                            min="5"
                            max="500000"
                            placeholder="留空不改 (如 20)"
                            value={batchForm.order_usdt_str}
                            onChange={(e) => setBatchForm((prev) => ({ ...prev, order_usdt_str: e.target.value }))}
                            className="w-full min-w-0 rounded-xl surface-subtle px-3 py-2 text-xs font-mono text-main outline-none"
                          />
                        </div>
                        <div className="min-w-0">
                          <label className="block text-[11px] font-semibold text-dim mb-1">合约杠杆倍数 (x)</label>
                          <input
                            type="number"
                            step="1"
                            min="1"
                            max="50"
                            placeholder="留空不改 (如 5)"
                            value={batchForm.leverage_str}
                            onChange={(e) => setBatchForm((prev) => ({ ...prev, leverage_str: e.target.value }))}
                            className="w-full min-w-0 rounded-xl surface-subtle px-3 py-2 text-xs font-mono text-main outline-none"
                          />
                        </div>

                        {isLeadLagTab ? (
                          <>
                            <div className="min-w-0">
                              <label className="block text-[11px] font-semibold text-dim mb-1">狙击方向</label>
                              <select
                                value={batchForm.ll_direction_mode}
                                onChange={(e) => setBatchForm((prev) => ({ ...prev, ll_direction_mode: e.target.value }))}
                                className="w-full min-w-0 rounded-xl surface-subtle px-3 py-2 text-xs font-semibold text-main outline-none"
                              >
                                <option value="keep">保持原状</option>
                                <option value="BOTH">多空双向狙击</option>
                                <option value="LONG_ONLY">仅限做多</option>
                                <option value="SHORT_ONLY">仅限做空</option>
                              </select>
                            </div>
                            <div className="min-w-0">
                              <label className="block text-[11px] font-semibold text-dim mb-1">目标净止盈 (%)</label>
                              <input
                                type="number"
                                step="0.05"
                                min="0.02"
                                max="25"
                                placeholder="留空不改 (如 0.25)"
                                value={batchForm.ll_take_profit_pct_str}
                                onChange={(e) => setBatchForm((prev) => ({ ...prev, ll_take_profit_pct_str: e.target.value }))}
                                className="w-full min-w-0 rounded-xl surface-subtle px-3 py-2 text-xs font-mono text-main outline-none"
                              />
                            </div>
                            <div className="min-w-0">
                              <label className="block text-[11px] font-semibold text-dim mb-1">最大硬性止损 (%)</label>
                              <input
                                type="number"
                                step="0.05"
                                min="0.05"
                                max="50"
                                placeholder="留空不改 (如 0.35)"
                                value={batchForm.ll_stop_loss_pct_str}
                                onChange={(e) => setBatchForm((prev) => ({ ...prev, ll_stop_loss_pct_str: e.target.value }))}
                                className="w-full min-w-0 rounded-xl surface-subtle px-3 py-2 text-xs font-mono text-main outline-none"
                              />
                            </div>
                          </>
                        ) : (
                          <>
                            <div className="min-w-0">
                              <label className="block text-[11px] font-semibold text-dim mb-1">
                                {bFilter === 'TREND_GRID' ? '单边金字塔层数 (N)' : '单边层数 (N)'}
                              </label>
                              <input
                                type="number"
                                step="1"
                                min="1"
                                max="30"
                                placeholder="留空不改 (如 5)"
                                value={batchForm.grid_levels_str}
                                onChange={(e) => updateBatchFieldWithLinkage('grid_levels_str', e.target.value)}
                                className="w-full min-w-0 rounded-xl surface-subtle px-3 py-2 text-xs font-mono text-main outline-none"
                              />
                            </div>
                            <div className="min-w-0">
                              <label className="block text-[11px] font-semibold text-dim mb-1">
                                {bFilter === 'TREND_GRID' ? '金字塔加仓间距 (%)' : '每格步长 (%)'}
                              </label>
                              <input
                                type="number"
                                step="0.05"
                                min="0.05"
                                max="20"
                                placeholder="留空不改"
                                value={batchForm.grid_step_pct_str}
                                onChange={(e) => updateBatchFieldWithLinkage('grid_step_pct_str', e.target.value)}
                                className="w-full min-w-0 rounded-xl surface-subtle px-3 py-2 text-xs font-mono text-main outline-none"
                              />
                            </div>
                            {showBatchFixedTp && (
                              <div className="min-w-0">
                                <label className="block text-[11px] font-semibold text-dim mb-1">单格止盈目标 (%)</label>
                                <input
                                  type="number"
                                  step="0.05"
                                  min="0.05"
                                  max="25"
                                  placeholder="留空不改"
                                  value={batchForm.grid_take_profit_pct_str}
                                  onChange={(e) => setBatchForm((prev) => ({ ...prev, grid_take_profit_pct_str: e.target.value }))}
                                  className="w-full min-w-0 rounded-xl surface-subtle px-3 py-2 text-xs font-mono text-main outline-none"
                                />
                              </div>
                            )}
                            <div className="min-w-0">
                              <label className="block text-[11px] font-semibold text-dim mb-1">
                                {bFilter === 'TREND_GRID' ? '空仓重锚跨度 ±(%)' : '区间总跨度 ±(%)'}
                              </label>
                              <input
                                type="number"
                                step="0.1"
                                min="0.5"
                                max="80"
                                placeholder="留空自动匹配"
                                value={batchForm.grid_range_pct_str}
                                onChange={(e) => setBatchForm((prev) => ({ ...prev, grid_range_pct_str: e.target.value }))}
                                className="w-full min-w-0 rounded-xl surface-subtle px-3 py-2 text-xs font-mono text-main outline-none"
                              />
                            </div>
                            <div className="min-w-0">
                              <label className="block text-[11px] font-semibold text-dim mb-1 leading-snug">
                                {bFilter === 'TREND_GRID'
                                  ? '首格硬止损 (%)'
                                  : bFilter === 'REVERSE_GRID'
                                  ? '全局止损距离 (%)'
                                  : '价格止损 (%)'}
                              </label>
                              <input
                                type="number"
                                step="0.2"
                                min="0.2"
                                max="90"
                                placeholder="留空不改 (如 3.8)"
                                value={batchForm.grid_stop_loss_pct_str}
                                onChange={(e) => updateBatchFieldWithLinkage('grid_stop_loss_pct_str', e.target.value)}
                                className="w-full min-w-0 rounded-xl surface-subtle px-3 py-2 text-xs font-mono text-main outline-none"
                              />
                            </div>
                            {showBatchTrendTrail && (
                              <>
                                <div className="min-w-0">
                                  <label className="block text-[11px] font-semibold text-dim mb-1">顺势死区倍率 (x)</label>
                                  <input
                                    type="number"
                                    step="0.25"
                                    min="0.5"
                                    max="10"
                                    placeholder="建议 1.25"
                                    value={batchForm.trend_dead_zone_mult_str}
                                    onChange={(e) => setBatchForm((prev) => ({ ...prev, trend_dead_zone_mult_str: e.target.value }))}
                                    className="w-full min-w-0 rounded-xl surface-subtle px-3 py-2 text-xs font-mono text-main outline-none"
                                  />
                                </div>
                                <div className="min-w-0">
                                  <label className="block text-[11px] font-semibold text-dim mb-1">顺势追踪倍率 (x)</label>
                                  <input
                                    type="number"
                                    step="0.1"
                                    min="0.3"
                                    max="10"
                                    placeholder="如 1.25"
                                    value={batchForm.trend_trailing_mult_str}
                                    onChange={(e) => setBatchForm((prev) => ({ ...prev, trend_trailing_mult_str: e.target.value }))}
                                    className="w-full min-w-0 rounded-xl surface-subtle px-3 py-2 text-xs font-mono text-main outline-none"
                                  />
                                </div>
                              </>
                            )}
                            {showBatchMakerPo && (
                              <div className="min-w-0">
                                <label className="block text-[11px] font-semibold text-dim mb-1">Maker挂单止盈</label>
                                <select
                                  value={batchForm.use_post_only_tp_mode}
                                  onChange={(e) => setBatchForm((prev) => ({ ...prev, use_post_only_tp_mode: e.target.value }))}
                                  className="w-full min-w-0 rounded-xl surface-subtle px-3 py-2 text-xs font-semibold text-main outline-none"
                                >
                                  <option value="keep">保持原状</option>
                                  <option value="on">一键开启 (省费)</option>
                                  <option value="off">关闭 (仅Taker)</option>
                                </select>
                              </div>
                            )}
                            <div className="min-w-0">
                              <label className="block text-[11px] font-semibold text-dim mb-1">条件止损触发价</label>
                              <select
                                value={batchForm.sl_trigger_px_type_mode}
                                onChange={(e) => setBatchForm((prev) => ({ ...prev, sl_trigger_px_type_mode: e.target.value }))}
                                className="w-full min-w-0 rounded-xl surface-subtle px-3 py-2 text-xs font-semibold text-main outline-none"
                              >
                                <option value="keep">保持原状</option>
                                <option value="mark">标记价 Mark (推荐)</option>
                                <option value="last">最新价 Last</option>
                              </select>
                            </div>
                            {showBatchRevControls && (
                              <>
                                <div className="min-w-0">
                                  <label className="block text-[11px] font-semibold text-dim mb-1">顶格 L5/S5 止盈模式</label>
                                  <select
                                    value={batchForm.rev_max_level_mode_mode}
                                    onChange={(e) =>
                                      setBatchForm((prev) => ({ ...prev, rev_max_level_mode_mode: e.target.value }))
                                    }
                                    className="w-full min-w-0 rounded-xl surface-subtle px-3 py-2 text-xs font-semibold text-main outline-none"
                                  >
                                    <option value="keep">保持原状</option>
                                    <option value="CAP_TP">触及顶格 Ln/Sn 全平</option>
                                    <option value="TRAIL_ONLY">顶格不封顶·移动追踪</option>
                                  </select>
                                </div>
                                <div className="min-w-0">
                                  <label className="block text-[11px] font-semibold text-dim mb-1">全局保本启动档</label>
                                  <select
                                    value={batchForm.rev_breakeven_start_level_mode}
                                    onChange={(e) =>
                                      setBatchForm((prev) => ({ ...prev, rev_breakeven_start_level_mode: e.target.value }))
                                    }
                                    className="w-full min-w-0 rounded-xl surface-subtle px-3 py-2 text-xs font-semibold text-main outline-none"
                                  >
                                    <option value="keep">保持原状</option>
                                    <option value="0">关闭全局保本止盈</option>
                                    <option value="1">穿过 S1 / L1 启动</option>
                                    <option value="2">穿过 S2 / L2 启动 (默认)</option>
                                    <option value="3">穿过 S3 / L3 启动</option>
                                    <option value="4">穿过 S4 / L4 启动</option>
                                    <option value="5">穿过 S5 / L5 启动</option>
                                  </select>
                                </div>
                              </>
                            )}
                          </>
                        )}
                      </div>

                      {showBatchRevControls && (
                        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-2xl bg-teal-500/[0.06] border border-teal-500/20 text-xs">
                          <div className="flex items-center gap-1.5 text-main font-semibold">
                            <Zap className="w-3.5 h-3.5 text-teal-600 dark:text-teal-400 shrink-0" strokeWidth={2} />
                            <span>一键批量切换顶格 L5 / S5 止盈模式</span>
                          </div>
                          <div className="flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              disabled={batchLoading}
                              onClick={() =>
                                handleBatchSymbols(
                                  'apply',
                                  { rev_max_level_mode: 'CAP_TP' },
                                  checkedTabSymbols.length > 0 ? checkedTabSymbols : null
                                )
                              }
                              className="btn-soft-pill px-3 py-1 text-[11px] font-semibold text-teal-700 dark:text-teal-300 disabled:opacity-50"
                            >
                              一键设为「触及顶格全平」
                            </button>
                            <button
                              type="button"
                              disabled={batchLoading}
                              onClick={() =>
                                handleBatchSymbols(
                                  'apply',
                                  { rev_max_level_mode: 'TRAIL_ONLY' },
                                  checkedTabSymbols.length > 0 ? checkedTabSymbols : null
                                )
                              }
                              className="btn-soft-pill px-3 py-1 text-[11px] font-semibold text-amber-700 dark:text-amber-300 disabled:opacity-50"
                            >
                              一键设为「顶格不封顶追踪」
                            </button>
                          </div>
                        </div>
                      )}

                      <div className="flex flex-wrap items-center gap-4 pt-0.5">
                        {!isLeadLagTab && (
                          <>
                            <label className="flex items-center gap-2 text-xs text-sub cursor-pointer select-none">
                              <input
                                type="checkbox"
                                checked={batchForm.auto_link_batch}
                                onChange={(e) => setBatchForm((prev) => ({ ...prev, auto_link_batch: e.target.checked }))}
                                className="rounded accent-emerald-600"
                              />
                              <span>输入层数/步长自动联动区间与止损</span>
                            </label>
                            <label className="flex items-center gap-2 text-xs text-sub cursor-pointer select-none">
                              <input
                                type="checkbox"
                                checked={batchForm.auto_fix_anomalies}
                                onChange={(e) => setBatchForm((prev) => ({ ...prev, auto_fix_anomalies: e.target.checked }))}
                                className="rounded accent-emerald-600"
                              />
                              <span>自动修复倒挂/精度/区间匹配</span>
                            </label>
                          </>
                        )}
                        <label className="flex items-center gap-2 text-xs text-sub cursor-pointer select-none">
                          <input
                            type="checkbox"
                            checked={batchForm.only_running}
                            onChange={(e) => setBatchForm((prev) => ({ ...prev, only_running: e.target.checked }))}
                            className="rounded accent-emerald-600"
                          />
                          <span>仅作用于运行中合约</span>
                        </label>
                      </div>

                      {batchReport && (
                        <div className="rounded-2xl border border-line surface-subtle p-3.5 space-y-2.5">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-2 text-xs">
                              <span className="font-bold text-main">
                                {batchReport.action === 'apply' ? '批量更新结果' : '存量参数体检报告'}
                              </span>
                              <span className="px-2 py-0.5 rounded-full bg-slate-500/15 text-main font-mono">
                                扫描 {batchReport.scanned_count ?? 0} 个
                              </span>
                              <span
                                className={`px-2 py-0.5 rounded-full font-mono ${
                                  (batchReport.anomaly_count ?? 0) > 0
                                    ? 'bg-amber-500/15 text-amber-600 dark:text-amber-300'
                                    : 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-300'
                                }`}
                              >
                                异常/待优化 {batchReport.anomaly_count ?? 0} 个
                              </span>
                              {batchReport.action === 'apply' && (
                                <span className="px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-300 font-mono">
                                  已更新 {batchReport.updated_count ?? 0} 个
                                  {(batchReport.open_deferred_count ?? 0) > 0
                                    ? `（${batchReport.open_deferred_count} 个待空仓重锚生效）`
                                    : ''}
                                </span>
                              )}
                            </div>
                            <button
                              type="button"
                              onClick={() => setBatchReport(null)}
                              className="text-[11px] text-dim hover:text-main transition"
                            >
                              收起报告
                            </button>
                          </div>
                          <p className="text-xs text-sub">{batchReport.message}</p>
                          {Array.isArray(batchReport.items) &&
                            batchReport.items.some(
                              (it) => (it.issues && it.issues.length > 0) || (it.fixes_applied && it.fixes_applied.length > 0)
                            ) && (
                              <div className="max-h-48 overflow-y-auto divide-y divide-line rounded-xl border border-line bg-[var(--bg-card)]">
                                {batchReport.items
                                  .filter(
                                    (it) =>
                                      (it.issues && it.issues.length > 0) ||
                                      (it.fixes_applied && it.fixes_applied.length > 0)
                                  )
                                  .map((it) => (
                                    <div
                                      key={it.symbol}
                                      onClick={() => requestSelectSymbol(it.symbol)}
                                      className="px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs cursor-pointer hover:bg-black/5 dark:hover:bg-white/5 transition"
                                    >
                                      <div className="flex flex-wrap items-center gap-2 min-w-0">
                                        <span className="font-mono font-bold text-main">{it.symbol.replace('/USDT:USDT', '')}</span>
                                        <span className="font-mono text-[11px] text-dim">
                                          {Number(it.order_usdt || 0).toFixed(0)}U · {it.leverage || 5}x · {it.grid_levels || 5}层
                                        </span>
                                      </div>
                                      <div className="flex flex-wrap items-center gap-1.5">
                                        {(it.issues || []).map((iss, idx) => (
                                          <span
                                            key={`i-${idx}`}
                                            className="px-2 py-0.5 rounded-full text-[11px] bg-amber-500/15 text-amber-700 dark:text-amber-300"
                                          >
                                            {iss}
                                          </span>
                                        ))}
                                        {(it.fixes_applied || []).map((fx, idx) => (
                                          <span
                                            key={`f-${idx}`}
                                            className="px-2 py-0.5 rounded-full text-[11px] bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                                          >
                                            已修复: {fx}
                                          </span>
                                        ))}
                                      </div>
                                    </div>
                                  ))}
                              </div>
                            )}
                        </div>
                      )}
                    </div>
                  )}

                  {/* MAIN 1-SCREEN 2-COLUMN DEDICATED STRATEGY WORKBENCH */}
                  <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-stretch lg:min-h-[680px]">
                    {/* LEFT COLUMN (5/12): SYMBOL POOL & SELECTION FOR THIS STRATEGY ONLY — stretches flush with right column */}
                    <div className="lg:col-span-5 surface-card lg:relative">
                      <div className="p-4 flex flex-col gap-3 lg:absolute lg:inset-0">
                      {/* Exchange / Broker Filter & Quick Add Directly into THIS Strategy */}
                      <div className="shrink-0 space-y-2">
                        <div className="flex items-center gap-1 overflow-x-auto no-scrollbar pb-0.5">
                          {[
                            { id: 'ALL', label: '全部渠道' },
                            { id: 'okx', label: 'OKX' },
                            { id: 'binanceusdm', label: '币安' },
                            { id: 'futu', label: '富途' },
                            { id: 'moomoo', label: 'moomoo' },
                            { id: 'ibkr', label: 'IBKR' },
                            { id: 'schwab', label: 'Schwab' },
                          ].map((exOpt) => (
                            <button
                              key={exOpt.id}
                              type="button"
                              onClick={() => {
                                setSelectedExchangeFilter(exOpt.id);
                                if (TRADITIONAL_BROKER_IDS.has(exOpt.id)) {
                                  setSelectedSector('标普500');
                                }
                              }}
                              className={`px-2.5 py-1 rounded-full text-[11px] font-semibold transition whitespace-nowrap shrink-0 cursor-pointer ${
                                selectedExchangeFilter === exOpt.id
                                  ? 'btn-primary-pill !py-1 !px-2.5'
                                  : 'surface-subtle text-sub hover:text-main'
                              }`}
                            >
                              {exOpt.label}
                            </button>
                          ))}
                        </div>

                        <div className="flex items-center gap-2">
                          <div className="relative flex-1 min-w-0">
                            <Search className="w-3.5 h-3.5 text-dim absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                            <input
                              type="text"
                              value={searchQuery}
                              onChange={(e) => setSearchQuery(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') handleAddSymbolByCode(searchQuery, '', activeStrategyTab);
                              }}
                              placeholder={`输入代号直接加入「${activeTabMeta.shortLabel}」（如 BTC、SOL、NVDA）`}
                              className="w-full rounded-full surface-subtle pl-8 pr-3 py-2 text-xs font-mono text-main outline-none"
                            />
                          </div>
                          <button
                            type="button"
                            disabled={addingSymbol}
                            onClick={() => handleAddSymbolByCode(searchQuery, '', activeStrategyTab)}
                            className="btn-primary-pill px-3.5 py-2 text-xs font-bold shrink-0 flex items-center gap-1 disabled:opacity-60"
                          >
                            <Plus className="w-3.5 h-3.5" strokeWidth={2.2} />
                            <span>{addingSymbol ? '校验中...' : '加入本策略'}</span>
                          </button>
                        </div>
                      </div>

                      {/* Status Filter Pills + Local List Filter + Multi-Select Controls */}
                      {tabStrategies.length > 0 && (
                        <div className="shrink-0 space-y-2 pt-1 border-t border-line/70">
                          <div className="flex flex-wrap items-center justify-between gap-1.5">
                            <div className="flex flex-wrap items-center gap-1">
                              {[
                                { id: 'ALL', label: `全部 (${tabStrategies.length})` },
                                { id: 'RUNNING', label: `运行 (${tabRunningCount})` },
                                { id: 'HOLDING', label: `持仓 (${tabOpenCount})` },
                                { id: 'PAUSED', label: `暂停 (${tabPausedCount})` },
                              ].map((f) => (
                                <button
                                  key={f.id}
                                  type="button"
                                  onClick={() => setStrategyStatusFilter(f.id)}
                                  className={`px-2.5 py-1 rounded-full text-[11px] font-semibold transition cursor-pointer ${
                                    strategyStatusFilter === f.id
                                      ? 'btn-primary-pill !py-1 !px-2.5'
                                      : 'surface-subtle text-sub hover:text-main'
                                  }`}
                                >
                                  {f.label}
                                </button>
                              ))}
                            </div>
                            <button
                              type="button"
                              onClick={() => {
                                if (checkedTabSymbols.length === filteredTabStrategies.length && filteredTabStrategies.length > 0) {
                                  setCheckedStrategySymbols(new Set());
                                } else {
                                  setCheckedStrategySymbols(new Set(filteredTabStrategies.map((s) => s.symbol)));
                                }
                              }}
                              className="text-[11px] font-semibold text-sub hover:text-main px-2 py-1 rounded-lg surface-subtle cursor-pointer"
                            >
                              {checkedTabSymbols.length > 0 && checkedTabSymbols.length === filteredTabStrategies.length
                                ? '取消全选'
                                : '多选当前'}
                            </button>
                          </div>

                          {tabStrategies.length > 8 && (
                            <div className="relative">
                              <Search className="w-3.5 h-3.5 text-dim absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                              <input
                                type="text"
                                value={strategyListSearch}
                                onChange={(e) => setStrategyListSearch(e.target.value)}
                                placeholder={`在 ${tabStrategies.length} 个「${activeTabMeta.shortLabel}」标的中快速筛选...`}
                                className="w-full rounded-xl surface-subtle pl-8 pr-7 py-1.5 text-xs font-mono text-main outline-none"
                              />
                              {strategyListSearch && (
                                <button
                                  type="button"
                                  onClick={() => setStrategyListSearch('')}
                                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-dim hover:text-main cursor-pointer"
                                >
                                  <X className="w-3.5 h-3.5" />
                                </button>
                              )}
                            </div>
                          )}

                          {/* Multi-Select Contextual Batch Bar */}
                          {checkedTabSymbols.length > 0 && (
                            <div className="p-2.5 rounded-xl bg-indigo-500/[0.08] border border-indigo-500/30 flex flex-wrap items-center justify-between gap-1.5 text-[11px]">
                              <span className="font-bold text-indigo-700 dark:text-indigo-300">
                                已勾选 {checkedTabSymbols.length} 个
                              </span>
                              <div className="flex flex-wrap items-center gap-1">
                                <button
                                  type="button"
                                  disabled={batchPauseLoading}
                                  onClick={() => handleBatchTogglePause(false, false, checkedTabSymbols)}
                                  className="px-2 py-1 rounded-lg font-bold bg-amber-600 hover:bg-amber-500 text-white disabled:opacity-50 cursor-pointer"
                                >
                                  暂停已选
                                </button>
                                <button
                                  type="button"
                                  disabled={batchPauseLoading}
                                  onClick={() => handleBatchTogglePause(true, false, checkedTabSymbols)}
                                  className="px-2 py-1 rounded-lg font-bold bg-emerald-600 hover:bg-emerald-500 text-white disabled:opacity-50 cursor-pointer"
                                >
                                  启用已选
                                </button>
                                {activeTabHasSelection && (
                                  <button
                                    type="button"
                                    disabled={syncingParamsToBatch}
                                    onClick={() => handleSyncCurrentParamsToTargets(checkedTabSymbols)}
                                    className="px-2 py-1 rounded-lg font-bold bg-indigo-600 hover:bg-indigo-500 text-white disabled:opacity-50 cursor-pointer"
                                    title="将右侧当前标的参数一键复制到这几个已勾选标的"
                                  >
                                    {syncingParamsToBatch ? '同步中...' : '同步右侧参数给已选'}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() => setCheckedStrategySymbols(new Set())}
                                  className="px-1.5 py-1 rounded-lg surface-card text-sub hover:text-main cursor-pointer"
                                >
                                  清空
                                </button>
                              </div>
                            </div>
                          )}
                        </div>
                      )}

                      {/* THIS STRATEGY'S SYMBOL CARDS — fills full remaining height flush with right column */}
                      <div className="flex-1 min-h-0 space-y-2 max-h-[420px] sm:max-h-[480px] lg:max-h-none overflow-y-auto pr-1">
                        {filteredTabStrategies.length === 0 ? (
                          <div className="py-10 px-4 text-center rounded-2xl surface-subtle border border-dashed border-line space-y-1.5">
                            <div className="text-xs font-bold text-main">
                              {tabStrategies.length === 0
                                ? `「${activeTabMeta.label}」暂无监控标的`
                                : '当前筛选条件下无匹配标的'}
                            </div>
                            <div className="text-[11px] text-dim">
                              {tabStrategies.length === 0
                                ? '在上方输入代号或点击下方推荐标的，一键加入本策略'
                                : '请清空搜索词或切换上方状态筛选标签'}
                            </div>
                          </div>
                        ) : (
                          filteredTabStrategies.map((item) => {
                            const active = activeTabHasSelection && item.symbol === currentStrategy.symbol;
                            const isChecked = checkedStrategySymbols.has(item.symbol);
                            const st = item.strategy_type || 'LEAD_LAG';
                            const isGrid = isGridStrategyType(st);
                            const hasOpenPosition = hasSymOpenPos(item.symbol);
                            const itemIsUsdEquity = isUsdEquityItem(item.symbol, item.exchange_id);
                            const itemNativeSym = formatBrokerNativeSymbol(item.symbol, item.exchange_id);
                            const itemAssetType =
                              snapshot?.telemetry?.[item.symbol]?.asset_type ||
                              (itemIsUsdEquity ? 'US_STOCK' : 'CRYPTO_PERP');
                            const isTogglingThis = togglingSymbolKey === item.symbol;
                            const showRowPauseConfirm = symbolPauseConfirmSym === item.symbol;

                            const onQuickToggleClick = (e) => {
                              e.stopPropagation();
                              if (isTogglingThis) return;
                              if (item.is_running && hasOpenPosition) {
                                setSymbolPauseConfirmSym((prev) => (prev === item.symbol ? '' : item.symbol));
                                return;
                              }
                              handleToggleSymbolPause(item.symbol, !item.is_running, false);
                            };

                            const onToggleCheckbox = (e) => {
                              e.stopPropagation();
                              setCheckedStrategySymbols((prev) => {
                                const next = new Set(prev);
                                if (next.has(item.symbol)) next.delete(item.symbol);
                                else next.add(item.symbol);
                                return next;
                              });
                            };

                            return (
                              <div
                                key={item.symbol}
                                onClick={() => requestSelectSymbol(item.symbol)}
                                className={`cursor-pointer p-3 rounded-2xl transition flex flex-col gap-2 min-w-0 border ${
                                  active
                                    ? 'bg-[#0f1419] text-white border-[#0f1419] dark:bg-gradient-to-br dark:from-[#2f2518] dark:to-[#16130e] dark:text-[#fbf0dc] dark:border-[#e6c07d]/60 shadow-sm'
                                    : isChecked
                                    ? 'surface-subtle border-indigo-500/45 text-main'
                                    : 'surface-subtle border-transparent text-main hover:border-line'
                                }`}
                              >
                                <div className="flex items-start justify-between gap-2 min-w-0">
                                  <div className="flex items-start gap-2 min-w-0 flex-1">
                                    <input
                                      type="checkbox"
                                      checked={isChecked}
                                      onChange={onToggleCheckbox}
                                      onClick={(e) => e.stopPropagation()}
                                      className="mt-0.5 rounded accent-indigo-600 cursor-pointer shrink-0"
                                      title="勾选用于批量暂停/启用或同步参数"
                                    />
                                    <div className="min-w-0 flex-1 space-y-1">
                                      <div className="flex flex-wrap items-center gap-1.5">
                                        <span className="font-mono font-bold text-sm leading-snug">
                                          {itemIsUsdEquity ? itemNativeSym : item.symbol.replace(':USDT', '')}
                                        </span>
                                        <span
                                          className={`px-1.5 py-0.5 rounded-full text-[10px] font-semibold shrink-0 ${
                                            active ? 'bg-white/15 text-white/90' : 'bg-slate-500/12 text-sub'
                                          }`}
                                        >
                                          {EXCHANGE_SHORT_LABEL_MAP[item.exchange_id || 'okx'] || (item.exchange_id || 'OKX').toUpperCase()}
                                        </span>
                                        {itemAssetType === 'STOCK_PERP' && (
                                          <span
                                            className={`px-1.5 py-0.5 rounded-full text-[10px] font-bold shrink-0 ${
                                              active ? 'bg-teal-400/25 text-teal-100' : 'bg-teal-500/15 text-teal-700 dark:text-teal-300'
                                            }`}
                                          >
                                            美股永续
                                          </span>
                                        )}
                                        {active && hasUnsavedStrategyChanges && (
                                          <span className="px-1.5 py-0.5 rounded-full text-[9px] font-sans font-bold bg-amber-400 text-[#0f1419]">
                                            未保存
                                          </span>
                                        )}
                                      </div>
                                      <div className={`text-[11px] leading-snug font-mono ${active ? 'text-white/75' : 'text-dim'}`}>
                                        {isGrid
                                          ? `${GRID_MODE_LABEL_MAP[item.grid_side_mode || 'LONG_SHORT']} · ${item.grid_levels ?? 5}层 · ${
                                              itemIsUsdEquity ? `$${item.order_usdt}` : `${item.order_usdt}U`
                                            } · ${item.leverage}x`
                                          : `${DIRECTION_LABEL_MAP[item.direction]} · ${
                                              itemIsUsdEquity ? `$${item.order_usdt}` : `${item.order_usdt}U`
                                            } · ${item.leverage}x`}
                                      </div>
                                    </div>
                                  </div>

                                  <div className="flex flex-col items-end gap-1 shrink-0">
                                    <div className="flex items-center gap-1">
                                      <span
                                        className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-bold ${
                                          hasOpenPosition
                                            ? active
                                              ? 'bg-amber-500 text-white'
                                              : 'bg-amber-500/15 text-amber-600'
                                            : active
                                            ? 'bg-white/15 text-white/80'
                                            : 'bg-slate-500/15 text-dim'
                                        }`}
                                      >
                                        {hasOpenPosition && (
                                          <span className={`w-1.5 h-1.5 rounded-full ${active ? 'bg-white' : 'bg-amber-500'} animate-pulse`} />
                                        )}
                                        {hasOpenPosition ? '持仓' : '空仓'}
                                      </span>
                                      <span
                                        className={`px-1.5 py-0.5 rounded-full text-[10px] font-bold ${
                                          item.is_running
                                            ? active
                                              ? 'bg-emerald-500 text-white'
                                              : 'bg-emerald-500/15 text-emerald-600'
                                            : active
                                            ? 'bg-white/10 text-white/60'
                                            : 'bg-slate-500/20 text-dim'
                                        }`}
                                      >
                                        {item.is_running ? '运行' : '暂停'}
                                      </span>
                                    </div>
                                    <button
                                      type="button"
                                      disabled={isTogglingThis}
                                      onClick={onQuickToggleClick}
                                      title={item.is_running ? '单独暂停该标的' : '单独启用该标的'}
                                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold transition cursor-pointer disabled:opacity-50 ${
                                        item.is_running
                                          ? active
                                            ? 'bg-amber-400/25 text-amber-200 hover:bg-amber-400/40'
                                            : 'bg-amber-500/15 text-amber-700 dark:text-amber-300 hover:bg-amber-500/25 border border-amber-500/25'
                                          : active
                                          ? 'bg-emerald-500/30 text-emerald-200 hover:bg-emerald-500/45'
                                          : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/25 border border-emerald-500/25'
                                      }`}
                                    >
                                      {item.is_running ? (
                                        <>
                                          <PauseCircle className="w-2.5 h-2.5" />
                                          <span>{isTogglingThis ? '...' : '暂停'}</span>
                                        </>
                                      ) : (
                                        <>
                                          <PlayCircle className="w-2.5 h-2.5" />
                                          <span>{isTogglingThis ? '...' : '启用'}</span>
                                        </>
                                      )}
                                    </button>
                                  </div>
                                </div>

                                {showRowPauseConfirm && (
                                  <div
                                    onClick={(e) => e.stopPropagation()}
                                    className="pt-2 border-t border-white/15 flex flex-wrap items-center justify-between gap-1.5 text-[10px]"
                                  >
                                    <span className={active ? 'text-amber-200 font-semibold' : 'text-amber-700 dark:text-amber-300 font-semibold'}>
                                      该标的当前有持仓：
                                    </span>
                                    <div className="flex flex-wrap items-center gap-1">
                                      <button
                                        type="button"
                                        disabled={isTogglingThis}
                                        onClick={() => handleToggleSymbolPause(item.symbol, false, false)}
                                        className="px-2 py-0.5 rounded-md font-bold bg-amber-600 text-white hover:bg-amber-500 cursor-pointer"
                                      >
                                        仅暂停新开仓
                                      </button>
                                      <button
                                        type="button"
                                        disabled={isTogglingThis}
                                        onClick={() => handleToggleSymbolPause(item.symbol, false, true)}
                                        className="px-2 py-0.5 rounded-md font-bold bg-rose-600 text-white hover:bg-rose-500 cursor-pointer"
                                      >
                                        暂停并平仓
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => setSymbolPauseConfirmSym('')}
                                        className="px-1.5 py-0.5 rounded-md bg-slate-500/25 text-current cursor-pointer"
                                      >
                                        取消
                                      </button>
                                    </div>
                                  </div>
                                )}
                              </div>
                            );
                          })
                        )}
                      </div>

                      {/* Quick-Add Popular Contracts Footer (Adds Directly into THIS Strategy!) */}
                      <div className="shrink-0 pt-3 border-t border-line space-y-2">
                        <div className="flex flex-wrap items-center justify-between gap-1.5">
                          <span className="text-[11px] font-bold text-dim">
                            快捷加入「{activeTabMeta.shortLabel}」
                          </span>
                          <div className="flex items-center gap-1 overflow-x-auto no-scrollbar">
                            {[
                              { id: 'ALL', label: '热门' },
                              { id: '标普500', label: '标普500' },
                              { id: '公链生态', label: '公链' },
                              { id: '高弹性Meme与中小市值', label: 'Meme' },
                            ].map((sec) => (
                              <button
                                key={sec.id}
                                type="button"
                                onClick={() => setSelectedSector(sec.id)}
                                className={`px-2 py-0.5 rounded-full text-[10px] font-semibold transition cursor-pointer ${
                                  selectedSector === sec.id
                                    ? 'btn-primary-pill !py-0.5 !px-2'
                                    : 'surface-subtle text-sub hover:text-main'
                                }`}
                              >
                                {sec.label}
                              </button>
                            ))}
                          </div>
                        </div>
                        <div className="flex flex-wrap gap-1.5 max-h-24 overflow-y-auto">
                          {filteredCatalog.slice(0, 16).map((item) => {
                            const isUsStock = item.asset_type === 'US_STOCK';
                            const isStockPerp = item.asset_type === 'STOCK_PERP';
                            const otherCfg = strategyBySymbol[item.symbol];
                            const otherStratLabel = otherCfg
                              ? STRATEGY_LABEL_MAP[otherCfg.strategy_type] || otherCfg.strategy_type
                              : '';
                            const chipCode =
                              isUsStock && (selectedExchangeFilter === 'futu' || selectedExchangeFilter === 'moomoo')
                                ? item.broker_codes?.[selectedExchangeFilter] || `US.${item.base}`
                                : item.base;
                            return (
                              <button
                                key={`${item.asset_type || 'c'}-${item.symbol}`}
                                type="button"
                                onClick={() => handleAddSymbolByCode(item.symbol, '', activeStrategyTab)}
                                title={
                                  otherCfg
                                    ? `当前位于「${otherStratLabel}」(${otherCfg.is_running ? '运行中受保护' : '已暂停可点击迁入'})`
                                    : `点击直接添加 ${item.symbol} 到「${activeTabMeta.label}」`
                                }
                                className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full hover:opacity-85 text-[11px] font-mono transition cursor-pointer ${
                                  otherCfg
                                    ? 'surface-subtle text-dim border border-dashed border-line'
                                    : isUsStock
                                    ? 'bg-indigo-500/12 border border-indigo-500/25 text-indigo-700 dark:text-indigo-300'
                                    : isStockPerp
                                    ? 'bg-teal-500/12 border border-teal-500/25 text-teal-700 dark:text-teal-300'
                                    : 'surface-subtle text-main'
                                }`}
                              >
                                <Plus className="w-3 h-3 shrink-0" strokeWidth={2} />
                                <span className="font-bold">{chipCode}</span>
                                {otherCfg ? (
                                  <span className="text-[9px] font-sans px-1 rounded bg-black/5 dark:bg-white/10">
                                    {otherStratLabel}
                                  </span>
                                ) : (
                                  <span className="text-[9px] font-sans opacity-75">
                                    {isUsStock ? '美股' : isStockPerp ? '永续' : '币'}
                                  </span>
                                )}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                      </div>
                    </div>

                    {/* RIGHT COLUMN (7/12): DEDICATED PARAMETER EDITOR FOR THIS STRATEGY */}
                    <div className="lg:col-span-7 surface-card p-4 sm:p-5 lg:p-6 flex flex-col justify-between">
                      {activeTabHasSelection ? (() => {
                        const curIsUsdEquity = isUsdEquityItem(currentStrategy.symbol, currentStrategy.exchange_id);
                        const curNativeCode = formatBrokerNativeSymbol(currentStrategy.symbol, currentStrategy.exchange_id);
                        const curQuoteCcy = curIsUsdEquity ? 'USD' : 'USDT';
                        const curTelRef = snapshot?.telemetry?.[currentStrategy.symbol] || {};
                        const curAssetType =
                          curTelRef.asset_type || (curIsUsdEquity ? 'US_STOCK' : 'CRYPTO_PERP');
                        const curRefMid = Number(curTelRef.follower_mid || 0);
                        const estUsShares =
                          curIsUsdEquity && curRefMid > 0
                            ? Number(currentStrategy.order_usdt || 0) / curRefMid
                            : 0;
                        const syncTargetCount =
                          checkedTabSymbols.length > 0 ? checkedTabSymbols.length : tabStrategies.length;
                        return (
                        <div className="space-y-5">
                          <div className="flex flex-col gap-3 pb-4 border-b border-line">
                            <div className="flex flex-wrap items-center justify-between gap-2.5">
                              <div className="flex items-center gap-3 min-w-0">
                                <div className="icon-box w-10 h-10 font-mono font-bold text-xs text-main shrink-0">
                                  {currentStrategy.symbol.replace(/^US\./, '').split('/')[0]}
                                </div>
                                <div className="min-w-0">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <h3 className="text-base font-bold font-mono text-main truncate">
                                      {curIsUsdEquity ? curNativeCode : currentStrategy.symbol}
                                    </h3>
                                    <span
                                      className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                                        curIsUsdEquity
                                          ? 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-300'
                                          : curAssetType === 'STOCK_PERP'
                                          ? 'bg-teal-500/15 text-teal-700 dark:text-teal-300'
                                          : 'surface-subtle text-sub'
                                      }`}
                                    >
                                      {curIsUsdEquity
                                        ? `美股正股 · ${curQuoteCcy}`
                                        : curAssetType === 'STOCK_PERP'
                                        ? `美股永续 · ${curQuoteCcy}`
                                        : `加密永续 · ${curQuoteCcy}`}
                                    </span>
                                    {hasUnsavedStrategyChanges ? (
                                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/35">
                                        <AlertTriangle className="w-3 h-3 shrink-0" />
                                        未保存 ({unsavedDiffLabels.length}项)
                                      </span>
                                    ) : (
                                      <span
                                        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold ${
                                          savedCurrentStrategy.is_running
                                            ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-400'
                                            : 'bg-slate-500/15 text-dim'
                                        }`}
                                      >
                                        <Check className="w-3 h-3 shrink-0" strokeWidth={2.2} />
                                        {savedCurrentStrategy.is_running ? '已与实盘同步' : '已暂停'}
                                      </span>
                                    )}
                                  </div>
                                </div>
                              </div>

                              <div className="flex flex-wrap items-center gap-1.5">
                                {hasUnsavedStrategyChanges && (
                                  <button
                                    type="button"
                                    onClick={handleDiscardStrategyDraft}
                                    className="btn-soft-pill px-3 py-1.5 text-xs text-amber-700 dark:text-amber-300"
                                  >
                                    <RefreshCw className="w-3.5 h-3.5" />
                                    <span>还原</span>
                                  </button>
                                )}
                                <button
                                  type="button"
                                  disabled={deletingSymbol === currentStrategy.symbol}
                                  onClick={() => handleDeleteSymbol(currentStrategy.symbol)}
                                  className="btn-soft-pill px-3 py-1.5 text-xs text-rose-600 disabled:opacity-60"
                                  title="移除该监控合约"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                  <span>{deletingSymbol === currentStrategy.symbol ? '移除中...' : '移除'}</span>
                                </button>
                                <button
                                  type="button"
                                  disabled={savingSymbol}
                                  onClick={() => handleSaveSymbol(currentStrategy)}
                                  className={`btn-primary-pill px-4 py-1.5 text-xs disabled:opacity-60 ${
                                    hasUnsavedStrategyChanges ? 'ring-2 ring-amber-400/80 shadow-md' : ''
                                  }`}
                                >
                                  {savingSymbol
                                    ? '保存中...'
                                    : hasUnsavedStrategyChanges
                                    ? `保存并生效 (${unsavedDiffLabels.length})`
                                    : '保存参数'}
                                </button>
                              </div>
                            </div>

                            {/* Compact Action Row: Exchange / Direction / Explicit Migrate Strategy / Sync Params to Strategy */}
                            <div className="flex flex-wrap items-center gap-2">
                              <select
                                value={currentStrategy.exchange_id || 'okx'}
                                onChange={(e) => updateCurrentStrategyField({ exchange_id: e.target.value })}
                                title="执行交易所或传统券商通道"
                                className="input-field !py-1.5 !px-2.5 text-xs font-semibold w-auto"
                              >
                                <optgroup label="加密货币合约交易所">
                                  {EXCHANGE_SELECT_OPTIONS.filter((o) => o.group === 'crypto').map((o) => (
                                    <option key={o.id} value={o.id}>
                                      {o.label}
                                    </option>
                                  ))}
                                </optgroup>
                                <optgroup label="传统美股/标普500券商">
                                  {EXCHANGE_SELECT_OPTIONS.filter((o) => o.group === 'broker').map((o) => (
                                    <option key={o.id} value={o.id}>
                                      {o.label}
                                    </option>
                                  ))}
                                </optgroup>
                              </select>

                              {isGridStrategyType(currentStrategy.strategy_type || 'LEAD_LAG') ? (
                                <select
                                  value={currentStrategy.grid_side_mode || 'LONG_SHORT'}
                                  onChange={(e) => updateCurrentStrategyField({ grid_side_mode: e.target.value })}
                                  className="input-field !py-1.5 !px-2.5 text-xs font-semibold w-auto"
                                >
                                  <option value="LONG_SHORT">多空双开网格</option>
                                  <option value="LONG_ONLY">仅做多网格</option>
                                  <option value="SHORT_ONLY">仅做空网格</option>
                                </select>
                              ) : (
                                <select
                                  value={currentStrategy.direction || 'BOTH'}
                                  onChange={(e) => updateCurrentStrategyField({ direction: e.target.value })}
                                  className="input-field !py-1.5 !px-2.5 text-xs font-semibold w-auto"
                                >
                                  <option value="BOTH">多空双向狙击</option>
                                  <option value="LONG_ONLY">仅限做多</option>
                                  <option value="SHORT_ONLY">仅限做空</option>
                                </select>
                              )}

                              <select
                                value={currentStrategy.strategy_type || activeStrategyTab}
                                onChange={(e) => updateCurrentStrategyField({ strategy_type: e.target.value })}
                                title="如需将该标的迁移到其他策略，可在此选择后点「保存并生效」"
                                className="input-field !py-1.5 !px-2.5 text-xs font-semibold w-auto text-sub"
                              >
                                <option value="REVERSE_GRID">策略：多空震荡网格</option>
                                <option value="TREND_GRID">策略：顺势突破网格</option>
                                <option value="LONG_SHORT_GRID">策略：传统震荡网格</option>
                                <option value="LEAD_LAG">策略：跨所脉冲狙击</option>
                              </select>

                              {tabStrategies.length > 1 &&
                                (!syncParamsConfirm ? (
                                  <button
                                    type="button"
                                    disabled={syncingParamsToBatch}
                                    onClick={() => setSyncParamsConfirm(true)}
                                    className="btn-soft-pill px-3 py-1.5 text-[11px] font-bold text-indigo-700 dark:text-indigo-300 ml-auto cursor-pointer"
                                    title="将当前右侧参数一键同步应用到本策略的其他标的"
                                  >
                                    同步此参数给{checkedTabSymbols.length > 0 ? `已选(${checkedTabSymbols.length})` : `本策略全部(${tabStrategies.length})`}
                                  </button>
                                ) : (
                                  <div className="flex items-center gap-1 ml-auto">
                                    <button
                                      type="button"
                                      disabled={syncingParamsToBatch}
                                      onClick={() =>
                                        handleSyncCurrentParamsToTargets(
                                          checkedTabSymbols.length > 0 ? checkedTabSymbols : null
                                        )
                                      }
                                      className="px-3 py-1.5 rounded-full text-[11px] font-bold bg-indigo-600 hover:bg-indigo-500 text-white cursor-pointer disabled:opacity-50"
                                    >
                                      {syncingParamsToBatch ? '同步中...' : `确认同步 (${syncTargetCount}个)`}
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => setSyncParamsConfirm(false)}
                                      className="btn-soft-pill px-2.5 py-1.5 text-[11px]"
                                    >
                                      取消
                                    </button>
                                  </div>
                                ))}
                            </div>
                          </div>

                          {/* Paused / Auto-Disabled Notice Banner (distinguishes Manual Pause vs Risk Auto-Disable) */}
                          {!savedCurrentStrategy.is_running && savedCurrentStrategy.auto_disabled_reason && (() => {
                            const isManualPause = String(savedCurrentStrategy.auto_disabled_reason || '').includes('手动暂停') ||
                              String(savedCurrentStrategy.auto_disabled_reason || '').includes('一键暂停');
                            return (
                              <div
                                className={`p-3.5 rounded-2xl border text-xs flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5 ${
                                  isManualPause
                                    ? 'border-slate-400/35 bg-slate-500/10'
                                    : 'border-rose-500/30 bg-rose-500/10'
                                }`}
                              >
                                <div
                                  className={`flex items-start gap-2 ${
                                    isManualPause ? 'text-sub' : 'text-rose-700 dark:text-rose-300'
                                  }`}
                                >
                                  {isManualPause ? (
                                    <PauseCircle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
                                  ) : (
                                    <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                                  )}
                                  <div className="leading-relaxed">
                                    <span className="font-bold text-main">
                                      {isManualPause ? '当前合约已手动暂停：' : '风控自动熔断暂停原因：'}
                                    </span>
                                    <span>{savedCurrentStrategy.auto_disabled_reason}</span>
                                  </div>
                                </div>
                                <button
                                  type="button"
                                  disabled={togglingSymbolKey === savedCurrentStrategy.symbol}
                                  onClick={() => handleToggleSymbolPause(savedCurrentStrategy.symbol, true, false)}
                                  className="px-3.5 py-1.5 rounded-full text-[11px] font-bold bg-emerald-600 hover:bg-emerald-500 text-white shrink-0 flex items-center gap-1 cursor-pointer disabled:opacity-50"
                                >
                                  <PlayCircle className="w-3.5 h-3.5" />
                                  <span>立即恢复启用</span>
                                </button>
                              </div>
                            );
                          })()}

                          {/* Unsaved Draft Isolation Notice Banner */}
                          {hasUnsavedStrategyChanges && (
                            <div className="p-3 rounded-2xl border border-amber-500/35 bg-amber-500/10 text-xs flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
                              <div className="flex items-start gap-2 text-amber-800 dark:text-amber-200 min-w-0">
                                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
                                <div className="leading-relaxed">
                                  <span className="font-bold">有 {unsavedDiffLabels.length} 项未保存修改：</span>
                                  <span className="font-semibold">
                                    {unsavedDiffLabels.slice(0, 6).join('、')}
                                    {unsavedDiffLabels.length > 6 ? ` 等` : ''}
                                  </span>
                                  <span className="ml-1 opacity-90">— 后台实盘仍按原参数运行。</span>
                                </div>
                              </div>
                              <div className="flex items-center gap-1.5 shrink-0">
                                <button
                                  type="button"
                                  onClick={handleDiscardStrategyDraft}
                                  className="btn-soft-pill px-3 py-1 text-[11px] font-semibold"
                                >
                                  放弃
                                </button>
                                <button
                                  type="button"
                                  disabled={savingSymbol}
                                  onClick={() => handleSaveSymbol(currentStrategy)}
                                  className="btn-primary-pill px-3.5 py-1 text-[11px] disabled:opacity-60"
                                >
                                  {savingSymbol ? '保存中...' : '保存生效'}
                                </button>
                              </div>
                            </div>
                          )}

                          {/* Traditional Broker USD Equity Notice Banner */}
                          {curIsUsdEquity && (
                            <div className="surface-subtle p-3 rounded-2xl border border-indigo-500/25 text-xs space-y-1">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <span className="font-bold text-indigo-700 dark:text-indigo-300">
                                  传统美股券商通道 · {EXCHANGE_SHORT_LABEL_MAP[currentStrategy.exchange_id] || currentStrategy.exchange_id?.toUpperCase()} · {curNativeCode}（USD）
                                </span>
                                {curRefMid > 0 && (
                                  <span className="font-mono font-semibold text-[11px] px-2 py-0.5 rounded-full bg-emerald-500/12 text-emerald-700 dark:text-emerald-400">
                                    单笔约 {estUsShares >= 1 ? `${Math.floor(estUsShares)} 股` : `${estUsShares.toFixed(2)} 股`}
                                  </span>
                                )}
                              </div>
                            </div>
                          )}

                          {isGridStrategyType(currentStrategy.strategy_type) ? (() => {
                            const st = currentStrategy.strategy_type || 'LONG_SHORT_GRID';
                            const isTrendGrid = st === 'TREND_GRID';
                            const isManualDirGrid = st === 'MANUAL_DIR_GRID';
                            const isReverseGrid = st === 'REVERSE_GRID';
                            const isRevLikeGrid = isReverseGrid || isManualDirGrid;
                            const isLongShortGrid = st === 'LONG_SHORT_GRID';
                            const showFixedTpInput = isLongShortGrid;
                            const showRangeInput = (!isTrendGrid && !isRevLikeGrid) || Boolean(currentStrategy.grid_recenter_enabled ?? true);
                            const showMrRangeFittingButtons = isLongShortGrid;
                            const showMakerPostOnlySwitch = !isTrendGrid;
                            const symTel = snapshot?.telemetry?.[currentStrategy.symbol] || {};
                            const gridDiag = buildGridPreviewAndDiagnostics(
                              currentStrategy,
                              Number(symTel.okx_min_notional_usdt || 0),
                              Number(symTel.follower_mid || 0)
                            );
                            const fitLevelsByRange = Math.max(1, Math.min(30, Math.floor((gridDiag.rng + 1e-9) / gridDiag.step)));
                            const fitStepByRange = Number(Math.max(0.0005, gridDiag.rng / gridDiag.n).toFixed(4));
                            const gridToggleOptions = [
                              {
                                field: 'is_running',
                                title: '启用该合约策略运行',
                                desc: '关闭后暂停该合约的新网格开仓触发',
                              },
                              {
                                field: 'grid_recenter_enabled',
                                title: isTrendGrid
                                  ? '空仓超出跨度或止盈后自动重锚中枢'
                                  : '空仓超出区间自动重锚网格中枢',
                                desc: isTrendGrid
                                  ? '无持仓偏离中枢超过重锚跨度或顺势止盈平仓后，自动以最新价重锚'
                                  : '无持仓且价格突破 ±铺网区间总跨度时，自动以最新盘口价重置网格中枢',
                              },
                              ...(showMakerPostOnlySwitch
                                ? [
                                    {
                                      field: 'use_post_only_tp',
                                      title: '真实 Maker Post-Only 挂单止盈 + OKX 条件止损',
                                      desc: '成交即在交易所挂出被动限价止盈单（省 60% 平仓费）与条件止损单防断网插针',
                                    },
                                  ]
                                : []),
                            ];
                            return (
                            <>
                              {/* Auto-Linkage Control Bar */}
                        <div className="flex flex-wrap items-center justify-between gap-2.5 px-3.5 py-2.5 rounded-2xl surface-subtle text-xs">
                          <label className="flex items-center gap-2 cursor-pointer select-none font-semibold text-main">
                            <input
                              type="checkbox"
                              checked={autoLinkGridParams}
                              onChange={(e) => setAutoLinkGridParams(e.target.checked)}
                              className="rounded accent-emerald-600"
                            />
                            <span>参数自动联动匹配</span>
                            <span className="font-normal text-[11px] text-dim hidden sm:inline">
                              {isTrendGrid
                                ? '（改层数/加仓间距自动匹配重锚跨度与止损，仅展示本策略生效参数）'
                                : '（改层数/步长自动匹配区间±缓冲与止盈止损，仅展示本策略生效参数）'}
                            </span>
                          </label>
                          <button
                            type="button"
                            onClick={handleAutoAlignCurrentGrid}
                            className="btn-soft-pill px-3 py-1 text-[11px] font-semibold text-emerald-600 dark:text-emerald-400"
                          >
                            一键规范对齐
                          </button>
                        </div>

                        {/* Active Strategy Parameter Grid (Only Effective Fields for Selected Strategy) */}
                        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4 text-xs">
                          <div>
                            <label className="font-bold text-main block mb-2">
                              {isTrendGrid
                                ? `单格基准名义金额 (${curQuoteCcy} · 递减分配)`
                                : `每格下单名义金额 (${curQuoteCcy})`}
                            </label>
                            <input
                              type="number"
                              value={currentStrategy.order_usdt ?? 10}
                              onChange={(e) => updateCurrentStrategyField({ order_usdt: Number(e.target.value) })}
                              className="input-field font-mono"
                            />
                            {curIsUsdEquity && curRefMid > 0 && estUsShares < 1 && (
                              <div className="text-[10px] text-amber-600 dark:text-amber-300 mt-1 leading-snug">
                                当前金额不足 1 股（参考价 ${curRefMid.toFixed(2)} USD），建议设为 ≥ ${Math.ceil(curRefMid)} USD
                              </div>
                            )}
                          </div>

                          <div>
                            <label className="font-bold text-main block mb-2">
                              {curIsUsdEquity ? '账户倍数 (美股现金默认 1x)' : '合约杠杆倍数'}
                            </label>
                            <input
                              type="number"
                              value={currentStrategy.leverage ?? (curIsUsdEquity ? 1 : 5)}
                              onChange={(e) => updateCurrentStrategyField({ leverage: Number(e.target.value) })}
                              className="input-field font-mono"
                            />
                          </div>

                          <div>
                            <label className="font-bold text-main block mb-2">
                              {isTrendGrid ? '单边金字塔追单层数 (建议 3~5 层)' : '单边网格层数'}
                            </label>
                            <input
                              type="number"
                              min={1}
                              max={30}
                              value={currentStrategy.grid_levels ?? 5}
                              onChange={(e) => updateGridParamWithLinkage('grid_levels', Number(e.target.value))}
                              className="input-field font-mono"
                            />
                            <div className="text-[10px] text-dim mt-1 leading-snug">
                              {isTrendGrid ? '单边满仓加仓跨度：' : '满网覆盖半径：'}
                              {gridDiag.n}×{(gridDiag.step * 100).toFixed(2)}% ={' '}
                              <span className="font-mono font-bold text-main">
                                ±{(gridDiag.totalSpan * 100).toFixed(2)}%
                              </span>
                            </div>
                          </div>

                          <div>
                            <label className="font-bold text-main block mb-2">
                              {isTrendGrid ? '金字塔加仓间距 (%)' : '每格触发间距 (%)'}
                            </label>
                            <PercentNumberInput
                              step="0.05"
                              valueRatio={currentStrategy.grid_step_pct}
                              defaultRatio={0.006}
                              onChangeRatio={(v) => updateGridParamWithLinkage('grid_step_pct', v)}
                            />
                            <div className="text-[10px] text-dim mt-1 leading-snug">
                              默认 0.60%（低波/主流可调 0.35%~0.45%，高波山寨 0.60%~0.80%）
                            </div>
                          </div>

                          {showFixedTpInput && (
                            <div>
                              <label className="font-bold text-main block mb-2">
                                传统网格单格止盈目标 (%)
                              </label>
                              <PercentNumberInput
                                step="0.05"
                                valueRatio={currentStrategy.grid_take_profit_pct}
                                defaultRatio={0.0065}
                                onChangeRatio={(v) => updateCurrentStrategyField({ grid_take_profit_pct: v })}
                              />
                              <div className="text-[10px] text-dim mt-1 leading-snug">
                                标的价格涨幅 · {currentStrategy.leverage ?? 5}x 杠杆≈保证金收益{' '}
                                {((currentStrategy.grid_take_profit_pct ?? 0.0065) * (currentStrategy.leverage ?? 5) * 100).toFixed(1)}%
                              </div>
                            </div>
                          )}

                          {isRevLikeGrid && (
                            <div>
                              <label className="font-bold text-main block mb-2">
                                组移动止盈回撤百分比 (%)
                              </label>
                              <PercentNumberInput
                                step="0.05"
                                valueRatio={currentStrategy.rev_trail_retracement_pct ?? 0.008}
                                defaultRatio={0.008}
                                onChangeRatio={(v) =>
                                  updateCurrentStrategyField({ rev_trail_retracement_pct: v })
                                }
                              />
                              <div className="text-[10px] text-dim mt-1 leading-snug">
                                激活移动止盈后从极值回撤该比例（且不破组加权保底价）即 100% 全平
                              </div>
                            </div>
                          )}

                          {showRangeInput && !isManualDirGrid && (
                            <div>
                              <label className="font-bold text-main block mb-2">
                                {isTrendGrid || isRevLikeGrid ? '空仓自动重锚触发跨度 ±(%)' : '铺网区间总跨度 ±(%)'}
                              </label>
                              <PercentNumberInput
                                step="0.1"
                                valueRatio={currentStrategy.grid_range_pct}
                                defaultRatio={0.05}
                                onChangeRatio={(v) => updateGridParamWithLinkage('grid_range_pct', v)}
                              />
                              {showMrRangeFittingButtons ? (
                                <div className="flex flex-wrap items-center gap-1.5 mt-1.5">
                                  <button
                                    type="button"
                                    onClick={() => updateCurrentStrategyField({ grid_levels: fitLevelsByRange })}
                                    className="px-2 py-0.5 rounded-full surface-subtle text-[10px] font-semibold text-sub hover:text-main transition"
                                  >
                                    按步长适配层数→{fitLevelsByRange}层
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      updateCurrentStrategyField({
                                        grid_step_pct: fitStepByRange,
                                        grid_take_profit_pct: Number(
                                          Math.max(
                                            Number(currentStrategy.grid_take_profit_pct ?? 0.0065),
                                            fitStepByRange + 0.0005
                                          ).toFixed(6)
                                        ),
                                      })
                                    }
                                    className="px-2 py-0.5 rounded-full surface-subtle text-[10px] font-semibold text-sub hover:text-main transition"
                                  >
                                    按层数适配步长→{(fitStepByRange * 100).toFixed(2)}%
                                  </button>
                                </div>
                              ) : (
                                <div className="text-[10px] text-dim mt-1 leading-snug">
                                  空仓偏离中枢超过该跨度时自动重锚，不裁切顺势追单层数
                                </div>
                              )}
                            </div>
                          )}

                          <div>
                            <label className="font-bold text-main block mb-2">
                              {isRevLikeGrid
                                ? `全局止损距离 (% · 最末档 S${gridDiag.n}下方 / L${gridDiag.n}上方)`
                                : isTrendGrid
                                ? '首格硬止损 (% · 相对开仓价)'
                                : '破网硬止损上限 (% · 相对中枢价)'}
                            </label>
                            <PercentNumberInput
                              step="0.2"
                              valueRatio={currentStrategy.grid_stop_loss_pct}
                              defaultRatio={isRevLikeGrid ? 0.038 : isTrendGrid ? 0.03 : 0.038}
                              onChangeRatio={(v) => updateGridParamWithLinkage('grid_stop_loss_pct', v)}
                            />
                            <div className="text-[10px] text-amber-600 dark:text-amber-300 mt-1 leading-snug">
                              {isManualDirGrid
                                ? `触发时 100% 清空在途槽位并自动暂停待命，等待手动再次点击开多/开空（${currentStrategy.leverage ?? 5}x 杠杆外推幅度≈${gridDiag.slRoePct.toFixed(1)}%）`
                                : isReverseGrid
                                ? `触发时 100% 清空在途槽位并进入 ${currentStrategy.rev_sl_cooldown_min ?? 120} 分钟止损冷却（${currentStrategy.leverage ?? 5}x 杠杆外推幅度≈${gridDiag.slRoePct.toFixed(1)}%）`
                                : `当前 ${currentStrategy.leverage ?? 5}x 杠杆 → 保证金止损 ≈ ${gridDiag.slRoePct.toFixed(1)}%（如欲控制保证金止损 15%，此处设 ${(15 / Math.max(1, currentStrategy.leverage ?? 5)).toFixed(2)}%）`}
                            </div>
                          </div>

                          <div>
                            <label className="font-bold text-main block mb-2">OKX 条件止损触发价类型</label>
                            <select
                              value={currentStrategy.sl_trigger_px_type || 'mark'}
                              onChange={(e) => updateCurrentStrategyField({ sl_trigger_px_type: e.target.value })}
                              className="w-full rounded-xl surface-subtle px-3 py-2.5 text-xs font-semibold text-main outline-none"
                            >
                              <option value="mark">标记价 Mark（推荐 · 防单所插针误扫止损）</option>
                              <option value="last">最新成交价 Last（更贴近盘口瞬时价）</option>
                            </select>
                          </div>

                          <div>
                            <label className="font-bold text-main block mb-2">IOC 容忍滑点上限 (%)</label>
                            <PercentNumberInput
                              step="0.01"
                              valueRatio={currentStrategy.slippage_pct}
                              defaultRatio={0.0005}
                              onChangeRatio={(v) => updateCurrentStrategyField({ slippage_pct: v })}
                            />
                          </div>
                        </div>

                        {/* Live Risk, Thinnest-Leg & Per-Level Preview Panel */}
                        <div className="rounded-2xl border border-line surface-subtle p-3.5 sm:p-4 space-y-3 text-xs">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="font-bold text-main flex items-center gap-1.5">
                              <BarChart2 className="w-3.5 h-3.5 shrink-0 text-sub" strokeWidth={1.75} />
                              <span>实时风险、最薄层门槛与逐层铺网预览</span>
                            </div>
                            {gridDiag.alerts.length === 0 ? (
                              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
                                <Check className="w-3 h-3 shrink-0" strokeWidth={2} />
                                <span>参数逻辑校验全部通过</span>
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-rose-500/15 text-rose-600 dark:text-rose-400">
                                <AlertTriangle className="w-3 h-3 shrink-0" strokeWidth={2} />
                                <span>发现 {gridDiag.alerts.length} 项参数冲突/风险</span>
                              </span>
                            )}
                          </div>

                          {gridDiag.alerts.length > 0 && (
                            <div className="space-y-1.5">
                              {gridDiag.alerts.map((al, idx) => (
                                <div
                                  key={idx}
                                  className={`flex items-start gap-1.5 px-3 py-1.5 rounded-xl text-[11px] font-medium ${
                                    al.severity === 'error'
                                      ? 'bg-rose-500/10 text-rose-600 dark:text-rose-300 border border-rose-500/25'
                                      : 'bg-amber-500/10 text-amber-700 dark:text-amber-300 border border-amber-500/25'
                                  }`}
                                >
                                  {al.severity === 'error' ? (
                                    <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" strokeWidth={1.75} />
                                  ) : (
                                    <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" strokeWidth={1.75} />
                                  )}
                                  <span>{al.msg}</span>
                                </div>
                              ))}
                            </div>
                          )}

                          <div className="grid grid-cols-2 md:grid-cols-4 gap-2.5">
                            <div className="rounded-xl surface-card px-3 py-2.5 min-w-0">
                              <div className="text-[10px] text-dim leading-snug break-words">单边满格名义 / 保证金</div>
                              <div className="font-mono font-bold text-main mt-0.5 break-words leading-tight">
                                {gridDiag.sideBudget.toFixed(0)}U / {gridDiag.sideMargin.toFixed(1)}U
                              </div>
                            </div>
                            <div className="rounded-xl surface-card px-3 py-2.5 min-w-0">
                              <div className="text-[10px] text-dim leading-snug break-words">
                                {isTrendGrid ? '首格死区 vs 满网追单跨度' : '覆盖半径 vs 区间边界'}
                              </div>
                              <div className="font-mono font-bold text-main mt-0.5 break-words leading-tight">
                                {isTrendGrid
                                  ? `±${((currentStrategy.trend_dead_zone_mult ?? 1.25) * gridDiag.step * 100).toFixed(2)}% / ±${(((currentStrategy.trend_dead_zone_mult ?? 1.25) + Math.max(0, gridDiag.n - 1)) * gridDiag.step * 100).toFixed(2)}%`
                                  : `±${(gridDiag.totalSpan * 100).toFixed(2)}% / ±${(gridDiag.rng * 100).toFixed(1)}%`}
                              </div>
                            </div>
                            <div className="rounded-xl surface-card px-3 py-2.5 min-w-0">
                              <div className="text-[10px] text-dim leading-snug break-words">最坏单边满格硬止损估算</div>
                              <div className="font-mono font-bold text-rose-600 dark:text-rose-400 mt-0.5 break-words leading-tight">
                                ≈ -{gridDiag.worstSlLossUsdt.toFixed(2)} USDT
                              </div>
                            </div>
                            <div className="rounded-xl surface-card px-3 py-2.5 min-w-0">
                              <div className="text-[10px] text-dim leading-snug break-words">
                                最薄单层 ({gridDiag.thinnestLeg.slot}) vs OKX最小额
                              </div>
                              <div
                                className={`font-mono font-bold mt-0.5 break-words leading-tight ${
                                  gridDiag.okxMinNotional > 0 && gridDiag.thinnestLeg.usdt < gridDiag.okxMinNotional * 1.02
                                    ? 'text-rose-600 dark:text-rose-400'
                                    : 'text-emerald-600 dark:text-emerald-400'
                                }`}
                              >
                                {gridDiag.thinnestLeg.usdt.toFixed(1)}U /{' '}
                                {gridDiag.okxMinNotional > 0 ? `${gridDiag.okxMinNotional.toFixed(2)}U` : '待行情'}
                              </div>
                            </div>
                          </div>

                          <div className="flex flex-wrap gap-1.5 pt-0.5">
                            {gridDiag.legs.slice(0, 12).map((lg) => (
                              <span
                                key={lg.slot}
                                className={`px-2.5 py-1 rounded-full font-mono text-[11px] font-semibold ${
                                  lg.belowMin || lg.clippedInMr
                                    ? 'bg-rose-500/15 text-rose-600 dark:text-rose-300 border border-rose-500/30'
                                    : 'surface-card text-main border border-line'
                                }`}
                              >
                                {lg.slot}: {lg.usdt.toFixed(1)}U
                                {isRevLikeGrid || (isTrendGrid && (currentStrategy.trend_pyramid_decay ?? true))
                                  ? ` (${lg.weightPct}%)`
                                  : ` (±${(lg.mrDistPct * 100).toFixed(2)}%)`}
                                {lg.clippedInMr ? ' [被裁切]' : lg.belowMin ? ' [不足最小额]' : ''}
                              </span>
                            ))}
                            {gridDiag.legs.length > 12 && (
                              <span className="px-2 py-1 text-[11px] text-dim">
                                ...共 {gridDiag.legs.length} 个有效槽位
                              </span>
                            )}
                          </div>
                        </div>

                        {/* Reverse Oscillating & Manual Directional Grid Shared Customizable Parameters Panel */}
                        {isRevLikeGrid && (() => {
                          const revN = Math.max(1, Math.min(30, Math.round(Number(currentStrategy.grid_levels ?? 5) || 5)));
                          const curLPcts = parseLevelPctArray(
                            currentStrategy.rev_l_pcts,
                            revN,
                            DEFAULT_REV_L_PCTS,
                            1
                          );
                          const curSPcts = parseLevelPctArray(
                            currentStrategy.rev_s_pcts,
                            revN,
                            DEFAULT_REV_S_PCTS,
                            0
                          );
                          const rawTrigVal = Number(currentStrategy.rev_trail_start_level ?? 2);
                          const effTrig = rawTrigVal <= 0 || rawTrigVal > revN ? revN : Math.round(rawTrigVal);
                          const effMaxMode =
                            effTrig >= revN ? 'TRAIL_ONLY' : currentStrategy.rev_max_level_mode || 'CAP_TP';
                          const rawBeVal =
                            currentStrategy.rev_breakeven_start_level === undefined ||
                            currentStrategy.rev_breakeven_start_level === null
                              ? 2
                              : Number(currentStrategy.rev_breakeven_start_level);
                          const effBeLvl = rawBeVal <= 0 ? 0 : Math.min(revN, Math.round(rawBeVal));

                          const updateLevelPctAt = (fieldKey, curArr, idx, nextNum, minZeroIdx = 0) => {
                            const updated = [...curArr];
                            const safeVal = Math.max(
                              idx === 0 ? minZeroIdx : 0,
                              Math.min(1000, Number.isFinite(nextNum) ? Number(nextNum.toFixed(1)) : 0)
                            );
                            updated[idx] = safeVal;
                            updateCurrentStrategyField({ [fieldKey]: updated.join(',') });
                          };

                          return (
                            <div className="p-4 rounded-2xl border border-teal-500/25 bg-teal-500/[0.04] space-y-4 text-xs">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <div>
                                  <div className="font-bold text-main flex items-center gap-1.5">
                                    <Sliders className="w-3.5 h-3.5 shrink-0 text-teal-600 dark:text-teal-400" strokeWidth={1.75} />
                                    <span>
                                      {isManualDirGrid
                                        ? `多空方向选择自定义网格参数（与多空震荡网格共享 L1~L${revN} / S1~S${revN} · 移动止盈 / 全局保本启动档）`
                                        : `多空震荡网格自定义参数（L1~L${revN} 与 S1~S${revN} 百分比 · 移动止盈 / 全局保本启动档 · 止盈/止损冷却）`}
                                    </span>
                                  </div>
                                  <div className="text-[11px] text-dim mt-0.5">
                                    {isManualDirGrid
                                      ? '手动一键开多/开空后即按本组参数运行完整震荡补仓、顺势加仓追踪与全局保本/止损；本轮止盈或止损清零后自动暂停待命，等待您下次手动点击方向（改完后可点击上方「保存并同步参数模板至标的池」）'
                                      : '做多与做空模式完全镜像：先破 L1 锁多（或先破 S1 锁空）；支持自定义每一档仓位比例、穿过指定档位启动移动止盈与全局保本止盈，以及周期结束冷却时间'}
                                  </div>
                                </div>
                              </div>

                              {/* Row 1 & 2: Trailing Start Level, Max-Level Mode, Breakeven Start Level, Center C%, Cooldowns */}
                              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3.5">
                                <div>
                                  <label className="font-bold text-main block mb-1.5">
                                    穿过哪一档启动移动止盈
                                  </label>
                                  <select
                                    value={rawTrigVal <= 0 ? 0 : effTrig}
                                    onChange={(e) => {
                                      const v = Number(e.target.value);
                                      const patch = { rev_trail_start_level: v };
                                      if (v === 0 || v >= revN) {
                                        patch.rev_max_level_mode = 'TRAIL_ONLY';
                                      }
                                      updateCurrentStrategyField(patch);
                                    }}
                                    className="input-field font-semibold"
                                  >
                                    <option value={0}>
                                      穿过最末档 L{revN} / S{revN} 启动 (跟随顶格·不封顶)
                                    </option>
                                    {Array.from({ length: revN }, (_, i) => i + 1).map((k) => (
                                      <option key={k} value={k}>
                                        穿过第 {k} 档 (L{k} / S{k}) 启动移动止盈
                                      </option>
                                    ))}
                                  </select>
                                  <div className="text-[10px] text-dim mt-1">
                                    当前生效：穿过{' '}
                                    <span className="font-mono font-bold text-main">
                                      L{effTrig} / S{effTrig} (±{(effTrig * (currentStrategy.grid_step_pct ?? 0.006) * 100).toFixed(2)}%)
                                    </span>{' '}
                                    激活
                                  </div>
                                </div>

                                <div>
                                  <label className="font-bold text-main block mb-1.5">
                                    顶格 L{revN} / S{revN} 止盈模式
                                  </label>
                                  <select
                                    disabled={effTrig >= revN}
                                    value={effMaxMode}
                                    onChange={(e) =>
                                      updateCurrentStrategyField({ rev_max_level_mode: e.target.value })
                                    }
                                    className="input-field font-semibold disabled:opacity-60"
                                  >
                                    <option value="TRAIL_ONLY">
                                      突破顶格不封顶 · 按移动止盈回撤 100% 全平
                                    </option>
                                    <option value="CAP_TP">
                                      触及顶格 L{revN}/S{revN} 立即 100% 止盈全平
                                    </option>
                                  </select>
                                  <div className="text-[10px] text-dim mt-1">
                                    {effMaxMode === 'TRAIL_ONLY'
                                      ? `L1~L${revN} 均可建仓，利润上不封顶，回撤 ${((currentStrategy.rev_trail_retracement_pct ?? 0.008) * 100).toFixed(2)}% 全平`
                                      : `L2~L${Math.max(2, revN - 1)} 建仓，涨到 L${revN} 直接止盈清仓`}
                                  </div>
                                </div>

                                <div>
                                  <label className="font-bold text-main block mb-1.5">
                                    穿过哪一档启动全局保本止盈
                                  </label>
                                  <select
                                    value={effBeLvl}
                                    onChange={(e) =>
                                      updateCurrentStrategyField({
                                        rev_breakeven_start_level: Math.max(0, Math.min(30, Number(e.target.value) || 0)),
                                      })
                                    }
                                    className="input-field font-semibold"
                                  >
                                    <option value={0}>关闭全局保本止盈（仅按各震荡档逐格止盈）</option>
                                    {Array.from({ length: revN }, (_, i) => i + 1).map((k) => (
                                      <option key={k} value={k}>
                                        穿过第 {k} 档 (做多 S{k} / 做空 L{k}) 启动全局保本{k === 2 ? ' (默认)' : ''}
                                      </option>
                                    ))}
                                  </select>
                                  <div className="text-[10px] text-dim mt-1">
                                    {effBeLvl > 0 ? (
                                      <>
                                        当前生效：做多跌穿{' '}
                                        <span className="font-mono font-bold text-main">
                                          S{effBeLvl} (-{(effBeLvl * (currentStrategy.grid_step_pct ?? 0.008) * 100).toFixed(2)}%)
                                        </span>{' '}
                                        / 做空涨穿{' '}
                                        <span className="font-mono font-bold text-main">L{effBeLvl}</span>{' '}
                                        即切入持仓均价保本全平
                                      </>
                                    ) : (
                                      '已关闭全局保本：逆向深跌/深涨仅维持各震荡格逐格止盈，不提前保本清仓底仓'
                                    )}
                                  </div>
                                </div>

                                <div>
                                  <label className="font-bold text-main block mb-1.5">
                                    中枢 C / C&apos; 档仓位 (%)
                                  </label>
                                  <input
                                    type="number"
                                    min={0}
                                    max={1000}
                                    step={5}
                                    value={currentStrategy.rev_c_pct ?? 100}
                                    onChange={(e) =>
                                      updateCurrentStrategyField({
                                        rev_c_pct: Math.max(0, Math.min(1000, Number(e.target.value) || 0)),
                                      })
                                    }
                                    className="input-field font-mono"
                                  />
                                  <div className="text-[10px] text-dim mt-1">
                                    约 {(((currentStrategy.order_usdt ?? 100) * (currentStrategy.rev_c_pct ?? 100)) / 100).toFixed(1)}U（回踩中枢建仓，回升 L1 / 回落 S1 独立挂单止盈）
                                  </div>
                                </div>

                                {isManualDirGrid ? (
                                  <div className="sm:col-span-2 surface-card p-3 rounded-xl border border-indigo-500/25 flex items-center justify-between gap-3">
                                    <div>
                                      <div className="font-bold text-indigo-700 dark:text-indigo-300 flex items-center gap-1.5">
                                        <PauseCircle className="w-3.5 h-3.5" />
                                        <span>止盈 / 止损结束后自动暂停待命（不自动重开）</span>
                                      </div>
                                      <div className="text-[10px] text-dim mt-1 leading-relaxed">
                                        多空方向选择策略不使用自动冷却重启：无论移动止盈、顶格全平、全局保本还是全局止损结束，交易所确认清零后即自动进入暂停待命状态，直到您再次手动点击「一键开多」或「一键开空」。
                                      </div>
                                    </div>
                                  </div>
                                ) : (
                                  <>
                                    <div>
                                      <label className="font-bold text-main block mb-1.5">
                                        止盈结束冷却时间 (分钟)
                                      </label>
                                      <input
                                        type="number"
                                        min={0}
                                        max={10080}
                                        step={1}
                                        value={currentStrategy.rev_tp_cooldown_min ?? 30}
                                        onChange={(e) =>
                                          updateCurrentStrategyField({
                                            rev_tp_cooldown_min: Math.max(0, Number(e.target.value) || 0),
                                          })
                                        }
                                        className="input-field font-mono"
                                      />
                                      <div className="flex flex-wrap gap-1 mt-1">
                                        {[0, 5, 15, 30, 60].map((m) => (
                                          <button
                                            key={m}
                                            type="button"
                                            onClick={() => updateCurrentStrategyField({ rev_tp_cooldown_min: m })}
                                            className="px-1.5 py-0.5 rounded surface-card text-[10px] font-mono text-sub hover:text-main"
                                          >
                                            {m}m
                                          </button>
                                        ))}
                                      </div>
                                    </div>

                                    <div>
                                      <label className="font-bold text-main block mb-1.5">
                                        全局止损结束冷却 (分钟)
                                      </label>
                                      <input
                                        type="number"
                                        min={0}
                                        max={10080}
                                        step={5}
                                        value={currentStrategy.rev_sl_cooldown_min ?? 120}
                                        onChange={(e) =>
                                          updateCurrentStrategyField({
                                            rev_sl_cooldown_min: Math.max(0, Number(e.target.value) || 0),
                                          })
                                        }
                                        className="input-field font-mono"
                                      />
                                      <div className="flex flex-wrap gap-1 mt-1">
                                        {[15, 30, 60, 120, 180, 360].map((m) => (
                                          <button
                                            key={m}
                                            type="button"
                                            onClick={() => updateCurrentStrategyField({ rev_sl_cooldown_min: m })}
                                            className="px-1.5 py-0.5 rounded surface-card text-[10px] font-mono text-sub hover:text-main"
                                          >
                                            {m >= 60 ? `${m / 60}h` : `${m}m`}
                                          </button>
                                        ))}
                                      </div>
                                    </div>
                                  </>
                                )}
                              </div>

                              {/* Row 2: L1..Ln Trend-Side Slot Percentages */}
                              <div className="surface-card p-3.5 rounded-xl space-y-2.5">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <div>
                                    <span className="font-bold text-main">
                                      顺势方向 L1 ~ L{revN} 各档仓位百分比 (%)
                                    </span>
                                    <span className="text-[11px] text-dim ml-2">
                                      （做多为 L1 底仓 Q + L2..L{revN} 加仓；做空镜像为 S1 底仓 Q&apos; + S2..S{revN} 加空；设 0% 则该档不加仓）
                                    </span>
                                  </div>
                                  <div className="flex flex-wrap gap-1.5">
                                    <button
                                      type="button"
                                      onClick={() =>
                                        updateCurrentStrategyField({ rev_l_pcts: '100,70,40,100,0' })
                                      }
                                      className="px-2.5 py-1 rounded-full surface-subtle text-[10px] font-semibold text-sub hover:text-main"
                                    >
                                      默认配置 (100/70/40/100/0%)
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() =>
                                        updateCurrentStrategyField({ rev_l_pcts: '100,50,30,10,5' })
                                      }
                                      className="px-2.5 py-1 rounded-full surface-subtle text-[10px] font-semibold text-sub hover:text-main"
                                    >
                                      递减 (100/50/30/10/5%)
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() =>
                                        updateCurrentStrategyField({ rev_l_pcts: '100,0' })
                                      }
                                      className="px-2.5 py-1 rounded-full surface-subtle text-[10px] font-semibold text-sub hover:text-main"
                                    >
                                      仅底仓不追单 (100/0%...)
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() =>
                                        updateCurrentStrategyField({ rev_l_pcts: '100' })
                                      }
                                      className="px-2.5 py-1 rounded-full surface-subtle text-[10px] font-semibold text-sub hover:text-main"
                                    >
                                      全部 100%
                                    </button>
                                  </div>
                                </div>
                                <div className="grid grid-cols-2 sm:grid-cols-5 lg:grid-cols-10 gap-2">
                                  {curLPcts.map((pctVal, idx) => {
                                    const lvlNum = idx + 1;
                                    const isCappedTop = effMaxMode === 'CAP_TP' && lvlNum === revN && revN >= 2;
                                    return (
                                      <div key={`rev-l-${lvlNum}`} className="surface-subtle p-2 rounded-xl min-w-0">
                                        <div className="flex flex-wrap items-center justify-between gap-1 text-[10px] font-mono mb-1">
                                          <span className="font-bold text-main">
                                            {lvlNum === 1 ? 'L1(底Q)' : `L${lvlNum}`}
                                          </span>
                                          <span className="text-dim">
                                            {isCappedTop
                                              ? '顶格平'
                                              : `${(((currentStrategy.order_usdt ?? 100) * pctVal) / 100).toFixed(0)}U`}
                                          </span>
                                        </div>
                                        <input
                                          type="number"
                                          min={lvlNum === 1 ? 1 : 0}
                                          max={1000}
                                          step={5}
                                          disabled={isCappedTop}
                                          value={isCappedTop ? 0 : pctVal}
                                          onChange={(e) =>
                                            updateLevelPctAt(
                                              'rev_l_pcts',
                                              curLPcts,
                                              idx,
                                              Number(e.target.value),
                                              1
                                            )
                                          }
                                          className="w-full input-field !py-1.5 !px-2 font-mono text-xs disabled:opacity-50"
                                        />
                                      </div>
                                    );
                                  })}
                                </div>
                              </div>

                              {/* Row 3: S1..Sn Counter-Oscillation Slot Percentages */}
                              <div className="surface-card p-3.5 rounded-xl space-y-2.5">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <div>
                                    <span className="font-bold text-main">
                                      逆向震荡 S1 ~ S{revN} 各档仓位百分比 (%)
                                    </span>
                                    <span className="text-[11px] text-dim ml-2">
                                      （做多为下方 S1..S{revN} 抄底吃一格；做空镜像为上方 L1..L{revN} 反弹空吃一格）
                                    </span>
                                  </div>
                                  <div className="flex flex-wrap gap-1.5">
                                    <button
                                      type="button"
                                      onClick={() =>
                                        updateCurrentStrategyField({ rev_s_pcts: '40,40,40,40,40' })
                                      }
                                      className="px-2.5 py-1 rounded-full surface-subtle text-[10px] font-semibold text-sub hover:text-main"
                                    >
                                      默认均分 (40%×5)
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() =>
                                        updateCurrentStrategyField({ rev_s_pcts: '100,100,50,30,20' })
                                      }
                                      className="px-2.5 py-1 rounded-full surface-subtle text-[10px] font-semibold text-sub hover:text-main"
                                    >
                                      递减 (100/100/50/30/20%)
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() =>
                                        updateCurrentStrategyField({ rev_s_pcts: '100' })
                                      }
                                      className="px-2.5 py-1 rounded-full surface-subtle text-[10px] font-semibold text-sub hover:text-main"
                                    >
                                      全部 100%
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() =>
                                        updateCurrentStrategyField({ rev_s_pcts: '100,50,30,20,10' })
                                      }
                                      className="px-2.5 py-1 rounded-full surface-subtle text-[10px] font-semibold text-sub hover:text-main"
                                    >
                                      保守递减 (100/50/30/20/10%)
                                    </button>
                                  </div>
                                </div>
                                <div className="grid grid-cols-2 sm:grid-cols-5 lg:grid-cols-10 gap-2">
                                  {curSPcts.map((pctVal, idx) => {
                                    const lvlNum = idx + 1;
                                    return (
                                      <div key={`rev-s-${lvlNum}`} className="surface-subtle p-2 rounded-xl min-w-0">
                                        <div className="flex flex-wrap items-center justify-between gap-1 text-[10px] font-mono mb-1">
                                          <span className="font-bold text-main">S{lvlNum}</span>
                                          <span className="text-dim">
                                            {(((currentStrategy.order_usdt ?? 100) * pctVal) / 100).toFixed(0)}U
                                          </span>
                                        </div>
                                        <input
                                          type="number"
                                          min={0}
                                          max={1000}
                                          step={5}
                                          value={pctVal}
                                          onChange={(e) =>
                                            updateLevelPctAt(
                                              'rev_s_pcts',
                                              curSPcts,
                                              idx,
                                              Number(e.target.value),
                                              0
                                            )
                                          }
                                          className="w-full input-field !py-1.5 !px-2 font-mono text-xs"
                                        />
                                      </div>
                                    );
                                  })}
                                </div>
                              </div>
                            </div>
                          );
                        })()}

                        {/* Trend Breakout Dedicated Parameters (Only Effective Fields for TREND_GRID) */}
                        {isTrendGrid && (
                          <div className="p-4 rounded-2xl border border-violet-500/25 bg-violet-500/[0.04] space-y-4 text-xs">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div>
                                <div className="font-bold text-main flex items-center gap-1.5">
                                  <TrendingUp className="w-3.5 h-3.5 shrink-0 text-violet-500" strokeWidth={1.75} />
                                  <span>顺势突破网格专属参数（死区确认 · 递减金字塔 · 移动追踪止盈）</span>
                                </div>
                                <div className="text-[11px] text-dim mt-0.5">
                                  取消固定止盈封顶，使用移动追踪止盈一键全平盈利槽位；多格加仓达到净盈后自动将全部仓位止损上移至组合保本线
                                </div>
                              </div>
                            </div>

                            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3.5">
                              <div>
                                <label className="font-bold text-main block mb-1.5">首格缓冲死区倍数 (×间距)</label>
                                <input
                                  type="number"
                                  step="0.25"
                                  min={0.5}
                                  max={10}
                                  value={currentStrategy.trend_dead_zone_mult ?? 1.25}
                                  onChange={(e) =>
                                    updateCurrentStrategyField({ trend_dead_zone_mult: Number(e.target.value) })
                                  }
                                  className="input-field font-mono"
                                />
                                <div className="text-[10px] text-dim mt-1 leading-snug">
                                  L1 ≥ 中枢 ±{(
                                    (currentStrategy.trend_dead_zone_mult ?? 1.25) *
                                    (currentStrategy.grid_step_pct ?? 0.008) *
                                    100
                                  ).toFixed(2)}%，过滤盘整假突破（默认 1.25x）
                                </div>
                              </div>

                              <div>
                                <label className="font-bold text-main block mb-1.5">移动追踪回撤倍数 (×间距)</label>
                                <input
                                  type="number"
                                  step="0.1"
                                  min={0.3}
                                  max={10}
                                  value={currentStrategy.trend_trailing_mult ?? 1.25}
                                  onChange={(e) =>
                                    updateCurrentStrategyField({ trend_trailing_mult: Number(e.target.value) })
                                  }
                                  className="input-field font-mono"
                                />
                                <div className="text-[10px] text-dim mt-1 leading-snug">
                                  极值回撤 {(
                                    (currentStrategy.trend_trailing_mult ?? 1.25) *
                                    (currentStrategy.grid_step_pct ?? 0.008) *
                                    100
                                  ).toFixed(2)}% 全平盈利槽（内置组合均价 25% 锁利保护 · 默认 1.25x）
                                </div>
                              </div>

                              <div>
                                <label className="font-bold text-main block mb-1.5">布林带突破检测 K 线周期</label>
                                <select
                                  value={currentStrategy.bbw_timeframe || '15m'}
                                  onChange={(e) => updateCurrentStrategyField({ bbw_timeframe: e.target.value })}
                                  className="input-field font-semibold"
                                >
                                  <option value="15m">15 分钟 (15m · 灵敏)</option>
                                  <option value="1H">1 小时 (1H · 稳健)</option>
                                </select>
                              </div>
                            </div>

                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                              <label className="surface-card p-3.5 rounded-xl flex items-center justify-between gap-3 cursor-pointer">
                                <div>
                                  <div className="text-xs font-bold text-main">递减金字塔仓位（底仓最重）</div>
                                  <div className="text-[11px] text-dim mt-0.5">
                                    3层按 50% / 30% / 20%（5层按 30%/24%/19%/15%/12%）分配总预算，降低持仓均价
                                  </div>
                                </div>
                                <input
                                  type="checkbox"
                                  checked={Boolean(currentStrategy.trend_pyramid_decay ?? true)}
                                  onChange={(e) =>
                                    updateCurrentStrategyField({ trend_pyramid_decay: e.target.checked })
                                  }
                                  className="w-4 h-4 accent-[#0f1419]"
                                />
                              </label>
                              <label className="surface-card p-3.5 rounded-xl flex items-center justify-between gap-3 cursor-pointer">
                                <div>
                                  <div className="text-xs font-bold text-main">首格结合布林带上/下轨自适应确认</div>
                                  <div className="text-[11px] text-dim mt-0.5">
                                    结合 {currentStrategy.bbw_timeframe || '15m'} 布林带宽度自适应收敛过宽死区并对齐上/下轨突破位，避免低波行情长期难触发
                                  </div>
                                </div>
                                <input
                                  type="checkbox"
                                  checked={Boolean(currentStrategy.trend_use_bb_breakout ?? true)}
                                  onChange={(e) =>
                                    updateCurrentStrategyField({ trend_use_bb_breakout: e.target.checked })
                                  }
                                  className="w-4 h-4 accent-[#0f1419]"
                                />
                              </label>
                            </div>
                          </div>
                        )}

                        <div
                          className={`grid grid-cols-1 ${
                            gridToggleOptions.length >= 3 ? 'sm:grid-cols-3' : 'sm:grid-cols-2'
                          } gap-3 pt-2`}
                        >
                          {gridToggleOptions.map((opt) => (
                            <label
                              key={opt.field}
                              className="surface-subtle p-4 flex items-center justify-between gap-3 cursor-pointer"
                            >
                              <div>
                                <div className="text-xs font-bold text-main">{opt.title}</div>
                                <div className="text-[11px] text-dim mt-0.5">{opt.desc}</div>
                              </div>
                              <input
                                type="checkbox"
                                checked={Boolean(currentStrategy[opt.field])}
                                onChange={(e) => updateCurrentStrategyField({ [opt.field]: e.target.checked })}
                                className="w-4 h-4 accent-[#0f1419]"
                              />
                            </label>
                          ))}
                        </div>

                        {snapshot.telemetry?.[currentStrategy.symbol]?.grid && (() => {
                          const gSnap = snapshot.telemetry[currentStrategy.symbol].grid;
                          const isTrendActive = gSnap.active_grid_mode === 'TREND_BREAKOUT';
                          const isReverseOscActive = gSnap.active_grid_mode === 'REVERSE_OSCILLATING';
                          const gridPrec = Math.min(
                            12,
                            Math.max(0, Math.round(Number(currentStrategy.price_precision ?? 4) || 4))
                          );
                          return (
                            <div className="surface-subtle p-4 space-y-3 text-xs">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="font-bold text-main">
                                    实时网格档位分布（中枢价:{' '}
                                    <span className="font-mono">
                                      {Number(gSnap.center_price || 0).toFixed(gridPrec)}
                                    </span>
                                    ）
                                  </span>
                                  <span
                                    className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                                      isManualDirGrid
                                        ? 'bg-indigo-500/15 text-indigo-600 dark:text-indigo-300'
                                        : isTrendActive
                                        ? 'bg-violet-500/15 text-violet-600 dark:text-violet-300'
                                        : isReverseOscActive
                                        ? 'bg-teal-500/15 text-teal-600 dark:text-teal-300'
                                        : 'bg-sky-500/15 text-sky-600 dark:text-sky-400'
                                    }`}
                                  >
                                    {isManualDirGrid
                                      ? gSnap.locked_mode === 'LONG'
                                        ? '当前激活：多空方向选择 · 做多运行中'
                                        : gSnap.locked_mode === 'SHORT'
                                        ? '当前激活：多空方向选择 · 做空运行中'
                                        : '当前状态：多空方向选择 · 暂停待命'
                                      : isTrendActive
                                      ? '当前激活：顺势突破模式'
                                      : isReverseOscActive
                                      ? '当前激活：多空震荡模式 (跌破空/涨破多)'
                                      : '当前激活：传统震荡模式'}
                                  </span>
                                  {gSnap.bbw_pct !== null && gSnap.bbw_pct !== undefined && isTrendGrid && (
                                    <span className="px-2 py-0.5 rounded-full text-[10px] font-mono bg-amber-500/15 text-amber-700 dark:text-amber-300">
                                      {gSnap.bbw_timeframe || currentStrategy.bbw_timeframe || '15m'} BBW{' '}
                                      {Number(gSnap.bbw_pct).toFixed(2)}% · 历史分位 {Number(gSnap.bbw_percentile).toFixed(1)}%
                                    </span>
                                  )}
                                  {gSnap.trend_bias && (
                                    <span
                                      className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                                        isManualDirGrid
                                          ? 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-300'
                                          : isReverseOscActive
                                          ? 'bg-teal-500/15 text-teal-700 dark:text-teal-300'
                                          : isLongShortGrid
                                          ? 'bg-sky-500/15 text-sky-700 dark:text-sky-300'
                                          : isTrendGrid
                                          ? 'bg-violet-500/15 text-violet-700 dark:text-violet-300'
                                          : 'bg-slate-500/15 text-slate-600 dark:text-slate-300'
                                      }`}
                                    >
                                      {isManualDirGrid
                                        ? '手动方向选择 · 止盈/止损后自动暂停待命'
                                        : isReverseOscActive
                                        ? '多空双向网格套利 · 涨破多/跌破空均生效'
                                        : isLongShortGrid
                                        ? '传统震荡双向网格 · 跌破接多/涨破开空均生效'
                                        : '顺势突破双向追单 · 涨破追多/跌破追空均生效'}
                                    </span>
                                  )}
                                </div>
                                <button
                                  type="button"
                                  disabled={recenteringSymbol === currentStrategy.symbol}
                                  onClick={() => handleRecenterGrid(currentStrategy.symbol)}
                                  className="btn-soft-pill px-3 py-1 text-[11px] disabled:opacity-60"
                                >
                                  <RefreshCw
                                    className={`w-3 h-3 ${recenteringSymbol === currentStrategy.symbol ? 'animate-spin' : ''}`}
                                    strokeWidth={1.75}
                                  />
                                  <span>{recenteringSymbol === currentStrategy.symbol ? '重锚中...' : '重锚网格中枢'}</span>
                                </button>
                              </div>
                              {gSnap.regime_reason && (
                                <div className="flex flex-wrap items-center gap-2 text-[11px] text-dim">
                                  <span>{gSnap.regime_reason}</span>
                                  {isReverseOscActive &&
                                    gSnap.cycle_phase === 'COOLDOWN' &&
                                    Number(gSnap.restart_cooldown_rem_sec || 0) > 0 && (
                                      <span className="px-2 py-0.5 rounded-full font-mono text-[10px] font-semibold bg-amber-500/15 text-amber-700 dark:text-amber-300">
                                        剩余冷却 {Math.ceil(Number(gSnap.restart_cooldown_rem_sec) / 60)} 分钟
                                      </span>
                                    )}
                                </div>
                              )}
                              {isTrendActive &&
                                (Number(gSnap.long_trail_stop_price || 0) > 0 ||
                                  Number(gSnap.short_trail_stop_price || 0) > 0) && (
                                  <div className="flex flex-wrap items-center gap-3 text-[11px] font-mono">
                                    {Number(gSnap.long_trail_stop_price || 0) > 0 && (
                                      <span className="text-teal-600 dark:text-teal-400 font-semibold">
                                        多头峰值 {Number(gSnap.long_peak_price).toFixed(gridPrec)} → 移动追踪止盈线{' '}
                                        {Number(gSnap.long_trail_stop_price).toFixed(gridPrec)}
                                      </span>
                                    )}
                                    {Number(gSnap.short_trail_stop_price || 0) > 0 && (
                                      <span className="text-teal-600 dark:text-teal-400 font-semibold">
                                        空头低点 {Number(gSnap.short_trough_price).toFixed(gridPrec)} → 移动追踪止盈线{' '}
                                        {Number(gSnap.short_trail_stop_price).toFixed(gridPrec)}
                                      </span>
                                    )}
                                  </div>
                                )}
                              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-5 gap-2 font-mono text-[11px]">
                                {(gSnap.levels || []).map((lv) => (
                                  <div
                                    key={lv.slot_id}
                                    className={`p-2.5 rounded-xl border min-w-0 ${
                                      lv.status === 'OPEN'
                                        ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-700 dark:text-emerald-300'
                                        : lv.side === 'LONG'
                                        ? 'surface-card border-line text-main'
                                        : 'surface-card border-line text-sub'
                                    }`}
                                  >
                                    <div className="flex flex-wrap items-center justify-between gap-1 font-bold">
                                      <span>
                                        {lv.slot_id} ({lv.side === 'LONG' ? '多' : '空'})
                                      </span>
                                      <span>{lv.status}</span>
                                    </div>
                                    <div className="text-[10px] mt-1 break-words tabular-nums">
                                      触发 {Number(lv.trigger_price).toFixed(gridPrec)}
                                    </div>
                                    {isTrendActive ? (
                                      <>
                                        <div className="text-[10px] text-rose-500 break-words tabular-nums">
                                          止损 {Number(lv.sl_price || 0).toFixed(gridPrec)}
                                        </div>
                                        <div className="text-[10px] text-dim break-words tabular-nums">
                                          仓位 {Number(lv.order_usdt || 0).toFixed(1)}U ({Number(lv.weight_pct || 0).toFixed(0)}%)
                                        </div>
                                      </>
                                    ) : isReverseOscActive ? (
                                      <>
                                        <div className="text-[10px] text-emerald-600 dark:text-emerald-400 break-words tabular-nums">
                                          止盈{' '}
                                          {Number(lv.tp_price || 0) > 0
                                            ? Number(lv.tp_price).toFixed(gridPrec)
                                            : '组追踪/顶格'}
                                        </div>
                                        <div className="text-[10px] text-rose-500 break-words tabular-nums">
                                          止损 {Number(lv.sl_price || 0).toFixed(gridPrec)}
                                        </div>
                                        <div className="text-[10px] text-dim break-words tabular-nums">
                                          仓位 {Number(lv.order_usdt || 0).toFixed(1)}U ({Number(lv.weight_pct || 0).toFixed(0)}%)
                                        </div>
                                        {lv.status === 'IDLE' && lv.armed === false && (
                                          <div className="text-[9px] font-sans text-amber-600 dark:text-amber-300 mt-0.5">
                                            {lv.side === 'LONG' ? '待回踩重装' : '待反弹重装'}
                                          </div>
                                        )}
                                      </>
                                    ) : (
                                      <div className="text-[10px] text-dim break-words tabular-nums">
                                        止盈 {Number(lv.tp_price).toFixed(gridPrec)}
                                      </div>
                                    )}
                                    {(lv.maker_tp_live || lv.cond_sl_live) && (
                                      <div className="flex flex-wrap gap-1 mt-1 font-sans">
                                        {lv.maker_tp_live && (
                                          <span className="px-1.5 py-0.2 rounded text-[9px] bg-emerald-500/20 text-emerald-700 dark:text-emerald-300">
                                            Maker止盈
                                          </span>
                                        )}
                                        {lv.cond_sl_live && (
                                          <span className="px-1.5 py-0.2 rounded text-[9px] bg-amber-500/20 text-amber-700 dark:text-amber-300">
                                            条件止损
                                          </span>
                                        )}
                                      </div>
                                    )}
                                  </div>
                                ))}
                              </div>
                            </div>
                          );
                        })()}
                      </>
                      );
                    })() : (
                      <>
                        {/* Lead-Lag 9 Numeric Parameters Grid */}
                        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4 text-xs">
                          <div>
                            <label className="font-bold text-main block mb-2">单笔名义金额 ({curQuoteCcy})</label>
                            <input
                              type="number"
                              value={currentStrategy.order_usdt ?? 300}
                              onChange={(e) => updateCurrentStrategyField({ order_usdt: Number(e.target.value) })}
                              className="input-field font-mono"
                            />
                          </div>

                          <div>
                            <label className="font-bold text-main block mb-2">
                              {curIsUsdEquity ? '账户倍数 (美股现金默认 1x)' : '合约杠杆倍数'}
                            </label>
                            <input
                              type="number"
                              value={currentStrategy.leverage ?? (curIsUsdEquity ? 1 : 5)}
                              onChange={(e) => updateCurrentStrategyField({ leverage: Number(e.target.value) })}
                              className="input-field font-mono"
                            />
                          </div>

                          <div>
                            <label className="font-bold text-main block mb-2">脉冲检测窗口 (毫秒)</label>
                            <input
                              type="number"
                              value={currentStrategy.window_ms ?? 150}
                              onChange={(e) => updateCurrentStrategyField({ window_ms: Number(e.target.value) })}
                              className="input-field font-mono"
                            />
                          </div>

                          <div>
                            <label className="font-bold text-main block mb-2">最小脉冲幅度 (%)</label>
                            <PercentNumberInput
                              step="0.05"
                              valueRatio={currentStrategy.min_jump_pct}
                              defaultRatio={0.006}
                              onChangeRatio={(v) => updateCurrentStrategyField({ min_jump_pct: v })}
                            />
                          </div>

                          <div>
                            <label className="font-bold text-main block mb-2">扣费目标净止盈 (%)</label>
                            <PercentNumberInput
                              step="0.05"
                              valueRatio={currentStrategy.take_profit_pct}
                              defaultRatio={0.0025}
                              onChangeRatio={(v) => updateCurrentStrategyField({ take_profit_pct: v })}
                            />
                          </div>

                          <div>
                            <label className="font-bold text-main block mb-2">最大硬性止损 (%)</label>
                            <PercentNumberInput
                              step="0.05"
                              valueRatio={currentStrategy.stop_loss_pct}
                              defaultRatio={0.0035}
                              onChangeRatio={(v) => updateCurrentStrategyField({ stop_loss_pct: v })}
                            />
                          </div>

                          <div>
                            <label className="font-bold text-main block mb-2">最长持仓限时 (毫秒)</label>
                            <input
                              type="number"
                              step="100"
                              value={currentStrategy.max_hold_ms ?? 1500}
                              onChange={(e) => updateCurrentStrategyField({ max_hold_ms: Number(e.target.value) })}
                              className="input-field font-mono"
                            />
                          </div>

                          <div>
                            <label className="font-bold text-main block mb-2">OKX 条件止损触发价类型</label>
                            <select
                              value={currentStrategy.sl_trigger_px_type || 'mark'}
                              onChange={(e) => updateCurrentStrategyField({ sl_trigger_px_type: e.target.value })}
                              className="w-full rounded-xl surface-subtle px-3 py-2.5 text-xs font-semibold text-main outline-none"
                            >
                              <option value="mark">标记价 Mark（推荐 · 防单所插针误扫止损）</option>
                              <option value="last">最新成交价 Last（更贴近盘口瞬时价）</option>
                            </select>
                          </div>

                          <div>
                            <label className="font-bold text-main block mb-2">IOC 容忍滑点上限 (%)</label>
                            <PercentNumberInput
                              step="0.01"
                              valueRatio={currentStrategy.slippage_pct}
                              defaultRatio={0.0005}
                              onChangeRatio={(v) => updateCurrentStrategyField({ slippage_pct: v })}
                            />
                          </div>

                          <div>
                            <label className="font-bold text-main block mb-2">从所滞后确认上限 (%)</label>
                            <PercentNumberInput
                              step="0.02"
                              valueRatio={currentStrategy.lag_confirm_max_pct}
                              defaultRatio={0.001}
                              onChangeRatio={(v) => updateCurrentStrategyField({ lag_confirm_max_pct: v })}
                            />
                          </div>

                          {Boolean(currentStrategy.trailing_stop_enabled) && (
                            <div>
                              <label className="font-bold text-main block mb-2">移动追踪止盈回撤阈值 (%)</label>
                              <PercentNumberInput
                                step="0.01"
                                valueRatio={currentStrategy.trailing_retracement_pct}
                                defaultRatio={0.0008}
                                onChangeRatio={(v) => updateCurrentStrategyField({ trailing_retracement_pct: v })}
                              />
                            </div>
                          )}
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2">
                          {[
                            {
                              field: 'is_running',
                              title: '启用该合约实时脉冲监控',
                              desc: '关闭后暂停该合约的新信号触发',
                            },
                            {
                              field: 'use_post_only_tp',
                              title: '开仓即挂被动限价止盈单 (Post-Only)',
                              desc: '优先享受 Maker 低费率平仓',
                            },
                            {
                              field: 'trailing_stop_enabled',
                              title: '启用移动追踪止盈',
                              desc: '达到止盈阈值后跟随锁定利润',
                            },
                            {
                              field: 'require_volume_confirm',
                              title: '微观价格与成交量同向确认',
                              desc: '过滤无量虚晃假突破脉冲',
                            },
                          ].map((opt) => (
                            <label
                              key={opt.field}
                              className="surface-subtle p-4 flex items-center justify-between gap-3 cursor-pointer"
                            >
                              <div>
                                <div className="text-xs font-bold text-main">{opt.title}</div>
                                <div className="text-[11px] text-dim mt-0.5">{opt.desc}</div>
                              </div>
                              <input
                                type="checkbox"
                                checked={Boolean(currentStrategy[opt.field])}
                                onChange={(e) => updateCurrentStrategyField({ [opt.field]: e.target.checked })}
                                className="w-4 h-4 accent-[#0f1419]"
                              />
                            </label>
                          ))}
                        </div>
                      </>
                    )}

                    {/* Sticky Bottom Save / Discard Action Bar when Draft Has Unsaved Edits */}
                    {hasUnsavedStrategyChanges && (
                      <div className="sticky bottom-16 lg:bottom-4 z-20 p-3 sm:p-3.5 rounded-2xl surface-card border border-amber-500/45 shadow-lg flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5">
                        <div className="flex items-center gap-2 text-xs min-w-0">
                          <span className="w-2 h-2 rounded-full bg-amber-500 animate-pulse shrink-0" />
                          <span className="font-bold text-main shrink-0">
                            {currentStrategy.symbol.replace(':USDT', '')} 有 {unsavedDiffLabels.length} 项修改未保存
                          </span>
                          <span className="text-dim truncate hidden md:inline">
                            （{unsavedDiffLabels.slice(0, 5).join('、')}
                            {unsavedDiffLabels.length > 5 ? '…' : ''} · 实盘仍按原参数运行）
                          </span>
                        </div>
                        <div className="flex items-center justify-end gap-2 shrink-0">
                          <button
                            type="button"
                            onClick={handleDiscardStrategyDraft}
                            className="btn-soft-pill px-4 py-2 text-xs text-sub hover:text-main"
                          >
                            还原已保存参数
                          </button>
                          <button
                            type="button"
                            disabled={savingSymbol}
                            onClick={() => handleSaveSymbol(currentStrategy)}
                            className="btn-primary-pill px-5 py-2 text-xs disabled:opacity-60"
                          >
                            {savingSymbol ? '保存中...' : '保存并应用到实盘'}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                  );
                })() : (
                  <div className="py-10 px-4 sm:px-6 flex flex-col items-center justify-center text-center space-y-4">
                    <div className="icon-box w-14 h-14">
                      <ActiveTabIcon className="w-6 h-6 text-main" strokeWidth={1.8} />
                    </div>
                    <div className="space-y-1 max-w-md">
                      <div className="text-base font-bold text-main">
                        {tabStrategies.length === 0
                          ? `开始配置「${activeTabMeta.label}」`
                          : '请在左侧点击任意标的调整参数'}
                      </div>
                      <p className="text-xs text-dim leading-relaxed">{activeTabMeta.desc}</p>
                    </div>
                    {tabStrategies.length === 0 && (
                      <div className="w-full max-w-lg surface-subtle p-4 rounded-2xl space-y-2.5 text-left">
                        <div className="text-[11px] font-bold text-sub">
                          点击下方热门标的，一键加入「{activeTabMeta.label}」并打开参数编辑：
                        </div>
                        <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
                          {quickStarterSymbols.map((qs) => {
                            const existing = strategyBySymbol[qs.sym];
                            const exLabel = existing ? STRATEGY_LABEL_MAP[existing.strategy_type] || existing.strategy_type : '';
                            return (
                              <button
                                key={qs.sym}
                                type="button"
                                onClick={() => handleAddSymbolByCode(qs.sym, 'okx', activeStrategyTab)}
                                className={`p-2 rounded-xl border text-left transition cursor-pointer ${
                                  existing
                                    ? 'surface-card border-dashed border-line text-dim hover:text-main'
                                    : 'surface-card border-line/70 hover:border-indigo-500/50 text-main'
                                }`}
                              >
                                <div className="font-mono font-bold text-xs flex items-center justify-between">
                                  <span>{qs.base}</span>
                                  <Plus className="w-3 h-3 shrink-0 opacity-70" />
                                </div>
                                <div className="text-[10px] text-dim truncate mt-0.5">
                                  {existing ? `在${exLabel}` : qs.tag}
                                </div>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                )}
                    </div>
                  </div>
                </div>
              );
            })()}
          </div>
        )}

        {/* ==================== VIEW 3: EXCHANGE CONNECTOR & RISK CONTROL ==================== */}
        {activeTab === 'exchanges' && (
          <div className="space-y-4 sm:space-y-5">
            {/* Top Banner Card (Matching Screenshot 1 & 2) */}
            <div className="surface-card p-4 sm:p-6 lg:p-7 flex flex-wrap items-center justify-between gap-3 sm:gap-4">
              <div className="flex items-center gap-3">
                <Shield className="w-5 h-5 sm:w-6 sm:h-6 text-main shrink-0" strokeWidth={1.75} />
                <div>
                  <h2 className="text-lg sm:text-xl font-bold text-main">交易所连接配置与全局风控中心</h2>
                  <p className="text-xs sm:text-sm text-dim mt-1">
                    管理主信号源 (Leader) 与实盘执行端 (Follower) API 密钥、费率结构与全局熔断阈值
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2 sm:gap-2.5 w-full sm:w-auto">
                <button
                  onClick={handleRunPreflight}
                  disabled={preflightLoading}
                  className="btn-soft-pill px-3.5 sm:px-4 py-2 text-xs text-sky-600 dark:text-sky-400"
                  title="仅执行只读账户配置、合约面值与最大下单量校验，绝不产生真实委托单"
                >
                  <Check className="w-3.5 h-3.5" strokeWidth={2} />
                  <span>{preflightLoading ? '只读预检中...' : '实盘下单可行性预检 (只读)'}</span>
                </button>
                {clearCredConfirmExId === 'ALL' ? (
                  <div className="inline-flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={Boolean(exchangeBusyId)}
                      onClick={() => handleClearExchangeCredentials('ALL', '全部交易所')}
                      className="px-3.5 py-2 rounded-full text-xs font-bold bg-rose-600 text-white hover:bg-rose-500 disabled:opacity-60 transition cursor-pointer"
                    >
                      {exchangeBusyId === 'clear:ALL' ? '清除中...' : '确认清除全部 API'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setClearCredConfirmExId('')}
                      className="btn-soft-pill px-3 py-2 text-xs"
                    >
                      取消
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    disabled={Boolean(exchangeBusyId)}
                    onClick={() => setClearCredConfirmExId('ALL')}
                    className="btn-soft-pill px-3.5 sm:px-4 py-2 text-xs text-rose-600 disabled:opacity-60"
                  >
                    <Trash2 className="w-3.5 h-3.5" strokeWidth={1.75} />
                    <span>清除全部 API</span>
                  </button>
                )}
                <span className="btn-primary-pill px-4 sm:px-5 py-2 text-xs pointer-events-none">
                  <Lock className="w-3.5 h-3.5" strokeWidth={1.75} />
                  <span>AES-256-GCM 加密</span>
                </span>
              </div>
            </div>

            {preflightResult && (
              <div className="surface-card p-4 sm:p-6 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5 min-w-0">
                    {preflightResult.ok ? (
                      <Check className="w-5 h-5 text-emerald-500 shrink-0" strokeWidth={2} />
                    ) : (
                      <AlertCircle className="w-5 h-5 text-rose-500 shrink-0" strokeWidth={2} />
                    )}
                    <div className="min-w-0">
                      <h3 className="text-sm font-bold text-main">
                        实盘下单可行性只读预检报告 ·{' '}
                        <span className={preflightResult.ok ? 'text-emerald-600' : 'text-rose-600'}>
                          {preflightResult.ok ? '全部就绪 (可执行)' : '存在阻断项'}
                        </span>
                      </h3>
                      <p className="text-xs text-dim mt-0.5 break-words">
                        {preflightResult.account?.auth_message || '--'} · 账户模式 acctLv=
                        {preflightResult.account?.acct_lv || '--'} · 持仓模式{' '}
                        {preflightResult.account?.pos_mode || '--'}
                      </p>
                    </div>
                  </div>
                  <button onClick={() => setPreflightResult(null)} className="btn-soft-pill px-3 py-1 text-xs">
                    收起报告
                  </button>
                </div>

                {preflightResult.blockers?.length > 0 && (
                  <div className="p-3.5 rounded-2xl bg-rose-500/10 text-rose-700 dark:text-rose-300 text-xs space-y-1">
                    {preflightResult.blockers.map((b, bi) => (
                      <div key={bi} className="font-semibold">
                        • 阻断项: {b}
                      </div>
                    ))}
                  </div>
                )}

                {preflightResult.symbols?.length > 0 && (
                  <div className="overflow-x-auto">
                    <table className="w-full min-w-[660px] text-left border-collapse text-xs">
                      <thead>
                        <tr className="border-b border-line text-[11px] text-dim">
                          <th className="py-2 px-2">合约</th>
                          <th className="py-2 px-2">OKX/BN 状态</th>
                          <th className="py-2 px-2">ctVal / lotSz / minSz</th>
                          <th className="py-2 px-2">最小开仓额</th>
                          <th className="py-2 px-2">拟报单张数</th>
                          <th className="py-2 px-2">检查结论</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y border-line font-mono text-[11px]">
                        {preflightResult.symbols.map((sr) => (
                          <tr key={sr.symbol}>
                            <td className="py-2 px-2 font-bold text-main">{sr.symbol}</td>
                            <td className="py-2 px-2">
                              {sr.okx_state} / {sr.binance_status}
                            </td>
                            <td className="py-2 px-2">
                              {sr.ctVal} / {sr.lotSz} / {sr.minSz}
                            </td>
                            <td className="py-2 px-2">${sr.min_notional_usdt}</td>
                            <td className="py-2 px-2">
                              {sr.planned_sz || '--'} 张 ({sr.planned_base_qty} 币)
                            </td>
                            <td className="py-2 px-2 font-sans">
                              {sr.ready ? (
                                <span className="text-emerald-600 font-semibold">就绪</span>
                              ) : (
                                <span className="text-rose-600 font-semibold">
                                  {(sr.issues || []).join('；') || '账户前置未就绪'}
                                </span>
                              )}
                              {sr.warnings?.length > 0 && (
                                <div className="text-amber-600 mt-0.5">{sr.warnings.join('；')}</div>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}

            {/* Exchange Cards */}
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4 sm:gap-5">
              {exchanges.map((ex, idx) => {
                const health = snapshot.exchange_health?.[ex.exchange_id] || {};
                const authStatus = ex.auth_status || 'UNCONFIGURED';
                const isVerified = authStatus === 'VERIFIED';
                const isError =
                  authStatus === 'ERROR' ||
                  authStatus === 'CONFIG_INCOMPLETE' ||
                  authStatus === 'ACCOUNT_MODE_UNSUPPORTED' ||
                  authStatus === 'READ_ONLY_KEY';
                const needsPass = ex.exchange_id === 'okx' || ex.exchange_id === 'bitget';
                const isTradBroker = TRADITIONAL_BROKER_IDS.has(ex.exchange_id);
                const keyLabel =
                  ex.exchange_id === 'futu' || ex.exchange_id === 'moomoo'
                    ? 'OpenD 网关地址 / API Key (Account ID)'
                    : ex.exchange_id === 'ibkr'
                    ? 'IBKR Client Portal 网关 / Consumer Key'
                    : ex.exchange_id === 'schwab'
                    ? 'Schwab App Key (Client ID)'
                    : 'API Key';
                const secLabel =
                  ex.exchange_id === 'futu' || ex.exchange_id === 'moomoo'
                    ? 'RSA 私钥签名 / API Secret'
                    : ex.exchange_id === 'ibkr'
                    ? 'OAuth Access Token / Secret'
                    : ex.exchange_id === 'schwab'
                    ? 'App Secret / Refresh Token'
                    : 'API Secret';
                const passLabel =
                  ex.exchange_id === 'futu' || ex.exchange_id === 'moomoo'
                    ? '交易解锁密码 (Unlock PIN)'
                    : ex.exchange_id === 'ibkr'
                    ? 'IBKR 账户号 (如 U1234567)'
                    : ex.exchange_id === 'schwab'
                    ? 'Account Hash (加密账户ID)'
                    : 'Passphrase';

                return (
                  <div key={ex.exchange_id} className="surface-card p-4 sm:p-6 lg:p-7 flex flex-col justify-between space-y-5">
                    <div className="space-y-4">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-bold text-base text-main">{ex.display_name}</span>
                            {isTradBroker ? (
                              <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-indigo-500/15 text-indigo-600 dark:text-indigo-300">
                                传统券商 · USD 美股（仅验证/模拟）
                              </span>
                            ) : ex.exchange_id === 'okx' ? (
                              <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/15 text-emerald-700 dark:text-emerald-400">
                                支持实盘执行 · USDT
                              </span>
                            ) : null}
                            <span
                              className={`px-2.5 py-0.5 rounded-full text-[11px] font-semibold ${
                                isVerified
                                  ? 'bg-emerald-500/15 text-emerald-600'
                                  : isError
                                  ? 'bg-rose-500/15 text-rose-600'
                                  : 'surface-subtle text-dim'
                              }`}
                            >
                              {isVerified ? '验证通过' : isError ? '配置异常' : '未配置'}
                            </span>
                          </div>
                          <div className="text-xs font-mono text-dim mt-1">
                            订阅流: {health.mode || ex.stream_mode || 'BBO-TBT'} · 延迟{' '}
                            <span className="text-emerald-500 font-bold">{health.ping_ms ?? ex.ping_ms} ms</span>
                          </div>
                        </div>

                        <select
                          value={ex.role}
                          onChange={(e) => {
                            const next = [...exchanges];
                            next[idx] = { ...ex, role: e.target.value };
                            setExchanges(next);
                          }}
                          className="px-3 py-1.5 rounded-full text-xs font-semibold surface-subtle text-main outline-none"
                        >
                          <option value="leader">主所 (信号源)</option>
                          <option value="follower">从所 (执行端)</option>
                        </select>
                      </div>

                      {/* Sub-card Status Box (Matching Screenshot 2 Sub-Card) */}
                      <div className="surface-subtle p-3.5 sm:p-4 text-xs flex flex-col gap-2.5">
                        <div className="flex items-start gap-2.5">
                          {isVerified ? (
                            <Check className="w-4 h-4 shrink-0 mt-0.5 text-emerald-500" strokeWidth={2} />
                          ) : isError ? (
                            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-rose-500" strokeWidth={2} />
                          ) : (
                            <Lock className="w-4 h-4 shrink-0 mt-0.5 text-dim" strokeWidth={1.75} />
                          )}
                          <div className="leading-relaxed min-w-0">
                            <div className="font-semibold text-main break-words">{ex.auth_message || '未配置 API 密钥'}</div>
                            {ex.last_verified_at && (
                              <div className="text-[11px] text-dim font-mono mt-0.5" title={clientTzTooltip}>
                                最近校验: {formatLocalTime(ex.last_verified_at, ex.last_verified_at)}
                              </div>
                            )}
                          </div>
                        </div>
                        {ex.exchange_id === 'okx' && authStatus === 'ACCOUNT_MODE_UNSUPPORTED' && (
                          <button
                            type="button"
                            disabled={Boolean(exchangeBusyId)}
                            onClick={() => handleSwitchOkxAccountMode('okx', '2')}
                            className="btn-primary-pill px-4 py-2 text-xs self-start whitespace-normal text-left disabled:opacity-60"
                          >
                            {exchangeBusyId === 'mode:okx'
                              ? '切换中...'
                              : '一键切换单币种保证金模式 (修复51010)'}
                          </button>
                        )}
                      </div>

                      <div className="space-y-3.5 text-xs">
                        <div className="grid grid-cols-2 gap-3">
                          <div className="min-w-0">
                            <label className="font-bold text-main block mb-1.5 leading-snug">吃单费率 Taker (%)</label>
                            <PercentNumberInput
                              step="0.005"
                              decimals={3}
                              valueRatio={ex.taker_fee}
                              defaultRatio={0.0005}
                              onChangeRatio={(v) => {
                                const next = [...exchanges];
                                next[idx] = { ...ex, taker_fee: v };
                                setExchanges(next);
                              }}
                              className="input-field font-mono py-2.5"
                            />
                          </div>
                          <div className="min-w-0">
                            <label className="font-bold text-main block mb-1.5 leading-snug">挂单费率 Maker (%)</label>
                            <PercentNumberInput
                              step="0.005"
                              decimals={3}
                              valueRatio={ex.maker_fee}
                              defaultRatio={0.0002}
                              onChangeRatio={(v) => {
                                const next = [...exchanges];
                                next[idx] = { ...ex, maker_fee: v };
                                setExchanges(next);
                              }}
                              className="input-field font-mono py-2.5"
                            />
                          </div>
                        </div>

                        <div>
                          <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 mb-1.5">
                            <label className="font-bold text-main leading-snug">{keyLabel}</label>
                            <span className="text-[11px] font-mono text-dim shrink-0">
                              {ex.has_api_key ? `已存 (${ex.api_key_masked})` : '必填'}
                            </span>
                          </div>
                          <input
                            type="text"
                            value={ex.api_key || ''}
                            placeholder={
                              ex.has_api_key
                                ? `已存: ${ex.api_key_masked} (输入新值覆盖)`
                                : isTradBroker
                                ? '输入券商 API Key / Account ID 或网关地址'
                                : '输入完整 API Key'
                            }
                            onChange={(e) => {
                              const next = [...exchanges];
                              next[idx] = { ...ex, api_key: e.target.value };
                              setExchanges(next);
                            }}
                            className="input-field font-mono py-2.5"
                          />
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 mb-1.5">
                              <label className="font-bold text-main leading-snug">{secLabel}</label>
                              <span className="text-[11px] font-mono text-dim shrink-0">
                                {ex.has_api_secret ? '已保存' : '未填'}
                              </span>
                            </div>
                            <input
                              type="password"
                              value={ex.api_secret || ''}
                              placeholder={ex.has_api_secret ? '已加密保存' : '输入 Secret / Token'}
                              onChange={(e) => {
                                const next = [...exchanges];
                                next[idx] = { ...ex, api_secret: e.target.value };
                                setExchanges(next);
                              }}
                              className="input-field font-mono py-2.5"
                            />
                          </div>
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 mb-1.5">
                              <label className="font-bold text-main leading-snug">{passLabel}</label>
                              <span className="text-[11px] font-mono text-dim shrink-0">
                                {ex.has_passphrase ? '已保存' : needsPass ? '必填 (OKX/Bitget)' : '选填'}
                              </span>
                            </div>
                            <input
                              type="password"
                              value={ex.passphrase || ''}
                              placeholder={
                                ex.has_passphrase
                                  ? '已加密保存'
                                  : isTradBroker
                                  ? '交易解锁密码或证券账户号'
                                  : '创建API时设的密码'
                              }
                              onChange={(e) => {
                                const next = [...exchanges];
                                next[idx] = { ...ex, passphrase: e.target.value };
                                setExchanges(next);
                              }}
                              className="input-field font-mono py-2.5"
                            />
                          </div>
                        </div>
                      </div>
                    </div>

                    <div className="pt-4 border-t border-line flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {clearCredConfirmExId === ex.exchange_id ? (
                          <>
                            <button
                              type="button"
                              disabled={Boolean(exchangeBusyId)}
                              onClick={() => handleClearExchangeCredentials(ex.exchange_id, ex.display_name)}
                              className="px-3 py-1.5 rounded-full text-xs font-bold bg-rose-600 text-white hover:bg-rose-500 disabled:opacity-60 cursor-pointer"
                            >
                              {exchangeBusyId === `clear:${ex.exchange_id}` ? '清除中...' : '确认清除'}
                            </button>
                            <button
                              type="button"
                              onClick={() => setClearCredConfirmExId('')}
                              className="btn-soft-pill px-2.5 py-1.5 text-xs"
                            >
                              取消
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            disabled={Boolean(exchangeBusyId)}
                            onClick={() => setClearCredConfirmExId(ex.exchange_id)}
                            className="btn-soft-pill px-3 py-1.5 text-xs text-rose-600 disabled:opacity-60"
                            title="清除该交易所保存的 API 密钥"
                          >
                            清除
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={Boolean(exchangeBusyId)}
                          onClick={() => handleAutoFetchVipFee(ex, 'VIP 1')}
                          className="btn-soft-pill px-3 py-1.5 text-xs disabled:opacity-60"
                        >
                          同步费率
                        </button>
                        <button
                          type="button"
                          disabled={Boolean(exchangeBusyId)}
                          onClick={() => handleVerifyExchange(ex.exchange_id, ex.display_name)}
                          className="btn-soft-pill px-3 py-1.5 text-xs disabled:opacity-60"
                        >
                          {exchangeBusyId === `verify:${ex.exchange_id}` ? '测试中...' : '测试连接'}
                        </button>
                      </div>
                      <button
                        type="button"
                        disabled={Boolean(exchangeBusyId)}
                        onClick={() => handleSaveExchange(ex)}
                        className="btn-primary-pill w-full sm:w-auto px-5 py-2 text-xs disabled:opacity-60"
                      >
                        {exchangeBusyId === `save:${ex.exchange_id}` ? '验证保存中...' : '验证并保存'}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>

            {riskForm && (
              <div className="surface-card p-4 sm:p-6 lg:p-7">
                <div className="flex flex-wrap items-center justify-between gap-3 sm:gap-4 mb-5 sm:mb-6">
                  <div>
                    <h3 className="text-base sm:text-lg font-bold text-main">全局风控阈值与高保真影子盘参数</h3>
                    <p className="text-xs text-dim mt-1">
                      单日亏损熔断、连续亏损熔断、并发持仓上限、延迟熔断与对数正态网络延迟仿真参数
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={savingRisk}
                    onClick={handleSaveRisk}
                    className="btn-primary-pill w-full sm:w-auto px-6 py-2.5 text-xs disabled:opacity-60"
                  >
                    {savingRisk ? '保存中...' : '保存全局风控配置'}
                  </button>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 text-xs">
                  <div>
                    <label className="font-bold text-main block mb-2">单日最大亏损 (USDT)</label>
                    <input
                      type="number"
                      value={riskForm.max_daily_loss_usdt}
                      onChange={(e) => setRiskForm({ ...riskForm, max_daily_loss_usdt: Number(e.target.value) })}
                      className="input-field font-mono"
                    />
                  </div>
                  <div>
                    <label className="font-bold text-main block mb-2">连续亏损熔断 (笔)</label>
                    <input
                      type="number"
                      value={riskForm.max_consecutive_losses}
                      onChange={(e) => setRiskForm({ ...riskForm, max_consecutive_losses: Number(e.target.value) })}
                      className="input-field font-mono"
                    />
                  </div>
                  <div>
                    <label className="font-bold text-main block mb-2">最大并发持仓数</label>
                    <input
                      type="number"
                      value={riskForm.max_concurrent_positions}
                      onChange={(e) => setRiskForm({ ...riskForm, max_concurrent_positions: Number(e.target.value) })}
                      className="input-field font-mono"
                    />
                  </div>
                  <div>
                    <label className="font-bold text-main block mb-2">最大名义总敞口 (USDT)</label>
                    <input
                      type="number"
                      value={riskForm.max_exposure_usdt}
                      onChange={(e) => setRiskForm({ ...riskForm, max_exposure_usdt: Number(e.target.value) })}
                      className="input-field font-mono"
                    />
                  </div>
                  <div>
                    <label className="font-bold text-main block mb-2">报单延迟熔断线 (ms)</label>
                    <input
                      type="number"
                      value={riskForm.latency_circuit_breaker_ms}
                      onChange={(e) =>
                        setRiskForm({ ...riskForm, latency_circuit_breaker_ms: Number(e.target.value) })
                      }
                      className="input-field font-mono"
                    />
                  </div>
                  <div>
                    <label className="font-bold text-main block mb-2">滚动亏损自动停用币种 (笔)</label>
                    <input
                      type="number"
                      value={riskForm.auto_disable_rolling_trades}
                      onChange={(e) =>
                        setRiskForm({ ...riskForm, auto_disable_rolling_trades: Number(e.target.value) })
                      }
                      className="input-field font-mono"
                    />
                  </div>
                  <div>
                    <label className="font-bold text-main block mb-2">平仓后防抖冷却时间 (ms)</label>
                    <input
                      type="number"
                      value={riskForm.cooldown_ms}
                      onChange={(e) => setRiskForm({ ...riskForm, cooldown_ms: Number(e.target.value) })}
                      className="input-field font-mono"
                    />
                  </div>
                  <div>
                    <label className="font-bold text-main block mb-2">服务器后台常驻托管状态</label>
                    <div className="input-field px-3.5 py-2.5 text-emerald-600 dark:text-emerald-400 font-semibold flex items-center gap-2 leading-snug">
                      <span className="w-2 h-2 rounded-full bg-emerald-500 animate-ping shrink-0" />
                      <span>已开启 24h 脱机守护（关闭网页继续运行）</span>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {/* ==================== VIEW 4: ANALYTICS, REALITY GAP & PNL REVIEW ==================== */}
        {activeTab === 'analytics' && (
          <div className="space-y-4 sm:space-y-5">
            <EquityChart
              equityCurve={stats.equity_curve || []}
              stats={stats}
              activePositions={snapshot.active_positions || []}
              theme={theme}
            />

            {/* All Open Positions Real-Time Profit & Loss Totals Panel */}
            <div className="surface-card p-4 sm:p-6 lg:p-7">
              <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
                <div>
                  <div className="flex items-center gap-2.5">
                    <Wallet className="w-4 h-4 sm:w-5 sm:h-5 text-main shrink-0" strokeWidth={1.75} />
                    <h3 className="text-base sm:text-lg font-bold text-main">
                      所有在途持仓实时盈亏总和统计
                    </h3>
                  </div>
                  <p className="text-xs text-dim mt-1">
                    按毫秒级最新盘口实时汇总全部策略持仓与交易所未纳管仓位的实时盈利总和、实时亏损总和与净浮盈亏
                  </p>
                </div>
                {currentUser && (
                  <button
                    type="button"
                    onClick={handleSyncPositions}
                    disabled={syncingPositions}
                    className="btn-soft-pill px-3.5 py-1.5 text-xs font-semibold disabled:opacity-50"
                  >
                    {syncingPositions ? '同步中...' : '同步交易所持仓'}
                  </button>
                )}
              </div>

              <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 sm:gap-4">
                <div className="p-2.5 sm:p-4 rounded-2xl border border-emerald-500/25 bg-emerald-500/[0.06] min-w-0">
                  <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] sm:text-xs text-sub leading-snug">
                    <span>实时盈利总和</span>
                    <span className="px-1.5 sm:px-2 py-0.5 rounded-full text-[10px] font-mono font-semibold bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 shrink-0">
                      {positionPnlSummary.profit_count} 仓盈利
                    </span>
                  </div>
                  <div className="text-[15px] sm:text-2xl font-bold font-mono tabular-nums text-emerald-500 mt-1.5 break-words leading-tight">
                    {formatUsdtSigned(positionPnlSummary.total_profit_usdt)}
                  </div>
                  <div className="text-[11px] text-dim mt-1 leading-snug break-words">所有浮盈为正的在途持仓合计</div>
                </div>

                <div className="p-2.5 sm:p-4 rounded-2xl border border-rose-500/25 bg-rose-500/[0.06] min-w-0">
                  <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] sm:text-xs text-sub leading-snug">
                    <span>实时亏损总和</span>
                    <span className="px-1.5 sm:px-2 py-0.5 rounded-full text-[10px] font-mono font-semibold bg-rose-500/15 text-rose-500 shrink-0">
                      {positionPnlSummary.loss_count} 仓亏损
                    </span>
                  </div>
                  <div
                    className={`text-[15px] sm:text-2xl font-bold font-mono tabular-nums mt-1.5 break-words leading-tight ${
                      positionPnlSummary.total_loss_usdt < 0 ? 'text-rose-500' : 'text-dim'
                    }`}
                  >
                    {formatUsdtSigned(positionPnlSummary.total_loss_usdt, false)}
                  </div>
                  <div className="text-[11px] text-dim mt-1 leading-snug break-words">所有浮盈为负的在途持仓合计</div>
                </div>

                <div className="p-2.5 sm:p-4 rounded-2xl border border-line surface-subtle min-w-0">
                  <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] sm:text-xs text-sub leading-snug">
                    <span>实时净浮盈亏总和</span>
                    <span
                      className={`px-1.5 sm:px-2 py-0.5 rounded-full text-[10px] font-mono font-semibold shrink-0 ${
                        positionPnlSummary.net_unrealized_usdt >= 0
                          ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                          : 'bg-rose-500/15 text-rose-500'
                      }`}
                    >
                      {positionPnlSummary.net_unrealized_pct >= 0 ? '+' : ''}
                      {Number(positionPnlSummary.net_unrealized_pct || 0).toFixed(2)}%
                    </span>
                  </div>
                  <div
                    className={`text-[15px] sm:text-2xl font-bold font-mono tabular-nums mt-1.5 break-words leading-tight ${
                      positionPnlSummary.net_unrealized_usdt >= 0 ? 'text-emerald-500' : 'text-rose-500'
                    }`}
                  >
                    {formatUsdtSigned(positionPnlSummary.net_unrealized_usdt)}
                  </div>
                  <div className="text-[11px] text-dim mt-1 leading-snug break-words">盈利总和 + 亏损总和实时净值</div>
                </div>

                <div className="p-2.5 sm:p-4 rounded-2xl border border-line surface-subtle min-w-0">
                  <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] sm:text-xs text-sub leading-snug">
                    <span>在途持仓总规模</span>
                    <span className="px-1.5 sm:px-2 py-0.5 rounded-full text-[10px] font-mono font-semibold bg-slate-500/10 text-sub shrink-0">
                      共 {positionPnlSummary.total_positions} 仓
                    </span>
                  </div>
                  <div className="text-[15px] sm:text-2xl font-bold font-mono tabular-nums text-main mt-1.5 break-words leading-tight">
                    ${Number(positionPnlSummary.total_notional_usdt || 0).toFixed(2)}
                  </div>
                  <div className="text-[11px] text-dim mt-1 leading-snug break-words">
                    盈 {positionPnlSummary.profit_count} / 亏 {positionPnlSummary.loss_count}
                    {positionPnlSummary.flat_count > 0 ? ` / 平 ${positionPnlSummary.flat_count}` : ''} 合约
                    {(positionPnlSummary.strategy_slots || 0) > positionPnlSummary.total_positions
                      ? ` · ${positionPnlSummary.strategy_slots} 策略槽位`
                      : ''}
                  </div>
                </div>
              </div>
            </div>

            {/* Per-Symbol Running PnL Breakdown Panel */}
            <div className="surface-card p-4 sm:p-6 lg:p-7">
              <div className="flex flex-wrap items-center justify-between gap-3 mb-4 sm:mb-5">
                <div>
                  <div className="flex items-center gap-2.5">
                    <BarChart2 className="w-4 h-4 sm:w-5 sm:h-5 text-main shrink-0" strokeWidth={1.75} />
                    <h3 className="text-base sm:text-lg font-bold text-main">
                      运行中监控币种独立盈亏与表现归因
                    </h3>
                  </div>
                  <p className="text-xs text-dim mt-1">
                    实时统计每个运行币种的净收益、毛利、双边手续费、多空胜率及抢单成交率（点击任意币种卡片可筛选下方历史成交明细）
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-1.5 sm:gap-2 text-xs">
                  <button
                    type="button"
                    onClick={() => setShowRunningOnly(true)}
                    className={`px-3.5 sm:px-4 py-1.5 rounded-full font-semibold transition ${
                      showRunningOnly ? 'btn-primary-pill' : 'btn-soft-pill'
                    }`}
                  >
                    仅看运行中币种 ({(stats.symbol_pnl_breakdown || []).filter((item) => item.is_running).length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowRunningOnly(false)}
                    className={`px-3.5 sm:px-4 py-1.5 rounded-full font-semibold transition ${
                      !showRunningOnly ? 'btn-primary-pill' : 'btn-soft-pill'
                    }`}
                  >
                    全部币种 ({(stats.symbol_pnl_breakdown || []).length})
                  </button>
                  {analyticsSymbolFilter !== 'ALL' && (
                    <button
                      type="button"
                      onClick={() => setAnalyticsSymbolFilter('ALL')}
                      className="btn-soft-pill px-3.5 py-1.5 text-xs text-amber-600 dark:text-amber-400"
                    >
                      清除单币种筛选 ({analyticsSymbolFilter.split('/')[0]})
                    </button>
                  )}
                </div>
              </div>

              {(() => {
                const visibleCards = (stats.symbol_pnl_breakdown || []).filter((item) =>
                  showRunningOnly ? item.is_running : true
                );
                return (
                  <>
                    {visibleCards.length > 1 && (
                      <div className="sm:hidden flex items-center justify-between text-[11px] text-dim mb-2.5 px-0.5">
                        <span>← 左右滑动切换各标的卡片 →</span>
                        <span className="font-mono">共 {visibleCards.length} 个</span>
                      </div>
                    )}
                    <div className="flex flex-nowrap overflow-x-auto snap-x snap-mandatory gap-3.5 pb-2.5 -mx-1 px-1 mobile-swipe-row sm:grid sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 sm:gap-4 sm:overflow-visible sm:pb-0 sm:mx-0 sm:px-0">
                      {visibleCards.map((item) => {
                        const isFiltered = analyticsSymbolFilter === item.symbol;
                        const netPositive = (item.net_pnl ?? 0) >= 0;
                        const stateText = STATE_LABEL_MAP[item.state] || item.state || '空闲监控';
                        const isHolding =
                          item.state === 'HOLDING' || item.state === 'GRID_HOLDING' || item.state === 'EXIT_UNCERTAIN';
                        return (
                          <div
                            key={item.symbol}
                            onClick={() =>
                              setAnalyticsSymbolFilter(isFiltered ? 'ALL' : item.symbol)
                            }
                            className={`surface-subtle p-4 sm:p-5 cursor-pointer transition flex flex-col justify-between w-[85vw] max-w-[335px] snap-center shrink-0 sm:w-auto sm:max-w-none sm:snap-align-none ${
                              isFiltered
                                ? 'ring-2 ring-slate-900 dark:ring-[#d8b170]/85 dark:shadow-[0_12px_30px_-8px_rgba(216,177,112,0.26)]'
                                : 'hover:opacity-95'
                            }`}
                          >
                        <div>
                          {/* Card Top Row: Symbol & Running Status */}
                          <div className="flex flex-wrap items-center justify-between gap-1.5">
                            <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                              <span className="font-mono font-bold text-sm text-main">
                                {item.symbol.split(':')[0]}
                              </span>
                              <span
                                className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${strategyBadgeClass(
                                  item.strategy_type || 'LEAD_LAG'
                                )}`}
                              >
                                {STRATEGY_LABEL_MAP[item.strategy_type || 'LEAD_LAG'] || item.strategy_type}
                              </span>
                              <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold surface-card text-dim">
                                {isGridStrategyType(item.strategy_type)
                                  ? GRID_MODE_LABEL_MAP[item.grid_side_mode || 'LONG_SHORT']
                                  : DIRECTION_LABEL_MAP[item.direction] || '多空双向'}
                              </span>
                            </div>
                            <span
                              className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold flex items-center gap-1 ${
                                isHolding
                                  ? 'bg-sky-500/15 text-sky-600 dark:text-sky-400'
                                  : item.is_running
                                  ? 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400'
                                  : item.last_cycle_outcome === 'TP_STANDBY'
                                  ? 'bg-teal-500/12 text-teal-700 dark:text-teal-300'
                                  : item.last_cycle_outcome === 'SL_STANDBY'
                                  ? 'bg-amber-500/12 text-amber-700 dark:text-amber-300'
                                  : 'surface-card text-dim'
                              }`}
                            >
                              <span
                                className={`w-1.5 h-1.5 rounded-full ${
                                  isHolding
                                    ? 'bg-sky-500 animate-ping'
                                    : item.is_running
                                    ? 'bg-emerald-500'
                                    : item.last_cycle_outcome === 'TP_STANDBY'
                                    ? 'bg-teal-500'
                                    : item.last_cycle_outcome === 'SL_STANDBY'
                                    ? 'bg-amber-500'
                                    : 'bg-slate-400'
                                }`}
                              />
                              {item.is_running
                                ? stateText
                                : item.last_cycle_outcome === 'TP_STANDBY'
                                ? '已止盈暂停'
                                : item.last_cycle_outcome === 'SL_STANDBY'
                                ? '已止损暂停'
                                : item.last_cycle_outcome === 'MANUAL_STANDBY'
                                ? '已平仓暂停'
                                : '已暂停'}
                            </span>
                          </div>

                          {/* Net PnL Main Number */}
                          <div className="mt-4 flex flex-wrap items-baseline justify-between gap-2">
                            <div className="min-w-0">
                              <div className="text-[11px] text-dim">累计已实现净收益 (USDT)</div>
                              <div
                                className={`text-xl sm:text-2xl font-bold font-mono tabular-nums mt-0.5 break-words leading-tight ${
                                  netPositive ? 'text-emerald-500' : 'text-rose-500'
                                }`}
                              >
                                {netPositive
                                  ? `+$${Number(item.net_pnl || 0).toFixed(4)}`
                                  : `-$${Math.abs(Number(item.net_pnl || 0)).toFixed(4)}`}
                              </div>
                            </div>
                            {item.unrealized_pnl !== 0 && (
                              <div className="text-right font-mono shrink-0">
                                <div className="text-[10px] text-dim">在途浮盈</div>
                                <div
                                  className={`text-xs font-bold ${
                                    item.unrealized_pnl >= 0 ? 'text-emerald-500' : 'text-rose-500'
                                  }`}
                                >
                                  {item.unrealized_pnl >= 0 ? '+' : ''}
                                  {Number(item.unrealized_pnl).toFixed(3)}U
                                </div>
                              </div>
                            )}
                          </div>

                          {/* Gross PnL & Fees Sub-row */}
                          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-[11px] font-mono text-sub">
                            <span>
                              毛利:{' '}
                              <strong className="text-main">
                                {(item.gross_pnl ?? 0) >= 0
                                  ? `+$${Number(item.gross_pnl || 0).toFixed(4)}`
                                  : `-$${Math.abs(Number(item.gross_pnl || 0)).toFixed(4)}`}
                              </strong>
                            </span>
                            <span>
                              手续费: <strong className="text-dim">${Number(item.fees || 0).toFixed(4)}</strong>
                            </span>
                          </div>

                          {/* Win Rate Progress Bar */}
                          <div className="mt-3.5 pt-3 border-t border-line space-y-2 text-[11px] font-mono">
                            <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5">
                              <span className="text-dim font-sans">平仓胜率 ({item.trades}笔)</span>
                              <span className="font-bold text-main">
                                {item.win_rate_pct}% ({item.wins}盈 / {item.losses}亏)
                              </span>
                            </div>
                            <div className="w-full h-1.5 rounded-full bg-slate-200 dark:bg-[#1e2330] overflow-hidden">
                              <div
                                className={`h-full transition-all duration-300 ${
                                  item.win_rate_pct >= 60 ? 'bg-emerald-500' : item.trades > 0 ? 'bg-amber-500' : 'bg-slate-400'
                                }`}
                                style={{ width: `${Math.min(100, item.win_rate_pct || 0)}%` }}
                              />
                            </div>

                            <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 pt-1">
                              <span className="text-dim font-sans">IOC 抢单成交率</span>
                              <span className="text-sub">
                                {item.fill_rate_pct}% ({item.filled}成 / {item.missed}撤)
                              </span>
                            </div>
                          </div>
                        </div>

                        {/* Long / Short Breakdown & Extremes Footer */}
                        <div className="mt-3.5 pt-3 border-t border-line space-y-1.5 text-[11px] font-mono">
                          <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5">
                            <span className="text-dim">
                              做多({item.long_trades}):{' '}
                              <span className={item.long_net_pnl >= 0 ? 'text-emerald-500 font-semibold' : 'text-rose-500 font-semibold'}>
                                {item.long_net_pnl >= 0 ? '+' : ''}{Number(item.long_net_pnl || 0).toFixed(3)}U
                              </span>
                            </span>
                            <span className="text-dim">
                              做空({item.short_trades}):{' '}
                              <span className={item.short_net_pnl >= 0 ? 'text-emerald-500 font-semibold' : 'text-rose-500 font-semibold'}>
                                {item.short_net_pnl >= 0 ? '+' : ''}{Number(item.short_net_pnl || 0).toFixed(3)}U
                              </span>
                            </span>
                          </div>
                          <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-dim">
                            <span>
                              最佳/最差:{' '}
                              <span className="text-emerald-500">+{Number(item.best_trade_pnl || 0).toFixed(2)}</span>
                              {' / '}
                              <span className="text-rose-500">{Number(item.worst_trade_pnl || 0).toFixed(2)}</span>
                            </span>
                            <span>均值持仓: {item.avg_hold_ms || 0}ms</span>
                          </div>
                        </div>

                        {/* Pause Running + Close All Positions & Cancel All Orders Button (Inline 2-click confirm, non-blocking) */}
                        {item.is_monitored && (
                          <div className="mt-3 pt-2.5 border-t border-line" onClick={(e) => e.stopPropagation()}>
                            {item.is_running || Number(item.open_positions_count || 0) > 0 || isHolding ? (
                              analyticsPauseConfirmSym === item.symbol ? (
                                <div className="flex items-center gap-1.5">
                                  <button
                                    type="button"
                                    disabled={pausingSymbol === item.symbol}
                                    onClick={() => handlePauseAndCloseSymbol(item)}
                                    className="flex-1 py-1.5 px-2.5 rounded-full text-xs font-bold transition flex items-center justify-center gap-1 bg-rose-600 text-white hover:bg-rose-500 disabled:opacity-60 disabled:cursor-wait cursor-pointer"
                                  >
                                    <PauseCircle className="w-3.5 h-3.5 shrink-0" />
                                    <span>
                                      {pausingSymbol === item.symbol
                                        ? '暂停中...'
                                        : Number(item.open_positions_count || 0) > 0 || isHolding
                                        ? '确认暂停并全平撤单'
                                        : '确认暂停并撤单'}
                                    </span>
                                  </button>
                                  <button
                                    type="button"
                                    disabled={pausingSymbol === item.symbol}
                                    onClick={() => setAnalyticsPauseConfirmSym('')}
                                    className="px-3 py-1.5 rounded-full text-xs font-semibold surface-card text-sub hover:text-main transition cursor-pointer"
                                  >
                                    取消
                                  </button>
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  disabled={pausingSymbol === item.symbol}
                                  onClick={() => setAnalyticsPauseConfirmSym(item.symbol)}
                                  className="w-full py-1.5 px-3 rounded-full text-xs font-bold transition flex items-center justify-center gap-1.5 bg-rose-500/12 text-rose-600 dark:text-rose-400 hover:bg-rose-500/20 disabled:opacity-60 disabled:cursor-wait cursor-pointer"
                                >
                                  <PauseCircle className="w-3.5 h-3.5 shrink-0" />
                                  <span>
                                    {pausingSymbol === item.symbol
                                      ? '暂停中 · 平仓撤单...'
                                      : !item.is_running
                                      ? `全平并撤单 (${item.open_positions_count || 1}仓)`
                                      : Number(item.open_positions_count || 0) > 0
                                      ? `暂停运行 (平${item.open_positions_count}仓并撤单)`
                                      : '暂停运行 (平仓并撤单)'}
                                  </span>
                                </button>
                              )
                            ) : (
                              <div className="space-y-1">
                                <button
                                  type="button"
                                  disabled
                                  className="w-full py-1.5 px-3 rounded-full text-xs font-semibold surface-card text-dim opacity-80 cursor-default flex items-center justify-center gap-1.5"
                                >
                                  <PauseCircle className="w-3.5 h-3.5 shrink-0" />
                                  <span>
                                    {item.last_cycle_outcome === 'TP_STANDBY'
                                      ? '已止盈自动暂停'
                                      : item.last_cycle_outcome === 'SL_STANDBY'
                                      ? '已止损自动暂停'
                                      : item.last_cycle_outcome === 'MANUAL_STANDBY'
                                      ? '已平仓暂停待命'
                                      : '已暂停运行'}
                                  </span>
                                </button>
                                {item.last_cycle_exit_reason && Number(item.last_cycle_exit_price || 0) > 0 && (
                                  <div className="text-[10px] font-mono text-dim text-center truncate">
                                    {(EXIT_BADGE_MAP[
                                      String(item.last_cycle_exit_reason).replace(
                                        /_(?:LONG|SHORT)?_?(?:Q|QS|C|CS|[LS]\d+)$/i,
                                        ''
                                      )
                                    ]?.text || item.last_cycle_exit_reason)}{' '}
                                    @ {item.last_cycle_exit_price} (
                                    {Number(item.last_cycle_net_pnl || 0) >= 0 ? '+' : ''}
                                    {Number(item.last_cycle_net_pnl || 0).toFixed(3)}U)
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        )}
                          </div>
                        );
                      })}
                    </div>
                  </>
                );
              })()}
            </div>

            {/* Shadow-to-Live Reality Gap & Decay Diagnostic Panel (Shown only for unauthenticated preview) */}
            {!currentUser && (
            <div className="surface-card p-4 sm:p-6 lg:p-7">
              <div className="flex flex-wrap items-center justify-between gap-2 mb-4 sm:mb-5">
                <div className="flex items-center gap-2.5">
                  <Shield className="w-4 h-4 sm:w-5 sm:h-5 text-main shrink-0" strokeWidth={1.75} />
                  <h3 className="text-base sm:text-lg font-bold text-main">
                    模拟盘数据可靠性与实盘衰减量化诊断 (Shadow-to-Live Reality Gap)
                  </h3>
                </div>
                <span className="text-[11px] sm:text-xs font-mono text-dim">
                  基于当前报单延迟 ({snapshot.last_order_rtt_ms}ms) 与双边费率结构实时测算
                </span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3.5 sm:gap-4 text-xs">
                <div className="surface-subtle p-4 sm:p-5">
                  <div className="text-dim">1. 抢单成交率衰减 (同机房竞争)</div>
                  <div className="mt-2 flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 font-mono">
                    <span className="text-sub">模拟: {realityGap.shadow_fill_rate_pct}%</span>
                    <span className="text-main font-bold text-base">
                      实盘预计 ~{realityGap.projected_live_fill_rate_pct}%
                    </span>
                  </div>
                  <p className="text-[11px] text-dim mt-2 leading-relaxed">
                    机房托管做市商反应时间 &lt;2ms，普通服务器存在约 {realityGap.colocation_gap_ms}ms 物理延迟劣势。
                  </p>
                </div>

                <div className="surface-subtle p-4 sm:p-5">
                  <div className="text-dim">2. 逆向选择与胜率衰减</div>
                  <div className="mt-2 flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 font-mono">
                    <span className="text-sub">模拟: {realityGap.shadow_win_rate_pct}%</span>
                    <span className="text-main font-bold text-base">
                      实盘预计 ~{realityGap.projected_live_win_rate_pct}%
                    </span>
                  </div>
                  <p className="text-[11px] text-dim mt-2 leading-relaxed">
                    实盘中在 30ms 后依然能抢到的挂单往往偏向逆向选择，需严格启用成交量同向确认。
                  </p>
                </div>

                <div className="surface-subtle p-4 sm:p-5">
                  <div className="text-dim">3. 盈亏平衡胜率红线 (含手续费)</div>
                  <div className="mt-2 flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 font-mono">
                    <span className="text-sub">Post-Only止盈</span>
                    <span className="text-emerald-500 font-bold text-base">
                      需 ≥ {realityGap.breakeven_win_rate_pct}%
                    </span>
                  </div>
                  <p className="text-[11px] text-dim mt-2 leading-relaxed">
                    目标净止盈 0.25% 对比硬止损 0.35%+双边成本，收敛胜率需高于 64.3% 方可产生正期望。
                  </p>
                </div>

                <div className="surface-subtle p-4 sm:p-5">
                  <div className="text-dim">4. 实盘可行性区间结论</div>
                  <div className="mt-2 font-bold text-sm text-main">聚焦中小盘 + 二线执行所</div>
                  <p className="text-[11px] text-dim mt-2 leading-relaxed">
                    主流币：{realityGap.mainstream_verdict}；中小盘：{realityGap.altcoin_verdict}。
                  </p>
                </div>
              </div>
            </div>
            )}

            {/* Historical Trades Table */}
            <div className="surface-card p-4 sm:p-6 lg:p-7">
              <div className="flex flex-col gap-3.5 mb-4 sm:mb-5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-base sm:text-lg font-bold text-main">
                        {isLiveMode ? '实盘通道历史成交复盘明细表' : '影子模拟盘历史狙击复盘明细表'}
                      </h3>
                      {analyticsStrategyFilter !== 'ALL' && (
                        <span
                          className={`px-2.5 py-0.5 rounded-full text-xs font-bold ${strategyBadgeClass(
                            analyticsStrategyFilter,
                            true
                          )}`}
                        >
                          {STRATEGY_LABEL_MAP[analyticsStrategyFilter] || analyticsStrategyFilter}
                        </span>
                      )}
                      {analyticsSymbolFilter !== 'ALL' && (
                        <span className="text-sm font-mono font-bold text-emerald-600 dark:text-emerald-400">
                          [{analyticsSymbolFilter}]
                        </span>
                      )}
                      {(analyticsStrategyFilter !== 'ALL' || analyticsSymbolFilter !== 'ALL') && (
                        <span className="px-2.5 py-0.5 rounded-full text-[11px] font-mono surface-subtle text-sub">
                          筛选 {filteredTradesSummary.total} 笔 ({filteredTradesSummary.wins}盈/
                          {filteredTradesSummary.losses}亏) · 净利{' '}
                          <strong
                            className={
                              filteredTradesSummary.net_pnl >= 0 ? 'text-emerald-500' : 'text-rose-500'
                            }
                          >
                            {filteredTradesSummary.net_pnl >= 0
                              ? `+$${filteredTradesSummary.net_pnl.toFixed(4)}`
                              : `-$${Math.abs(filteredTradesSummary.net_pnl).toFixed(4)}`}
                          </strong>
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-dim mt-1">
                      支持按策略类型与合约代号组合筛选复盘明细，由独立后台队列批量写入 SQLite 数据库
                    </p>
                  </div>

                  {(analyticsStrategyFilter !== 'ALL' || analyticsSymbolFilter !== 'ALL') && (
                    <button
                      type="button"
                      onClick={() => {
                        setAnalyticsStrategyFilter('ALL');
                        setAnalyticsSymbolFilter('ALL');
                      }}
                      className="btn-soft-pill px-3 py-1 text-xs font-semibold text-amber-600 dark:text-amber-400"
                    >
                      重置全部筛选
                    </button>
                  )}
                </div>

                {/* Strategy Filter Bar */}
                <div className="flex items-center gap-1.5 text-xs overflow-x-auto no-scrollbar sm:flex-wrap pb-0.5 sm:pb-0">
                  <span className="text-[11px] font-semibold text-dim mr-1 shrink-0">按策略筛选:</span>
                  {[
                    { id: 'ALL', label: '全部策略' },
                    { id: 'LONG_SHORT_GRID', label: '传统震荡网格' },
                    { id: 'REVERSE_GRID', label: '多空震荡网格' },
                    { id: 'MANUAL_DIR_GRID', label: '多空方向选择' },
                    { id: 'TREND_GRID', label: '顺势突破网格' },
                    { id: 'LEAD_LAG', label: '跨所脉冲狙击' },
                  ].map((stOpt) => {
                    const active = analyticsStrategyFilter === stOpt.id;
                    const cnt = strategyTradeCounts[stOpt.id] ?? 0;
                    return (
                      <button
                        key={stOpt.id}
                        type="button"
                        onClick={() => {
                          setAnalyticsStrategyFilter(stOpt.id);
                          if (
                            stOpt.id !== 'ALL' &&
                            analyticsSymbolFilter !== 'ALL' &&
                            !decoratedRecentTrades.some(
                              (tr) => tr._strategyType === stOpt.id && tr.symbol === analyticsSymbolFilter
                            )
                          ) {
                            setAnalyticsSymbolFilter('ALL');
                          }
                        }}
                        className={`px-3 py-1 rounded-full font-semibold transition whitespace-nowrap shrink-0 ${
                          active
                            ? stOpt.id === 'ALL'
                              ? 'btn-primary-pill'
                              : `${strategyBadgeClass(stOpt.id, true)} shadow-sm`
                            : 'btn-soft-pill'
                        }`}
                      >
                        {stOpt.label} ({cnt})
                      </button>
                    );
                  })}
                </div>

                {/* Symbol Filter Bar */}
                <div className="flex items-center gap-1.5 text-xs overflow-x-auto no-scrollbar sm:flex-wrap w-full pb-0.5 sm:pb-0">
                  <span className="text-[11px] font-semibold text-dim mr-1 shrink-0">按币种筛选:</span>
                  <button
                    type="button"
                    onClick={() => setAnalyticsSymbolFilter('ALL')}
                    className={`px-3 py-1 rounded-full font-semibold transition whitespace-nowrap shrink-0 ${
                      analyticsSymbolFilter === 'ALL' ? 'btn-primary-pill' : 'btn-soft-pill'
                    }`}
                  >
                    全部币种 ({strategyFilteredTotalTrades})
                  </button>
                  {symbolFilterOptions.map((item) => (
                    <button
                      key={item.symbol}
                      type="button"
                      onClick={() => setAnalyticsSymbolFilter(item.symbol)}
                      className={`px-3 py-1 rounded-full font-mono text-[11px] font-semibold transition whitespace-nowrap shrink-0 ${
                        analyticsSymbolFilter === item.symbol ? 'btn-primary-pill' : 'btn-soft-pill'
                      }`}
                    >
                      {item.symbol.split('/')[0]} ({item.trades})
                    </button>
                  ))}
                </div>
              </div>

              {/* Mobile Card View (< md) */}
              <div className="md:hidden space-y-2.5">
                {filteredRecentTrades.length === 0 ? (
                  <div className="py-10 text-center text-xs text-dim">
                    {isLiveMode
                      ? '当前实盘通道尚无符合该策略/币种筛选条件的真实成交记录'
                      : '暂无符合筛选条件的成交记录，请等待脉冲信号或点击顶部「脉冲注入」按钮验证全流程'}
                  </div>
                ) : (
                  filteredRecentTrades.map((tr, i) => (
                    <div key={`mob-tr-${tr.id || i}`} className="surface-subtle p-3.5 space-y-2 text-xs">
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                          <span className="font-mono font-bold text-main break-all leading-snug">{tr.symbol}</span>
                          <span
                            className={`inline-flex items-center whitespace-nowrap px-2 py-0.5 rounded-full text-[10px] font-bold shrink-0 ${strategyBadgeClass(
                              tr._strategyType
                            )}`}
                          >
                            {tr._strategyLabel}
                          </span>
                          <span
                            className={`inline-flex items-center whitespace-nowrap px-2 py-0.5 rounded-full text-[10px] font-semibold shrink-0 ${
                              tr.side === 'LONG' ? 'bg-emerald-500/12 text-emerald-600' : 'bg-rose-500/12 text-rose-600'
                            }`}
                          >
                            {tr.side === 'LONG' ? '做多' : '做空'}
                          </span>
                        </div>
                        <span className={`font-mono font-bold whitespace-nowrap shrink-0 ${tr.net_pnl >= 0 ? 'text-emerald-500' : 'text-rose-500'}`}>
                          {tr.net_pnl >= 0 ? `+${Number(tr.net_pnl).toFixed(4)}` : Number(tr.net_pnl).toFixed(4)} U
                        </span>
                      </div>
                      <div className="space-y-1 font-mono text-[11px] text-sub">
                        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5">
                          <span className="break-all">开/平: {formatTradePrice(tr.entry, tr.symbol)} → {formatTradePrice(tr.exit, tr.symbol)}</span>
                          <span className="text-dim">耗时: {tr.hold_ms}ms · {Number(tr.signal_to_fill_ms || 0).toFixed(1)}ms</span>
                        </div>
                        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5">
                          <span>脉冲: {tr.jump_pct >= 0 ? `+${tr.jump_pct}%` : `${tr.jump_pct}%`}</span>
                          <span className="text-dim">手续费: {Number(tr.fee).toFixed(4)}</span>
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center justify-between gap-1.5 pt-1.5 border-t border-line">
                        <span
                          title={tr.ts_ms ? `${formatLocalDateTime(tr.ts_ms)} (${clientTzLabel})` : clientTzTooltip}
                          className="text-[11px] font-mono text-dim"
                        >
                          {formatLocalTimeMs(tr.ts_ms, tr.time)}
                        </span>
                        <span className={`inline-flex items-center px-2 py-0.5 rounded-full border text-[10px] font-medium leading-snug ${tr._badge.cls}`}>
                          {tr._badge.text}
                        </span>
                      </div>
                    </div>
                  ))
                )}
              </div>

              {/* Tablet / Desktop Table (>= md) */}
              <div className="hidden md:block overflow-x-auto">
                <table className="w-full min-w-[1160px] text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-line text-[11px] text-dim surface-subtle">
                      <th title={clientTzTooltip} className="py-3 px-3 font-medium whitespace-nowrap rounded-l-xl">
                        触发时间 ({clientTzLabel})
                      </th>
                      <th className="py-3 px-3 font-medium whitespace-nowrap">合约代号</th>
                      <th className="py-3 px-3 font-medium whitespace-nowrap">执行策略</th>
                      <th className="py-3 px-3 font-medium whitespace-nowrap">方向</th>
                      <th className="py-3 px-3 font-medium whitespace-nowrap">主所脉冲幅度</th>
                      <th className="py-3 px-3 font-medium whitespace-nowrap">收敛系数 β</th>
                      <th className="py-3 px-3 font-medium whitespace-nowrap">开仓均价</th>
                      <th className="py-3 px-3 font-medium whitespace-nowrap">平仓均价</th>
                      <th className="py-3 px-3 font-medium whitespace-nowrap">信号至成交</th>
                      <th className="py-3 px-3 font-medium whitespace-nowrap">持仓耗时</th>
                      <th className="py-3 px-3 font-medium whitespace-nowrap">平仓方式</th>
                      <th className="py-3 px-3 font-medium whitespace-nowrap">双边手续费</th>
                      <th className="py-3 px-3 font-medium whitespace-nowrap">净收益 (USDT)</th>
                      <th className="py-3 px-3 font-medium whitespace-nowrap rounded-r-xl">平仓归因</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y border-line font-mono">
                    {filteredRecentTrades.length === 0 ? (
                      <tr>
                        <td colSpan={14} className="py-14 text-center text-dim font-sans">
                          {isLiveMode
                            ? '当前实盘通道尚无符合该策略/币种筛选条件的真实成交记录'
                            : '暂无符合筛选条件的成交记录，请等待脉冲信号或点击顶部「脉冲注入」按钮验证全流程'}
                        </td>
                      </tr>
                    ) : (
                      filteredRecentTrades.map((tr, i) => (
                          <tr key={tr.id || i} className="hover:opacity-90 transition">
                            <td
                              title={tr.ts_ms ? `${formatLocalDateTime(tr.ts_ms)} (${clientTzLabel})` : clientTzTooltip}
                              className="py-3 px-3 text-dim whitespace-nowrap"
                            >
                              {formatLocalTimeMs(tr.ts_ms, tr.time)}
                            </td>
                            <td className="py-3 px-3 font-bold text-main whitespace-nowrap">{tr.symbol}</td>
                            <td className="py-3 px-3 font-sans whitespace-nowrap">
                              <span
                                className={`inline-flex items-center whitespace-nowrap px-2.5 py-0.5 rounded-full text-[11px] font-bold ${strategyBadgeClass(
                                  tr._strategyType
                                )}`}
                              >
                                {tr._strategyLabel}
                              </span>
                            </td>
                            <td className="py-3 px-3 font-sans whitespace-nowrap">
                              <span
                                className={`inline-flex items-center whitespace-nowrap px-2.5 py-0.5 rounded-full text-[11px] font-semibold ${
                                  tr.side === 'LONG'
                                    ? 'bg-emerald-500/12 text-emerald-600'
                                    : 'bg-rose-500/12 text-rose-600'
                                }`}
                              >
                                {tr.side === 'LONG' ? '做多' : '做空'}
                              </span>
                            </td>
                            <td
                              className={`py-3 px-3 font-bold whitespace-nowrap ${
                                tr.jump_pct >= 0 ? 'text-emerald-500' : 'text-rose-500'
                              }`}
                            >
                              {tr.jump_pct >= 0 ? `+${tr.jump_pct}%` : `${tr.jump_pct}%`}
                            </td>
                            <td className="py-3 px-3 text-sub whitespace-nowrap">{tr.beta_est}</td>
                            <td className="py-3 px-3 text-main whitespace-nowrap">{formatTradePrice(tr.entry, tr.symbol)}</td>
                            <td className="py-3 px-3 text-main whitespace-nowrap">{formatTradePrice(tr.exit, tr.symbol)}</td>
                            <td className="py-3 px-3 text-sub whitespace-nowrap">{Number(tr.signal_to_fill_ms || 0).toFixed(1)} ms</td>
                            <td className="py-3 px-3 text-sub whitespace-nowrap">{tr.hold_ms} ms</td>
                            <td className="py-3 px-3 font-sans whitespace-nowrap">
                              <span className="inline-flex items-center whitespace-nowrap px-2.5 py-0.5 rounded-full text-[11px] surface-subtle text-sub">
                                {tr.exit_order_type === 'MAKER_POST_ONLY' ? '被动挂单 (Maker)' : '主动吃单 (Taker)'}
                              </span>
                            </td>
                            <td className="py-3 px-3 text-dim whitespace-nowrap">{Number(tr.fee).toFixed(4)}</td>
                            <td
                              className={`py-3 px-3 font-bold whitespace-nowrap ${
                                tr.net_pnl >= 0 ? 'text-emerald-500' : 'text-rose-500'
                              }`}
                            >
                              {tr.net_pnl >= 0 ? `+${Number(tr.net_pnl).toFixed(4)}` : Number(tr.net_pnl).toFixed(4)}
                            </td>
                            <td className="py-3 px-3 font-sans whitespace-nowrap">
                              <span className={`inline-flex items-center whitespace-nowrap px-2.5 py-0.5 rounded-full border text-[11px] font-medium ${tr._badge.cls}`}>
                                {tr._badge.text}
                              </span>
                            </td>
                          </tr>
                        ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {/* ==================== TAB 5: MEMBERSHIP PURCHASE & MEMBER CENTER ==================== */}
        {activeTab === 'membership' && (
          <MembershipCenterView
            currentUser={currentUser}
            authToken={authToken}
            onUserUpdated={setCurrentUser}
            onTokenUpdated={(newToken) => {
              setAuthToken(newToken);
              localStorage.setItem('sniper_auth_token', newToken);
            }}
            onOpenAuthModal={openAuthModal}
            onSwitchToLive={() => {
              handleModeToggle('LIVE');
              setActiveTab('radar');
            }}
            showToast={showToast}
          />
        )}

        {/* ==================== TAB 6: ADMIN USER & MEMBERSHIP MANAGEMENT ==================== */}
        {activeTab === 'admin' && (
          <AdminSystemView
            currentUser={currentUser}
            authToken={authToken}
            onCurrentUserRefresh={() => refreshCurrentUser()}
            onOpenAuthModal={openAuthModal}
            showToast={showToast}
          />
        )}
      </main>

      {/* ==================== MOBILE FLOATING BOTTOM QUICK BAR (< lg) ==================== */}
      <nav
        aria-label="移动端快捷导航"
        className="lg:hidden fixed bottom-0 inset-x-0 z-30 neu-bottom-bar"
      >
        <div className="grid grid-cols-5 items-center h-14 px-1.5 gap-1">
          {mobileBottomTabs.map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => requestSwitchTab(tab.id)}
                className={`flex flex-col items-center justify-center gap-0.5 h-11 rounded-2xl text-[10px] font-semibold transition-all ${
                  active ? 'btn-primary-pill !gap-0.5 !rounded-2xl' : 'text-sub hover:text-main'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" strokeWidth={active ? 2.1 : 1.8} />
                <span className="leading-none truncate max-w-full">{tab.shortLabel}</span>
              </button>
            );
          })}
          <button
            type="button"
            onClick={() => setMobileMenuOpen(true)}
            className={`flex flex-col items-center justify-center gap-0.5 h-11 rounded-2xl text-[10px] font-semibold transition-all ${
              mobileMenuOpen || !mobileBottomTabs.some((t) => t.id === activeTab)
                ? 'neu-btn text-main !gap-0.5 !rounded-2xl'
                : 'text-sub hover:text-main'
            }`}
            aria-label="更多功能与交易控制"
          >
            <Menu className="w-4 h-4 shrink-0" strokeWidth={1.9} />
            <span className="leading-none">控制台</span>
          </button>
        </div>
      </nav>

      {/* ==================== UNSAVED STRATEGY CHANGES NAVIGATION GUARD MODAL ==================== */}
      {unsavedNavPrompt && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/45 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-label="未保存策略参数提醒"
          onClick={() => !savingDraftOnSwitch && setUnsavedNavPrompt(null)}
        >
          <div
            className="surface-card w-full max-w-md p-5 sm:p-6 space-y-4 shadow-2xl border border-amber-500/35"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-full bg-amber-500/15 text-amber-600 dark:text-amber-400 flex items-center justify-center shrink-0">
                  <AlertTriangle className="w-4 h-4" strokeWidth={2.1} />
                </div>
                <div>
                  <h3 className="text-sm sm:text-base font-bold text-main">
                    {savedCurrentStrategy?.symbol?.replace(':USDT', '') || '当前标的'} 有未保存的参数修改
                  </h3>
                  <p className="text-[11px] text-dim mt-0.5">
                    未保存的修改不会应用到后台实盘运行策略
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={savingDraftOnSwitch}
                onClick={() => setUnsavedNavPrompt(null)}
                className="w-7 h-7 rounded-full neu-btn flex items-center justify-center text-sub hover:text-main shrink-0"
                aria-label="关闭弹窗"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>

            <div className="surface-subtle p-3.5 rounded-2xl text-xs space-y-1.5">
              <div className="text-main font-semibold">
                已改动 {unsavedDiffLabels.length} 项：
                <span className="text-amber-600 dark:text-amber-300 ml-1">
                  {unsavedDiffLabels.join('、')}
                </span>
              </div>
              <div className="text-[11px] text-sub leading-relaxed">
                • 选择<strong>「保存并切换」</strong>：立即写入服务器并热更新到实盘策略后再切换。
                <br />• 选择<strong>「放弃修改并切换」</strong>：丢弃本次草稿，切回该标的时将如实显示原已保存参数。
              </div>
            </div>

            <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={savingDraftOnSwitch}
                onClick={() => setUnsavedNavPrompt(null)}
                className="btn-soft-pill px-4 py-2 text-xs text-sub hover:text-main justify-center"
              >
                继续编辑
              </button>
              <button
                type="button"
                disabled={savingDraftOnSwitch}
                onClick={handleConfirmPromptDiscardAndSwitch}
                className="btn-soft-pill px-4 py-2 text-xs text-rose-600 dark:text-rose-400 justify-center"
              >
                放弃修改并切换
              </button>
              <button
                type="button"
                disabled={savingDraftOnSwitch}
                onClick={handleConfirmPromptSaveAndSwitch}
                className="btn-primary-pill px-5 py-2 text-xs justify-center"
              >
                {savingDraftOnSwitch ? '保存中…' : '保存并切换'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
