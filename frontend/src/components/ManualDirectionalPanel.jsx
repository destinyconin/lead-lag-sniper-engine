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
}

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
  if (st === 'PAUSED_OTHER') {
    return (
      <span
        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-indigo-500/12 text-indigo-700 dark:text-indigo-300 border border-indigo-500/25"
        title={`原为「${item.conflict_strategy_label || item.conflict_strategy}」(当前已暂停且空仓)，一键开仓时可自动接管切换`}
      >
        已暂停可切换({item.conflict_strategy_label || '其他'})
      </span>
    );
  }
  if (st === 'CONFLICT_OTHER') {
    return (
      <span
        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-slate-500/15 text-sub border border-line"
        title={`当前由「${item.conflict_strategy_label || item.conflict_strategy}」运行中或有在途仓位，一键方向开仓会严格保护跳过`}
      >
        <Lock className="w-2.5 h-2.5" />
        运行保护({item.conflict_strategy_label || '其他'})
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

  // Independent pool-level parameter template editor (100% decoupled from left sidebar symbol!)
  const [templateDraft, setTemplateDraft] = useState(DEFAULT_TEMPLATE);
  const [templateDirty, setTemplateDirty] = useState(false);
  const [templateExpanded, setTemplateExpanded] = useState(true);
  const [savingTemplate, setSavingTemplate] = useState(false);

  // Add-to-pool OKX catalog autocomplete
  const [catalogQuery, setCatalogQuery] = useState('');
  const [catalogCategory, setCatalogCategory] = useState('ALL');
  const [catalogItems, setCatalogItems] = useState([]);
  const [catalogOpen, setCatalogOpen] = useState(false);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [mutatingPool, setMutatingPool] = useState(false);
  const [confirmResetDefault, setConfirmResetDefault] = useState(false);

  // Launch preview modal & execution
  const [launchModal, setLaunchModal] = useState(null);
  const [closingBatch, setClosingBatch] = useState(false);
  const [confirmCloseAll, setConfirmCloseAll] = useState(false);

  const catalogTimerRef = useRef(null);
  const batchPollRef = useRef(null);
  const templateDirtyRef = useRef(false);
  templateDirtyRef.current = templateDirty;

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
          if (data.template && !templateDirtyRef.current) {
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
    [authFetch, poolData]
  );

  useEffect(() => {
    fetchPool(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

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

  const updateTemplateField = (patch) => {
    setTemplateDraft((prev) => ({ ...prev, ...patch }));
    setTemplateDirty(true);
  };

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
      if (categoryTab === 'PAUSED_OTHER' && it.status !== 'PAUSED_OTHER') return false;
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

  const handleSaveTemplate = async (applyToExisting = true) => {
    if (!currentUser) {
      onOpenAuth?.('login');
      return;
    }
    setSavingTemplate(true);
    try {
      await handlePoolMutation({
        action: 'update_template',
        template: templateDraft,
        apply_template_to_existing: applyToExisting,
      });
    } finally {
      setSavingTemplate(false);
    }
  };

  const openLaunchPreview = async (
    side,
    explicitSymbols = null,
    autoSnap = false,
    takeoverPaused = true
  ) => {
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
      takeoverPaused,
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
          template: templateDraft,
          sync_template: true,
          takeover_paused_other: takeoverPaused,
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
          template: templateDraft,
          sync_template: true,
          takeover_paused_other: Boolean(launchModal.takeoverPaused),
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
      if (data?.pool_status) {
        setPoolData(data.pool_status);
        if (data.pool_status.template) {
          setTemplateDraft({ ...DEFAULT_TEMPLATE, ...data.pool_status.template });
          setTemplateDirty(false);
        }
      }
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

  const tplN = Math.max(1, Math.min(20, Math.round(Number(templateDraft.grid_levels ?? 5) || 5)));
  const tplLPcts = parsePctArray(templateDraft.rev_l_pcts, tplN, DEFAULT_L_PCT_LIST, 1);
  const tplSPcts = parsePctArray(templateDraft.rev_s_pcts, tplN, DEFAULT_S_PCT_LIST, 0);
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
    const safeVal = Math.max(
      idx === 0 ? minFirst : 0,
      Math.min(1000, Number.isFinite(nextNum) ? Number(nextNum.toFixed(1)) : 0)
    );
    updated[idx] = safeVal;
    updateTemplateField({ [fieldKey]: updated.join(',') });
  };

  const runningTotal =
    Number(summary.running_long || 0) + Number(summary.running_short || 0) + Number(summary.launching || 0);
  const selectedCount = selectedSymbols.size;
  const targetLabel =
    selectedCount > 0 ? `已选 ${selectedCount} 个` : `全池可开 ${Number(summary.eligible_now || 0)} 个`;

  return (
    <div className="p-4 sm:p-5 rounded-2xl border border-indigo-500/30 bg-indigo-500/[0.04] space-y-4 text-xs">
      {/* Header + Primary One-Click Direction Controls */}
      <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <Layers className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0" strokeWidth={2} />
            <h4 className="text-sm sm:text-base font-bold text-main">多空方向选择 · 独立标的池与一键建仓工作台</h4>
            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-indigo-500/15 text-indigo-700 dark:text-indigo-300">
              独立于单标的编辑 · 仅手动点击开仓 · 止盈/止损后自动暂停
            </span>
          </div>
          <p className="text-[11px] text-dim mt-1 leading-relaxed">
            本工作台拥有独立的参数模板与 OKX 前 100 标的池（50 加密 + 50 美股/大宗永续），修改下方参数或勾选多币种<strong>绝不会改动单标的草稿或影响其他运行中策略</strong>；运行中/持仓中标的严格保护跳过，已暂停且空仓的原策略标的勾选后可一键切换开仓。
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
                <span>一键平仓回待命 ({selectedCount > 0 ? '已选' : `${runningTotal}个运行中`})</span>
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
          <div className="text-[10px] text-dim">当前可一键开仓</div>
          <div className="text-sm font-bold font-mono text-indigo-600 dark:text-indigo-400 mt-0.5">
            {summary.eligible_now ?? 0} 个
            {Number(summary.paused_other || 0) > 0 && (
              <span className="text-[10px] font-normal text-dim ml-1">(含{summary.paused_other}已暂停)</span>
            )}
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
          <div className="text-[10px] text-dim">运行/持仓保护跳过</div>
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

      {/* Dedicated Self-Contained Pool Parameter Template Editor */}
      <div className="surface-card rounded-xl border border-indigo-500/25 overflow-hidden">
        <div className="px-4 py-3 flex flex-wrap items-center justify-between gap-2 bg-indigo-500/[0.04] border-b border-line">
          <button
            type="button"
            onClick={() => setTemplateExpanded((v) => !v)}
            className="flex flex-wrap items-center gap-2 text-left cursor-pointer"
          >
            <Sliders className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400 shrink-0" />
            <span className="font-bold text-main">多空方向选择 · 统一开仓参数配置（点击一键开多/开空实时生效）</span>
            {templateDirty ? (
              <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/15 text-amber-700 dark:text-amber-300">
                已修改 · 开仓时自动生效
              </span>
            ) : (
              <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-500/12 text-emerald-700 dark:text-emerald-300">
                已保存生效
              </span>
            )}
            <span className="text-[11px] font-mono text-dim">
              {templateDraft.order_usdt}U×{templateDraft.leverage}x · {tplN}层 · 步长
              {(Number(templateDraft.grid_step_pct || 0.008) * 100).toFixed(2)}% · 全局损
              {(Number(templateDraft.grid_stop_loss_pct || 0.038) * 100).toFixed(2)}% · 回撤
              {(Number(templateDraft.rev_trail_retracement_pct || 0.008) * 100).toFixed(2)}%
            </span>
            {templateExpanded ? (
              <ChevronUp className="w-4 h-4 text-dim" />
            ) : (
              <ChevronDown className="w-4 h-4 text-dim" />
            )}
          </button>

          <div className="flex items-center gap-1.5">
            {templateDirty && poolData?.template && (
              <button
                type="button"
                onClick={() => {
                  setTemplateDraft({ ...DEFAULT_TEMPLATE, ...poolData.template });
                  setTemplateDirty(false);
                }}
                className="btn-soft-pill px-2.5 py-1 text-[11px] font-semibold"
              >
                还原模板
              </button>
            )}
            <button
              type="button"
              disabled={savingTemplate}
              onClick={() => handleSaveTemplate(true)}
              className="btn-primary-pill px-3.5 py-1.5 text-[11px] font-bold flex items-center gap-1 disabled:opacity-50"
            >
              <Check className="w-3 h-3" />
              <span>{savingTemplate ? '保存中...' : '保存模板并同步存量多空标的'}</span>
            </button>
          </div>
        </div>

        {templateExpanded && (
          <div className="p-4 space-y-3.5">
            {/* Core Numeric Grid Parameters */}
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
              <div>
                <label className="block font-bold text-main mb-1">单格名义金额 (U)</label>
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
                <label className="block font-bold text-main mb-1">杠杆倍数 (x)</label>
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
                <label className="block font-bold text-main mb-1">单边层数 (N)</label>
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
                <label className="block font-bold text-main mb-1">每格触发间距 (%)</label>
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
                <label className="block font-bold text-main mb-1">全局止损距离 (%)</label>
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
                <label className="block font-bold text-main mb-1">移动止盈回撤 (%)</label>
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

            {/* Trailing Start, Cap Mode, Breakeven Start, C%, SL Trigger, Maker TP */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              <div>
                <label className="block font-bold text-main mb-1">穿过哪一档启动移动止盈</label>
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
                  <option value={0}>穿过最末档 L{tplN}/S{tplN} 启动 (不封顶)</option>
                  {Array.from({ length: tplN }, (_, i) => i + 1).map((k) => (
                    <option key={k} value={k}>
                      穿过第 {k} 档 (L{k} / S{k}) 启动移动止盈
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block font-bold text-main mb-1">顶格 L{tplN} / S{tplN} 止盈模式</label>
                <select
                  disabled={effTrig >= tplN}
                  value={effMaxMode}
                  onChange={(e) => updateTemplateField({ rev_max_level_mode: e.target.value })}
                  className="input-field !py-1.5 text-xs font-semibold disabled:opacity-60"
                >
                  <option value="CAP_TP">触及顶格 L{tplN}/S{tplN} 立即 100% 止盈全平</option>
                  <option value="TRAIL_ONLY">突破顶格不封顶 · 按移动止盈回撤全平</option>
                </select>
              </div>

              <div>
                <label className="block font-bold text-main mb-1">穿过哪一档启动全局保本止盈</label>
                <select
                  value={effBeLvl}
                  onChange={(e) => updateTemplateField({ rev_breakeven_start_level: Math.max(0, Number(e.target.value) || 0) })}
                  className="input-field !py-1.5 text-xs font-semibold"
                >
                  <option value={0}>关闭全局保本止盈（仅逐格止盈）</option>
                  {Array.from({ length: tplN }, (_, i) => i + 1).map((k) => (
                    <option key={k} value={k}>
                      穿过第 {k} 档 (做多 S{k} / 做空 L{k}) 启动全局保本{k === 2 ? ' (默认)' : ''}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block font-bold text-main mb-1">中枢 C / C&apos; 档仓位 (%)</label>
                <input
                  type="number"
                  min={0}
                  max={300}
                  step={5}
                  value={templateDraft.rev_c_pct ?? 100}
                  onChange={(e) => updateTemplateField({ rev_c_pct: Math.max(0, Math.min(300, Number(e.target.value) || 0)) })}
                  className="input-field !py-1.5 font-mono text-xs"
                />
              </div>

              <div>
                <label className="block font-bold text-main mb-1">OKX 条件止损触发价类型</label>
                <select
                  value={templateDraft.sl_trigger_px_type || 'mark'}
                  onChange={(e) => updateTemplateField({ sl_trigger_px_type: e.target.value })}
                  className="input-field !py-1.5 text-xs font-semibold"
                >
                  <option value="mark">标记价 Mark（抗插针推荐）</option>
                  <option value="last">最新成交价 Last</option>
                </select>
              </div>

              <label className="surface-subtle px-3 py-2 rounded-xl flex items-center justify-between gap-2 cursor-pointer self-end">
                <div>
                  <div className="font-bold text-main">Maker Post-Only 挂单止盈</div>
                  <div className="text-[10px] text-dim">被动限价省 60% 平仓费</div>
                </div>
                <input
                  type="checkbox"
                  checked={Boolean(templateDraft.use_post_only_tp ?? true)}
                  onChange={(e) => updateTemplateField({ use_post_only_tp: e.target.checked })}
                  className="w-4 h-4 accent-indigo-600"
                />
              </label>
            </div>

            {/* L1..Ln & S1..Sn Weights */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
              <div className="surface-subtle p-3 rounded-xl space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <span className="font-bold text-main">顺势 L1~L{tplN} 仓位 (%)</span>
                  <div className="flex flex-wrap gap-1">
                    <button
                      type="button"
                      onClick={() => updateTemplateField({ rev_l_pcts: '100,70,40,100,0' })}
                      className="px-2 py-0.5 rounded-full surface-card text-[10px] font-semibold text-sub hover:text-main"
                    >
                      默认
                    </button>
                    <button
                      type="button"
                      onClick={() => updateTemplateField({ rev_l_pcts: '100,50,30,10,5' })}
                      className="px-2 py-0.5 rounded-full surface-card text-[10px] font-semibold text-sub hover:text-main"
                    >
                      递减
                    </button>
                    <button
                      type="button"
                      onClick={() => updateTemplateField({ rev_l_pcts: '100' })}
                      className="px-2 py-0.5 rounded-full surface-card text-[10px] font-semibold text-sub hover:text-main"
                    >
                      全100%
                    </button>
                  </div>
                </div>
                <div className="grid grid-cols-3 sm:grid-cols-5 gap-1.5">
                  {tplLPcts.map((val, idx) => {
                    const lv = idx + 1;
                    const capped = effMaxMode === 'CAP_TP' && lv === tplN && tplN >= 2;
                    return (
                      <div key={`tpl-l-${lv}`} className="surface-card p-1.5 rounded-lg">
                        <div className="flex items-center justify-between text-[10px] font-mono mb-0.5">
                          <span className="font-bold text-main">{lv === 1 ? 'L1(底)' : `L${lv}`}</span>
                          <span className="text-dim">
                            {capped ? '顶平' : `${(((templateDraft.order_usdt ?? 10) * val) / 100).toFixed(0)}U`}
                          </span>
                        </div>
                        <input
                          type="number"
                          min={lv === 1 ? 1 : 0}
                          max={1000}
                          step={5}
                          disabled={capped}
                          value={capped ? 0 : val}
                          onChange={(e) => updatePctAt('rev_l_pcts', tplLPcts, idx, Number(e.target.value), 1)}
                          className="w-full input-field !py-1 !px-1.5 font-mono text-xs disabled:opacity-50"
                        />
                      </div>
                    );
                  })}
                </div>
              </div>

              <div className="surface-subtle p-3 rounded-xl space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <span className="font-bold text-main">逆向震荡 S1~S{tplN} 仓位 (%)</span>
                  <div className="flex flex-wrap gap-1">
                    <button
                      type="button"
                      onClick={() => updateTemplateField({ rev_s_pcts: '40,40,40,40,40' })}
                      className="px-2 py-0.5 rounded-full surface-card text-[10px] font-semibold text-sub hover:text-main"
                    >
                      默认40%
                    </button>
                    <button
                      type="button"
                      onClick={() => updateTemplateField({ rev_s_pcts: '100,100,50,30,20' })}
                      className="px-2 py-0.5 rounded-full surface-card text-[10px] font-semibold text-sub hover:text-main"
                    >
                      递减
                    </button>
                    <button
                      type="button"
                      onClick={() => updateTemplateField({ rev_s_pcts: '100' })}
                      className="px-2 py-0.5 rounded-full surface-card text-[10px] font-semibold text-sub hover:text-main"
                    >
                      全100%
                    </button>
                  </div>
                </div>
                <div className="grid grid-cols-3 sm:grid-cols-5 gap-1.5">
                  {tplSPcts.map((val, idx) => {
                    const lv = idx + 1;
                    return (
                      <div key={`tpl-s-${lv}`} className="surface-card p-1.5 rounded-lg">
                        <div className="flex items-center justify-between text-[10px] font-mono mb-0.5">
                          <span className="font-bold text-main">S{lv}</span>
                          <span className="text-dim">
                            {(((templateDraft.order_usdt ?? 10) * val) / 100).toFixed(0)}U
                          </span>
                        </div>
                        <input
                          type="number"
                          min={0}
                          max={1000}
                          step={5}
                          value={val}
                          onChange={(e) => updatePctAt('rev_s_pcts', tplSPcts, idx, Number(e.target.value), 0)}
                          className="w-full input-field !py-1 !px-1.5 font-mono text-xs"
                        />
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Live Background Wave Progress Banner */}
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

      {/* Search & Add to Pool Bar */}
      <div className="surface-card p-3.5 rounded-xl space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="font-bold text-main flex items-center gap-1.5">
            <Plus className="w-3.5 h-3.5 text-indigo-500" />
            <span>添加或删除标的池合约（支持 OKX 全部 544 个美股与加密永续合约）</span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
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
                            {c.in_default_100 && <span className="text-[9px] text-dim font-mono">Top100</span>}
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
            { id: 'ELIGIBLE', label: `当前可开 (${summary.eligible_now ?? 0})` },
            { id: 'RUNNING', label: `运行中 (${runningTotal})` },
            {
              id: 'PAUSED_AFTER',
              label: `止盈/止损暂停 (${(summary.tp_standby ?? 0) + (summary.sl_standby ?? 0) + (summary.manual_standby ?? 0)})`,
            },
            ...(Number(summary.paused_other || 0) > 0
              ? [{ id: 'PAUSED_OTHER', label: `原策略已暂停可切 (${summary.paused_other})` }]
              : []),
            ...(Number(summary.conflict_other || 0) > 0
              ? [{ id: 'CONFLICT', label: `运行保护 (${summary.conflict_other})` }]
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
            选当前可开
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
          <div className="max-h-[420px] overflow-y-auto divide-y divide-line">
            {filteredPool.map((item) => {
              const isChecked = selectedSymbols.has(item.symbol);
              const cm = CATEGORY_META[item.category] || CATEGORY_META.CRYPTO;
              const isRunning = item.status === 'RUNNING_LONG' || item.status === 'RUNNING_SHORT';
              const displayOrderUsdt = isRunning ? item.order_usdt : Number(templateDraft.order_usdt || item.order_usdt);
              const displayLev = isRunning ? item.leverage : Number(templateDraft.leverage || item.leverage);
              const minWarn = item.min_notional_usdt > 0 && item.min_notional_usdt > displayOrderUsdt * 1.02;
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
                          onClick={() => toggleSelect(item.symbol)}
                          className="font-mono font-bold text-main hover:underline text-left"
                        >
                          {item.base}
                        </button>
                        <span className="text-[11px] text-sub truncate max-w-[120px]">{item.name}</span>
                        <span className={`px-1.5 py-0.2 rounded text-[9px] font-bold border ${cm.cls}`}>
                          {cm.label}
                        </span>
                        {renderPoolStatusBadge(item)}
                        {minWarn && (
                          <span
                            className="px-1.5 py-0.2 rounded text-[9px] font-semibold bg-amber-500/15 text-amber-700 dark:text-amber-300"
                            title={`OKX 最小开仓额 ${item.min_notional_usdt}U > 当前单格 ${displayOrderUsdt}U；一键开仓时可勾选自动补齐`}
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
                        {displayOrderUsdt}U×{displayLev}x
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
                      {item.in_strategies && onSelectSymbol && (
                        <button
                          type="button"
                          onClick={() => onSelectSymbol(item.symbol)}
                          className="px-1.5 py-1 rounded-md text-[10px] text-dim hover:text-main surface-subtle cursor-pointer"
                          title="查看该标的单标的详情"
                        >
                          详情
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

      {/* Pre-Launch Margin, Exposure, Parameter Summary & Conflict Confirmation Modal */}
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
                    一键{launchModal.side === 'LONG' ? '开多' : '开空'}建仓前风控与参数确认
                  </div>
                  <div className="text-[11px] text-dim">
                    {launchModal.symbols.length > 0
                      ? `已选定 ${launchModal.symbols.length} 个目标标的`
                      : `目标范围：当前标的池全部可开标的`}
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
                      {/* Active Effective Parameters Verification Banner */}
                      {launchModal.preview.active_template && (
                        <div className="p-3 rounded-xl border border-indigo-500/25 bg-indigo-500/[0.05] text-[11px]">
                          <div className="font-bold text-indigo-700 dark:text-indigo-300 mb-1">
                            本次建仓实际生效策略参数（已同步）：
                          </div>
                          <div className="font-mono text-main flex flex-wrap gap-x-3 gap-y-1">
                            <span>单格 {launchModal.preview.active_template.order_usdt}U × {launchModal.preview.active_template.leverage}x</span>
                            <span>{launchModal.preview.active_template.grid_levels}层 · 间距 {(Number(launchModal.preview.active_template.grid_step_pct) * 100).toFixed(2)}%</span>
                            <span>全局损 {(Number(launchModal.preview.active_template.grid_stop_loss_pct) * 100).toFixed(2)}%({launchModal.preview.active_template.sl_trigger_px_type})</span>
                            <span>过L{launchModal.preview.active_template.rev_trail_start_level || launchModal.preview.active_template.grid_levels}追踪(回撤{(Number(launchModal.preview.active_template.rev_trail_retracement_pct) * 100).toFixed(2)}%)</span>
                            <span>顶格 {launchModal.preview.active_template.rev_max_level_mode === 'CAP_TP' ? '触顶全平' : '不封顶'}</span>
                            <span>保本 {Number(launchModal.preview.active_template.rev_breakeven_start_level) > 0 ? `过S${launchModal.preview.active_template.rev_breakeven_start_level}/L${launchModal.preview.active_template.rev_breakeven_start_level}` : '关'}</span>
                            <span>Maker止盈 {launchModal.preview.active_template.use_post_only_tp ? '开' : '关'}</span>
                          </div>
                        </div>
                      )}

                      {/* 4 KPI cards */}
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                        <div className="surface-subtle p-3 rounded-xl">
                          <div className="text-[10px] text-dim">本次同时建仓</div>
                          <div className="text-base font-bold font-mono text-main mt-0.5">
                            {launchModal.preview.eligible_count} 个
                          </div>
                          <div className="text-[10px] text-dim">
                            跳过 {launchModal.preview.skipped_count} 个
                            {Number(launchModal.preview.takeover_count || 0) > 0
                              ? ` · 接管暂停 ${launchModal.preview.takeover_count}`
                              : ''}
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

                      {/* Toggles: Takeover paused+flat other-strategy symbols & Auto-snap min notional */}
                      <div className="space-y-2">
                        <label className="flex items-center justify-between gap-3 p-3 rounded-xl surface-subtle cursor-pointer">
                          <div>
                            <div className="font-bold text-main">允许接管已暂停且空仓的其他策略标的</div>
                            <div className="text-[10px] text-dim mt-0.5">
                              自动将「已暂停且无持仓」的原多空震荡等标的切换为多空方向选择开仓；<strong>运行中或有持仓标的始终严格保护跳过</strong>
                            </div>
                          </div>
                          <input
                            type="checkbox"
                            checked={Boolean(launchModal.takeoverPaused)}
                            onChange={(e) =>
                              openLaunchPreview(
                                launchModal.side,
                                launchModal.symbols,
                                Boolean(launchModal.autoSnap),
                                e.target.checked
                              )
                            }
                            className="w-4 h-4 accent-indigo-600 shrink-0"
                          />
                        </label>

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
                            onChange={(e) =>
                              openLaunchPreview(
                                launchModal.side,
                                launchModal.symbols,
                                e.target.checked,
                                Boolean(launchModal.takeoverPaused)
                              )
                            }
                            className="w-4 h-4 accent-indigo-600 shrink-0"
                          />
                        </label>
                      </div>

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
                            <span>资金与策略接管提示</span>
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
                                  {e.takeover_from_paused ? '·切换' : ''}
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
