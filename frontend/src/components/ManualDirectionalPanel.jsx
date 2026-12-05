import React, { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowDownRight,
  ArrowUpRight,
  Check,
  Layers,
  Lock,
  PauseCircle,
  Plus,
  RefreshCw,
  Search,
  Shield,
  Sliders,
  Trash2,
  X,
} from 'lucide-react';

const CATEGORY_META = {
  CRYPTO: {
    label: '加密',
    cls: 'bg-sky-500/12 text-sky-600 dark:text-sky-300 border-sky-500/25',
  },
  US_STOCK: {
    label: '美股',
    cls: 'bg-indigo-500/12 text-indigo-600 dark:text-indigo-300 border-indigo-500/25',
  },
  COMMODITY: {
    label: '大宗',
    cls: 'bg-amber-500/12 text-amber-700 dark:text-amber-300 border-amber-500/25',
  },
};

function renderPoolStatusBadge(item) {
  const st = item.status || 'STANDBY';
  if (st === 'RUNNING_LONG') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30">
        做多运行 {item.open_slots > 0 ? `(${item.open_slots}格)` : ''}
      </span>
    );
  }
  if (st === 'RUNNING_SHORT') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-500/15 text-rose-600 dark:text-rose-300 border border-rose-500/30">
        做空运行 {item.open_slots > 0 ? `(${item.open_slots}格)` : ''}
      </span>
    );
  }
  if (st === 'LAUNCHING') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/30 animate-pulse">
        建仓发送中
      </span>
    );
  }
  if (st === 'PENDING_RECONCILE') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-sky-500/15 text-sky-600 dark:text-sky-300 border border-sky-500/30">
        平仓对账清零中
      </span>
    );
  }
  if (st === 'TP_STANDBY') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-teal-500/15 text-teal-700 dark:text-teal-300 border border-teal-500/30">
        <PauseCircle className="w-3 h-3" />
        已止盈暂停
      </span>
    );
  }
  if (st === 'SL_STANDBY') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/30">
        <PauseCircle className="w-3 h-3" />
        已止损暂停
      </span>
    );
  }
  if (st === 'MANUAL_STANDBY') {
    return (
      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold surface-subtle text-sub border border-line">
        已平仓待命
      </span>
    );
  }
  if (st === 'CONFLICT_OTHER') {
    return (
      <span
        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-slate-500/15 text-sub border border-line"
        title={`当前由「${item.conflict_strategy_label || item.conflict_strategy}」托管，一键方向开仓会自动跳过保护`}
      >
        <Lock className="w-2.5 h-2.5" />
        占用({item.conflict_strategy_label || '其他'})
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold surface-subtle text-dim border border-line">
      待命可开
    </span>
  );
}

export default function ManualDirectionalPanel({
  authFetch,
  currentUser,
  currentStrategy,
  onSyncStrategiesAndSnapshot,
  showToast,
  onSelectSymbol,
  onOpenAuth,
}) {
  const [poolData, setPoolData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [refreshingBbo, setRefreshingBbo] = useState(false);
  const [selectedSymbols, setSelectedSymbols] = useState(() => new Set());
  const [categoryTab, setCategoryTab] = useState('ALL');
  const [poolSearch, setPoolSearch] = useState('');

  // Add-to-pool OKX catalog autocomplete
  const [catalogQuery, setCatalogQuery] = useState('');
  const [catalogCategory, setCatalogCategory] = useState('ALL');
  const [catalogItems, setCatalogItems] = useState([]);
  const [catalogOpen, setCatalogOpen] = useState(false);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [mutatingPool, setMutatingPool] = useState(false);
  const [confirmResetDefault, setConfirmResetDefault] = useState(false);

  // Launch preview modal & execution
  const [launchModal, setLaunchModal] = useState(null); // { side, symbols, autoSnap, preview, loading, submitting }
  const [closingBatch, setClosingBatch] = useState(false);
  const [confirmCloseAll, setConfirmCloseAll] = useState(false);
  const [savingTemplate, setSavingTemplate] = useState(false);

  const catalogTimerRef = useRef(null);
  const batchPollRef = useRef(null);

  const fetchPool = useCallback(
    async (refreshBbo = false) => {
      try {
        if (refreshBbo) setRefreshingBbo(true);
        else setLoading((prev) => (poolData ? prev : true));
        const res = await authFetch(`/api/manual-dir/pool${refreshBbo ? '?refresh_bbo=true' : ''}`);
        if (!res.ok) return;
        const data = await res.json();
        if (data?.ok) {
          setPoolData(data);
        }
      } catch {
        // ignore transient network errors
      } finally {
        setLoading(false);
        setRefreshingBbo(false);
      }
    },
    [authFetch, poolData]
  );

  // Initial load with live BBO refresh
  useEffect(() => {
    fetchPool(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Auto-poll while a background wave (>15 symbols) is executing
  const batchRunning = Boolean(poolData?.batch_status?.running);
  useEffect(() => {
    if (!batchRunning) {
      if (batchPollRef.current) {
        clearInterval(batchPollRef.current);
        batchPollRef.current = null;
      }
      return;
    }
    batchPollRef.current = setInterval(() => {
      fetchPool(false);
    }, 1500);
    return () => {
      if (batchPollRef.current) {
        clearInterval(batchPollRef.current);
        batchPollRef.current = null;
      }
    };
  }, [batchRunning, fetchPool]);

  // Debounced OKX catalog search
  const runCatalogSearch = useCallback(
    async (q, cat) => {
      setCatalogLoading(true);
      try {
        const params = new URLSearchParams({
          q: q || '',
          category: cat || 'ALL',
          limit: '60',
        });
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
    catalogTimerRef.current = setTimeout(() => {
      runCatalogSearch(catalogQuery, catalogCategory);
    }, 200);
    return () => {
      if (catalogTimerRef.current) clearTimeout(catalogTimerRef.current);
    };
  }, [catalogOpen, catalogQuery, catalogCategory, runCatalogSearch]);

  const poolItems = useMemo(() => (Array.isArray(poolData?.pool) ? poolData.pool : []), [poolData]);
  const summary = poolData?.summary || {};
  const budget = poolData?.account_budget || {};
  const batchStatus = poolData?.batch_status || {};

  const filteredPool = useMemo(() => {
    const q = poolSearch.trim().toUpperCase();
    return poolItems.filter((it) => {
      if (categoryTab === 'CRYPTO' && it.category !== 'CRYPTO') return false;
      if (categoryTab === 'US_STOCK' && it.category !== 'US_STOCK') return false;
      if (categoryTab === 'COMMODITY' && it.category !== 'COMMODITY') return false;
      if (categoryTab === 'RUNNING' && !['RUNNING_LONG', 'RUNNING_SHORT', 'LAUNCHING'].includes(it.status))
        return false;
      if (categoryTab === 'PAUSED_AFTER' && !['TP_STANDBY', 'SL_STANDBY', 'MANUAL_STANDBY'].includes(it.status))
        return false;
      if (categoryTab === 'ELIGIBLE' && !it.eligible_now) return false;
      if (categoryTab === 'CONFLICT' && it.status !== 'CONFLICT_OTHER') return false;
      if (q) {
        return (
          String(it.base || '').toUpperCase().includes(q) ||
          String(it.symbol || '').toUpperCase().includes(q) ||
          String(it.name || '').toUpperCase().includes(q)
        );
      }
      return true;
    });
  }, [poolItems, categoryTab, poolSearch]);

  const toggleSelect = (sym) => {
    setSelectedSymbols((prev) => {
      const next = new Set(prev);
      if (next.has(sym)) next.delete(sym);
      else next.add(sym);
      return next;
    });
  };

  const selectAllFiltered = () => {
    setSelectedSymbols(new Set(filteredPool.map((it) => it.symbol)));
  };

  const selectEligibleFiltered = () => {
    setSelectedSymbols(new Set(filteredPool.filter((it) => it.eligible_now).map((it) => it.symbol)));
  };

  const clearSelection = () => {
    setSelectedSymbols(new Set());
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
      setPoolData(data);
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
      if (data.rejected && data.rejected.length > 0 && (!data.added || data.added.length === 0)) {
        showToast(data.message || '添加失败', 'error');
      } else {
        showToast(data.message || '标的池已更新', 'success');
      }
      if (catalogOpen) {
        runCatalogSearch(catalogQuery, catalogCategory);
      }
    } catch (err) {
      showToast(`更新标的池异常: ${err.message}`, 'error');
    } finally {
      setMutatingPool(false);
    }
  };

  const handleQuickAddText = async () => {
    const raw = catalogQuery.trim();
    if (!raw) return;
    const tokens = raw
      .split(/[,;，；\s]+/)
      .map((t) => t.trim())
      .filter(Boolean);
    if (!tokens.length) return;
    await handlePoolMutation({ action: 'add', symbols: tokens });
    setCatalogQuery('');
  };

  const handleSyncCurrentParamsToTemplate = async (applyToExisting = true) => {
    if (!currentUser) {
      onOpenAuth?.('login');
      return;
    }
    if (!currentStrategy) return;
    setSavingTemplate(true);
    try {
      const tpl = {
        order_usdt: Number(currentStrategy.order_usdt ?? 10),
        leverage: Number(currentStrategy.leverage ?? 5),
        grid_levels: Number(currentStrategy.grid_levels ?? 5),
        grid_step_pct: Number(currentStrategy.grid_step_pct ?? 0.008),
        grid_take_profit_pct: Number(currentStrategy.grid_take_profit_pct ?? 0.0085),
        grid_range_pct: Number(currentStrategy.grid_range_pct ?? 0.046),
        grid_stop_loss_pct: Number(currentStrategy.grid_stop_loss_pct ?? 0.038),
        sl_trigger_px_type: currentStrategy.sl_trigger_px_type || 'mark',
        slippage_pct: Number(currentStrategy.slippage_pct ?? 0.0005),
        grid_recenter_enabled: Boolean(currentStrategy.grid_recenter_enabled ?? true),
        use_post_only_tp: Boolean(currentStrategy.use_post_only_tp ?? true),
        rev_l_pcts: currentStrategy.rev_l_pcts || '100,70,40,100,0',
        rev_s_pcts: currentStrategy.rev_s_pcts || '40,40,40,40,40',
        rev_c_pct: Number(currentStrategy.rev_c_pct ?? 100),
        rev_trail_start_level: Number(currentStrategy.rev_trail_start_level ?? 2),
        rev_trail_retracement_pct: Number(currentStrategy.rev_trail_retracement_pct ?? 0.008),
        rev_max_level_mode: currentStrategy.rev_max_level_mode || 'CAP_TP',
        rev_breakeven_start_level:
          currentStrategy.rev_breakeven_start_level === undefined ||
          currentStrategy.rev_breakeven_start_level === null
            ? 2
            : Number(currentStrategy.rev_breakeven_start_level),
      };
      await handlePoolMutation({
        action: 'update_template',
        template: tpl,
        apply_template_to_existing: applyToExisting,
      });
    } finally {
      setSavingTemplate(false);
    }
  };

  const openLaunchPreview = async (side, explicitSymbols = null, autoSnap = false) => {
    const targetSyms =
      Array.isArray(explicitSymbols) && explicitSymbols.length > 0
        ? explicitSymbols
        : selectedSymbols.size > 0
        ? Array.from(selectedSymbols)
        : [];
    setLaunchModal({
      side,
      symbols: targetSyms,
      autoSnap,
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
          symbols: targetSyms,
          dry_run: true,
          auto_snap_min_notional: autoSnap,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setLaunchModal((prev) =>
          prev ? { ...prev, loading: false, error: data?.detail || data?.error || '预检失败' } : null
        );
        return;
      }
      if (data?.pool_status) setPoolData(data.pool_status);
      setLaunchModal((prev) =>
        prev
          ? {
              ...prev,
              loading: false,
              preview: data,
              error: data.ok ? '' : data.error || '预检失败',
            }
          : null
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
          symbols: launchModal.symbols,
          dry_run: false,
          auto_snap_min_notional: Boolean(launchModal.autoSnap),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) {
        const errMsg = data?.detail || data?.error || '一键建仓执行失败';
        setLaunchModal((prev) => (prev ? { ...prev, submitting: false, error: errMsg } : null));
        showToast(errMsg, 'error');
        return;
      }
      if (data?.pool_status) setPoolData(data.pool_status);
      onSyncStrategiesAndSnapshot?.(data);
      setLaunchModal(null);
      showToast(data.message || '一键方向建仓已提交', 'success');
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
      if (data?.pool_status) setPoolData(data.pool_status);
      onSyncStrategiesAndSnapshot?.(data);
      setConfirmCloseAll(false);
      showToast(data.message || '已平仓并切回待命', data.ok ? 'success' : 'error');
    } catch (err) {
      showToast(`平仓异常: ${err.message}`, 'error');
    } finally {
      setClosingBatch(false);
    }
  };

  const runningTotal =
    Number(summary.running_long || 0) + Number(summary.running_short || 0) + Number(summary.launching || 0);
  const selectedCount = selectedSymbols.size;
  const targetLabel =
    selectedCount > 0 ? `已选 ${selectedCount} 个` : `全池待命 ${Number(summary.eligible_now || 0)} 个`;

  return (
    <div className="p-4 sm:p-5 rounded-2xl border border-indigo-500/30 bg-indigo-500/[0.04] space-y-4 text-xs">
      {/* Header + Primary One-Click Direction Controls */}
      <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <Layers className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0" strokeWidth={2} />
            <h4 className="text-sm font-bold text-main">多空方向选择 · 标的池与一键方向建仓控制台</h4>
            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-indigo-500/15 text-indigo-700 dark:text-indigo-300">
              仅手动点击开仓 · 止盈/止损后自动暂停待命
            </span>
          </div>
          <p className="text-[11px] text-dim mt-1 leading-relaxed">
            建仓后的震荡补仓、Maker 挂单止盈、金字塔加仓、移动追踪止盈、全局保本与全局止损逻辑与【多空震荡网格】完全一致；默认内置 OKX 市值前 100 合约（50 加密 + 50 美股/大宗永续），支持勾选单个或多个标的（或全池）一键同时开多 / 开空，其他策略正在运行的标的会自动保护跳过。
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={loading || batchRunning}
            onClick={() => openLaunchPreview('LONG')}
            className="px-4 py-2 rounded-full text-xs font-bold bg-emerald-600 hover:bg-emerald-500 text-white shadow-sm transition flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
          >
            <ArrowUpRight className="w-4 h-4" strokeWidth={2.2} />
            <span>一键开多 ({targetLabel})</span>
          </button>
          <button
            type="button"
            disabled={loading || batchRunning}
            onClick={() => openLaunchPreview('SHORT')}
            className="px-4 py-2 rounded-full text-xs font-bold bg-rose-600 hover:bg-rose-500 text-white shadow-sm transition flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
          >
            <ArrowDownRight className="w-4 h-4" strokeWidth={2.2} />
            <span>一键开空 ({targetLabel})</span>
          </button>
          {runningTotal > 0 &&
            (!confirmCloseAll ? (
              <button
                type="button"
                disabled={closingBatch}
                onClick={() => setConfirmCloseAll(true)}
                className="btn-soft-pill px-3.5 py-2 text-xs font-semibold text-rose-600 dark:text-rose-400 flex items-center gap-1.5"
              >
                <PauseCircle className="w-3.5 h-3.5" />
                <span>
                  一键平仓回待命 ({selectedCount > 0 ? `已选` : `${runningTotal}个运行中`})
                </span>
              </button>
            ) : (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={closingBatch}
                  onClick={() => handleCloseManualDir()}
                  className="px-3 py-2 rounded-full text-xs font-bold bg-rose-600 text-white hover:bg-rose-500 disabled:opacity-50"
                >
                  {closingBatch ? '平仓中...' : '确认平仓回待命'}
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

      {/* Live Status Summary Strip */}
      <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2">
        <div className="surface-card p-2.5 rounded-xl">
          <div className="text-[10px] text-dim">标的池总数</div>
          <div className="text-sm font-bold font-mono text-main mt-0.5">
            {summary.total ?? 0}
            <span className="text-[10px] font-normal text-dim ml-1">
              ({summary.crypto_count ?? 0}币/{(summary.us_stock_count ?? 0) + (summary.commodity_count ?? 0)}美股)
            </span>
          </div>
        </div>
        <div className="surface-card p-2.5 rounded-xl">
          <div className="text-[10px] text-dim">做多 / 做空运行</div>
          <div className="text-sm font-bold font-mono mt-0.5">
            <span className="text-emerald-600 dark:text-emerald-400">{summary.running_long ?? 0} 多</span>
            <span className="text-dim mx-1">/</span>
            <span className="text-rose-500">{summary.running_short ?? 0} 空</span>
          </div>
        </div>
        <div className="surface-card p-2.5 rounded-xl">
          <div className="text-[10px] text-dim">待命可一键开仓</div>
          <div className="text-sm font-bold font-mono text-indigo-600 dark:text-indigo-400 mt-0.5">
            {summary.eligible_now ?? 0} 个
          </div>
        </div>
        <div className="surface-card p-2.5 rounded-xl">
          <div className="text-[10px] text-dim">止盈 / 止损暂停</div>
          <div className="text-sm font-bold font-mono mt-0.5">
            <span className="text-teal-600 dark:text-teal-400">{summary.tp_standby ?? 0} 盈</span>
            <span className="text-dim mx-1">/</span>
            <span className="text-amber-600 dark:text-amber-400">{summary.sl_standby ?? 0} 损</span>
          </div>
        </div>
        <div className="surface-card p-2.5 rounded-xl">
          <div className="text-[10px] text-dim">其他策略保护跳过</div>
          <div className="text-sm font-bold font-mono text-sub mt-0.5">{summary.conflict_other ?? 0} 个</div>
        </div>
        <div className="surface-card p-2.5 rounded-xl">
          <div className="text-[10px] text-dim">OKX 可用保证金</div>
          <div className="text-sm font-bold font-mono text-main mt-0.5">
            {budget.trading_mode === 'LIVE' ? `${Number(budget.usdt_avail_usdt || 0).toFixed(2)} U` : '模拟盘'}
          </div>
        </div>
        <div className="surface-card p-2.5 rounded-xl">
          <div className="text-[10px] text-dim">剩余全局敞口</div>
          <div className="text-sm font-bold font-mono text-main mt-0.5">
            {Number(budget.remaining_exposure_usdt || 0).toFixed(0)} / {Number(budget.max_exposure_usdt || 0).toFixed(0)} U
          </div>
        </div>
      </div>

      {/* Live Background Wave Progress Banner (for >15 symbol simultaneous launches) */}
      {(batchStatus.running || (batchStatus.total > 0 && batchStatus.finished_at > 0 && Date.now() - batchStatus.finished_at < 60000)) && (
        <div className="surface-card p-3 rounded-xl border border-indigo-500/30 flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex items-center gap-2 min-w-0">
            <RefreshCw className={`w-4 h-4 text-indigo-500 shrink-0 ${batchStatus.running ? 'animate-spin' : ''}`} />
            <div className="text-xs font-semibold text-main">
              {batchStatus.running
                ? `正在并发一键${batchStatus.side === 'LONG' ? '开多' : '开空'}建仓：已完成 ${batchStatus.done}/${batchStatus.total}`
                : `最近一批一键${batchStatus.side === 'LONG' ? '开多' : '开空'}已完成 (${batchStatus.done}/${batchStatus.total})`}
              <span className="ml-2 font-mono text-[11px] text-emerald-600 dark:text-emerald-400">
                成功 {batchStatus.filled}
              </span>
              {batchStatus.failed > 0 && (
                <span className="ml-2 font-mono text-[11px] text-rose-500">失败/拦截 {batchStatus.failed}</span>
              )}
              {batchStatus.uncertain > 0 && (
                <span className="ml-2 font-mono text-[11px] text-amber-600">待对账 {batchStatus.uncertain}</span>
              )}
              {batchStatus.skipped > 0 && (
                <span className="ml-2 font-mono text-[11px] text-dim">跳过 {batchStatus.skipped}</span>
              )}
            </div>
          </div>
          <div className="w-36 h-1.5 rounded-full surface-subtle overflow-hidden">
            <div
              className="h-full bg-indigo-500 transition-all duration-300"
              style={{
                width: `${Math.min(100, Math.round(((batchStatus.done || 0) / Math.max(1, batchStatus.total || 1)) * 100))}%`,
              }}
            />
          </div>
        </div>
      )}

      {/* Search & Add to Pool Bar + Template Sync + Reset Default Top 100 */}
      <div className="surface-card p-3.5 rounded-xl space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="font-bold text-main flex items-center gap-1.5">
            <Plus className="w-3.5 h-3.5 text-indigo-500" />
            <span>添加或删除标的池合约（支持 OKX 全部 500+ 美股与加密永续合约）</span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={savingTemplate}
              onClick={() => handleSyncCurrentParamsToTemplate(true)}
              className="btn-soft-pill px-2.5 py-1 text-[11px] font-semibold text-indigo-600 dark:text-indigo-300 flex items-center gap-1"
              title="将下方当前策略参数保存为标的池默认模板，并同步更新所有已注册的多空选择标的"
            >
              <Sliders className="w-3 h-3" />
              <span>{savingTemplate ? '同步中...' : '保存并同步参数模板至标的池'}</span>
            </button>
            <button
              type="button"
              disabled={refreshingBbo}
              onClick={() => fetchPool(true)}
              className="btn-soft-pill px-2.5 py-1 text-[11px] font-semibold flex items-center gap-1"
            >
              <RefreshCw className={`w-3 h-3 ${refreshingBbo ? 'animate-spin' : ''}`} />
              <span>{refreshingBbo ? '刷新行情...' : '刷新实时行情'}</span>
            </button>
            {!confirmResetDefault ? (
              <button
                type="button"
                disabled={mutatingPool}
                onClick={() => setConfirmResetDefault(true)}
                className="btn-soft-pill px-2.5 py-1 text-[11px] font-semibold text-amber-700 dark:text-amber-300"
              >
                恢复 OKX 默认前100
              </button>
            ) : (
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  disabled={mutatingPool}
                  onClick={() => handlePoolMutation({ action: 'reset_default' })}
                  className="px-2.5 py-1 rounded-full text-[11px] font-bold bg-amber-600 text-white hover:bg-amber-500"
                >
                  确认恢复前100
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmResetDefault(false)}
                  className="btn-soft-pill px-2 py-1 text-[11px]"
                >
                  取消
                </button>
              </div>
            )}
          </div>
        </div>

        <div className="relative">
          <div className="flex flex-wrap sm:flex-nowrap items-center gap-2">
            <div className="relative flex-1 min-w-[200px]">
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
                placeholder="搜索 OKX 合约代号或名称添加进标的池（如 NVDA、TSLA、BTC、PEPE、XAU，支持逗号批量输入）"
                className="input-field !pl-8 !py-2 text-xs w-full"
              />
            </div>
            <select
              value={catalogCategory}
              onChange={(e) => setCatalogCategory(e.target.value)}
              className="input-field !py-2 !px-2.5 text-xs font-semibold sm:w-32"
            >
              <option value="ALL">全部 OKX 永续</option>
              <option value="US_STOCK">美股/ETF永续</option>
              <option value="CRYPTO">加密货币永续</option>
              <option value="COMMODITY">大宗商品永续</option>
            </select>
            <button
              type="button"
              disabled={mutatingPool || !catalogQuery.trim()}
              onClick={handleQuickAddText}
              className="btn-primary-pill px-4 py-2 text-xs font-bold flex items-center gap-1 shrink-0 disabled:opacity-50"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>添加到标的池</span>
            </button>
            {catalogOpen && (
              <button
                type="button"
                onClick={() => setCatalogOpen(false)}
                className="btn-soft-pill p-2 text-xs shrink-0"
                title="收起检索列表"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          {/* Search dropdown results */}
          {catalogOpen && (
            <div className="mt-2 rounded-xl border border-line surface-subtle p-2 max-h-56 overflow-y-auto space-y-1">
              <div className="flex items-center justify-between px-2 py-1 text-[10px] text-dim">
                <span>
                  {catalogLoading ? '正在检索 OKX 实盘合约库...' : `匹配到 ${catalogItems.length} 个 OKX USDT 永续合约`}
                </span>
                <button
                  type="button"
                  onClick={() => setCatalogOpen(false)}
                  className="text-sub hover:text-main font-semibold"
                >
                  关闭
                </button>
              </div>
              {catalogItems.length === 0 && !catalogLoading ? (
                <div className="text-center py-4 text-dim text-[11px]">未找到匹配的 OKX 永续合约</div>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-1.5">
                  {catalogItems.map((c) => {
                    const cm = CATEGORY_META[c.category] || CATEGORY_META.CRYPTO;
                    return (
                      <div
                        key={c.symbol}
                        className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg surface-card border border-line/60"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="font-mono font-bold text-main text-xs truncate">{c.base}</span>
                            <span className={`px-1.5 py-0.2 rounded text-[9px] font-bold border ${cm.cls}`}>
                              {cm.label}
                            </span>
                            {c.in_default_100 && (
                              <span className="text-[9px] text-dim font-mono">Top100</span>
                            )}
                          </div>
                          <div className="text-[10px] text-dim truncate">
                            {c.name}
                            {c.live_price > 0 ? ` · ${c.live_price}` : ''}
                            {c.min_notional_usdt > 0 ? ` · 最小${c.min_notional_usdt}U` : ''}
                          </div>
                        </div>
                        {c.in_pool ? (
                          <button
                            type="button"
                            disabled={mutatingPool}
                            onClick={() => handlePoolMutation({ action: 'remove', symbols: [c.symbol] })}
                            className="px-2 py-1 rounded-md text-[10px] font-semibold bg-rose-500/10 text-rose-500 hover:bg-rose-500/20 shrink-0"
                          >
                            移除
                          </button>
                        ) : (
                          <button
                            type="button"
                            disabled={mutatingPool}
                            onClick={() => handlePoolMutation({ action: 'add', symbols: [c.symbol] })}
                            className="px-2 py-1 rounded-md text-[10px] font-bold bg-indigo-500/15 text-indigo-600 dark:text-indigo-300 hover:bg-indigo-500/25 shrink-0"
                          >
                            + 加入
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Filter Tabs + Multi-Select Controls */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1">
          {[
            { id: 'ALL', label: `全部 (${poolItems.length})` },
            { id: 'CRYPTO', label: `加密货币 (${summary.crypto_count ?? 0})` },
            { id: 'US_STOCK', label: `美股合约 (${summary.us_stock_count ?? 0})` },
            ...(Number(summary.commodity_count || 0) > 0
              ? [{ id: 'COMMODITY', label: `大宗 (${summary.commodity_count})` }]
              : []),
            { id: 'ELIGIBLE', label: `待命可开 (${summary.eligible_now ?? 0})` },
            { id: 'RUNNING', label: `运行中 (${runningTotal})` },
            {
              id: 'PAUSED_AFTER',
              label: `止盈/止损暂停 (${(summary.tp_standby ?? 0) + (summary.sl_standby ?? 0) + (summary.manual_standby ?? 0)})`,
            },
            ...(Number(summary.conflict_other || 0) > 0
              ? [{ id: 'CONFLICT', label: `其他策略占用 (${summary.conflict_other})` }]
              : []),
          ].map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setCategoryTab(tab.id)}
              className={`px-2.5 py-1 rounded-full text-[11px] font-semibold transition ${
                categoryTab === tab.id ? 'btn-primary-pill' : 'surface-card text-sub hover:text-main border border-line'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <div className="relative">
            <Search className="w-3 h-3 text-dim absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={poolSearch}
              onChange={(e) => setPoolSearch(e.target.value)}
              placeholder="池内筛选..."
              className="input-field !pl-7 !py-1 !px-2.5 text-[11px] w-32 sm:w-40"
            />
          </div>
          <button
            type="button"
            onClick={selectEligibleFiltered}
            className="btn-soft-pill px-2.5 py-1 text-[11px] font-semibold text-indigo-600 dark:text-indigo-300"
          >
            选当前待命
          </button>
          <button
            type="button"
            onClick={selectAllFiltered}
            className="btn-soft-pill px-2.5 py-1 text-[11px] font-semibold"
          >
            全选当前 ({filteredPool.length})
          </button>
          {selectedCount > 0 && (
            <>
              <button
                type="button"
                onClick={clearSelection}
                className="btn-soft-pill px-2.5 py-1 text-[11px] font-semibold"
              >
                清空勾选 ({selectedCount})
              </button>
              <button
                type="button"
                disabled={mutatingPool}
                onClick={() => handlePoolMutation({ action: 'remove', symbols: Array.from(selectedSymbols) })}
                className="px-2.5 py-1 rounded-full text-[11px] font-semibold bg-rose-500/10 text-rose-500 hover:bg-rose-500/20 flex items-center gap-1"
              >
                <Trash2 className="w-3 h-3" />
                <span>移除所选</span>
              </button>
            </>
          )}
        </div>
      </div>

      {/* Scrollable Pool Grid */}
      <div className="surface-card rounded-xl border border-line overflow-hidden">
        {loading && !poolData ? (
          <div className="py-10 text-center text-dim text-xs">正在加载 OKX 前 100 标的池...</div>
        ) : filteredPool.length === 0 ? (
          <div className="py-10 text-center text-dim text-xs">当前筛选条件下暂无标的</div>
        ) : (
          <div className="max-h-[400px] overflow-y-auto divide-y divide-line">
            {filteredPool.map((item) => {
              const isChecked = selectedSymbols.has(item.symbol);
              const cm = CATEGORY_META[item.category] || CATEGORY_META.CRYPTO;
              const isRunning = item.status === 'RUNNING_LONG' || item.status === 'RUNNING_SHORT';
              return (
                <div
                  key={item.symbol}
                  className={`flex flex-wrap sm:flex-nowrap items-center justify-between gap-2 px-3 py-2 text-xs transition-colors ${
                    isChecked ? 'bg-indigo-500/[0.08]' : 'hover:bg-[var(--bg-subtle)]'
                  }`}
                >
                  <div className="flex items-center gap-2.5 min-w-0 flex-1">
                    <input
                      type="checkbox"
                      checked={isChecked}
                      onChange={() => toggleSelect(item.symbol)}
                      className="w-3.5 h-3.5 rounded accent-indigo-600 shrink-0 cursor-pointer"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            if (item.in_strategies && onSelectSymbol) onSelectSymbol(item.symbol);
                            else toggleSelect(item.symbol);
                          }}
                          className="font-mono font-bold text-main hover:underline text-left"
                        >
                          {item.base}
                        </button>
                        <span className="text-[11px] text-sub truncate max-w-[110px]">{item.name}</span>
                        <span className={`px-1.5 py-0.2 rounded text-[9px] font-bold border ${cm.cls}`}>
                          {cm.label}
                        </span>
                        {renderPoolStatusBadge(item)}
                        {item.min_notional_warning && (
                          <span
                            className="px-1.5 py-0.2 rounded text-[9px] font-semibold bg-amber-500/15 text-amber-700 dark:text-amber-300"
                            title={`OKX 最小开仓额 ${item.min_notional_usdt}U > 当前单格 ${item.order_usdt}U；一键开仓时可勾选自动补齐`}
                          >
                            最小{item.min_notional_usdt}U
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-3 shrink-0 font-mono text-[11px]">
                    <div className="text-right hidden md:block min-w-[78px]">
                      <div className="text-main font-semibold tabular-nums">
                        {item.live_price > 0 ? item.live_price : '--'}
                      </div>
                      <div className="text-[10px] text-dim">
                        {item.order_usdt}U×{item.leverage}x
                      </div>
                    </div>

                    {isRunning && (
                      <div
                        className={`text-right min-w-[64px] font-bold tabular-nums ${
                          Number(item.unrealized_usdt || 0) >= 0 ? 'text-emerald-500' : 'text-rose-500'
                        }`}
                      >
                        {Number(item.unrealized_usdt || 0) >= 0 ? '+' : ''}
                        {Number(item.unrealized_usdt || 0).toFixed(2)}U
                      </div>
                    )}

                    <div className="flex items-center gap-1 font-sans">
                      {item.eligible_now && (
                        <>
                          <button
                            type="button"
                            onClick={() => openLaunchPreview('LONG', [item.symbol])}
                            className="px-2 py-1 rounded-md text-[10px] font-bold bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/25 cursor-pointer"
                            title={`仅对 ${item.base} 一键开多`}
                          >
                            开多
                          </button>
                          <button
                            type="button"
                            onClick={() => openLaunchPreview('SHORT', [item.symbol])}
                            className="px-2 py-1 rounded-md text-[10px] font-bold bg-rose-500/15 text-rose-600 dark:text-rose-300 hover:bg-rose-500/25 cursor-pointer"
                            title={`仅对 ${item.base} 一键开空`}
                          >
                            开空
                          </button>
                        </>
                      )}
                      {isRunning && (
                        <button
                          type="button"
                          disabled={closingBatch}
                          onClick={() => handleCloseManualDir([item.symbol])}
                          className="px-2 py-1 rounded-md text-[10px] font-semibold bg-amber-500/15 text-amber-700 dark:text-amber-300 hover:bg-amber-500/25 cursor-pointer"
                          title={`平仓 ${item.base} 并切回暂停待命`}
                        >
                          平仓
                        </button>
                      )}
                      {item.in_pool && (
                        <button
                          type="button"
                          disabled={mutatingPool}
                          onClick={() => handlePoolMutation({ action: 'remove', symbols: [item.symbol] })}
                          className="p-1 rounded-md text-dim hover:text-rose-500 hover:bg-rose-500/10 cursor-pointer"
                          title={`从标的池移除 ${item.base}`}
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Pre-Launch Margin, Exposure & Conflict Confirmation Modal */}
      {launchModal && (
        <div className="fixed inset-0 z-50 bg-black/55 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="surface-card w-full max-w-2xl rounded-2xl border border-line shadow-2xl overflow-hidden flex flex-col max-h-[88vh]">
            <div
              className={`px-5 py-4 flex items-center justify-between border-b border-line ${
                launchModal.side === 'LONG' ? 'bg-emerald-500/10' : 'bg-rose-500/10'
              }`}
            >
              <div className="flex items-center gap-2">
                {launchModal.side === 'LONG' ? (
                  <ArrowUpRight className="w-5 h-5 text-emerald-600 dark:text-emerald-400" strokeWidth={2.2} />
                ) : (
                  <ArrowDownRight className="w-5 h-5 text-rose-600 dark:text-rose-400" strokeWidth={2.2} />
                )}
                <div>
                  <div className="text-sm font-bold text-main">
                    一键{launchModal.side === 'LONG' ? '开多' : '开空'}建仓前风控与保证金预检
                  </div>
                  <div className="text-[11px] text-dim">
                    {launchModal.symbols.length > 0
                      ? `已选定 ${launchModal.symbols.length} 个目标标的`
                      : `目标范围：当前标的池全部标的`}
                    {' · 止盈/止损结束后自动暂停待命，绝不自动重开'}
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setLaunchModal(null)}
                className="p-1.5 rounded-full hover:bg-black/10 dark:hover:bg-white/10 text-dim"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 overflow-y-auto space-y-4 text-xs">
              {launchModal.loading ? (
                <div className="py-10 text-center text-dim">
                  正在拉取 OKX 实时盘口、最小开仓额与可用保证金进行预检...
                </div>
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
                      {/* 4 KPI cards */}
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                        <div className="surface-subtle p-3 rounded-xl">
                          <div className="text-[10px] text-dim">本次同时建仓</div>
                          <div className="text-base font-bold font-mono text-main mt-0.5">
                            {launchModal.preview.eligible_count} 个
                          </div>
                          <div className="text-[10px] text-dim">
                            跳过保护 {launchModal.preview.skipped_count} 个
                          </div>
                        </div>
                        <div className="surface-subtle p-3 rounded-xl">
                          <div className="text-[10px] text-dim">首单名义总额</div>
                          <div className="text-base font-bold font-mono text-main mt-0.5">
                            {Number(launchModal.preview.est_base_notional_usdt || 0).toFixed(1)} U
                          </div>
                          <div className="text-[10px] text-dim">
                            全格满仓约 {Number(launchModal.preview.est_full_grid_notional_usdt || 0).toFixed(0)} U
                          </div>
                        </div>
                        <div className="surface-subtle p-3 rounded-xl">
                          <div className="text-[10px] text-dim">预计首单保证金</div>
                          <div className="text-base font-bold font-mono text-main mt-0.5">
                            {Number(launchModal.preview.est_base_margin_usdt || 0).toFixed(2)} U
                          </div>
                          <div className="text-[10px] text-dim">
                            OKX 可用 {Number(launchModal.preview.usdt_avail_usdt || 0).toFixed(2)} U
                          </div>
                        </div>
                        <div className="surface-subtle p-3 rounded-xl">
                          <div className="text-[10px] text-dim">预计总敞口</div>
                          <div
                            className={`text-base font-bold font-mono mt-0.5 ${
                              Number(launchModal.preview.projected_exposure_usdt) >
                              Number(launchModal.preview.max_exposure_usdt)
                                ? 'text-rose-500'
                                : 'text-emerald-600 dark:text-emerald-400'
                            }`}
                          >
                            {Number(launchModal.preview.projected_exposure_usdt || 0).toFixed(0)} U
                          </div>
                          <div className="text-[10px] text-dim">
                            上限 {Number(launchModal.preview.max_exposure_usdt || 0).toFixed(0)} U
                          </div>
                        </div>
                      </div>

                      {/* Auto-snap min notional toggle */}
                      <label className="flex items-center justify-between gap-3 p-3 rounded-xl surface-subtle cursor-pointer">
                        <div>
                          <div className="font-bold text-main">高价合约自动按 OKX 最小开仓额向上补齐</div>
                          <div className="text-[10px] text-dim mt-0.5">
                            如部分高价美股/大宗永续最小委托额高于默认单格金额，开启后自动补齐至最小额 +6% 避免被拒单
                          </div>
                        </div>
                        <input
                          type="checkbox"
                          checked={Boolean(launchModal.autoSnap)}
                          onChange={(e) => openLaunchPreview(launchModal.side, launchModal.symbols, e.target.checked)}
                          className="w-4 h-4 accent-indigo-600 shrink-0"
                        />
                      </label>

                      {/* Blockers */}
                      {Array.isArray(launchModal.preview.blockers) && launchModal.preview.blockers.length > 0 && (
                        <div className="p-3 rounded-xl border border-rose-500/35 bg-rose-500/10 space-y-1 text-rose-600 dark:text-rose-300">
                          <div className="font-bold flex items-center gap-1.5">
                            <Shield className="w-3.5 h-3.5" />
                            <span>存在执行前置拦截项（需先处理才能开仓）</span>
                          </div>
                          {launchModal.preview.blockers.map((b, i) => (
                            <div key={i} className="text-[11px]">
                              • {b}
                            </div>
                          ))}
                        </div>
                      )}

                      {/* Warnings */}
                      {Array.isArray(launchModal.preview.warnings) && launchModal.preview.warnings.length > 0 && (
                        <div className="p-3 rounded-xl border border-amber-500/35 bg-amber-500/10 space-y-1 text-amber-800 dark:text-amber-200">
                          <div className="font-bold flex items-center gap-1.5">
                            <AlertTriangle className="w-3.5 h-3.5 text-amber-600" />
                            <span>资金与敞口提示</span>
                          </div>
                          {launchModal.preview.warnings.map((w, i) => (
                            <div key={i} className="text-[11px]">
                              • {w}
                            </div>
                          ))}
                        </div>
                      )}

                      {/* Eligible list preview */}
                      {Array.isArray(launchModal.preview.eligible) && launchModal.preview.eligible.length > 0 && (
                        <div className="space-y-1.5">
                          <div className="font-bold text-main">
                            待建仓标的清单 ({launchModal.preview.eligible.length} 个)
                          </div>
                          <div className="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto p-2 rounded-xl surface-subtle">
                            {launchModal.preview.eligible.map((e) => (
                              <span
                                key={e.symbol}
                                className="px-2 py-0.5 rounded-md surface-card border border-line font-mono text-[11px] text-main"
                              >
                                {e.symbol.split('/')[0]}{' '}
                                <span className="text-dim">
                                  {e.base_notional_usdt}U{e.snapped_from_usdt > 0 ? '↑' : ''}
                                </span>
                              </span>
                            ))}
                          </div>
                        </div>
                      )}

                      {/* Skipped / Protected list */}
                      {Array.isArray(launchModal.preview.skipped) && launchModal.preview.skipped.length > 0 && (
                        <div className="space-y-1.5">
                          <div className="font-bold text-sub">
                            已自动跳过 / 保护的标的 ({launchModal.preview.skipped.length} 个)
                          </div>
                          <div className="max-h-28 overflow-y-auto p-2 rounded-xl surface-subtle space-y-1">
                            {launchModal.preview.skipped.map((sk) => (
                              <div key={sk.symbol} className="flex items-center justify-between gap-2 text-[11px]">
                                <span className="font-mono font-bold text-main shrink-0">
                                  {sk.symbol.split('/')[0]} ({sk.name})
                                </span>
                                <span className="text-dim truncate">{sk.reason}</span>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                    </>
                  )}
                </>
              )}
            </div>

            <div className="px-5 py-3.5 border-t border-line flex items-center justify-end gap-2">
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
                className={`px-5 py-2 rounded-full text-xs font-bold text-white shadow-sm transition flex items-center gap-1.5 disabled:opacity-45 cursor-pointer ${
                  launchModal.side === 'LONG'
                    ? 'bg-emerald-600 hover:bg-emerald-500'
                    : 'bg-rose-600 hover:bg-rose-500'
                }`}
              >
                <Check className="w-3.5 h-3.5" strokeWidth={2.2} />
                <span>
                  {launchModal.submitting
                    ? '正在并发建仓...'
                    : `确认一键${launchModal.side === 'LONG' ? '开多' : '开空'} (${
                        launchModal.preview?.eligible_count ?? 0
                      } 个标的)`}
                </span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
