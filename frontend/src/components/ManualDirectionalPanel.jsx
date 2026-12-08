import React, { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowDownRight,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronUp,
  Layers,
  Lock,
  PauseCircle,
  PlayCircle,
  Plus,
  RefreshCw,
  Search,
  Shield,
  Sliders,
  Trash2,
  X,
  Zap,
} from 'lucide-react';

const CATEGORY_META = {
  CRYPTO: { label: '加密', cls: 'bg-sky-500/12 text-sky-600 dark:text-sky-300' },
  US_STOCK: { label: '美股', cls: 'bg-indigo-500/12 text-indigo-600 dark:text-indigo-300' },
  COMMODITY: { label: '大宗', cls: 'bg-amber-500/12 text-amber-700 dark:text-amber-300' },
};

const DEFAULT_TEMPLATE = {
  order_usdt: 10,
  leverage: 5,
  grid_levels: 5,
  grid_step_pct: 0.008,
  grid_take_profit_pct: 0.0085,
  grid_range_pct: 0.046,
  grid_stop_loss_pct: 0.038,
  sl_trigger_px_type: 'mark',
  slippage_pct: 0.0005,
  grid_recenter_enabled: true,
  use_post_only_tp: true,
  rev_l_pcts: '100,70,40,100,0',
  rev_s_pcts: '40,40,40,40,40',
  rev_c_pct: 100,
  rev_trail_start_level: 2,
  rev_trail_retracement_pct: 0.008,
  rev_max_level_mode: 'CAP_TP',
  rev_breakeven_start_level: 2,
};

const DEFAULT_L_PCT_LIST = [100, 70, 40, 100, 0];
const DEFAULT_S_PCT_LIST = [40, 40, 40, 40, 40];

const MANUAL_EXIT_REASON_LABEL = {
  GRID_TRAIL_TP: '移动止盈',
  GRID_GROUP_TP: '顶格全平',
  GRID_BREAKEVEN_TP: '全局保本',
  GRID_GLOBAL_SL: '全局止损',
  GRID_TP: '网格止盈',
  GRID_SL: '网格止损',
  GRID_SL_BREACHED: '止损击穿急平',
  GRID_SL_FAILOVER: '条件止损兜底',
  GRID_RECONCILE_RESIDUAL: '对账残仓清零',
  MANUAL_CLOSE: '手动平仓',
  KILL_SWITCH: '熔断清仓',
};

function formatManualExitReason(rawReason) {
  const raw = String(rawReason || '').trim();
  if (!raw) return '';
  if (MANUAL_EXIT_REASON_LABEL[raw]) return MANUAL_EXIT_REASON_LABEL[raw];
  const base = raw.replace(/_(?:LONG|SHORT)?_?(?:Q|QS|C|CS|[LS]\d+)$/i, '');
  return MANUAL_EXIT_REASON_LABEL[base] || raw;
}

const PAUSED_AFTER_STATUSES = new Set(['TP_STANDBY', 'SL_STANDBY', 'MANUAL_STANDBY']);
const ACTIVE_POOL_STATUSES = new Set([
  'RUNNING_LONG',
  'RUNNING_SHORT',
  'PENDING_LONG',
  'PENDING_SHORT',
  'LAUNCHING',
  'PENDING_RECONCILE',
]);

function parsePctArray(rawStr, count, fallbackArr, minFirst = 0) {
  const n = Math.max(1, Math.min(20, Math.round(Number(count) || 5)));
  const out = [];
  if (rawStr !== undefined && rawStr !== null && String(rawStr).trim() !== '') {
    String(rawStr)
      .trim()
      .split(/[,;，；\s]+/)
      .forEach((tok) => {
        const clean = tok.replace('%', '').trim();
        if (!clean) return;
        const v = Number(clean);
        if (Number.isFinite(v)) out.push(Math.max(0, Math.min(1000, Number(v.toFixed(2)))));
      });
  }
  const base = out.length > 0 ? out : [...fallbackArr];
  base[0] = Math.max(minFirst, base[0]);
  while (base.length < n) base.push(base[base.length - 1]);
  return base.slice(0, n);
}

function renderStatusPill(item) {
  const st = item.status || 'STANDBY';
  if (st === 'RUNNING_LONG') {
    return (
      <span className="px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">
        多·{item.open_slots || 1}格
      </span>
    );
  }
  if (st === 'RUNNING_SHORT') {
    return (
      <span className="px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-rose-500/15 text-rose-600 dark:text-rose-300">
        空·{item.open_slots || 1}格
      </span>
    );
  }
  if (st === 'PENDING_LONG') {
    return (
      <span className="px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/35 animate-pulse">
        挂买一{item.pending_entry_price > 0 ? `·${item.pending_entry_price}` : ''}
      </span>
    );
  }
  if (st === 'PENDING_SHORT') {
    return (
      <span className="px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-rose-500/15 text-rose-600 dark:text-rose-300 border border-rose-500/35 animate-pulse">
        挂卖一{item.pending_entry_price > 0 ? `·${item.pending_entry_price}` : ''}
      </span>
    );
  }
  if (st === 'LAUNCHING') {
    return (
      <span className="px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/15 text-amber-700 dark:text-amber-300 animate-pulse">
        建仓中
      </span>
    );
  }
  if (st === 'PENDING_RECONCILE') {
    return (
      <span className="px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-sky-500/15 text-sky-600 dark:text-sky-300">
        清零中
      </span>
    );
  }
  if (st === 'TP_STANDBY') {
    return (
      <span className="px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-teal-500/15 text-teal-700 dark:text-teal-300">
        已止盈暂停
      </span>
    );
  }
  if (st === 'SL_STANDBY') {
    return (
      <span className="px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/15 text-amber-700 dark:text-amber-300">
        已止损暂停
      </span>
    );
  }
  if (st === 'MANUAL_STANDBY') {
    return (
      <span className="px-1.5 py-0.5 rounded-full text-[10px] font-semibold surface-subtle text-sub">
        已平待命
      </span>
    );
  }
  if (st === 'PAUSED_OTHER') {
    return (
      <span
        className="px-1.5 py-0.5 rounded-full text-[10px] font-semibold bg-indigo-500/12 text-indigo-700 dark:text-indigo-300"
        title={`原${item.conflict_strategy_label || '其他'}已暂停且空仓，开仓时自动切换`}
      >
        可切
      </span>
    );
  }
  if (st === 'CONFLICT_OTHER') {
    return (
      <span
        className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full text-[10px] font-semibold bg-slate-500/15 text-dim"
        title={`原${item.conflict_strategy_label || '其他策略'}运行中或有持仓，严格保护跳过`}
      >
        <Lock className="w-2.5 h-2.5" />
        保护
      </span>
    );
  }
  return <span className="px-1.5 py-0.5 rounded-full text-[10px] font-medium surface-subtle text-dim">待命</span>;
}

export default function ManualDirectionalPanel({
  authFetch,
  currentUser,
  snapshotStateRev = -1,
  snapshotBootId = '',
  onSyncStrategiesAndSnapshot,
  showToast,
  onOpenAuth,
  onStartTrading,
  onClearKillSwitch,
  onRefreshBalance,
}) {
  const [poolData, setPoolData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [refreshingBbo, setRefreshingBbo] = useState(false);
  const [unblocking, setUnblocking] = useState(false);
  const [selectedSymbols, setSelectedSymbols] = useState(() => new Set());
  const [autoSelectNotice, setAutoSelectNotice] = useState('');
  const [categoryTab, setCategoryTab] = useState('ALL');
  const [poolSearch, setPoolSearch] = useState('');

  // Streamlined right-column parameter form (auto-applied on launch!)
  const [templateDraft, setTemplateDraft] = useState(DEFAULT_TEMPLATE);
  const [templateDirty, setTemplateDirty] = useState(false);
  const [showAdvancedWeights, setShowAdvancedWeights] = useState(false);
  const [savingTemplate, setSavingTemplate] = useState(false);

  // Smart default-ON execution switches + BBO Limit vs IOC entry mode
  const [entryMode, setEntryMode] = useState('BBO_LIMIT'); // 'BBO_LIMIT' (买一/卖一挂单) | 'IOC' (对手价吃单)
  const [takeoverPaused, setTakeoverPaused] = useState(true);
  const [autoSnapMin, setAutoSnapMin] = useState(true);

  // Quick add OKX catalog search
  const [catalogQuery, setCatalogQuery] = useState('');
  const [catalogItems, setCatalogItems] = useState([]);
  const [catalogOpen, setCatalogOpen] = useState(false);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [mutatingPool, setMutatingPool] = useState(false);
  const [confirmResetDefault, setConfirmResetDefault] = useState(false);

  // Compact confirm modal + last launch report
  const [launchModal, setLaunchModal] = useState(null);
  const [lastLaunchReport, setLastLaunchReport] = useState(null);
  const [closingBatch, setClosingBatch] = useState(false);
  const [confirmCloseAll, setConfirmCloseAll] = useState(false);

  const catalogTimerRef = useRef(null);
  const batchPollRef = useRef(null);
  const revSyncTimerRef = useRef(null);
  const templateDirtyRef = useRef(false);
  templateDirtyRef.current = templateDirty;
  const hasPoolDataRef = useRef(false);
  hasPoolDataRef.current = Boolean(poolData);
  const poolMetaRef = useRef({ bootId: '', rev: -1, reqSeq: 0 });
  const reqSeqCounterRef = useRef(0);
  const userTouchedSelectionRef = useRef(false);
  const prevActiveSymsRef = useRef(new Set());

  useEffect(() => {
    if (!confirmResetDefault) return undefined;
    const t = setTimeout(() => setConfirmResetDefault(false), 6000);
    return () => clearTimeout(t);
  }, [confirmResetDefault]);

  useEffect(() => {
    if (!confirmCloseAll) return undefined;
    const t = setTimeout(() => setConfirmCloseAll(false), 6000);
    return () => clearTimeout(t);
  }, [confirmCloseAll]);

  const applyPoolData = useCallback((nextData, isMutation = false, reqSeq = 0) => {
    if (!nextData || typeof nextData !== 'object') return false;
    const nextBootId = String(nextData.engine_boot_id || '');
    const hasRev = nextData.state_rev !== undefined && Number.isFinite(Number(nextData.state_rev));
    const nextRev = hasRev ? Number(nextData.state_rev) : -1;
    const cur = poolMetaRef.current;

    // Engine restart or tenant switch: always accept & re-anchor
    if (nextBootId && cur.bootId && nextBootId !== cur.bootId) {
      poolMetaRef.current = { bootId: nextBootId, rev: nextRev, reqSeq: Math.max(cur.reqSeq, reqSeq) };
      setPoolData(nextData);
      return true;
    }

    if (hasRev && cur.rev >= 0) {
      if (nextRev < cur.rev) return false;
      if (nextRev === cur.rev && !isMutation && reqSeq > 0 && reqSeq < cur.reqSeq) return false;
    } else if (!isMutation && reqSeq > 0 && reqSeq < cur.reqSeq) {
      return false;
    }

    poolMetaRef.current = {
      bootId: nextBootId || cur.bootId,
      rev: hasRev ? Math.max(cur.rev, nextRev) : cur.rev,
      reqSeq: Math.max(cur.reqSeq, reqSeq),
    };
    setPoolData(nextData);
    return true;
  }, []);

  const fetchPool = useCallback(
    async (refreshBbo = false) => {
      const mySeq = ++reqSeqCounterRef.current;
      try {
        if (refreshBbo) setRefreshingBbo(true);
        else if (!hasPoolDataRef.current) setLoading(true);
        const res = await authFetch(`/api/manual-dir/pool${refreshBbo ? '?refresh_bbo=true' : ''}`);
        if (!res.ok) return;
        const data = await res.json();
        if (data?.ok) {
          const accepted = applyPoolData(data, false, mySeq);
          if (accepted && data.template && !templateDirtyRef.current) {
            setTemplateDraft({ ...DEFAULT_TEMPLATE, ...data.template });
          }
        }
      } catch {
        // ignore transient network errors
      } finally {
        setLoading(false);
        setRefreshingBbo(false);
      }
    },
    [authFetch, applyPoolData]
  );

  useEffect(() => {
    fetchPool(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Live-sync pool whenever backend state_rev advances (e.g. BBO limit fills, TP/SL auto-pause, cross-tab pause, kill-switch)
  useEffect(() => {
    if (!hasPoolDataRef.current) return undefined;
    const cur = poolMetaRef.current;
    const bootChanged = Boolean(snapshotBootId && cur.bootId && snapshotBootId !== cur.bootId);
    const revAdvanced = Number.isFinite(Number(snapshotStateRev)) && Number(snapshotStateRev) > cur.rev;
    if (!bootChanged && !revAdvanced) return undefined;
    if (revSyncTimerRef.current) clearTimeout(revSyncTimerRef.current);
    revSyncTimerRef.current = setTimeout(() => {
      fetchPool(false);
    }, 220);
    return () => {
      if (revSyncTimerRef.current) {
        clearTimeout(revSyncTimerRef.current);
        revSyncTimerRef.current = null;
      }
    };
  }, [snapshotBootId, snapshotStateRev, fetchPool]);

  const batchRunning = Boolean(poolData?.batch_status?.running);
  const hasActiveOrPendingPool =
    Number(poolData?.summary?.pending_limit || 0) +
      Number(poolData?.summary?.launching || 0) +
      Number(poolData?.summary?.pending_reconcile || 0) +
      Number(poolData?.summary?.running_long || 0) +
      Number(poolData?.summary?.running_short || 0) >
    0;
  useEffect(() => {
    if (!batchRunning && !hasActiveOrPendingPool) {
      if (batchPollRef.current) {
        clearInterval(batchPollRef.current);
        batchPollRef.current = null;
      }
      return undefined;
    }
    const intervalMs = batchRunning ? 1500 : 4000;
    batchPollRef.current = setInterval(() => {
      if (typeof document === 'undefined' || !document.hidden) {
        fetchPool(false);
      }
    }, intervalMs);
    return () => {
      if (batchPollRef.current) {
        clearInterval(batchPollRef.current);
        batchPollRef.current = null;
      }
    };
  }, [batchRunning, hasActiveOrPendingPool, fetchPool]);

  const runCatalogSearch = useCallback(
    async (q) => {
      setCatalogLoading(true);
      try {
        const params = new URLSearchParams({ q: q || '', category: 'ALL', limit: '45' });
        const res = await authFetch(`/api/manual-dir/catalog?${params.toString()}`);
        if (res.ok) {
          const data = await res.json();
          setCatalogItems(Array.isArray(data?.items) ? data.items : []);
        }
      } catch {
        // ignore
      } finally {
        setCatalogLoading(false);
      }
    },
    [authFetch]
  );

  useEffect(() => {
    if (!catalogOpen) return;
    if (catalogTimerRef.current) clearTimeout(catalogTimerRef.current);
    catalogTimerRef.current = setTimeout(() => runCatalogSearch(catalogQuery), 200);
    return () => {
      if (catalogTimerRef.current) clearTimeout(catalogTimerRef.current);
    };
  }, [catalogOpen, catalogQuery, runCatalogSearch]);

  const updateTemplateField = (patch) => {
    setTemplateDraft((prev) => ({ ...prev, ...patch }));
    setTemplateDirty(true);
  };

  const poolItems = useMemo(() => (Array.isArray(poolData?.pool) ? poolData.pool : []), [poolData]);
  const lastLaunchedSymbols = useMemo(
    () => (Array.isArray(poolData?.last_launched_symbols) ? poolData.last_launched_symbols : []),
    [poolData]
  );
  const lastLaunchedSet = useMemo(() => new Set(lastLaunchedSymbols), [lastLaunchedSymbols]);
  const summary = poolData?.summary || {};
  const budget = poolData?.account_budget || {};
  const batchStatus = poolData?.batch_status || {};

  // Default-select recently run & post-pause symbols so user can immediately 1-click re-launch Long/Short!
  useEffect(() => {
    if (!poolItems.length) return;
    const pausedAfterSyms = poolItems.filter((it) => PAUSED_AFTER_STATUSES.has(it.status)).map((it) => it.symbol);
    const activeSyms = poolItems.filter((it) => ACTIVE_POOL_STATUSES.has(it.status)).map((it) => it.symbol);
    const eligibleLastLaunched = poolItems
      .filter((it) => lastLaunchedSet.has(it.symbol) && it.eligible_now)
      .map((it) => it.symbol);
    const anyLastLaunched = poolItems.filter((it) => lastLaunchedSet.has(it.symbol)).map((it) => it.symbol);

    // Detect symbols that JUST transitioned from active/running -> paused-after-run live!
    const newlyPaused = pausedAfterSyms.filter((sym) => prevActiveSymsRef.current.has(sym));
    prevActiveSymsRef.current = new Set(activeSyms);

    if (!userTouchedSelectionRef.current) {
      const preferred = Array.from(new Set([...pausedAfterSyms, ...eligibleLastLaunched]));
      if (preferred.length > 0) {
        setSelectedSymbols(new Set(preferred));
        setAutoSelectNotice(
          `已默认勾选 ${preferred.length} 个刚运行/止盈止损暂停的标的，方便直接一键开多或开空`
        );
      } else if (anyLastLaunched.length > 0 || activeSyms.length > 0) {
        const fallback = anyLastLaunched.length > 0 ? anyLastLaunched : activeSyms;
        setSelectedSymbols(new Set(fallback));
        setAutoSelectNotice(`已默认定位最近运行的 ${fallback.length} 个标的`);
      }
    } else if (newlyPaused.length > 0) {
      // Automatically add newly auto-paused symbols to selection so user can re-launch without hunting
      setSelectedSymbols((prev) => {
        const next = new Set(prev);
        newlyPaused.forEach((s) => next.add(s));
        return next;
      });
    }
  }, [poolItems, lastLaunchedSet]);

  const filteredPool = useMemo(() => {
    const q = poolSearch.trim().toUpperCase();
    const list = poolItems.filter((it) => {
      if (categoryTab === 'CRYPTO' && it.category !== 'CRYPTO') return false;
      if (categoryTab === 'US_STOCK' && it.category !== 'US_STOCK' && it.category !== 'COMMODITY') return false;
      if (categoryTab === 'RUNNING' && !ACTIVE_POOL_STATUSES.has(it.status)) return false;
      if (categoryTab === 'PAUSED_AFTER' && !PAUSED_AFTER_STATUSES.has(it.status)) return false;
      if (categoryTab === 'ELIGIBLE' && !it.eligible_now) return false;
      if (q) {
        return (
          String(it.base || '').toUpperCase().includes(q) ||
          String(it.symbol || '').toUpperCase().includes(q) ||
          String(it.name || '').toUpperCase().includes(q)
        );
      }
      return true;
    });
    // Float recently paused (ready to re-launch), currently running/pending, and last-launched cohort to the top
    const rankOf = (it) => {
      if (PAUSED_AFTER_STATUSES.has(it.status)) return 0;
      if (ACTIVE_POOL_STATUSES.has(it.status)) return 1;
      if (lastLaunchedSet.has(it.symbol)) return 2;
      return 3;
    };
    return list
      .map((it, origIdx) => ({ it, origIdx, rank: rankOf(it) }))
      .sort((a, b) => {
        if (a.rank !== b.rank) return a.rank - b.rank;
        if (a.rank === 0) {
          const tsDiff = Number(b.it.last_cycle_closed_ts_ms || 0) - Number(a.it.last_cycle_closed_ts_ms || 0);
          if (tsDiff !== 0) return tsDiff;
        }
        return a.origIdx - b.origIdx;
      })
      .map((x) => x.it);
  }, [poolItems, categoryTab, poolSearch, lastLaunchedSet]);

  const toggleSelect = (sym) => {
    userTouchedSelectionRef.current = true;
    setAutoSelectNotice('');
    setSelectedSymbols((prev) => {
      const next = new Set(prev);
      if (next.has(sym)) next.delete(sym);
      else next.add(sym);
      return next;
    });
  };

  const handlePoolMutation = async (payload) => {
    if (!currentUser) {
      onOpenAuth?.('login');
      return;
    }
    setMutatingPool(true);
    try {
      const res = await authFetch('/api/manual-dir/pool', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showToast(data?.detail || data?.message || '更新标的池失败', 'error');
        return;
      }
      applyPoolData(data, true, ++reqSeqCounterRef.current);
      if (data.template && payload.action === 'update_template') {
        setTemplateDraft({ ...DEFAULT_TEMPLATE, ...data.template });
        setTemplateDirty(false);
      }
      onSyncStrategiesAndSnapshot?.(data);
      if (payload.action === 'remove') {
        const rmSet = new Set(payload.symbols || []);
        setSelectedSymbols((prev) => {
          const next = new Set(prev);
          rmSet.forEach((s) => next.delete(s));
          return next;
        });
      }
      if (payload.action === 'reset_default') {
        setConfirmResetDefault(false);
        setSelectedSymbols(new Set());
      }
      showToast(
        data.message || '标的池已更新',
        data.rejected?.length > 0 && !data.added?.length ? 'error' : 'success'
      );
      if (catalogOpen) runCatalogSearch(catalogQuery);
    } catch (err) {
      showToast(`更新异常: ${err.message}`, 'error');
    } finally {
      setMutatingPool(false);
    }
  };

  const handleQuickAddText = async () => {
    const tokens = catalogQuery
      .trim()
      .split(/[,;，；\s]+/)
      .map((t) => t.trim())
      .filter(Boolean);
    if (!tokens.length) return;
    await handlePoolMutation({ action: 'add', symbols: tokens });
    setCatalogQuery('');
  };

  const handleInlineUnblock = async (kind) => {
    setUnblocking(true);
    try {
      if (kind === 'kill_switch' && onClearKillSwitch) {
        await onClearKillSwitch();
      } else if (kind === 'start_trading' && onStartTrading) {
        await onStartTrading();
      } else if (kind === 'refresh_balance' && onRefreshBalance) {
        await onRefreshBalance();
      }
      await fetchPool(false);
    } finally {
      setUnblocking(false);
    }
  };

  const openLaunchPreview = async (side, explicitSymbols = null) => {
    const targetSyms =
      Array.isArray(explicitSymbols) && explicitSymbols.length > 0
        ? explicitSymbols
        : selectedSymbols.size > 0
        ? Array.from(selectedSymbols)
        : [];
    setLaunchModal({
      side,
      symbols: targetSyms,
      preview: null,
      loading: true,
      submitting: false,
      error: '',
    });
    try {
      const res = await authFetch('/api/manual-dir/launch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          side,
          entry_mode: entryMode,
          symbols: targetSyms,
          template: templateDraft,
          sync_template: true,
          takeover_paused_other: takeoverPaused,
          auto_snap_min_notional: autoSnapMin,
          dry_run: true,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setLaunchModal((prev) =>
          prev ? { ...prev, loading: false, error: data?.detail || data?.error || '预检失败' } : null
        );
        return;
      }
      if (data?.pool_status) applyPoolData(data.pool_status, false, ++reqSeqCounterRef.current);
      setLaunchModal((prev) =>
        prev ? { ...prev, loading: false, preview: data, error: data.ok ? '' : data.error || '预检失败' } : null
      );
    } catch (err) {
      setLaunchModal((prev) => (prev ? { ...prev, loading: false, error: err.message } : null));
    }
  };

  const confirmExecuteLaunch = async () => {
    if (!launchModal) return;
    if (!currentUser) {
      setLaunchModal(null);
      onOpenAuth?.('login');
      return;
    }
    setLaunchModal((prev) => (prev ? { ...prev, submitting: true, error: '' } : null));
    try {
      const res = await authFetch('/api/manual-dir/launch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          side: launchModal.side,
          entry_mode: entryMode,
          symbols: launchModal.symbols,
          template: templateDraft,
          sync_template: true,
          takeover_paused_other: takeoverPaused,
          auto_snap_min_notional: autoSnapMin,
          dry_run: false,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (data?.pool_status) {
        applyPoolData(data.pool_status, true, ++reqSeqCounterRef.current);
        if (data.pool_status.template) {
          setTemplateDraft({ ...DEFAULT_TEMPLATE, ...data.pool_status.template });
          setTemplateDirty(false);
        }
      }
      onSyncStrategiesAndSnapshot?.(data);
      if (!res.ok || !data?.ok) {
        const errMsg = data?.detail || data?.error || data?.message || '一键建仓未成功';
        if (Array.isArray(data?.results) && data.results.length > 0) {
          setLastLaunchReport({
            side: launchModal.side,
            ok: false,
            message: errMsg,
            results: data.results,
          });
          setLaunchModal(null);
        } else {
          setLaunchModal((prev) => (prev ? { ...prev, submitting: false, error: errMsg } : null));
        }
        showToast(errMsg, 'error');
        return;
      }
      setLaunchModal(null);
      if (Array.isArray(data?.results) && data.results.length > 0) {
        setLastLaunchReport({
          side: launchModal.side,
          ok: true,
          message: data.message,
          results: data.results,
        });
      }
      showToast(data.message || '一键方向建仓已执行', 'success');
    } catch (err) {
      setLaunchModal((prev) => (prev ? { ...prev, submitting: false, error: err.message } : null));
      showToast(`一键建仓异常: ${err.message}`, 'error');
    }
  };

  const handleCloseManualDir = async (explicitSymbols = null) => {
    if (!currentUser) {
      onOpenAuth?.('login');
      return;
    }
    setClosingBatch(true);
    try {
      const syms =
        Array.isArray(explicitSymbols) && explicitSymbols.length > 0
          ? explicitSymbols
          : selectedSymbols.size > 0
          ? Array.from(selectedSymbols)
          : [];
      const res = await authFetch('/api/manual-dir/close', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbols: syms }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showToast(data?.detail || data?.message || '平仓失败', 'error');
        return;
      }
      if (data?.pool_status) applyPoolData(data.pool_status, true, ++reqSeqCounterRef.current);
      onSyncStrategiesAndSnapshot?.(data);
      setConfirmCloseAll(false);
      // Keep closed symbols selected so user can immediately click Long/Short to reverse/re-enter!
      if (Array.isArray(syms) && syms.length > 0) {
        userTouchedSelectionRef.current = true;
        setSelectedSymbols(new Set(syms));
      }
      showToast(data.message || '已平仓并切回待命', data.ok ? 'success' : 'error');
    } catch (err) {
      showToast(`平仓异常: ${err.message}`, 'error');
    } finally {
      setClosingBatch(false);
    }
  };

  // Live instant cost preview on right panel
  const tplN = Math.max(1, Math.min(20, Math.round(Number(templateDraft.grid_levels ?? 5) || 5)));
  const tplLPcts = parsePctArray(templateDraft.rev_l_pcts, tplN, DEFAULT_L_PCT_LIST, 1);
  const tplSPcts = parsePctArray(templateDraft.rev_s_pcts, tplN, DEFAULT_S_PCT_LIST, 0);
  const minActiveOscUsdt = useMemo(() => {
    const pos = tplSPcts.filter((v) => Number(v) > 0);
    if (!pos.length) return 0;
    return (Math.max(1, Number(templateDraft.order_usdt || 10)) * Math.min(...pos)) / 100;
  }, [tplSPcts, templateDraft.order_usdt]);
  const rawTrig = Number(templateDraft.rev_trail_start_level ?? 2);
  const effTrig = rawTrig <= 0 || rawTrig > tplN ? tplN : Math.round(rawTrig);
  const effMaxMode = effTrig >= tplN ? 'TRAIL_ONLY' : templateDraft.rev_max_level_mode || 'CAP_TP';
  const rawBe =
    templateDraft.rev_breakeven_start_level === undefined || templateDraft.rev_breakeven_start_level === null
      ? 2
      : Number(templateDraft.rev_breakeven_start_level);
  const effBeLvl = rawBe <= 0 ? 0 : Math.min(tplN, Math.round(rawBe));

  const updatePctAt = (fieldKey, curArr, idx, nextNum, minFirst = 0) => {
    const updated = [...curArr];
    updated[idx] = Math.max(
      idx === 0 ? minFirst : 0,
      Math.min(1000, Number.isFinite(nextNum) ? Number(nextNum.toFixed(1)) : 0)
    );
    updateTemplateField({ [fieldKey]: updated.join(',') });
  };

  const liveEst = useMemo(() => {
    const candidates =
      selectedSymbols.size > 0
        ? poolItems.filter((it) => selectedSymbols.has(it.symbol))
        : poolItems;
    const baseRatio = Math.max(0.01, (tplLPcts[0] || 100) / 100);
    const lev = Math.max(1, Number(templateDraft.leverage || 5));
    const ordU = Math.max(1, Number(templateDraft.order_usdt || 10));
    let count = 0;
    let notional = 0;
    for (const it of candidates) {
      if (
        it.status === 'CONFLICT_OTHER' ||
        it.status === 'RUNNING_LONG' ||
        it.status === 'RUNNING_SHORT' ||
        it.status === 'PENDING_LONG' ||
        it.status === 'PENDING_SHORT'
      )
        continue;
      if (it.status === 'PAUSED_OTHER' && !takeoverPaused) continue;
      let eff = ordU * baseRatio;
      if (it.min_notional_usdt > 0 && eff < it.min_notional_usdt * 1.01) {
        if (autoSnapMin) eff = it.min_notional_usdt * 1.06;
        else continue;
      }
      count += 1;
      notional += eff;
    }
    return {
      count,
      notional: Number(notional.toFixed(1)),
      margin: Number((notional / lev).toFixed(2)),
    };
  }, [poolItems, selectedSymbols, templateDraft.order_usdt, templateDraft.leverage, tplLPcts, takeoverPaused, autoSnapMin]);

  const pendingLimitCount = Number(summary.pending_limit || 0);
  const pausedAfterCount =
    Number(summary.tp_standby || 0) + Number(summary.sl_standby || 0) + Number(summary.manual_standby || 0);
  const runningTotal =
    Number(summary.running_long || 0) +
    Number(summary.running_short || 0) +
    pendingLimitCount +
    Number(summary.launching || 0);
  const selectedCount = selectedSymbols.size;

  // Live L2 breakeven floor headroom check (warns when equal/heavy L2 weight makes L2 trailing floor sit <0.35% below L2)
  const l2FloorHeadroomInfo = useMemo(() => {
    if (effTrig !== 2 || tplN < 2) return null;
    const w1 = Math.max(1, Number(tplLPcts[0] || 100));
    const w2 = Math.max(0, Number(tplLPcts[1] || 0));
    if (w2 <= 0) return null;
    const step = Math.max(0.0005, Number(templateDraft.grid_step_pct ?? 0.008));
    const retr = Math.max(0.001, Number(templateDraft.rev_trail_retracement_pct ?? 0.008));
    const l1Rel = 1.0 + step;
    const l2Rel = 1.0 + 2.0 * step;
    const vwapRel = (w1 * l1Rel + w2 * l2Rel) / (w1 + w2);
    const floorRel = vwapRel * (1.0 + 0.0019);
    const headroomPct = ((l2Rel - floorRel) / l2Rel) * 100;
    const retrPct = retr * 100;
    if (headroomPct < retrPct * 0.65 && headroomPct < 0.45) {
      return {
        headroomPct: Math.max(0.05, Number(headroomPct.toFixed(2))),
        retrPct: Number(retrPct.toFixed(2)),
        w2,
      };
    }
    return null;
  }, [effTrig, tplN, tplLPcts, templateDraft.grid_step_pct, templateDraft.rev_trail_retracement_pct]);
  const availUsdt = Number(budget.usdt_avail_usdt || 0);
  const needsKillClear = Boolean(budget.kill_switch_active);
  const needsTradingStart = !budget.trading_active && !needsKillClear;

  return (
    <div className="space-y-4 text-xs">
      {/* Top Compact Status + Inline Unblock Header */}
      <div className="surface-card p-4 sm:p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <div className="icon-box w-8 h-8">
              <Layers className="w-4 h-4 text-indigo-600 dark:text-indigo-400" strokeWidth={2} />
            </div>
            <h2 className="text-base sm:text-lg font-bold text-main">多空方向一键开仓</h2>
            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-indigo-500/15 text-indigo-700 dark:text-indigo-300">
              同多空震荡网格 · 仅手动开仓 · 止盈/止损后自动暂停
            </span>
          </div>
          <p className="text-[11px] text-dim mt-1">
            左边勾选标的（默认内置 OKX 市值前 100 美股 + 加密合约），右边设好参数，直接点「一键开多」或「一键开空」即可同时建仓。
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <div className="flex flex-wrap items-center gap-2 px-3 py-1.5 rounded-xl surface-subtle font-mono text-[11px]">
            <span className="text-dim">可用保证金</span>
            <strong className={availUsdt > 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600'}>
              {budget.trading_mode === 'LIVE' ? `${availUsdt.toFixed(2)} U` : '模拟盘'}
            </strong>
            <button
              type="button"
              disabled={unblocking}
              onClick={() => handleInlineUnblock('refresh_balance')}
              className="text-dim hover:text-main cursor-pointer"
              title="刷新 OKX 实时可用保证金"
            >
              <RefreshCw className={`w-3 h-3 ${unblocking ? 'animate-spin' : ''}`} />
            </button>
            <span className="text-line">|</span>
            <span className="text-emerald-600 dark:text-emerald-400 font-bold">{summary.running_long ?? 0} 多</span>
            <span className="text-rose-500 font-bold">{summary.running_short ?? 0} 空</span>
            {pendingLimitCount > 0 && (
              <span className="text-indigo-600 dark:text-indigo-300 font-bold animate-pulse">
                {pendingLimitCount} 挂单
              </span>
            )}
            <span className="text-line">|</span>
            <span className="text-dim">
              剩余敞口 <strong className="text-main">{Number(budget.remaining_exposure_usdt || 0).toFixed(0)}U</strong>
            </span>
          </div>

          {needsKillClear && (
            <button
              type="button"
              disabled={unblocking}
              onClick={() => handleInlineUnblock('kill_switch')}
              className="px-3.5 py-2 rounded-full text-xs font-bold bg-rose-600 hover:bg-rose-500 text-white shadow-sm flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <Shield className="w-3.5 h-3.5" />
              <span>一键解除紧急熔断</span>
            </button>
          )}
          {needsTradingStart && (
            <button
              type="button"
              disabled={unblocking}
              onClick={() => handleInlineUnblock('start_trading')}
              className="px-3.5 py-2 rounded-full text-xs font-bold bg-amber-600 hover:bg-amber-500 text-white shadow-sm flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <PlayCircle className="w-3.5 h-3.5" />
              <span>一键开启策略总开关</span>
            </button>
          )}
          {runningTotal > 0 &&
            (!confirmCloseAll ? (
              <button
                type="button"
                disabled={closingBatch}
                onClick={() => setConfirmCloseAll(true)}
                className="btn-soft-pill px-3.5 py-2 text-xs font-semibold text-rose-600 dark:text-rose-400 flex items-center gap-1"
              >
                <PauseCircle className="w-3.5 h-3.5" />
                <span>一键平仓/撤单回待命 ({runningTotal})</span>
              </button>
            ) : (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={closingBatch}
                  onClick={() => handleCloseManualDir()}
                  className="px-3 py-2 rounded-full text-xs font-bold bg-rose-600 text-white hover:bg-rose-500 disabled:opacity-50"
                >
                  {closingBatch ? '平仓中...' : '确认全平回待命'}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmCloseAll(false)}
                  className="btn-soft-pill px-2.5 py-2 text-xs"
                >
                  取消
                </button>
              </div>
            ))}
        </div>
      </div>

      {/* Live Background Wave Progress OR Last Execution Result Report */}
      {batchStatus.running && (
        <div className="surface-card p-3 rounded-xl border border-indigo-500/35 flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex items-center gap-2">
            <RefreshCw className="w-4 h-4 text-indigo-500 animate-spin shrink-0" />
            <span className="font-bold text-main">
              正在并发一键{batchStatus.side === 'LONG' ? '开多' : '开空'}：{batchStatus.done}/{batchStatus.total}
            </span>
            <span className="font-mono text-emerald-600">成功 {batchStatus.filled}</span>
            {batchStatus.failed > 0 && <span className="font-mono text-rose-500">失败 {batchStatus.failed}</span>}
          </div>
          <div className="w-40 h-1.5 rounded-full surface-subtle overflow-hidden">
            <div
              className="h-full bg-indigo-500 transition-all"
              style={{
                width: `${Math.min(100, Math.round(((batchStatus.done || 0) / Math.max(1, batchStatus.total || 1)) * 100))}%`,
              }}
            />
          </div>
        </div>
      )}

      {lastLaunchReport && (
        <div
          className={`p-3.5 rounded-2xl border flex flex-col gap-2 ${
            lastLaunchReport.ok
              ? 'border-emerald-500/30 bg-emerald-500/[0.06]'
              : 'border-rose-500/35 bg-rose-500/[0.07]'
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="font-bold text-main flex items-center gap-1.5">
              {lastLaunchReport.ok ? (
                <Check className="w-4 h-4 text-emerald-600" />
              ) : (
                <AlertCircle className="w-4 h-4 text-rose-500" />
              )}
              <span>{lastLaunchReport.message}</span>
            </div>
            <button
              type="button"
              onClick={() => setLastLaunchReport(null)}
              className="text-dim hover:text-main p-0.5 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
          <div className="flex flex-wrap gap-1.5 max-h-24 overflow-y-auto">
            {(lastLaunchReport.results || []).map((r, i) => (
              <span
                key={`${r.symbol}-${i}`}
                className={`px-2 py-0.5 rounded-lg text-[11px] font-mono ${
                  r.status === 'FILLED'
                    ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                    : r.status === 'PENDING_LIMIT'
                    ? 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-300'
                    : r.status === 'FAILED'
                    ? 'bg-rose-500/15 text-rose-600 dark:text-rose-300'
                    : 'surface-subtle text-sub'
                }`}
              >
                {String(r.symbol || '').split('/')[0]}: {r.message}
              </span>
            ))}
          </div>
        </div>
      )}

      {/* Main 1-Screen 2-Column Workbench — equal-height aligned left & right panels */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-stretch lg:min-h-[640px]">
        {/* LEFT COLUMN (7/12): Symbol Pool Selection & Management — stretches flush with right column */}
        <div className="lg:col-span-7 surface-card lg:relative">
          <div className="p-4 flex flex-col gap-3 lg:absolute lg:inset-0">
          {/* Add / Search bar */}
          <div className="shrink-0 flex flex-wrap items-center gap-2">
            <div className="relative flex-1 min-w-[180px]">
              <Search className="w-3.5 h-3.5 text-dim absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={catalogQuery}
                onFocus={() => setCatalogOpen(true)}
                onChange={(e) => {
                  setCatalogQuery(e.target.value);
                  setCatalogOpen(true);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleQuickAddText();
                  } else if (e.key === 'Escape') {
                    setCatalogOpen(false);
                  }
                }}
                placeholder="搜 OKX 全量 544 合约添加进池（如 NVDA、PEPE，回车添加）"
                className="input-field !pl-8 !py-2 text-xs w-full"
              />
            </div>
            <button
              type="button"
              disabled={mutatingPool || !catalogQuery.trim()}
              onClick={handleQuickAddText}
              className="btn-primary-pill px-3.5 py-2 text-xs font-bold flex items-center gap-1 shrink-0 disabled:opacity-45"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>加入池</span>
            </button>
            <button
              type="button"
              disabled={refreshingBbo}
              onClick={() => fetchPool(true)}
              className="btn-soft-pill p-2 shrink-0"
              title="刷新池内实时行情"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${refreshingBbo ? 'animate-spin' : ''}`} />
            </button>
            {!confirmResetDefault ? (
              <button
                type="button"
                disabled={mutatingPool}
                onClick={() => setConfirmResetDefault(true)}
                className="btn-soft-pill px-2.5 py-2 text-[11px] font-semibold text-amber-700 dark:text-amber-300 shrink-0"
              >
                默认前100
              </button>
            ) : (
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={() => handlePoolMutation({ action: 'reset_default' })}
                  className="px-2.5 py-1.5 rounded-full text-[11px] font-bold bg-amber-600 text-white"
                >
                  确认恢复
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmResetDefault(false)}
                  className="btn-soft-pill px-2 py-1.5 text-[11px]"
                >
                  取消
                </button>
              </div>
            )}
          </div>

          {/* Inline Catalog Autocomplete */}
          {catalogOpen && (
            <div className="shrink-0 rounded-xl border border-line surface-subtle p-2.5 max-h-48 overflow-y-auto space-y-1.5">
              <div className="flex items-center justify-between text-[10px] text-dim px-1">
                <span>{catalogLoading ? '检索中...' : `OKX 永续合约匹配 ${catalogItems.length} 个`}</span>
                <button type="button" onClick={() => setCatalogOpen(false)} className="text-sub hover:text-main font-bold">
                  收起
                </button>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                {catalogItems.map((c) => {
                  const cm = CATEGORY_META[c.category] || CATEGORY_META.CRYPTO;
                  return (
                    <div
                      key={c.symbol}
                      className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg surface-card border border-line/60"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-1">
                          <span className="font-mono font-bold text-main">{c.base}</span>
                          <span className={`px-1 rounded text-[9px] font-bold ${cm.cls}`}>{cm.label}</span>
                          <span className="text-[10px] text-dim truncate">{c.name}</span>
                        </div>
                      </div>
                      {c.in_pool ? (
                        <button
                          type="button"
                          onClick={() => handlePoolMutation({ action: 'remove', symbols: [c.symbol] })}
                          className="px-2 py-0.5 rounded text-[10px] font-semibold bg-rose-500/10 text-rose-500 shrink-0"
                        >
                          移除
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => handlePoolMutation({ action: 'add', symbols: [c.symbol] })}
                          className="px-2 py-0.5 rounded text-[10px] font-bold bg-indigo-500/15 text-indigo-600 dark:text-indigo-300 shrink-0"
                        >
                          + 加入
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Filter pills + Multi-select strip */}
          <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 pt-0.5">
            <div className="flex flex-wrap items-center gap-1">
              {[
                { id: 'ALL', label: `全部 ${poolItems.length}` },
                { id: 'CRYPTO', label: `加密 ${summary.crypto_count ?? 0}` },
                { id: 'US_STOCK', label: `美股 ${(summary.us_stock_count ?? 0) + (summary.commodity_count ?? 0)}` },
                { id: 'ELIGIBLE', label: `可开 ${summary.eligible_now ?? 0}` },
                { id: 'RUNNING', label: `运行中 ${runningTotal}` },
                {
                  id: 'PAUSED_AFTER',
                  label: `止盈/损暂停 ${(summary.tp_standby ?? 0) + (summary.sl_standby ?? 0) + (summary.manual_standby ?? 0)}`,
                },
              ].map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setCategoryTab(t.id)}
                  className={`px-2.5 py-1 rounded-full text-[11px] font-semibold transition cursor-pointer ${
                    categoryTab === t.id ? 'btn-primary-pill' : 'surface-subtle text-sub hover:text-main'
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-1">
              <input
                type="text"
                value={poolSearch}
                onChange={(e) => setPoolSearch(e.target.value)}
                placeholder="筛池内..."
                className="input-field !py-1 !px-2.5 text-[11px] w-24 sm:w-28"
              />
              {pausedAfterCount > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    userTouchedSelectionRef.current = true;
                    setAutoSelectNotice('');
                    setSelectedSymbols(
                      new Set(poolItems.filter((x) => PAUSED_AFTER_STATUSES.has(x.status)).map((x) => x.symbol))
                    );
                  }}
                  className="btn-soft-pill px-2 py-1 text-[10px] font-bold text-teal-700 dark:text-teal-300"
                  title="一键勾选全部止盈/止损/手动暂停后的标的，方便重新开仓"
                >
                  选已暂停({pausedAfterCount})
                </button>
              )}
              {lastLaunchedSymbols.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    userTouchedSelectionRef.current = true;
                    setAutoSelectNotice('');
                    const inPoolLast = poolItems.filter((x) => lastLaunchedSet.has(x.symbol)).map((x) => x.symbol);
                    setSelectedSymbols(new Set(inPoolLast));
                  }}
                  className="btn-soft-pill px-2 py-1 text-[10px] font-bold text-amber-700 dark:text-amber-300"
                  title="一键勾选最近一次运行过的标的批次"
                >
                  上次批次({lastLaunchedSymbols.length})
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  userTouchedSelectionRef.current = true;
                  setAutoSelectNotice('');
                  setSelectedSymbols(new Set(filteredPool.filter((x) => x.eligible_now).map((x) => x.symbol)));
                }}
                className="btn-soft-pill px-2 py-1 text-[10px] font-bold text-indigo-600 dark:text-indigo-300"
              >
                全选可开
              </button>
              {selectedCount > 0 && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      userTouchedSelectionRef.current = true;
                      setAutoSelectNotice('');
                      setSelectedSymbols(new Set());
                    }}
                    className="btn-soft-pill px-2 py-1 text-[10px] font-semibold"
                  >
                    清空({selectedCount})
                  </button>
                  <button
                    type="button"
                    disabled={mutatingPool}
                    onClick={() => handlePoolMutation({ action: 'remove', symbols: Array.from(selectedSymbols) })}
                    className="px-2 py-1 rounded-full text-[10px] font-semibold bg-rose-500/10 text-rose-500 hover:bg-rose-500/20"
                  >
                    移出池
                  </button>
                </>
              )}
            </div>
          </div>

          {autoSelectNotice && selectedCount > 0 && (
            <div className="shrink-0 flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-xl bg-indigo-500/[0.08] border border-indigo-500/25 text-[11px] text-indigo-700 dark:text-indigo-300">
              <span className="truncate font-medium">{autoSelectNotice}</span>
              <button
                type="button"
                onClick={() => setAutoSelectNotice('')}
                className="text-dim hover:text-main shrink-0 cursor-pointer"
                title="收起提示"
              >
                <X className="w-3 h-3" />
              </button>
            </div>
          )}

          {/* 2-Column Compact Selectable Symbol Grid */}
          {loading && !poolData ? (
            <div className="flex-1 flex items-center justify-center py-12 text-center text-dim">正在加载 OKX 前 100 标的池...</div>
          ) : filteredPool.length === 0 ? (
            <div className="flex-1 flex items-center justify-center py-12 text-center text-dim">当前筛选条件下暂无标的</div>
          ) : (
            <div className="flex-1 min-h-0 content-start grid grid-cols-1 sm:grid-cols-2 gap-1.5 max-h-[500px] lg:max-h-none overflow-y-auto pr-0.5">
              {filteredPool.map((item) => {
                const checked = selectedSymbols.has(item.symbol);
                const cm = CATEGORY_META[item.category] || CATEGORY_META.CRYPTO;
                const isRunning = item.status === 'RUNNING_LONG' || item.status === 'RUNNING_SHORT';
                const isPendingLimit = item.status === 'PENDING_LONG' || item.status === 'PENDING_SHORT';
                const oscTooSmall =
                  minActiveOscUsdt > 0 &&
                  Number(item.min_notional_usdt || 0) > minActiveOscUsdt * 1.35;
                return (
                  <div
                    key={item.symbol}
                    onClick={() => toggleSelect(item.symbol)}
                    className={`cursor-pointer rounded-xl px-2.5 py-2 border transition flex items-center justify-between gap-2 min-w-0 ${
                      checked
                        ? 'border-indigo-500/70 bg-indigo-500/[0.10]'
                        : 'border-line/70 surface-subtle hover:border-indigo-500/35'
                    }`}
                  >
                    <div className="flex items-center gap-2 min-w-0 flex-1">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => {}}
                        className="w-3.5 h-3.5 rounded accent-indigo-600 shrink-0 pointer-events-none"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1 flex-wrap">
                          <span className="font-mono font-bold text-main text-xs">{item.base}</span>
                          <span className={`px-1 rounded text-[9px] font-bold ${cm.cls}`}>{cm.label}</span>
                          {renderStatusPill(item)}
                          {oscTooSmall && (
                            <span
                              className="px-1 py-0.5 rounded text-[9px] font-bold bg-amber-500/15 text-amber-700 dark:text-amber-300"
                              title={`逆向 S 档(${minActiveOscUsdt.toFixed(1)}U)低于 OKX 最小开仓额(${item.min_notional_usdt}U)，逆向波动时 S1~S${tplN} 无法低吸补仓，建议提高单格金额或 S 档权重`}
                            >
                              S档&lt;最小额
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5 text-[10px] text-dim mt-0.5 truncate">
                          <span className="truncate">{item.name}</span>
                          {item.live_price > 0 && (
                            <span className="font-mono text-sub shrink-0">{item.live_price}</span>
                          )}
                          {isRunning && (
                            <span
                              className={`font-mono font-bold shrink-0 ${
                                Number(item.unrealized_usdt || 0) >= 0 ? 'text-emerald-500' : 'text-rose-500'
                              }`}
                            >
                              {Number(item.unrealized_usdt || 0) >= 0 ? '+' : ''}
                              {Number(item.unrealized_usdt || 0).toFixed(2)}U
                            </span>
                          )}
                        </div>
                        {PAUSED_AFTER_STATUSES.has(item.status) &&
                          (item.last_cycle_exit_reason || Number(item.last_cycle_exit_price || 0) > 0) && (
                            <div
                              className="text-[10px] font-mono text-sub mt-0.5 truncate"
                              title={`上轮结束原因：${formatManualExitReason(item.last_cycle_exit_reason)}${
                                Number(item.last_cycle_exit_price || 0) > 0 ? ` @ ${item.last_cycle_exit_price}` : ''
                              }`}
                            >
                              {formatManualExitReason(item.last_cycle_exit_reason) || '上轮结束'}
                              {Number(item.last_cycle_exit_price || 0) > 0 ? ` @ ${item.last_cycle_exit_price}` : ''}
                              {Number(item.last_cycle_net_pnl || 0) !== 0 && (
                                <span
                                  className={`ml-1 font-bold ${
                                    Number(item.last_cycle_net_pnl) >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-500'
                                  }`}
                                >
                                  ({Number(item.last_cycle_net_pnl) >= 0 ? '+' : ''}
                                  {Number(item.last_cycle_net_pnl).toFixed(3)}U)
                                </span>
                              )}
                            </div>
                          )}
                      </div>
                    </div>

                    <div
                      className="flex items-center gap-1 shrink-0"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {item.eligible_now && (
                        <>
                          <button
                            type="button"
                            onClick={() => openLaunchPreview('LONG', [item.symbol])}
                            className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/30 cursor-pointer"
                            title={`仅对 ${item.base} 一键开多`}
                          >
                            多
                          </button>
                          <button
                            type="button"
                            onClick={() => openLaunchPreview('SHORT', [item.symbol])}
                            className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-rose-500/15 text-rose-600 dark:text-rose-300 hover:bg-rose-500/30 cursor-pointer"
                            title={`仅对 ${item.base} 一键开空`}
                          >
                            空
                          </button>
                        </>
                      )}
                      {(isRunning || isPendingLimit) && (
                        <button
                          type="button"
                          disabled={closingBatch}
                          onClick={() => handleCloseManualDir([item.symbol])}
                          className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-500/15 text-amber-700 dark:text-amber-300 hover:bg-amber-500/30 cursor-pointer"
                          title={isPendingLimit ? `撤销 ${item.base} 挂单回待命` : `平仓 ${item.base} 回待命`}
                        >
                          {isPendingLimit ? '撤单' : '平'}
                        </button>
                      )}
                      {item.in_pool && (
                        <button
                          type="button"
                          onClick={() => handlePoolMutation({ action: 'remove', symbols: [item.symbol] })}
                          className="p-0.5 rounded text-dim hover:text-rose-500 cursor-pointer"
                          title="从标的池移除"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
          </div>
        </div>

        {/* RIGHT COLUMN (5/12): Parameters + Live Estimate + One-Click Launch */}
        <div className="lg:col-span-5 surface-card p-4 space-y-3.5">
          <div className="flex items-center justify-between gap-2 pb-2 border-b border-line">
            <div className="flex items-center gap-1.5 font-bold text-main text-sm">
              <Sliders className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
              <span>开仓参数（直接生效）</span>
            </div>
            <button
              type="button"
              disabled={savingTemplate}
              onClick={async () => {
                setSavingTemplate(true);
                try {
                  await handlePoolMutation({
                    action: 'update_template',
                    template: templateDraft,
                    apply_template_to_existing: true,
                  });
                } finally {
                  setSavingTemplate(false);
                }
              }}
              className="btn-soft-pill px-2.5 py-1 text-[11px] font-semibold text-indigo-600 dark:text-indigo-300"
            >
              {savingTemplate ? '保存中...' : templateDirty ? '保存模板' : '同步存量'}
            </button>
          </div>

          {/* 6 Core Numeric Parameters */}
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
            <div>
              <label className="block text-[11px] font-bold text-main mb-1">单格金额 (U)</label>
              <input
                type="number"
                min={1}
                max={500000}
                step={1}
                value={templateDraft.order_usdt ?? 10}
                onChange={(e) => updateTemplateField({ order_usdt: Math.max(1, Number(e.target.value) || 10) })}
                className="input-field !py-1.5 font-mono text-xs"
              />
            </div>
            <div>
              <label className="block text-[11px] font-bold text-main mb-1">杠杆倍数 (x)</label>
              <input
                type="number"
                min={1}
                max={100}
                step={1}
                value={templateDraft.leverage ?? 5}
                onChange={(e) => updateTemplateField({ leverage: Math.max(1, Math.min(100, Number(e.target.value) || 5)) })}
                className="input-field !py-1.5 font-mono text-xs"
              />
            </div>
            <div>
              <label className="block text-[11px] font-bold text-main mb-1">单边层数 (N)</label>
              <input
                type="number"
                min={1}
                max={20}
                step={1}
                value={tplN}
                onChange={(e) => updateTemplateField({ grid_levels: Math.max(1, Math.min(20, Number(e.target.value) || 5)) })}
                className="input-field !py-1.5 font-mono text-xs"
              />
            </div>
            <div>
              <label className="block text-[11px] font-bold text-main mb-1">每格间距 (%)</label>
              <input
                type="number"
                min={0.05}
                max={25}
                step={0.05}
                value={Number(((templateDraft.grid_step_pct ?? 0.008) * 100).toFixed(3))}
                onChange={(e) =>
                  updateTemplateField({ grid_step_pct: Math.max(0.0005, (Number(e.target.value) || 0.8) / 100) })
                }
                className="input-field !py-1.5 font-mono text-xs"
              />
            </div>
            <div>
              <label className="block text-[11px] font-bold text-main mb-1">全局止损 (%)</label>
              <input
                type="number"
                min={0.2}
                max={90}
                step={0.2}
                value={Number(((templateDraft.grid_stop_loss_pct ?? 0.038) * 100).toFixed(3))}
                onChange={(e) =>
                  updateTemplateField({ grid_stop_loss_pct: Math.max(0.002, (Number(e.target.value) || 3.8) / 100) })
                }
                className="input-field !py-1.5 font-mono text-xs"
              />
            </div>
            <div>
              <label className="block text-[11px] font-bold text-main mb-1">追踪回撤 (%)</label>
              <input
                type="number"
                min={0.1}
                max={25}
                step={0.05}
                value={Number(((templateDraft.rev_trail_retracement_pct ?? 0.008) * 100).toFixed(3))}
                onChange={(e) =>
                  updateTemplateField({
                    rev_trail_retracement_pct: Math.max(0.001, (Number(e.target.value) || 0.8) / 100),
                  })
                }
                className="input-field !py-1.5 font-mono text-xs"
              />
            </div>
          </div>

          {/* 4 Strategy Rule Selects */}
          <div className="grid grid-cols-2 gap-2.5">
            <div>
              <label className="block text-[11px] font-bold text-main mb-1">追踪止盈启动档</label>
              <select
                value={rawTrig <= 0 ? 0 : effTrig}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  const patch = { rev_trail_start_level: v };
                  if (v === 0 || v >= tplN) patch.rev_max_level_mode = 'TRAIL_ONLY';
                  updateTemplateField(patch);
                }}
                className="input-field !py-1.5 text-xs font-semibold"
              >
                <option value={0}>过顶格 L{tplN}/S{tplN}</option>
                {Array.from({ length: tplN }, (_, i) => i + 1).map((k) => (
                  <option key={k} value={k}>
                    过 L{k} / S{k} 启动
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-[11px] font-bold text-main mb-1">顶格止盈模式</label>
              <select
                disabled={effTrig >= tplN}
                value={effMaxMode}
                onChange={(e) => updateTemplateField({ rev_max_level_mode: e.target.value })}
                className="input-field !py-1.5 text-xs font-semibold disabled:opacity-60"
              >
                <option value="CAP_TP">触顶格全平 (CAP_TP)</option>
                <option value="TRAIL_ONLY">不封顶追踪</option>
              </select>
            </div>
            <div>
              <label className="block text-[11px] font-bold text-main mb-1">全局保本启动档</label>
              <select
                value={effBeLvl}
                onChange={(e) => updateTemplateField({ rev_breakeven_start_level: Math.max(0, Number(e.target.value) || 0) })}
                className="input-field !py-1.5 text-xs font-semibold"
              >
                <option value={0}>关闭全局保本</option>
                {Array.from({ length: tplN }, (_, i) => i + 1).map((k) => (
                  <option key={k} value={k}>
                    过 S{k} / L{k} 保本{k === 2 ? '(默认)' : ''}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-[11px] font-bold text-main mb-1">止损触发价</label>
              <select
                value={templateDraft.sl_trigger_px_type || 'mark'}
                onChange={(e) => updateTemplateField({ sl_trigger_px_type: e.target.value })}
                className="input-field !py-1.5 text-xs font-semibold"
              >
                <option value="mark">标记价 Mark (推荐)</option>
                <option value="last">最新价 Last</option>
              </select>
            </div>
          </div>

          {l2FloorHeadroomInfo && (
            <div className="p-2.5 rounded-xl bg-amber-500/[0.08] border border-amber-500/30 text-[11px] text-amber-800 dark:text-amber-300 space-y-1.5">
              <div className="leading-relaxed">
                <strong>追踪保底间距提示：</strong>当前 L2 权重为 <strong>{l2FloorHeadroomInfo.w2}%</strong> 且过 L2 即启移动止盈，L2 加仓拉高均价后保本保底位距 L2 仅约{' '}
                <strong className="font-mono">{l2FloorHeadroomInfo.headroomPct}%</strong>（小于设定回撤 {l2FloorHeadroomInfo.retrPct}%），微幅波动即会触发保本移动止盈并暂停（即使选了不封顶追踪）。
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {tplN >= 3 && (
                  <button
                    type="button"
                    onClick={() => updateTemplateField({ rev_trail_start_level: 3 })}
                    className="px-2 py-0.5 rounded-md text-[10px] font-bold bg-amber-600 text-white hover:bg-amber-500 cursor-pointer"
                  >
                    改为过 L3/S3 启动追踪
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => updateTemplateField({ rev_l_pcts: '100,70,40,20,0' })}
                  className="px-2 py-0.5 rounded-md text-[10px] font-bold bg-amber-500/20 text-amber-800 dark:text-amber-200 hover:bg-amber-500/30 cursor-pointer"
                >
                  改为递减权重 100/70/40
                </button>
              </div>
            </div>
          )}

          {effMaxMode === 'TRAIL_ONLY' && tplN >= 2 && Number(tplLPcts[tplN - 1] || 0) === 0 && (
            <div className="text-[10px] text-dim px-1">
              注：不封顶追踪模式下顶格 L{tplN}/S{tplN} 不会强制止盈封顶（当前 L{tplN} 加仓权重为 0%，如需突破 L{tplN} 时继续加仓可在下方展开权重调整）。
            </div>
          )}

          {/* Collapsible Advanced Per-Level Weights (L / S / C) */}
          <div className="rounded-xl surface-subtle border border-line/60 overflow-hidden">
            <button
              type="button"
              onClick={() => setShowAdvancedWeights((v) => !v)}
              className="w-full px-3 py-2 flex items-center justify-between text-[11px] font-semibold text-sub hover:text-main cursor-pointer"
            >
              <span>高级：分档仓位权重 (L: {templateDraft.rev_l_pcts} · S: {templateDraft.rev_s_pcts} · C: {templateDraft.rev_c_pct}%)</span>
              {showAdvancedWeights ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
            </button>
            {showAdvancedWeights && (
              <div className="px-3 pb-3 space-y-2.5 border-t border-line/60 pt-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-bold text-main text-[11px]">中枢 C 档 (%)</span>
                  <input
                    type="number"
                    min={0}
                    max={300}
                    step={5}
                    value={templateDraft.rev_c_pct ?? 100}
                    onChange={(e) => updateTemplateField({ rev_c_pct: Math.max(0, Number(e.target.value) || 0) })}
                    className="input-field !py-1 !px-2 font-mono text-xs w-24"
                  />
                </div>
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <span className="font-bold text-main text-[11px]">顺势 L1~L{tplN} (%)</span>
                    <button
                      type="button"
                      onClick={() => updateTemplateField({ rev_l_pcts: '100,70,40,100,0' })}
                      className="text-[10px] text-indigo-600 dark:text-indigo-300 font-semibold"
                    >
                      恢复默认
                    </button>
                  </div>
                  <div className="grid grid-cols-5 gap-1">
                    {tplLPcts.map((val, idx) => {
                      const lv = idx + 1;
                      const capped = effMaxMode === 'CAP_TP' && lv === tplN && tplN >= 2;
                      return (
                        <input
                          key={`al-${lv}`}
                          type="number"
                          min={lv === 1 ? 1 : 0}
                          max={1000}
                          disabled={capped}
                          value={capped ? 0 : val}
                          onChange={(e) => updatePctAt('rev_l_pcts', tplLPcts, idx, Number(e.target.value), 1)}
                          className="input-field !py-1 !px-1.5 font-mono text-[11px] text-center disabled:opacity-50"
                          title={`L${lv}%`}
                        />
                      );
                    })}
                  </div>
                </div>
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <span className="font-bold text-main text-[11px]">逆向 S1~S{tplN} (%)</span>
                    <button
                      type="button"
                      onClick={() => updateTemplateField({ rev_s_pcts: '40,40,40,40,40' })}
                      className="text-[10px] text-indigo-600 dark:text-indigo-300 font-semibold"
                    >
                      均分40%
                    </button>
                  </div>
                  <div className="grid grid-cols-5 gap-1">
                    {tplSPcts.map((val, idx) => (
                      <input
                        key={`as-${idx + 1}`}
                        type="number"
                        min={0}
                        max={1000}
                        value={val}
                        onChange={(e) => updatePctAt('rev_s_pcts', tplSPcts, idx, Number(e.target.value), 0)}
                        className="input-field !py-1 !px-1.5 font-mono text-[11px] text-center"
                        title={`S${idx + 1}%`}
                      />
                    ))}
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* 3 Compact Switches */}
          <div className="space-y-1.5 pt-0.5 text-[11px]">
            <label className="flex items-center justify-between gap-2 cursor-pointer">
              <span className="text-main font-semibold">Maker Post-Only 挂单止盈 (省 60% 手续费)</span>
              <input
                type="checkbox"
                checked={Boolean(templateDraft.use_post_only_tp ?? true)}
                onChange={(e) => updateTemplateField({ use_post_only_tp: e.target.checked })}
                className="w-3.5 h-3.5 accent-indigo-600"
              />
            </label>
            <label className="flex items-center justify-between gap-2 cursor-pointer">
              <span className="text-main font-semibold">自动接管已暂停且空仓的原策略标的</span>
              <input
                type="checkbox"
                checked={takeoverPaused}
                onChange={(e) => setTakeoverPaused(e.target.checked)}
                className="w-3.5 h-3.5 accent-indigo-600"
              />
            </label>
            <label className="flex items-center justify-between gap-2 cursor-pointer">
              <span className="text-main font-semibold">高价合约自动按 OKX 最小额补齐</span>
              <input
                type="checkbox"
                checked={autoSnapMin}
                onChange={(e) => setAutoSnapMin(e.target.checked)}
                className="w-3.5 h-3.5 accent-indigo-600"
              />
            </label>
          </div>

          {/* Real-Time Pre-Click Cost Estimator */}
          <div className="p-3 rounded-xl surface-subtle border border-line space-y-1 font-mono text-[11px]">
            <div className="flex items-center justify-between">
              <span className="text-dim font-sans">本次目标范围</span>
              <span className="font-bold text-main">
                {selectedCount > 0 ? `已勾选 ${selectedCount} 个` : '全标的池'} → 可开 {liveEst.count} 个
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-dim font-sans">预计首单名义 / 占用保证金</span>
              <span
                className={`font-bold ${
                  budget.trading_mode === 'LIVE' && availUsdt > 0 && liveEst.margin > availUsdt * 0.92
                    ? 'text-rose-500'
                    : 'text-emerald-600 dark:text-emerald-400'
                }`}
              >
                {liveEst.notional}U / 约 {liveEst.margin}U
              </span>
            </div>
          </div>

          {/* Entry Execution Mode Selector: BBO Limit (买一/卖一立即挂单) vs IOC Taker */}
          <div className="space-y-1.5 pt-0.5">
            <div className="text-[10px] text-dim font-semibold">首单建仓方式（点击即刻发单，绝不等待网格巡航）</div>
            <div className="grid grid-cols-2 gap-1.5">
              <button
                type="button"
                onClick={() => setEntryMode('BBO_LIMIT')}
                className={`px-2.5 py-2 rounded-xl text-[11px] font-bold border transition text-left cursor-pointer ${
                  entryMode === 'BBO_LIMIT'
                    ? 'bg-indigo-600 text-white border-indigo-600 shadow-sm'
                    : 'surface-subtle border-line text-sub hover:text-main'
                }`}
              >
                <div>买一 / 卖一价挂单</div>
                <div className={`text-[9px] font-normal mt-0.5 ${entryMode === 'BBO_LIMIT' ? 'opacity-85' : 'text-dim'}`}>
                  开多挂买一·开空挂卖一(Maker省费)
                </div>
              </button>
              <button
                type="button"
                onClick={() => setEntryMode('IOC')}
                className={`px-2.5 py-2 rounded-xl text-[11px] font-bold border transition text-left cursor-pointer ${
                  entryMode === 'IOC'
                    ? 'bg-slate-800 dark:bg-amber-500 text-white dark:text-[#12100d] border-transparent shadow-sm'
                    : 'surface-subtle border-line text-sub hover:text-main'
                }`}
              >
                <div>对手价即时吃单 (IOC)</div>
                <div className={`text-[9px] font-normal mt-0.5 ${entryMode === 'IOC' ? 'opacity-85' : 'text-dim'}`}>
                  按卖一/买一加滑点立刻吃单成交
                </div>
              </button>
            </div>
          </div>

          {/* Primary One-Click LONG & SHORT Launch Buttons */}
          <div className="grid grid-cols-2 gap-2.5 pt-1">
            <button
              type="button"
              disabled={loading || batchRunning || liveEst.count <= 0}
              onClick={() => openLaunchPreview('LONG')}
              className="py-3 rounded-xl text-xs sm:text-sm font-bold bg-emerald-600 hover:bg-emerald-500 text-white shadow-md transition flex items-center justify-center gap-1.5 disabled:opacity-45 cursor-pointer"
            >
              <ArrowUpRight className="w-4 h-4" strokeWidth={2.4} />
              <span>{entryMode === 'BBO_LIMIT' ? '买一价一键开多' : '一键开多'} ({liveEst.count})</span>
            </button>
            <button
              type="button"
              disabled={loading || batchRunning || liveEst.count <= 0}
              onClick={() => openLaunchPreview('SHORT')}
              className="py-3 rounded-xl text-xs sm:text-sm font-bold bg-rose-600 hover:bg-rose-500 text-white shadow-md transition flex items-center justify-center gap-1.5 disabled:opacity-45 cursor-pointer"
            >
              <ArrowDownRight className="w-4 h-4" strokeWidth={2.4} />
              <span>{entryMode === 'BBO_LIMIT' ? '卖一价一键开空' : '一键开空'} ({liveEst.count})</span>
            </button>
          </div>
        </div>
      </div>

      {/* Compact Confirmation Dialog */}
      {launchModal && (
        <div className="fixed inset-0 z-50 bg-black/55 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="surface-card w-full max-w-lg rounded-2xl border border-line shadow-2xl overflow-hidden">
            <div
              className={`px-5 py-3.5 flex items-center justify-between border-b border-line ${
                launchModal.side === 'LONG' ? 'bg-emerald-500/10' : 'bg-rose-500/10'
              }`}
            >
              <div className="font-bold text-sm text-main flex items-center gap-1.5">
                {launchModal.side === 'LONG' ? (
                  <ArrowUpRight className="w-4 h-4 text-emerald-600" strokeWidth={2.4} />
                ) : (
                  <ArrowDownRight className="w-4 h-4 text-rose-600" strokeWidth={2.4} />
                )}
                <span>
                  确认{entryMode === 'BBO_LIMIT'
                    ? launchModal.side === 'LONG'
                      ? '立即挂买一价开多'
                      : '立即挂卖一价开空'
                    : launchModal.side === 'LONG'
                    ? '一键开多建仓'
                    : '一键开空建仓'}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setLaunchModal(null)}
                className="p-1 rounded-full hover:bg-black/10 dark:hover:bg-white/10 text-dim cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-3 text-xs">
              {launchModal.loading ? (
                <div className="py-6 text-center text-dim">正在拉取 OKX 实时盘口与可用保证金...</div>
              ) : (
                <>
                  {launchModal.error && (
                    <div className="p-3 rounded-xl border border-rose-500/35 bg-rose-500/10 text-rose-600 dark:text-rose-300 flex items-start gap-2">
                      <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                      <span>{launchModal.error}</span>
                    </div>
                  )}

                  {launchModal.preview && (
                    <>
                      <div className="grid grid-cols-3 gap-2 font-mono">
                        <div className="surface-subtle p-2.5 rounded-xl">
                          <div className="text-[10px] text-dim font-sans">实际建仓</div>
                          <div className="text-base font-bold text-main mt-0.5">
                            {launchModal.preview.eligible_count} 个
                          </div>
                          <div className="text-[10px] text-dim font-sans">跳过 {launchModal.preview.skipped_count}</div>
                        </div>
                        <div className="surface-subtle p-2.5 rounded-xl">
                          <div className="text-[10px] text-dim font-sans">首单名义</div>
                          <div className="text-base font-bold text-main mt-0.5">
                            {Number(launchModal.preview.est_base_notional_usdt || 0).toFixed(1)}U
                          </div>
                          <div className="text-[10px] text-dim font-sans">
                            {templateDraft.order_usdt}U×{templateDraft.leverage}x
                          </div>
                        </div>
                        <div className="surface-subtle p-2.5 rounded-xl">
                          <div className="text-[10px] text-dim font-sans">占保证金 / 可用</div>
                          <div className="text-base font-bold text-emerald-600 dark:text-emerald-400 mt-0.5">
                            {Number(launchModal.preview.est_base_margin_usdt || 0).toFixed(1)}U
                          </div>
                          <div className="text-[10px] text-dim font-sans">
                            可用 {Number(launchModal.preview.usdt_avail_usdt || 0).toFixed(1)}U
                          </div>
                        </div>
                      </div>

                      {launchModal.preview.blockers?.length > 0 && (
                        <div className="p-3 rounded-xl border border-rose-500/35 bg-rose-500/10 text-rose-600 dark:text-rose-300 space-y-1">
                          {launchModal.preview.blockers.map((b, i) => (
                            <div key={i}>• {b}</div>
                          ))}
                        </div>
                      )}

                      {launchModal.preview.warnings?.length > 0 && (
                        <div className="p-3 rounded-xl border border-amber-500/35 bg-amber-500/10 text-amber-800 dark:text-amber-200 space-y-1">
                          {launchModal.preview.warnings.map((w, i) => (
                            <div key={i}>• {w}</div>
                          ))}
                        </div>
                      )}

                      {launchModal.preview.eligible?.length > 0 && (
                        <div className="flex flex-wrap gap-1 max-h-24 overflow-y-auto p-2 rounded-xl surface-subtle">
                          {launchModal.preview.eligible.map((e) => (
                            <span
                              key={e.symbol}
                              className="px-2 py-0.5 rounded surface-card border border-line font-mono text-[11px] text-main"
                            >
                              {e.symbol.split('/')[0]} <span className="text-dim">{e.base_notional_usdt}U</span>
                            </span>
                          ))}
                        </div>
                      )}
                    </>
                  )}
                </>
              )}
            </div>

            <div className="px-5 py-3 border-t border-line flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={launchModal.submitting}
                onClick={() => setLaunchModal(null)}
                className="btn-soft-pill px-4 py-2 text-xs font-semibold"
              >
                取消
              </button>
              <button
                type="button"
                disabled={
                  launchModal.loading ||
                  launchModal.submitting ||
                  !launchModal.preview ||
                  launchModal.preview.eligible_count <= 0 ||
                  (launchModal.preview.blockers && launchModal.preview.blockers.length > 0)
                }
                onClick={confirmExecuteLaunch}
                className={`px-5 py-2 rounded-full text-xs font-bold text-white shadow-sm flex items-center gap-1.5 disabled:opacity-45 cursor-pointer ${
                  launchModal.side === 'LONG' ? 'bg-emerald-600 hover:bg-emerald-500' : 'bg-rose-600 hover:bg-rose-500'
                }`}
              >
                <Zap className="w-3.5 h-3.5" />
                <span>
                  {launchModal.submitting
                    ? '并发下单中...'
                    : `确认立即${launchModal.side === 'LONG' ? '开多' : '开空'} (${launchModal.preview?.eligible_count ?? 0})`}
                </span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
