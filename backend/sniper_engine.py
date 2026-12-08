"""
Core Bidirectional Lead-Lag Sniper Engine & 8-Stage State Machine.
Includes:
- Strict data & execution isolation between `SHADOW` (影子模拟盘) and `LIVE` (实盘通道)
- Instant symbol priming on contract addition (0ms warmup delay)
- Quantitative Shadow-to-Live Reality Gap & Decay Estimator
"""
import asyncio
import math
import re
import secrets
import time
from collections import deque
from datetime import datetime, timezone
from decimal import Decimal
from typing import Any, Callable, Dict, List, Optional, Tuple
from backend.database import AsyncDatabaseManager
from backend.executor import ExecutionAdapter, OkxPrivateWsClient, quantize_decimal_step, resolve_okx_spec
from backend.grid_engine import LongShortGridTracker, calc_pyramid_weights
from backend.market_gateway import (
    MarketDataGateway,
    SP500_SYMBOL_NAMES,
    _OKX_INSTRUMENT_CACHE,
    canonicalize_unified_symbol,
    get_default_base_price,
    get_okx_instrument_spec,
    okx_inst_id_to_unified,
    to_broker_native_symbol,
    to_okx_inst_id,
)
from backend.math_engine import SignalCandidate, SymbolMathState, mono_ms, wall_ms
from backend.models import (
    BatchSymbolUpdateRequest,
    BatchTogglePauseRequest,
    GlobalRiskConfig,
    ManualDirCloseRequest,
    ManualDirLaunchRequest,
    ManualDirPoolUpdateRequest,
    PulseInjectionRequest,
    SniperState,
    SymbolStrategy,
    SymbolTogglePauseRequest,
    is_grid_strategy,
    is_traditional_broker,
    is_usd_equity_symbol,
)
from backend.strategies import (
    DEFAULT_MANUAL_DIR_META_MAP,
    DEFAULT_MANUAL_DIR_POOL_100,
)
from backend.strategies.reverse_oscillating_grid import (
    DEFAULT_OSC_PCT_LIST,
    DEFAULT_TREND_PCT_LIST,
    ReverseOscillatingGridStrategy,
    parse_level_pct_ratios,
)
from backend.time_utils import (
    TZ_LABEL,
    format_ms_utc,
    now_utc_time_ms_str,
    parse_db_timestamp_ms,
    today_utc_str,
)


def _utc_today_str() -> str:
    return today_utc_str()


DEFAULT_MANUAL_DIR_TEMPLATE: Dict[str, Any] = {
    "order_usdt": 10.0,
    "leverage": 5,
    "grid_levels": 5,
    "grid_step_pct": 0.008,
    "grid_take_profit_pct": 0.0085,
    "grid_range_pct": 0.046,
    "grid_stop_loss_pct": 0.038,
    "sl_trigger_px_type": "mark",
    "slippage_pct": 0.0005,
    "grid_recenter_enabled": True,
    "use_post_only_tp": True,
    "rev_l_pcts": "100,70,40,100,0",
    "rev_s_pcts": "40,40,40,40,40",
    "rev_c_pct": 100.0,
    "rev_trail_start_level": 2,
    "rev_trail_retracement_pct": 0.008,
    "rev_max_level_mode": "CAP_TP",
    "rev_breakeven_start_level": 2,
}


def _create_empty_stats_bucket() -> Dict[str, Any]:
    today_s = _utc_today_str()
    return {
        "total_signals": 0,
        "ioc_filled_count": 0,
        "ioc_missed_count": 0,
        "reconciled_count": 0,
        "win_count": 0,
        "loss_count": 0,
        "long_trades": 0,
        "short_trades": 0,
        "long_net_pnl": 0.0,
        "short_net_pnl": 0.0,
        "maker_tp_count": 0,
        "taker_exit_count": 0,
        "total_gross_pnl": 0.0,
        "total_fees": 0.0,
        "total_net_pnl": 0.0,
        "daily_net_pnl": 0.0,
        "daily_pnl_date": today_s,
        "daily_pnl_date_utc": today_s,
        "timezone": TZ_LABEL,
        "consecutive_losses": 0,
        "gross_profit_sum": 0.0,
        "gross_loss_sum": 0.0,
        "equity_seq": 0,
        "strategy_trade_counts": {
            "ALL": 0,
            "LEAD_LAG": 0,
            "LONG_SHORT_GRID": 0,
            "REVERSE_GRID": 0,
            "TREND_GRID": 0,
            "MANUAL_DIR_GRID": 0,
        },
        "equity_curve": [],
        "recent_trades": [],
        "symbol_stats": {},
    }


def _get_or_init_symbol_stat(bucket: Dict[str, Any], symbol: str) -> Dict[str, Any]:
    sym_map = bucket.setdefault("symbol_stats", {})
    if symbol not in sym_map:
        sym_map[symbol] = {
            "symbol": symbol,
            "signals": 0,
            "filled": 0,
            "missed": 0,
            "trades": 0,
            "wins": 0,
            "losses": 0,
            "long_trades": 0,
            "short_trades": 0,
            "long_net_pnl": 0.0,
            "short_net_pnl": 0.0,
            "gross_pnl": 0.0,
            "fees": 0.0,
            "net_pnl": 0.0,
            "best_trade_pnl": 0.0,
            "worst_trade_pnl": 0.0,
            "avg_hold_ms": 0,
            "_hold_ms_sum": 0,
            "last_trade_time": "",
        }
    return sym_map[symbol]


class BidirectionalSniperEngine:
    def __init__(
        self,
        db: AsyncDatabaseManager,
        user_id: int = 0,
        shared_gateway: Optional[MarketDataGateway] = None,
        is_guest_preview: bool = False,
        get_user_fn: Optional[Callable[[int], Optional[dict]]] = None,
    ):
        self.db = db
        self.user_id = int(user_id)
        self.is_guest_preview = bool(is_guest_preview)
        self._get_user_fn = get_user_fn
        self._owns_gateway = shared_gateway is None
        self._subscriber_id = f"guest-{self.user_id}" if self.is_guest_preview else f"user-{self.user_id}"

        # Cached owner VIP state for 0ms real-time expiration enforcement on every tick
        self._owner_vip_checked_mono: float = 0.0
        self._owner_is_admin: bool = False
        self._owner_is_active: bool = True
        self._owner_vip_expires_at: int = 0
        self._owner_vip_enforced_stop: bool = False

        self.risk_config = GlobalRiskConfig()
        self.strategies: Dict[str, SymbolStrategy] = {}
        self.exchanges: Dict[str, Dict[str, Any]] = {}
        self.math_states: Dict[str, SymbolMathState] = {}

        # Per-symbol state machine & event-driven wakeup
        self.symbol_states: Dict[str, SniperState] = {}
        self.active_positions: Dict[str, Dict[str, Any]] = {}
        self.grid_trackers: Dict[str, LongShortGridTracker] = {}
        self.active_grid_positions: Dict[str, Dict[str, Any]] = {}
        self.exchange_live_positions: Dict[str, Dict[str, Any]] = {}
        self.book_events: Dict[str, asyncio.Event] = {}
        self._bg_tasks: set[asyncio.Task] = set()
        self._pos_sync_lock: Optional[asyncio.Lock] = None
        self._symbol_exec_locks: Dict[str, asyncio.Lock] = {}
        self._last_exchange_pos_sync_mono: float = 0.0
        self._uncertain_grid_notional: Dict[str, float] = {}
        self._log_seq: int = 0
        self._boot_id: str = f"{wall_ms()}-{secrets.token_hex(4)}"
        self._state_rev: int = 0
        self._snapshot_seq: int = 0
        self._okx_private_ws: Optional[OkxPrivateWsClient] = None

        # Per-(mode, symbol) rolling net PnL history for auto-disable (strictly isolated across SHADOW/LIVE)
        self.symbol_rolling_pnls: Dict[tuple[str, str], deque] = {}

        # Strict isolation between SHADOW (Paper) and LIVE (Real) logs & statistics
        self.logs_by_mode: Dict[str, deque] = {
            "SHADOW": deque(maxlen=200),
            "LIVE": deque(maxlen=200),
        }
        self.stats_by_mode: Dict[str, Dict[str, Any]] = {
            "SHADOW": _create_empty_stats_bucket(),
            "LIVE": _create_empty_stats_bucket(),
        }
        self.trading_active_by_mode: Dict[str, bool] = {
            "SHADOW": True if (self.is_guest_preview or self.user_id == 0) else False,
            "LIVE": False,
        }
        self.scan_ticks_by_mode: Dict[str, int] = {
            "SHADOW": 0,
            "LIVE": 0,
        }
        self.stats_reset_at_by_mode: Dict[str, int] = {
            "SHADOW": 0,
            "LIVE": 0,
        }
        self._last_loss_mono_by_mode: Dict[str, float] = {
            "SHADOW": 0.0,
            "LIVE": 0.0,
        }
        self._last_live_cred_warn_mono: float = 0.0
        self._grid_block_log_ts: Dict[str, float] = {}
        self._last_grid_entry_error: Dict[str, str] = {}
        self._finalized_grid_order_ids: deque[str] = deque(maxlen=2000)
        self._flat_reconcile_inflight: set[str] = set()
        self._flat_reconcile_retry_until: Dict[str, float] = {}
        self._last_grid_eval_bbo: Dict[str, tuple[float, float, float]] = {}
        self._active_ws_clients: int = 0
        self._last_activity_mono: float = mono_ms()
        self._active_radar_symbols: set[str] = set()

        # Per-user Manual Directional Grid (`MANUAL_DIR_GRID`) symbol pool & parameter template
        self.manual_dir_pool: List[str] = list(DEFAULT_MANUAL_DIR_POOL_100)
        self.manual_dir_template: Dict[str, Any] = dict(DEFAULT_MANUAL_DIR_TEMPLATE)
        self.manual_dir_last_launched: List[str] = []
        self._manual_dir_batch_status: Dict[str, Any] = {
            "running": False,
            "batch_id": "",
            "side": "",
            "total": 0,
            "done": 0,
            "filled": 0,
            "failed": 0,
            "skipped": 0,
            "uncertain": 0,
            "started_at": 0,
            "finished_at": 0,
            "results": [],
        }

        self.executor = ExecutionAdapter(
            get_math_state=lambda sym: self.math_states.get(sym),
            get_risk_cfg=lambda: self.risk_config,
        )
        if shared_gateway is not None:
            self.gateway = shared_gateway
        else:
            self.gateway = MarketDataGateway(
                on_leader_bbo=self._handle_leader_bbo,
                on_leader_trade=self._handle_leader_trade,
                on_follower_bbo=self._handle_follower_bbo,
                on_log=self.append_log,
            )

    @property
    def stats(self) -> Dict[str, Any]:
        """Returns the statistics bucket for the currently active trading_mode."""
        return self.stats_by_mode.get(self.risk_config.trading_mode, self.stats_by_mode["SHADOW"])

    @property
    def terminal_logs(self) -> deque:
        return self.logs_by_mode.get(self.risk_config.trading_mode, self.logs_by_mode["SHADOW"])

    @staticmethod
    def _has_running_loop() -> bool:
        try:
            asyncio.get_running_loop()
            return True
        except RuntimeError:
            return False

    def _spawn_task(self, coro) -> asyncio.Task:
        task = asyncio.create_task(coro)
        self._bg_tasks.add(task)
        task.add_done_callback(self._bg_tasks.discard)
        return task

    def append_log(self, level: str, symbol: str, message: str, mode: Optional[str] = None):
        now_ms = wall_ms()
        ts_str = format_ms_utc(now_ms)
        target_mode = mode or self.risk_config.trading_mode
        self._log_seq += 1
        entry = {
            "id": f"{now_ms}-{self._log_seq}",
            "ts_ms": now_ms,
            "time": ts_str,
            "level": level,
            "symbol": symbol,
            "mode": target_mode,
            "message": message,
        }
        self.logs_by_mode[target_mode].appendleft(entry)

    def _gateway_mode_for_self(self) -> str:
        if self.is_guest_preview:
            return "SIMULATOR"
        if self.risk_config.trading_mode == "LIVE" or self.risk_config.feed_source == "REAL_WS":
            return "REAL_WS"
        return "SIMULATOR"

    def touch_activity(self, radar_symbol: Optional[str] = None):
        self._last_activity_mono = mono_ms()
        if radar_symbol:
            rs = canonicalize_unified_symbol(radar_symbol)
            if rs in self.strategies and rs not in self._active_radar_symbols:
                self._active_radar_symbols = {rs}
                self._sync_gateway_subscription()

    def _sync_gateway_subscription(self):
        if self.is_guest_preview or self._owns_gateway:
            syms = list(self.strategies.keys())
            if self._owns_gateway:
                self.gateway.feed_mode = self._gateway_mode_for_self()
                self.gateway.set_symbols(syms)
            else:
                self.gateway.set_subscriber_mode(self._subscriber_id, self._gateway_mode_for_self())
                self.gateway.set_subscriber_symbols(self._subscriber_id, syms)
            return

        # Only subscribe live WS streams for running symbols, symbols with open positions, or active UI view
        open_grid_syms = {p.get("symbol") for p in self.active_grid_positions.values() if p.get("symbol")}
        open_live_syms = {p.get("symbol") for p in self.exchange_live_positions.values() if p.get("symbol")}
        has_ui = self._active_ws_clients > 0
        syms: List[str] = []
        leader_syms: List[str] = []
        leader_trade_syms: List[str] = []
        for sym, cfg in self.strategies.items():
            is_open = sym in self.active_positions or sym in open_grid_syms or sym in open_live_syms
            if cfg.is_running or is_open or has_ui or sym in self._active_radar_symbols:
                syms.append(sym)
            if (cfg.strategy_type == "LEAD_LAG" and (cfg.is_running or is_open)) or sym in self._active_radar_symbols:
                leader_syms.append(sym)
                if cfg.strategy_type == "LEAD_LAG" and cfg.require_volume_confirm:
                    leader_trade_syms.append(sym)

        self.gateway.set_subscriber_mode(self._subscriber_id, self._gateway_mode_for_self())
        self.gateway.set_subscriber_symbols(
            self._subscriber_id,
            syms,
            leader_symbols=leader_syms,
            leader_trade_symbols=leader_trade_syms,
        )

    def _get_symbol_exec_lock(self, sym: str) -> asyncio.Lock:
        lock = self._symbol_exec_locks.get(sym)
        if lock is None:
            lock = asyncio.Lock()
            self._symbol_exec_locks[sym] = lock
        return lock

    def _ensure_daily_pnl_date(self, bucket: Dict[str, Any]) -> str:
        today = _utc_today_str()
        if bucket.get("daily_pnl_date") != today or bucket.get("daily_pnl_date_utc") != today:
            bucket["daily_pnl_date"] = today
            bucket["daily_pnl_date_utc"] = today
            bucket["daily_net_pnl"] = 0.0
        return today

    def _sync_cfg_with_exchange_spec(self, cfg: SymbolStrategy):
        """Synchronizes OKX precision & minimum contract qty so small/high-price coins are not dropped."""
        spec = get_okx_instrument_spec(cfg.symbol)
        if not spec:
            return
        changed = False
        tick_str = str(spec.get("tickSz_str") or "")
        if "." in tick_str:
            dec_places = min(12, len(tick_str.rstrip("0").split(".")[1]))
            if dec_places > cfg.price_precision:
                cfg.price_precision = dec_places
                changed = True
        lot_base = float(spec.get("lotSz") or 0.0) * float(spec.get("ctVal") or 1.0)
        if lot_base > 0:
            lot_base_str = f"{lot_base:.12f}".rstrip("0").rstrip(".")
            if "." in lot_base_str:
                req_qty_prec = min(12, len(lot_base_str.split(".")[1]))
                if req_qty_prec > cfg.qty_precision:
                    cfg.qty_precision = req_qty_prec
                    changed = True
        min_base = float(spec.get("minSz") or 0.0) * float(spec.get("ctVal") or 1.0)
        if min_base > 0 and cfg.min_qty > min_base:
            cfg.min_qty = round(min_base, 8)
            changed = True
        if changed and not self.is_guest_preview and self.user_id > 0:
            try:
                self.db.upsert_symbol_sync(cfg, user_id=self.user_id)
            except Exception:
                pass

    def _bump_state_rev(self) -> int:
        """Monotonically bumps engine state revision whenever user/strategy/risk/position state mutates."""
        self._state_rev += 1
        return self._state_rev

    def persist_runtime_state(self, sync: bool = False):
        """Persists GlobalRiskConfig and trading_active_by_mode to SQLite without blocking hot loops."""
        self._bump_state_rev()
        if self.is_guest_preview:
            return
        try:
            if not sync and self.db._running:
                self.db.save_runtime_setting_async("risk_config", self.risk_config.model_dump(), user_id=self.user_id)
                self.db.save_runtime_setting_async("trading_active_by_mode", self.trading_active_by_mode, user_id=self.user_id)
            else:
                self.db.save_runtime_setting_sync("risk_config", self.risk_config.model_dump(), user_id=self.user_id)
                self.db.save_runtime_setting_sync("trading_active_by_mode", self.trading_active_by_mode, user_id=self.user_id)
        except Exception:
            pass

    async def start(self):
        if self._owns_gateway:
            self.db.init_sync()
            await self.db.start_worker()

        if not self.is_guest_preview and self.user_id > 0:
            self.db.ensure_user_workspace_sync(self.user_id)
            # Logged-in registered users default to LIVE mode (no simulated trading workspace)
            self.risk_config.trading_mode = "LIVE"
            self.risk_config.feed_source = "REAL_WS"

        # Restore persisted risk_config and trading_active_by_mode from SQLite (scoped by user_id)
        if not self.is_guest_preview:
            saved_risk = self.db.load_runtime_setting_sync("risk_config", user_id=self.user_id)
            if isinstance(saved_risk, dict):
                try:
                    self.risk_config = GlobalRiskConfig(**saved_risk)
                except Exception:
                    pass
            saved_active = self.db.load_runtime_setting_sync("trading_active_by_mode", user_id=self.user_id)
            if isinstance(saved_active, dict):
                self.trading_active_by_mode.update({k: bool(v) for k, v in saved_active.items()})

            saved_reset = self.db.load_runtime_setting_sync("stats_reset_at_by_mode", user_id=self.user_id)
            if isinstance(saved_reset, dict):
                for mk in ("SHADOW", "LIVE"):
                    try:
                        self.stats_reset_at_by_mode[mk] = int(saved_reset.get(mk) or 0)
                    except (TypeError, ValueError):
                        pass

            self._load_manual_dir_pool_sync()

            if self.user_id > 0:
                self.risk_config.trading_mode = "LIVE"
                self.risk_config.feed_source = "REAL_WS"

            for ex in self.db.load_exchanges_sync(user_id=self.user_id):
                self.exchanges[ex["exchange_id"]] = ex
        else:
            # Guest preview engine NEVER loads any private API credentials
            self.risk_config.trading_mode = "SHADOW"
            self.risk_config.feed_source = "SIMULATOR"
            self.exchanges = {
                "binanceusdm": {"exchange_id": "binanceusdm", "display_name": "Binance USDM", "role": "leader", "is_active": True, "taker_fee": 0.0004, "maker_fee": 0.00018, "has_credentials": False, "auth_status": "GUEST_PREVIEW", "auth_message": "游客体验通道"},
                "okx": {"exchange_id": "okx", "display_name": "OKX Swap", "role": "follower", "is_active": True, "taker_fee": 0.0005, "maker_fee": 0.0002, "has_credentials": False, "auth_status": "GUEST_PREVIEW", "auth_message": "游客体验通道"},
            }

        for cfg in self.db.load_symbols_sync(user_id=self.user_id):
            self._register_symbol_internal(cfg)

        # Load ALL post-reset historical trades (no 5,000-row cap) into SHADOW or LIVE stats buckets
        historical = self.db.load_all_trades_for_stats_sync(
            user_id=self.user_id,
            reset_by_mode=self.stats_reset_at_by_mode,
        )
        for tr in historical:
            tr_mode = tr.get("trading_mode", "SHADOW")
            reset_ms = int(self.stats_reset_at_by_mode.get(tr_mode, 0) or 0)
            if reset_ms > 0:
                tr_ts_ms = int(tr.get("ack_ts_ms") or tr.get("submit_ts_ms") or tr.get("signal_ts_ms") or 0)
                if tr_ts_ms <= 0 and tr.get("created_at"):
                    tr_ts_ms = parse_db_timestamp_ms(tr.get("created_at"))
                if tr_ts_ms <= reset_ms:
                    continue
            self._accumulate_trade_into_stats(tr, is_historical=True, mode_override=tr_mode)

        await self._reconcile_startup_positions()

        # Verify credentials & reconcile protective fills + real OKX positions BEFORE registering live callbacks
        # so startup ticks cannot fire duplicate orders or wipe natural Maker TP / Conditional SL fills!
        if not self.is_guest_preview:
            for ex_id, ex_row in list(self.exchanges.items()):
                if ex_row.get("has_api_key") or ex_row.get("has_api_secret") or ex_row.get("has_passphrase"):
                    await self.verify_and_update_exchange(ex_id)
            if self.risk_config.trading_mode == "LIVE":
                try:
                    await self.poll_grid_protective_orders()
                except Exception:
                    pass
                try:
                    await self.sync_live_exchange_positions(trigger="startup")
                except Exception:
                    pass
            try:
                self._reconcile_startup_order_and_signal_stats()
            except Exception:
                pass

        # Seed initial LIVE BBO ticks BEFORE prime_symbol_immediately so backdated warmup ticks aren't clamped
        if self.risk_config.trading_mode == "LIVE":
            if self.gateway.real_follower_bbo:
                for sym, cfg in list(self.strategies.items()):
                    ms = self.math_states.get(sym)
                    if ms and not ms.leader_ticks:
                        self._seed_initial_ticks(sym, cfg, ms)

        if self._owns_gateway:
            self.gateway.feed_mode = self._gateway_mode_for_self()
            self.gateway.set_symbols(list(self.strategies.keys()))
            await self.gateway.start()
        else:
            self.gateway.register_subscriber(
                sub_id=self._subscriber_id,
                on_leader_bbo=self._handle_leader_bbo,
                on_leader_trade=self._handle_leader_trade,
                on_follower_bbo=self._handle_follower_bbo,
                on_log=self.append_log,
                mode=self._gateway_mode_for_self(),
                symbols=list(self.strategies.keys()),
            )
            for sym in self.strategies.keys():
                self.gateway.prime_symbol_immediately(sym)

        if not self.is_guest_preview:
            self._spawn_task(self._live_position_sync_loop())
            self._spawn_task(self._bbw_volatility_sync_loop())
            if self.user_id > 0:
                self._okx_private_ws = OkxPrivateWsClient(
                    get_creds_fn=self._get_live_okx_ws_creds,
                    on_order_event=self._handle_okx_private_order_event,
                    on_algo_event=self._handle_okx_private_algo_event,
                )
                self._okx_private_ws.start()

        if self.is_guest_preview:
            self.append_log(
                "INFO",
                "SYSTEM",
                f"游客公开模拟体验引擎已启动 | 监控合约: {len(self.strategies)} 个（登录并开通会员后可绑定个人交易所 API 24h 实盘运行）",
                mode="SHADOW",
            )
        else:
            self.append_log(
                "INFO",
                "SYSTEM",
                f"跨所价差脉冲高频狙击系统已启动 | 监控合约: {len(self.strategies)} 个",
                mode="SHADOW",
            )
            self.append_log(
                "INFO",
                "SYSTEM",
                f"实盘交易通道已就绪 (UID={self.user_id}) | 已连接 Binance 与 OKX 真实盘口行情，关闭网页后仍将在后台持续运行",
                mode="LIVE",
            )

    async def stop(self, skip_persist: bool = False):
        if not skip_persist:
            self._save_open_strategy_state(sync=True)
            self.persist_runtime_state(sync=True)
        if self._okx_private_ws is not None:
            try:
                await self._okx_private_ws.stop()
            except Exception:
                pass
            self._okx_private_ws = None
        for t in list(self._bg_tasks):
            t.cancel()
        await self.executor.aclose()
        if self._owns_gateway:
            await self.gateway.stop()
            await self.db.stop_worker()
        else:
            self.gateway.unregister_subscriber(self._subscriber_id)

    def _get_live_okx_ws_creds(self) -> Optional[tuple[str, str, str, bool]]:
        if self.is_guest_preview or self.risk_config.trading_mode != "LIVE":
            return None
        _, follower_ex = self.get_leader_And_follower_cfg()
        if follower_ex.get("exchange_id") != "okx" or follower_ex.get("auth_status") != "VERIFIED":
            return None
        creds = self.executor._extract_okx_creds(follower_ex)
        if not creds:
            return None
        meta = self.executor._get_okx_meta(creds[0])
        return creds[0], creds[1], creds[2], bool(meta.get("is_demo", False))

    def _collect_active_protective_order_ids(self) -> set[str]:
        active_ids: set[str] = set()
        for tracker in self.grid_trackers.values():
            for lv in tracker.levels.values():
                if lv.get("status") not in ("OPEN", "EXITING"):
                    continue
                if lv.get("maker_tp_live") and lv.get("maker_tp_order_id"):
                    active_ids.add(str(lv["maker_tp_order_id"]))
                if lv.get("cond_sl_live") and lv.get("cond_sl_algo_id"):
                    active_ids.add(str(lv["cond_sl_algo_id"]))
        for tp_rec in self.executor._active_maker_tp_orders.values():
            if tp_rec.get("is_live") and tp_rec.get("order_id"):
                active_ids.add(str(tp_rec["order_id"]))
        for sl_rec in self.executor._active_cond_sl_orders.values():
            if sl_rec.get("is_live") and sl_rec.get("order_id"):
                active_ids.add(str(sl_rec["order_id"]))
        for pos_rec in self.active_positions.values():
            if pos_rec.get("tp_order_id"):
                active_ids.add(str(pos_rec["tp_order_id"]))
            if pos_rec.get("sl_order_id"):
                active_ids.add(str(pos_rec["sl_order_id"]))
        return active_ids

    def _reconcile_startup_order_and_signal_stats(self):
        """
        Reconciles post-reset LIVE `ioc_filled_count`, `ioc_missed_count`, and `total_signals`
        against persisted `orders` + currently open LIVE slots/positions (preventing `trades > filled`),
        and cleans up historical `orders` rows left at `status = 'LIVE'`.
        """
        if self.is_guest_preview:
            return
        live_rst = int(self.stats_reset_at_by_mode.get("LIVE", 0) or 0)
        ioc_by_sym = self.db.load_ioc_order_stats_since_sync(user_id=self.user_id, min_ts_ms=live_rst)
        live_bucket = self.stats_by_mode["LIVE"]
        open_by_sym: Dict[str, int] = {}
        for p in self.active_positions.values():
            if p.get("mode", "LIVE") == "LIVE" and p.get("symbol"):
                open_by_sym[p["symbol"]] = open_by_sym.get(p["symbol"], 0) + 1
        for p in self.active_grid_positions.values():
            if p.get("mode", "LIVE") == "LIVE" and p.get("symbol"):
                open_by_sym[p["symbol"]] = open_by_sym.get(p["symbol"], 0) + 1

        all_syms = set(live_bucket.get("symbol_stats", {}).keys()) | set(ioc_by_sym.keys()) | set(open_by_sym.keys())
        tot_filled = 0
        tot_missed = 0
        for sym in all_syms:
            st = _get_or_init_symbol_stat(live_bucket, sym)
            db_f = int(ioc_by_sym.get(sym, {}).get("filled", 0))
            db_m = int(ioc_by_sym.get(sym, {}).get("missed", 0))
            closed_tr = int(st.get("trades", 0))
            open_cnt = int(open_by_sym.get(sym, 0))
            eff_filled = max(db_f, closed_tr + open_cnt)
            eff_missed = max(0, db_m)
            st["filled"] = eff_filled
            st["missed"] = eff_missed
            st["signals"] = eff_filled + eff_missed
            tot_filled += eff_filled
            tot_missed += eff_missed

        live_bucket["ioc_filled_count"] = tot_filled
        live_bucket["ioc_missed_count"] = tot_missed
        live_bucket["total_signals"] = tot_filled + tot_missed

        active_ids = self._collect_active_protective_order_ids()
        self.db.reconcile_stale_live_orders_sync(active_ids, user_id=self.user_id)

    def _settle_partial_slot_fill(
        self,
        cfg: SymbolStrategy,
        tracker: LongShortGridTracker,
        lv: dict,
        filled_ct: float,
        exit_avg: float,
        is_maker: bool,
        exit_reason: str,
        order_id: str,
        exec_mode: str,
        actual_exit_fee_usdt: float = 0.0,
    ) -> tuple[float, float]:
        """
        Truthfully books a partial Maker TP or Conditional SL fill onto `trade_logs` & `stats`
        while shrinking the still-OPEN slot's remaining `contracts`, `filled_qty`, and pro-rata `entry_fee_usdt`.
        Returns `(rem_contracts, rem_qty)`.
        """
        sym = cfg.symbol
        slot_id = str(lv.get("slot_id") or "")
        side = str(lv.get("side") or "LONG")
        gk = f"{sym}:{slot_id}"
        slot_ct = float(lv.get("contracts") or 0.0)
        ct_v = float(lv.get("ct_val") or 1.0)
        if filled_ct <= 0 or slot_ct <= filled_ct:
            return slot_ct, float(lv.get("filled_qty") or 0.0)

        rem_ct = max(0.0, float(Decimal(str(slot_ct)) - Decimal(str(filled_ct))))
        rem_qty = rem_ct * ct_v
        part_qty = filled_ct * ct_v
        entry_avg = float(lv.get("entry_price") or 0.0)
        eff_exit_px = float(exit_avg or lv.get("tp_price") or entry_avg)
        part_ratio = min(1.0, max(0.0, filled_ct / max(1e-12, slot_ct)))

        orig_entry_fee = float(lv.get("entry_fee_usdt") or 0.0)
        if orig_entry_fee > 0:
            part_entry_fee = orig_entry_fee * part_ratio
            lv["entry_fee_usdt"] = max(0.0, orig_entry_fee - part_entry_fee)
        else:
            part_entry_fee = 0.0

        lv["contracts"] = rem_ct
        lv["filled_qty"] = rem_qty
        if entry_avg > 0 and rem_qty > 0:
            lv["order_usdt"] = round(entry_avg * rem_qty, 2)
        if gk in self.active_grid_positions:
            self.active_grid_positions[gk]["contracts"] = rem_ct
            self.active_grid_positions[gk]["qty"] = rem_qty
            if entry_avg > 0:
                self.active_grid_positions[gk]["notional_usdt"] = round(entry_avg * rem_qty, 2)

        part_ord_key = f"grid-{slot_id}-{order_id}:part-{int(round(filled_ct * 1_000_000))}"
        if order_id and part_ord_key not in self._finalized_grid_order_ids and part_qty > 0 and entry_avg > 0:
            self._finalized_grid_order_ids.append(part_ord_key)
            leader_ex, _ = self.get_leader_And_follower_cfg()
            follower_ex = self.get_execution_exchange_cfg(cfg)
            taker_fee = float(follower_ex.get("taker_fee", 0.0005))
            maker_fee = float(follower_ex.get("maker_fee", 0.0002))
            gross_pnl = (eff_exit_px - entry_avg) * part_qty if side == "LONG" else (entry_avg - eff_exit_px) * part_qty
            e_fee = part_entry_fee if part_entry_fee > 0 else (entry_avg * part_qty * taker_fee)
            x_fee = float(actual_exit_fee_usdt) if float(actual_exit_fee_usdt or 0.0) > 0 else (
                eff_exit_px * part_qty * (maker_fee if is_maker else taker_fee)
            )
            tot_fee = e_fee + x_fee
            net_pnl = gross_pnl - tot_fee
            now_wall = wall_ms()
            opened_w = int(lv.get("opened_wall_ms") or 0)
            hold_ms = (
                max(1, int(now_wall - opened_w))
                if opened_w > 0
                else int(max(1.0, mono_ms() - float(lv.get("opened_mono_ms") or mono_ms())))
            )
            tr_rec = {
                "time": now_utc_time_ms_str(),
                "symbol": sym,
                "strategy_type": cfg.strategy_type,
                "leader_ex": leader_ex["exchange_id"],
                "follower_ex": follower_ex["exchange_id"],
                "side": side,
                "trading_mode": exec_mode,
                "order_id": part_ord_key,
                "exit_order_type": "MAKER_POST_ONLY" if is_maker else "TAKER_IOC",
                "leader_jump_pct": 0.0,
                "follower_lag_pct": float(cfg.grid_step_pct),
                "expected_net_pct": float(cfg.grid_take_profit_pct),
                "actual_slippage_pct": 0.0,
                "beta_est": 1.0,
                "leader_snapshot_price": lv.get("trigger_price", entry_avg),
                "follower_snapshot_price": entry_avg,
                "reservation_price": float(lv.get("tp_price") or eff_exit_px),
                "entry_price": entry_avg,
                "exit_price": eff_exit_px,
                "filled_qty": part_qty,
                "gross_pnl_usdt": round(gross_pnl, 4),
                "fee_usdt": round(tot_fee, 4),
                "net_pnl_usdt": round(net_pnl, 4),
                "signal_ts_ms": now_wall,
                "submit_ts_ms": now_wall,
                "ack_ts_ms": now_wall,
                "signal_to_fill_ms": 0.0,
                "hold_duration_ms": hold_ms,
                "exit_reason": f"{exit_reason}_PART_{slot_id}",
            }
            if not self.is_guest_preview:
                self.db.record_trade_async(tr_rec, user_id=self.user_id)
            self._accumulate_trade_into_stats(tr_rec, is_historical=False, mode_override=exec_mode)
            tracker.total_net_pnl = round(tracker.total_net_pnl + net_pnl, 4)
            self.append_log(
                "EXIT_WIN" if net_pnl >= 0 else "EXIT_LOSS",
                sym,
                f"[部分成交结算] {sym} [{slot_id}] {side} 已部分平仓 {part_qty:g} (剩余 {rem_qty:g} 在途) | 开={entry_avg:.{cfg.price_precision}f} 平={eff_exit_px:.{cfg.price_precision}f} | 净收益: {net_pnl:+.4f} USDT",
                mode=exec_mode,
            )

        if tracker.deep_dip_breakeven_active and hasattr(tracker.strategy, "_calc_effective_full_tp_price"):
            tracker.strategy.full_tp_price = tracker.strategy._calc_effective_full_tp_price(cfg)
            if hasattr(tracker.strategy, "_sync_breakeven_slot_tps"):
                tracker.strategy._sync_breakeven_slot_tps(cfg)
        return rem_ct, rem_qty

    async def _activate_pending_bbo_entry_fill(
        self,
        cfg: SymbolStrategy,
        tracker: LongShortGridTracker,
        pending_ord: dict,
        acc_contracts: float,
        avg_px: float,
        fee_usdt: float,
        exec_mode: str,
        order_id: str,
    ):
        """
        Atomically activates a Manual Directional Grid cycle when a resting BBO limit entry
        (`买一价` for LONG / `卖一价` for SHORT) fills via Private WS or periodic order poll.
        Caller MUST hold `self._get_symbol_exec_lock(cfg.symbol)`.
        """
        sym = cfg.symbol
        slot_id = str(pending_ord.get("slot_id") or ("Q" if pending_ord.get("side") == "LONG" else "QS"))
        side = str(pending_ord.get("side") or ("LONG" if slot_id == "Q" else "SHORT"))
        ct_val = float(pending_ord.get("ct_val") or 1.0)
        filled_qty = max(0.0, float(acc_contracts) * ct_val)
        if filled_qty <= 0 or avg_px <= 0:
            return
        follower_ex = self.get_execution_exchange_cfg(cfg)
        grid_rt_fee = self._get_grid_rt_fee(cfg, tracker.active_grid_mode, follower_ex)
        mode_stats = self.stats_by_mode[exec_mode]
        mode_stats["ioc_filled_count"] += 1
        _get_or_init_symbol_stat(mode_stats, sym)["filled"] += 1
        live_bbo = self.gateway.real_follower_bbo.get(sym)
        exit_ref_px = 0.0
        if live_bbo and live_bbo[0] > 0 and live_bbo[1] > 0:
            exit_ref_px = float(live_bbo[0]) if side == "LONG" else float(live_bbo[1])

        tracker.mark_entry_filled(
            slot_id=slot_id,
            entry_price=avg_px,
            filled_qty=filled_qty,
            contracts=acc_contracts,
            ct_val=ct_val,
            cfg=cfg,
            round_trip_fee=grid_rt_fee,
            exit_ref_price=exit_ref_px,
        )
        lv = tracker.levels.get(slot_id, {})
        lv["entry_fee_usdt"] = float(fee_usdt or 0.0)
        gk = f"{sym}:{slot_id}"
        self._uncertain_grid_notional.pop(gk, None)
        if not self.is_guest_preview and order_id:
            self.db.update_order_status_async(
                order_id, "FILLED", filled_qty=filled_qty, avg_price=avg_px, user_id=self.user_id
            )

        sl_breached_on_place = False
        if exec_mode == "LIVE" and not self.risk_config.kill_switch_active:
            slot_tp_px = (
                float(lv.get("tp_price") or 0.0)
                if tracker.should_place_maker_tp_for_slot(slot_id, cfg)
                else 0.0
            )
            slot_sl_px = float(lv.get("sl_price") or 0.0)
            if (slot_tp_px > 0) or slot_sl_px > 0:
                await self.executor.place_protective_orders(
                    cfg=cfg,
                    side=side,
                    qty=filled_qty,
                    tp_price=slot_tp_px,
                    sl_price=slot_sl_px,
                    exchange_cfg=follower_ex,
                    contracts=acc_contracts or None,
                    ct_val=ct_val or None,
                    order_key=gk,
                    mgn_mode=str(lv.get("mgn_mode") or "cross"),
                )
                pstat = self.executor.get_slot_protective_status(gk)
                lv["maker_tp_order_id"] = pstat["tp_order_id"]
                lv["maker_tp_live"] = pstat["tp_is_live"]
                if pstat["tp_is_live"] and slot_tp_px > 0:
                    lv["maker_tp_placed_price"] = slot_tp_px
                lv["maker_tp_touched_mono"] = 0.0
                lv["cond_sl_algo_id"] = pstat["sl_order_id"]
                lv["cond_sl_live"] = pstat["sl_is_live"]
                lv.pop("sl_needs_amend", None)
                sl_breached_on_place = bool(pstat.get("sl_breached", False))
                if not self.is_guest_preview:
                    close_dir = "SHORT" if side == "LONG" else "LONG"
                    if pstat["tp_is_live"] and pstat["tp_order_id"]:
                        self.db.record_order_async(
                            order_id=pstat["tp_order_id"],
                            symbol=sym,
                            exchange_id=follower_ex["exchange_id"],
                            purpose=f"GRID_TP_PO_{slot_id}",
                            side=close_dir,
                            order_type="POST_ONLY",
                            price=slot_tp_px,
                            requested_qty=filled_qty,
                            filled_qty=0.0,
                            avg_price=0.0,
                            status="LIVE",
                            latency_ms=0.0,
                            user_id=self.user_id,
                        )
                    if pstat["sl_is_live"] and pstat["sl_order_id"]:
                        self.db.record_order_async(
                            order_id=pstat["sl_order_id"],
                            symbol=sym,
                            exchange_id=follower_ex["exchange_id"],
                            purpose=f"GRID_SL_COND_{slot_id}",
                            side=close_dir,
                            order_type="CONDITIONAL_SL",
                            price=slot_sl_px,
                            requested_qty=filled_qty,
                            filled_qty=0.0,
                            avg_price=0.0,
                            status="LIVE",
                            latency_ms=0.0,
                            user_id=self.user_id,
                        )

        self.active_grid_positions[gk] = {
            "symbol": sym,
            "strategy_type": cfg.strategy_type,
            "grid_mode": tracker.active_grid_mode,
            "grid_slot_id": slot_id,
            "mode": exec_mode,
            "side": side,
            "qty": filled_qty,
            "contracts": acc_contracts,
            "ct_val": ct_val,
            "notional_usdt": round(filled_qty * avg_px, 2),
            "entry_price": avg_px,
            "mark_price": avg_px,
            "tp_price": lv.get("tp_price", avg_px),
            "sl_price": lv.get("sl_price", 0.0),
            "trail_stop_price": (
                tracker.long_trail_stop_price if side == "LONG" else tracker.short_trail_stop_price
            ),
            "maker_tp_live": bool(lv.get("maker_tp_live", False)),
            "cond_sl_live": bool(lv.get("cond_sl_live", False)),
            "opened_mono_ms": mono_ms(),
            "unrealized_net_pct": round(-grid_rt_fee, 6),
            "unrealized_usdt": 0.0,
            "recovered": False,
            "managed_by_strategy": True,
        }
        if exec_mode == "LIVE":
            self._sync_cached_exchange_position_from_slots(sym, side)
        entry_regime_msg = tracker.consume_regime_log()
        if entry_regime_msg:
            self.append_log("INFO", sym, entry_regime_msg, mode=exec_mode)
        self._save_open_strategy_state()
        prot_suffix = f" | OKX条件止损({cfg.sl_trigger_px_type})已挂" if lv.get("cond_sl_live") else ""
        px_lbl = "买一挂单" if side == "LONG" else "卖一挂单"
        self.append_log(
            "FILL",
            sym,
            f"[{px_lbl}成交] {sym} [{slot_id}] {side} 成交 @ {avg_px:.{cfg.price_precision}f} | 数量 {filled_qty:.6f}{prot_suffix}",
            mode=exec_mode,
        )
        if sl_breached_on_place and lv.get("status") == "OPEN":
            lv["status"] = "EXITING"
            self._spawn_task(self._run_grid_exit(cfg, tracker, {**lv, "exit_reason": f"GRID_SL_BREACHED_{slot_id}"}, exec_mode))

    async def _handle_okx_private_order_event(self, row: dict):
        """Real-time OKX Private WS `orders` handler: settles Maker Post-Only TP & BBO Limit Entry fills in milliseconds."""
        if self.is_guest_preview or self.risk_config.trading_mode != "LIVE":
            return
        ord_id = str(row.get("ordId") or "")
        state_s = str(row.get("state") or "")
        inst_id = str(row.get("instId") or "")
        if not ord_id or not inst_id or state_s not in ("filled", "canceled", "mmp_canceled"):
            return
        sym = okx_inst_id_to_unified(inst_id)
        cfg = self.strategies.get(sym)
        tracker = self.grid_trackers.get(sym)
        if not cfg or not tracker:
            return

        # 1) Check if this matches a resting Manual Directional BBO Limit Entry order
        p_ord_pre = getattr(tracker.strategy, "pending_entry_order", None)
        if (
            isinstance(p_ord_pre, dict)
            and getattr(tracker.strategy, "cycle_phase", "") == "ENTRY_PENDING"
            and str(p_ord_pre.get("order_id") or "") == ord_id
        ):
            async with self._get_symbol_exec_lock(sym):
                p_ord = getattr(tracker.strategy, "pending_entry_order", None)
                if (
                    not isinstance(p_ord, dict)
                    or getattr(tracker.strategy, "cycle_phase", "") != "ENTRY_PENDING"
                    or str(p_ord.get("order_id") or "") != ord_id
                ):
                    return
                acc_ct = float(row.get("accFillSz") or 0.0)
                avg_px = float(row.get("avgPx") or p_ord.get("limit_price") or 0.0)
                fee_u, _ = self.executor._parse_okx_fee_usdt(row)
                if acc_ct > 0:
                    await self._activate_pending_bbo_entry_fill(
                        cfg=cfg,
                        tracker=tracker,
                        pending_ord=dict(p_ord),
                        acc_contracts=acc_ct,
                        avg_px=avg_px,
                        fee_usdt=fee_u,
                        exec_mode="LIVE",
                        order_id=ord_id,
                    )
                else:
                    _, _, mid_now = self._resolve_live_bbo_for_symbol(sym, allow_default_fallback=False)
                    tracker.clear_pending_entry_limit(outcome="MANUAL_STANDBY", current_mid=mid_now, cfg=cfg)
                    self._sync_manual_dir_paused_state(cfg, tracker)
                    if not self.is_guest_preview:
                        self.db.update_order_status_async(ord_id, "CANCELED", filled_qty=0.0, user_id=self.user_id)
                    self._save_open_strategy_state()
                    self.append_log("INFO", sym, f"[开仓挂单已撤] {sym} 买一/卖一限价开仓挂单已撤销，恢复待命", mode="LIVE")
            return

        matched_sid = ""
        for sid, lv in list(tracker.levels.items()):
            if lv.get("status") == "OPEN" and lv.get("maker_tp_live") and str(lv.get("maker_tp_order_id") or "") == ord_id:
                matched_sid = sid
                break
        if not matched_sid:
            return
        _, follower_ex = self.get_leader_And_follower_cfg()
        async with self._get_symbol_exec_lock(sym):
            lv = tracker.levels.get(matched_sid)
            if not lv or lv.get("status") != "OPEN" or str(lv.get("maker_tp_order_id") or "") != ord_id:
                return
            gk = f"{sym}:{matched_sid}"
            slot_ct = float(lv.get("contracts") or 0.0)
            ct_v = float(lv.get("ct_val") or 1.0)
            acc_ct = float(row.get("accFillSz") or 0.0)
            avg_px = float(row.get("avgPx") or lv.get("tp_price") or lv.get("entry_price") or 0.0)
            fee_u, _ = self.executor._parse_okx_fee_usdt(row)
            old_sl_id = str(lv.get("cond_sl_algo_id") or "") if lv.get("cond_sl_live") else ""
            if state_s == "filled" or (slot_ct > 0 and acc_ct >= slot_ct - 1e-9):
                await self.executor.cancel_slot_protective_orders(
                    sym, gk, exchange_cfg=follower_ex, cancel_tp=False, cancel_sl=True
                )
                self.executor._active_maker_tp_orders.pop(gk, None)
                if not self.is_guest_preview:
                    self.db.update_order_status_async(
                        ord_id, "FILLED", filled_qty=acc_ct * ct_v if acc_ct > 0 else float(lv.get("filled_qty") or 0.0), avg_price=avg_px, user_id=self.user_id
                    )
                    if old_sl_id:
                        self.db.update_order_status_async(old_sl_id, "CANCELED", user_id=self.user_id)
                tp_exit_reason = tracker.get_maker_tp_exit_reason(lv)
                lv_side = str(lv.get("side") or "LONG")
                self._finalize_grid_slot_trade(
                    cfg=cfg,
                    tracker=tracker,
                    lv=dict(lv),
                    exit_avg=avg_px,
                    is_maker=True,
                    exit_reason=tp_exit_reason,
                    order_id=ord_id,
                    latency_ms=0.0,
                    exec_mode="LIVE",
                    actual_exit_fee_usdt=fee_u,
                )
                if tracker.active_grid_mode == "REVERSE_OSCILLATING" and tp_exit_reason == "GRID_BREAKEVEN_TP":
                    self._spawn_task(
                        self._cascade_reverse_grid_group_exit(
                            cfg, tracker, lv_side, tp_exit_reason, avg_px, "LIVE", delay_sec=0.35
                        )
                    )
                self._save_open_strategy_state()
            elif state_s in ("canceled", "mmp_canceled"):
                lv["maker_tp_live"] = False
                lv["maker_tp_order_id"] = ""
                lv.pop("maker_tp_placed_price", None)
                self.executor._active_maker_tp_orders.pop(gk, None)
                if not self.is_guest_preview:
                    self.db.update_order_status_async(
                        ord_id,
                        "PARTIAL_CANCELED" if acc_ct > 0 else "CANCELED",
                        filled_qty=(acc_ct * ct_v) if acc_ct > 0 else 0.0,
                        avg_price=avg_px if acc_ct > 0 else None,
                        user_id=self.user_id,
                    )
                if acc_ct > 0 and slot_ct > acc_ct:
                    self._settle_partial_slot_fill(
                        cfg=cfg,
                        tracker=tracker,
                        lv=lv,
                        filled_ct=acc_ct,
                        exit_avg=avg_px,
                        is_maker=True,
                        exit_reason=tracker.get_maker_tp_exit_reason(lv),
                        order_id=ord_id,
                        exec_mode="LIVE",
                        actual_exit_fee_usdt=fee_u,
                    )
                if gk in self.active_grid_positions:
                    self.active_grid_positions[gk]["maker_tp_live"] = False
                self._save_open_strategy_state()

    async def _handle_okx_private_algo_event(self, row: dict):
        """Real-time OKX Private WS `orders-algo` handler: settles Conditional SL fills & escalates `order_failed` immediately!"""
        if self.is_guest_preview or self.risk_config.trading_mode != "LIVE":
            return
        algo_id = str(row.get("algoId") or "")
        st_a = str(row.get("state") or "")
        inst_id = str(row.get("instId") or "")
        if not algo_id or not inst_id or st_a not in ("effective", "partially_effective", "canceled", "order_failed", "partially_failed"):
            return
        sym = okx_inst_id_to_unified(inst_id)
        cfg = self.strategies.get(sym)
        tracker = self.grid_trackers.get(sym)
        if not cfg or not tracker:
            return
        matched_sid = ""
        for sid, lv in list(tracker.levels.items()):
            if lv.get("status") == "OPEN" and lv.get("cond_sl_live") and str(lv.get("cond_sl_algo_id") or "") == algo_id:
                matched_sid = sid
                break
        if not matched_sid:
            return
        _, follower_ex = self.get_leader_And_follower_cfg()
        escalate_item: Optional[dict] = None
        cascade_trigger: Optional[tuple[SymbolStrategy, LongShortGridTracker, str, str, float]] = None
        async with self._get_symbol_exec_lock(sym):
            lv = tracker.levels.get(matched_sid)
            if not lv or lv.get("status") != "OPEN" or str(lv.get("cond_sl_algo_id") or "") != algo_id:
                return
            gk = f"{sym}:{matched_sid}"
            slot_side = str(lv.get("side") or "LONG")
            ct_v = float(lv.get("ct_val") or 1.0)
            old_tp_id = str(lv.get("maker_tp_order_id") or "") if lv.get("maker_tp_live") else ""
            if st_a in ("effective", "partially_effective"):
                ast = await self.executor.query_algo_final_status(sym, algo_id, follower_ex)
                slot_ct = float(lv.get("contracts") or 0.0)
                child_st = str(ast.get("child_state") or "") if ast.get("ok") else ""
                acc_ct = float(ast.get("acc_fill_ct") or 0.0) if ast.get("ok") else float(row.get("actualSz") or 0.0)
                avg_px = float(ast.get("avg_px") or 0.0) if ast.get("ok") else float(row.get("actualPx") or row.get("slTriggerPx") or 0.0)
                fee_u = float(ast.get("fee_usdt") or 0.0) if ast.get("ok") else 0.0
                if acc_ct > 0:
                    if slot_ct > 0 and acc_ct < slot_ct * 0.99 and child_st in ("live", "partially_filled"):
                        # Child market/limit order still filling on OKX; wait for final fill event or poll
                        return
                    c_pair = await self.executor.cancel_slot_protective_orders(
                        sym, gk, exchange_cfg=follower_ex, cancel_tp=True, cancel_sl=False
                    )
                    if c_pair.get("tp_fully_filled"):
                        self.append_log("CRITICAL", sym, f"[双边保护冲突告警] {sym} [{matched_sid}] 条件止损成交同时 Maker TP 亦已成交，立即触发持仓对账", mode="LIVE")
                        self._spawn_task(self.sync_live_exchange_positions(trigger="dual_fill_conflict"))
                    self.executor._active_cond_sl_orders.pop(gk, None)
                    sl_reason = tracker.get_cond_sl_exit_reason(lv)
                    fill_px = avg_px or float(lv.get("sl_price") or lv.get("entry_price") or 0.0)
                    if not self.is_guest_preview:
                        self.db.update_order_status_async(
                            algo_id, "FILLED", filled_qty=acc_ct * ct_v, avg_price=fill_px, user_id=self.user_id
                        )
                        if old_tp_id and not c_pair.get("tp_fully_filled"):
                            self.db.update_order_status_async(old_tp_id, "CANCELED", user_id=self.user_id)
                    if slot_ct > 0 and acc_ct < slot_ct * 0.99:
                        # Partial SL fill: book realized PnL on filled portion and shrink remaining open contracts!
                        lv["cond_sl_live"] = False
                        lv["cond_sl_algo_id"] = ""
                        if gk in self.active_grid_positions:
                            self.active_grid_positions[gk]["cond_sl_live"] = False
                        self._settle_partial_slot_fill(
                            cfg=cfg,
                            tracker=tracker,
                            lv=lv,
                            filled_ct=acc_ct,
                            exit_avg=fill_px,
                            is_maker=False,
                            exit_reason=sl_reason,
                            order_id=str((ast.get("ord_id") if ast.get("ok") else "") or algo_id),
                            exec_mode="LIVE",
                            actual_exit_fee_usdt=fee_u,
                        )
                        self._save_open_strategy_state()
                        return
                    self._finalize_grid_slot_trade(
                        cfg=cfg,
                        tracker=tracker,
                        lv=dict(lv),
                        exit_avg=fill_px,
                        is_maker=False,
                        exit_reason=sl_reason,
                        order_id=str((ast.get("ord_id") if ast.get("ok") else "") or algo_id),
                        latency_ms=0.0,
                        exec_mode="LIVE",
                        actual_exit_fee_usdt=fee_u,
                    )
                    if tracker.active_grid_mode == "REVERSE_OSCILLATING" and sl_reason in ("GRID_TRAIL_TP", "GRID_GLOBAL_SL"):
                        cascade_trigger = (cfg, tracker, slot_side, sl_reason, fill_px)
                    self._save_open_strategy_state()
                elif st_a == "effective" and child_st in ("canceled", "mmp_canceled"):
                    # Triggered SL child order was canceled with 0 fill -> immediately escalate to emergency market exit!
                    intended_reason = tracker.get_cond_sl_exit_reason(lv)
                    failover_reason = (
                        "GRID_TRAIL_TP"
                        if intended_reason == "GRID_TRAIL_TP"
                        else (intended_reason if intended_reason in ("GRID_GLOBAL_SL", "TREND_BE_SL") else "GRID_SL_FAILOVER")
                    )
                    ref_px = float(lv.get("sl_price") or lv.get("entry_price") or 0.0)
                    lv["cond_sl_live"] = False
                    lv["cond_sl_algo_id"] = ""
                    self.executor._active_cond_sl_orders.pop(gk, None)
                    if not self.is_guest_preview:
                        self.db.update_order_status_async(algo_id, "FAILED", user_id=self.user_id)
                    lv["status"] = "EXITING"
                    lv["exiting_is_sl"] = ("SL" in failover_reason and failover_reason != "TREND_BE_SL")
                    escalate_item = {**lv, "exit_reason": failover_reason, "target_price": ref_px}
                    if tracker.active_grid_mode == "REVERSE_OSCILLATING" and failover_reason in ("GRID_TRAIL_TP", "GRID_GLOBAL_SL"):
                        cascade_trigger = (cfg, tracker, slot_side, failover_reason, ref_px)
                    self.append_log("CRITICAL", sym, f"[条件单失败兜底] {sym} [{matched_sid}] OKX 条件单子单被撤({child_st})，立即切入紧急市价平仓({failover_reason})！", mode="LIVE")
            elif st_a in ("order_failed", "partially_failed"):
                # Exchange conditional SL failed (e.g., availPos frozen): IMMEDIATELY escalate to emergency software close!
                intended_reason = tracker.get_cond_sl_exit_reason(lv)
                failover_reason = (
                    "GRID_TRAIL_TP"
                    if intended_reason == "GRID_TRAIL_TP"
                    else (intended_reason if intended_reason in ("GRID_GLOBAL_SL", "TREND_BE_SL") else "GRID_SL_FAILOVER")
                )
                ref_px = float(lv.get("sl_price") or lv.get("entry_price") or 0.0)
                lv["cond_sl_live"] = False
                lv["cond_sl_algo_id"] = ""
                self.executor._active_cond_sl_orders.pop(gk, None)
                if not self.is_guest_preview:
                    self.db.update_order_status_async(algo_id, "FAILED", user_id=self.user_id)
                lv["status"] = "EXITING"
                lv["exiting_is_sl"] = ("SL" in failover_reason and failover_reason != "TREND_BE_SL")
                escalate_item = {**lv, "exit_reason": failover_reason, "target_price": ref_px}
                if tracker.active_grid_mode == "REVERSE_OSCILLATING" and failover_reason in ("GRID_TRAIL_TP", "GRID_GLOBAL_SL"):
                    cascade_trigger = (cfg, tracker, slot_side, failover_reason, ref_px)
                self.append_log("CRITICAL", sym, f"[条件单失败兜底] {sym} [{matched_sid}] OKX 条件单触发失败({st_a})，立即切入紧急市价平仓({failover_reason})！", mode="LIVE")
            elif st_a == "canceled":
                lv["cond_sl_live"] = False
                lv["cond_sl_algo_id"] = ""
                self.executor._active_cond_sl_orders.pop(gk, None)
                if not self.is_guest_preview:
                    self.db.update_order_status_async(algo_id, "CANCELED", user_id=self.user_id)
                if gk in self.active_grid_positions:
                    self.active_grid_positions[gk]["cond_sl_live"] = False
                self._save_open_strategy_state()
        if escalate_item is not None:
            self._spawn_task(self._run_grid_exits_batch(cfg, tracker, [escalate_item], "LIVE"))
        if cascade_trigger is not None:
            c_cfg, c_trk, c_side, c_reason, c_px = cascade_trigger
            self._spawn_task(
                self._cascade_reverse_grid_group_exit(c_cfg, c_trk, c_side, c_reason, c_px, "LIVE", delay_sec=0.35)
            )

    def _get_pos_sync_lock(self) -> asyncio.Lock:
        if self._pos_sync_lock is None:
            self._pos_sync_lock = asyncio.Lock()
        return self._pos_sync_lock

    def _save_open_strategy_state(self, sync: bool = False):
        self._bump_state_rev()
        if self.is_guest_preview or self.user_id <= 0:
            return
        try:
            grid_states = {}
            for sym, tracker in self.grid_trackers.items():
                if tracker.center_price > 0:
                    grid_states[sym] = tracker.export_state()
            if not sync and self.db._running:
                self.db.save_runtime_setting_async(
                    "open_strategy_state",
                    {"grid_states": grid_states},
                    user_id=self.user_id,
                )
            else:
                self.db.save_runtime_setting_sync(
                    "open_strategy_state",
                    {"grid_states": grid_states},
                    user_id=self.user_id,
                )
        except Exception:
            pass

    async def _reconcile_startup_positions(self):
        if self.is_guest_preview:
            return
        saved_state = self.db.load_runtime_setting_sync("open_strategy_state", user_id=self.user_id)
        restored_grid_slots = 0
        if isinstance(saved_state, dict):
            grid_states = saved_state.get("grid_states") or {}
            _, follower_ex = self.get_leader_And_follower_cfg()
            cur_mode = self.risk_config.trading_mode
            for sym, gdata in grid_states.items():
                cfg = self.strategies.get(sym)
                tracker = self.grid_trackers.get(sym)
                if not cfg or not tracker or not is_grid_strategy(cfg.strategy_type):
                    continue
                tracker.restore_state(gdata, cfg)
                if cfg.strategy_type == "MANUAL_DIR_GRID":
                    self._sync_manual_dir_paused_state(cfg, tracker)
                for lv in tracker.levels.values():
                    if lv.get("status") == "OPEN" and float(lv.get("entry_price") or 0.0) > 0:
                        gk = f"{sym}:{lv['slot_id']}"
                        qty = float(lv.get("filled_qty") or 0.0)
                        ep = float(lv.get("entry_price") or 0.0)
                        self.active_grid_positions[gk] = {
                            "symbol": sym,
                            "strategy_type": cfg.strategy_type,
                            "grid_mode": tracker.active_grid_mode,
                            "grid_slot_id": lv["slot_id"],
                            "mode": cur_mode,
                            "side": lv["side"],
                            "qty": qty,
                            "contracts": float(lv.get("contracts") or 0.0),
                            "ct_val": float(lv.get("ct_val") or 1.0),
                            "notional_usdt": round(qty * ep, 2),
                            "entry_price": ep,
                            "mark_price": ep,
                            "tp_price": float(lv.get("tp_price") or 0.0),
                            "sl_price": float(lv.get("sl_price") or 0.0),
                            "trail_stop_price": 0.0,
                            "maker_tp_live": bool(lv.get("maker_tp_live", False)),
                            "cond_sl_live": bool(lv.get("cond_sl_live", False)),
                            "opened_mono_ms": mono_ms(),
                            "unrealized_net_pct": 0.0,
                            "unrealized_usdt": 0.0,
                            "recovered": bool(lv.get("recovered", False)),
                            "restored_from_state": bool(lv.get("restored_from_state", True)),
                            "managed_by_strategy": True,
                        }
                        if cur_mode == "LIVE" and (lv.get("maker_tp_live") or lv.get("cond_sl_live")):
                            self.executor.restore_slot_protective_tracking(
                                symbol=sym,
                                slot_key=gk,
                                side=lv["side"],
                                qty=qty,
                                contracts=float(lv.get("contracts") or 0.0),
                                ct_val=float(lv.get("ct_val") or 1.0),
                                tp_price=float(lv.get("tp_price") or 0.0),
                                sl_price=float(lv.get("sl_price") or 0.0),
                                maker_tp_order_id=str(lv.get("maker_tp_order_id") or "") if lv.get("maker_tp_live") else "",
                                cond_sl_algo_id=str(lv.get("cond_sl_algo_id") or "") if lv.get("cond_sl_live") else "",
                                exchange_cfg=follower_ex,
                                mgn_mode=str(lv.get("mgn_mode") or "cross"),
                            )
                        restored_grid_slots += 1

        if not self.manual_dir_last_launched:
            seeded_mdg = [s for s, c in self.strategies.items() if c.strategy_type == "MANUAL_DIR_GRID"]
            if seeded_mdg:
                self.manual_dir_last_launched = seeded_mdg[:100]
        orphans = self.db.load_open_positions_sync(user_id=self.user_id)
        if restored_grid_slots > 0:
            self.append_log(
                "INFO",
                "SYSTEM",
                f"[启动恢复] 从本地持久化恢复了 {restored_grid_slots} 个网格活跃持仓槽位，即将与交易所实时持仓对账",
                mode="LIVE",
            )
        elif orphans:
            self.append_log(
                "INFO",
                "SYSTEM",
                f"[启动对账] 本地存在 {len(orphans)} 条历史未闭环持仓记录，即将核验交易所实盘真实持仓",
                mode="LIVE",
            )
        else:
            self.append_log("INFO", "SYSTEM", "[启动对账] 本地持仓表核验完成，准备同步交易所实时持仓", mode="LIVE")

    async def _live_position_sync_loop(self):
        tick_idx = 0
        while True:
            try:
                ws_ok = bool(self._okx_private_ws and self._okx_private_ws.connected)
                _, follower_ex_chk = self.get_leader_And_follower_cfg()
                is_ver = self.risk_config.trading_mode == "LIVE" and follower_ex_chk.get("auth_status") == "VERIFIED"
                await asyncio.sleep(5.0 if ws_ok else (3.0 if is_ver else 10.0))
                tick_idx += 1
                if self.risk_config.trading_mode == "LIVE":
                    _, follower_ex = self.get_leader_And_follower_cfg()
                    if follower_ex.get("auth_status") == "VERIFIED":
                        await self.poll_grid_protective_orders()
                        sync_mod = 4 if ws_ok else 5
                        if tick_idx % sync_mod == 0:
                            await self.refresh_live_account_balance()
                            await self.sync_live_exchange_positions(trigger="periodic")
            except asyncio.CancelledError:
                break
            except Exception as e:
                self.append_log("WARN", "SYSTEM", f"[持仓同步循环异常] {type(e).__name__}: {str(e)[:120]}", mode="LIVE")

    @staticmethod
    def _get_grid_rt_fee(cfg: SymbolStrategy, active_mode: str, follower_ex: Dict[str, Any]) -> float:
        taker_fee = float(follower_ex.get("taker_fee", 0.0005))
        maker_fee = float(follower_ex.get("maker_fee", 0.0002))
        if active_mode == "MEAN_REVERSION" and cfg.use_post_only_tp:
            return taker_fee + maker_fee
        return 2.0 * taker_fee

    async def poll_grid_protective_orders(self) -> int:
        """
        Polls live OKX Maker Post-Only TP limit orders & Conditional SL algos across all open grid slots
        using paginated bulk pending-order calls. Settles natural Maker TP / Conditional SL fills,
        handles partial fills cleanly, and escalates `order_failed` immediately to emergency market exit.
        """
        if self.is_guest_preview or self.risk_config.trading_mode != "LIVE":
            return 0
        tracked: List[tuple[str, str, str, str]] = []
        pending_entries: List[tuple[str, str]] = []
        for sym, tracker in list(self.grid_trackers.items()):
            p_ord = getattr(tracker.strategy, "pending_entry_order", None)
            if (
                isinstance(p_ord, dict)
                and getattr(tracker.strategy, "cycle_phase", "") == "ENTRY_PENDING"
                and str(p_ord.get("order_id") or "")
            ):
                pending_entries.append((sym, str(p_ord["order_id"])))
            for sid, lv in list(tracker.levels.items()):
                if lv.get("status") != "OPEN":
                    continue
                tp_oid = str(lv.get("maker_tp_order_id") or "") if lv.get("maker_tp_live") else ""
                sl_aid = str(lv.get("cond_sl_algo_id") or "") if lv.get("cond_sl_live") else ""
                if tp_oid or sl_aid:
                    tracked.append((sym, sid, tp_oid, sl_aid))
        if not tracked and not pending_entries:
            return 0

        _, follower_ex = self.get_leader_And_follower_cfg()
        pend = await self.executor.fetch_live_pending_protective_ids(follower_ex)
        if not pend.get("ok"):
            return 0
        pending_ord_ids = pend["pending_ord_ids"]
        pending_algo_ids = pend["pending_algo_ids"]

        settled_count = 0
        state_changed = False
        failover_tasks: List[tuple[SymbolStrategy, LongShortGridTracker, dict]] = []
        cascade_triggers: Dict[tuple[str, str], tuple[SymbolStrategy, LongShortGridTracker, str, str, float]] = {}

        # First reconcile any resting Manual Directional BBO Limit Entry orders that left OKX pending book
        for sym, entry_oid in pending_entries:
            if entry_oid in pending_ord_ids:
                continue
            cfg_e = self.strategies.get(sym)
            trk_e = self.grid_trackers.get(sym)
            if not cfg_e or not trk_e:
                continue
            async with self._get_symbol_exec_lock(sym):
                p_ord = getattr(trk_e.strategy, "pending_entry_order", None)
                if (
                    not isinstance(p_ord, dict)
                    or getattr(trk_e.strategy, "cycle_phase", "") != "ENTRY_PENDING"
                    or str(p_ord.get("order_id") or "") != entry_oid
                ):
                    continue
                st_e = await self.executor.query_order_final_status(sym, entry_oid, follower_ex)
                if not st_e.get("ok"):
                    continue
                state_es = str(st_e.get("state") or "")
                acc_ct_e = float(st_e.get("acc_fill_ct") or 0.0)
                avg_px_e = float(st_e.get("avg_px") or p_ord.get("limit_price") or 0.0)
                fee_u_e = float(st_e.get("fee_usdt") or 0.0)
                if state_es in ("live", "partially_filled"):
                    continue
                if acc_ct_e > 0:
                    await self._activate_pending_bbo_entry_fill(
                        cfg=cfg_e,
                        tracker=trk_e,
                        pending_ord=dict(p_ord),
                        acc_contracts=acc_ct_e,
                        avg_px=avg_px_e,
                        fee_usdt=fee_u_e,
                        exec_mode="LIVE",
                        order_id=entry_oid,
                    )
                    settled_count += 1
                    state_changed = True
                elif state_es in ("canceled", "mmp_canceled"):
                    _, _, mid_now = self._resolve_live_bbo_for_symbol(sym, allow_default_fallback=False)
                    trk_e.clear_pending_entry_limit(outcome="MANUAL_STANDBY", current_mid=mid_now, cfg=cfg_e)
                    self._sync_manual_dir_paused_state(cfg_e, trk_e)
                    if not self.is_guest_preview:
                        self.db.update_order_status_async(entry_oid, "CANCELED", filled_qty=0.0, user_id=self.user_id)
                    state_changed = True
                    self.append_log("INFO", sym, f"[开仓挂单已撤] {sym} 买一/卖一限价开仓挂单已撤销，恢复待命", mode="LIVE")

        for sym, sid, tp_oid, sl_aid in tracked:
            tp_missing = bool(tp_oid and tp_oid not in pending_ord_ids)
            sl_missing = bool(sl_aid and sl_aid not in pending_algo_ids)
            if not tp_missing and not sl_missing:
                continue

            cfg = self.strategies.get(sym)
            tracker = self.grid_trackers.get(sym)
            if not cfg or not tracker:
                continue

            async with self._get_symbol_exec_lock(sym):
                lv = tracker.levels.get(sid)
                if not lv or lv.get("status") != "OPEN":
                    continue
                gk = f"{sym}:{sid}"
                slot_ct = float(lv.get("contracts") or 0.0)
                side = lv["side"]
                handled = False

                if tp_missing and lv.get("maker_tp_live") and str(lv.get("maker_tp_order_id") or "") == tp_oid:
                    st = await self.executor.query_order_final_status(sym, tp_oid, follower_ex)
                    if st.get("ok"):
                        state_s = str(st.get("state") or "")
                        acc_ct = float(st.get("acc_fill_ct") or 0.0)
                        ct_v = float(lv.get("ct_val") or 1.0)
                        avg_px = float(st.get("avg_px") or lv.get("tp_price") or lv.get("entry_price") or 0.0)
                        fee_u = float(st.get("fee_usdt") or 0.0)
                        old_sl_id = str(lv.get("cond_sl_algo_id") or "") if lv.get("cond_sl_live") else ""
                        if state_s == "filled" or (slot_ct > 0 and acc_ct >= slot_ct - 1e-9):
                            c_pair = await self.executor.cancel_slot_protective_orders(
                                sym, gk, exchange_cfg=follower_ex, cancel_tp=False, cancel_sl=True
                            )
                            if c_pair.get("sl_already_filled"):
                                self.append_log("CRITICAL", sym, f"[双边保护冲突告警] {sym} [{sid}] Maker TP 成交同时条件止损亦已触发，立即触发持仓对账", mode="LIVE")
                                self._spawn_task(self.sync_live_exchange_positions(trigger="dual_fill_conflict"))
                            self.executor._active_maker_tp_orders.pop(gk, None)
                            if not self.is_guest_preview:
                                self.db.update_order_status_async(
                                    tp_oid, "FILLED", filled_qty=acc_ct * ct_v if acc_ct > 0 else float(lv.get("filled_qty") or 0.0), avg_price=avg_px, user_id=self.user_id
                                )
                                if old_sl_id and not c_pair.get("sl_already_filled"):
                                    self.db.update_order_status_async(old_sl_id, "CANCELED", user_id=self.user_id)
                            tp_exit_reason = tracker.get_maker_tp_exit_reason(lv)
                            self._finalize_grid_slot_trade(
                                cfg=cfg,
                                tracker=tracker,
                                lv=dict(lv),
                                exit_avg=avg_px,
                                is_maker=True,
                                exit_reason=tp_exit_reason,
                                order_id=tp_oid,
                                latency_ms=0.0,
                                exec_mode="LIVE",
                                actual_exit_fee_usdt=fee_u,
                            )
                            if tracker.active_grid_mode == "REVERSE_OSCILLATING" and tp_exit_reason == "GRID_BREAKEVEN_TP":
                                cascade_triggers[(sym, side)] = (cfg, tracker, side, tp_exit_reason, avg_px)
                            settled_count += 1
                            state_changed = True
                            handled = True
                        elif state_s in ("canceled", "mmp_canceled"):
                            lv["maker_tp_live"] = False
                            lv["maker_tp_order_id"] = ""
                            lv.pop("maker_tp_placed_price", None)
                            self.executor._active_maker_tp_orders.pop(gk, None)
                            if not self.is_guest_preview:
                                self.db.update_order_status_async(
                                    tp_oid,
                                    "PARTIAL_CANCELED" if acc_ct > 0 else "CANCELED",
                                    filled_qty=(acc_ct * ct_v) if acc_ct > 0 else 0.0,
                                    avg_price=avg_px if acc_ct > 0 else None,
                                    user_id=self.user_id,
                                )
                            if acc_ct > 0 and slot_ct > acc_ct:
                                self._settle_partial_slot_fill(
                                    cfg=cfg,
                                    tracker=tracker,
                                    lv=lv,
                                    filled_ct=acc_ct,
                                    exit_avg=avg_px,
                                    is_maker=True,
                                    exit_reason=tracker.get_maker_tp_exit_reason(lv),
                                    order_id=tp_oid,
                                    exec_mode="LIVE",
                                    actual_exit_fee_usdt=fee_u,
                                )
                            if gk in self.active_grid_positions:
                                self.active_grid_positions[gk]["maker_tp_live"] = False
                            state_changed = True

                if not handled and sl_missing and lv.get("cond_sl_live") and str(lv.get("cond_sl_algo_id") or "") == sl_aid:
                    ast = await self.executor.query_algo_final_status(sym, sl_aid, follower_ex)
                    if ast.get("ok"):
                        st_a = str(ast.get("state") or "")
                        child_st = str(ast.get("child_state") or "")
                        acc_ct = float(ast.get("acc_fill_ct") or 0.0)
                        ct_v = float(lv.get("ct_val") or 1.0)
                        avg_px = float(ast.get("avg_px") or lv.get("sl_price") or lv.get("entry_price") or 0.0)
                        fee_u = float(ast.get("fee_usdt") or 0.0)
                        old_tp_id = str(lv.get("maker_tp_order_id") or "") if lv.get("maker_tp_live") else ""
                        if st_a in ("effective", "partially_effective") and acc_ct > 0:
                            if slot_ct > 0 and acc_ct < slot_ct * 0.99 and child_st in ("live", "partially_filled"):
                                # Child order still filling on OKX; wait for next poll cycle
                                continue
                            c_pair = await self.executor.cancel_slot_protective_orders(
                                sym, gk, exchange_cfg=follower_ex, cancel_tp=True, cancel_sl=False
                            )
                            if c_pair.get("tp_fully_filled"):
                                self.append_log("CRITICAL", sym, f"[双边保护冲突告警] {sym} [{sid}] 条件止损成交同时 Maker TP 亦已成交，立即触发持仓对账", mode="LIVE")
                                self._spawn_task(self.sync_live_exchange_positions(trigger="dual_fill_conflict"))
                            self.executor._active_cond_sl_orders.pop(gk, None)
                            sl_reason = tracker.get_cond_sl_exit_reason(lv)
                            if not self.is_guest_preview:
                                self.db.update_order_status_async(
                                    sl_aid, "FILLED", filled_qty=acc_ct * ct_v, avg_price=avg_px, user_id=self.user_id
                                )
                                if old_tp_id and not c_pair.get("tp_fully_filled"):
                                    self.db.update_order_status_async(old_tp_id, "CANCELED", user_id=self.user_id)
                            if slot_ct > 0 and acc_ct < slot_ct * 0.99:
                                # Partial SL fill: book realized PnL on filled portion and shrink remaining open contracts!
                                lv["cond_sl_live"] = False
                                lv["cond_sl_algo_id"] = ""
                                if gk in self.active_grid_positions:
                                    self.active_grid_positions[gk]["cond_sl_live"] = False
                                self._settle_partial_slot_fill(
                                    cfg=cfg,
                                    tracker=tracker,
                                    lv=lv,
                                    filled_ct=acc_ct,
                                    exit_avg=avg_px,
                                    is_maker=False,
                                    exit_reason=sl_reason,
                                    order_id=str(ast.get("ord_id") or sl_aid),
                                    exec_mode="LIVE",
                                    actual_exit_fee_usdt=fee_u,
                                )
                                state_changed = True
                                continue
                            self._finalize_grid_slot_trade(
                                cfg=cfg,
                                tracker=tracker,
                                lv=dict(lv),
                                exit_avg=avg_px,
                                is_maker=False,
                                exit_reason=sl_reason,
                                order_id=str(ast.get("ord_id") or sl_aid),
                                latency_ms=0.0,
                                exec_mode="LIVE",
                                actual_exit_fee_usdt=fee_u,
                            )
                            if tracker.active_grid_mode == "REVERSE_OSCILLATING" and sl_reason in ("GRID_TRAIL_TP", "GRID_GLOBAL_SL"):
                                cascade_triggers[(sym, side)] = (cfg, tracker, side, sl_reason, avg_px)
                            settled_count += 1
                            state_changed = True
                        elif st_a in ("order_failed", "partially_failed") or (st_a == "effective" and child_st in ("canceled", "mmp_canceled") and acc_ct <= 0):
                            # Exchange conditional SL failed -> IMMEDIATELY escalate to emergency market exit!
                            intended_reason = tracker.get_cond_sl_exit_reason(lv)
                            failover_reason = (
                                "GRID_TRAIL_TP"
                                if intended_reason == "GRID_TRAIL_TP"
                                else (intended_reason if intended_reason in ("GRID_GLOBAL_SL", "TREND_BE_SL") else "GRID_SL_FAILOVER")
                            )
                            ref_px = float(lv.get("sl_price") or lv.get("entry_price") or 0.0)
                            lv["cond_sl_live"] = False
                            lv["cond_sl_algo_id"] = ""
                            self.executor._active_cond_sl_orders.pop(gk, None)
                            if not self.is_guest_preview:
                                self.db.update_order_status_async(sl_aid, "FAILED", user_id=self.user_id)
                            lv["status"] = "EXITING"
                            lv["exiting_is_sl"] = ("SL" in failover_reason and failover_reason != "TREND_BE_SL")
                            failover_tasks.append((cfg, tracker, {**lv, "exit_reason": failover_reason, "target_price": ref_px}))
                            if tracker.active_grid_mode == "REVERSE_OSCILLATING" and failover_reason in ("GRID_TRAIL_TP", "GRID_GLOBAL_SL"):
                                cascade_triggers[(sym, side)] = (cfg, tracker, side, failover_reason, ref_px)
                            self.append_log("CRITICAL", sym, f"[条件单失败兜底] {sym} [{sid}] OKX 条件单状态={st_a}，立即切换紧急市价平仓({failover_reason})！", mode="LIVE")
                            state_changed = True
                        elif st_a == "canceled":
                            lv["cond_sl_live"] = False
                            lv["cond_sl_algo_id"] = ""
                            self.executor._active_cond_sl_orders.pop(gk, None)
                            if not self.is_guest_preview:
                                self.db.update_order_status_async(sl_aid, "CANCELED", user_id=self.user_id)
                            if gk in self.active_grid_positions:
                                self.active_grid_positions[gk]["cond_sl_live"] = False
                            state_changed = True

        for f_cfg, f_trk, f_item in failover_tasks:
            self._spawn_task(self._run_grid_exits_batch(f_cfg, f_trk, [f_item], "LIVE"))
        for c_cfg, c_trk, c_side, c_reason, c_px in cascade_triggers.values():
            self._spawn_task(
                self._cascade_reverse_grid_group_exit(c_cfg, c_trk, c_side, c_reason, c_px, "LIVE", delay_sec=0.0)
            )

        if state_changed:
            self._save_open_strategy_state()
        return settled_count

    async def _cascade_reverse_grid_group_exit(
        self,
        cfg: SymbolStrategy,
        tracker: LongShortGridTracker,
        side: str,
        trigger_reason: str,
        ref_price: float,
        exec_mode: str,
        delay_sec: float = 0.0,
    ):
        """
        When an exchange-side conditional SL triggers a group-ending exit (`GRID_TRAIL_TP` or
        `GRID_GLOBAL_SL`) on one REVERSE_GRID slot (e.g., L3), closes any remaining OPEN same-side
        slots (e.g., Q, L2, OSC) together so the group never splits across different exit times.
        """
        if tracker.active_grid_mode != "REVERSE_OSCILLATING":
            return
        if trigger_reason not in ("GRID_TRAIL_TP", "GRID_GLOBAL_SL", "GRID_BREAKEVEN_TP"):
            return
        if delay_sec > 0:
            await asyncio.sleep(delay_sec)
        sym = cfg.symbol
        cascade_items: List[dict] = []
        async with self._get_symbol_exec_lock(sym):
            if tracker.active_grid_mode != "REVERSE_OSCILLATING":
                return
            if getattr(tracker.strategy, "locked_mode", "NONE") != side:
                return
            for lv in tracker.levels.values():
                if lv.get("status") == "OPEN" and lv.get("side") == side:
                    lv["status"] = "EXITING"
                    lv["exiting_is_sl"] = (trigger_reason == "GRID_GLOBAL_SL")
                    cascade_items.append(
                        {
                            **lv,
                            "exit_reason": trigger_reason,
                            "target_price": float(ref_price or lv.get("sl_price") or lv.get("entry_price") or 0.0),
                        }
                    )
        if not cascade_items:
            return
        sids_str = ",".join(sorted(str(it["slot_id"]) for it in cascade_items))
        tag = (
            "组移动止盈联动"
            if trigger_reason == "GRID_TRAIL_TP"
            else ("全局保本联动" if trigger_reason == "GRID_BREAKEVEN_TP" else "全局止损联动")
        )
        self.append_log(
            "WARN",
            sym,
            f"[{tag}] {sym} 交易所已触发 {trigger_reason}，联动平仓同组剩余槽位 [{sids_str}] 以保持整组同步收口",
            mode=exec_mode,
        )
        await self._run_grid_exits_batch(cfg, tracker, cascade_items, exec_mode)

    async def _bbw_volatility_sync_loop(self):
        """Low-overhead periodic 15m/1H BBW + EMA20/60 trend refresh for all Grid symbols."""
        first_pass = True
        while True:
            try:
                await asyncio.sleep(3.0 if first_pass else 180.0)
                first_pass = False
                pairs = [
                    (cfg.symbol, cfg.bbw_timeframe)
                    for cfg in self.strategies.values()
                    if is_grid_strategy(cfg.strategy_type)
                ]
                if pairs:
                    await self.gateway.refresh_volatility_regime(pairs)
            except asyncio.CancelledError:
                break
            except Exception:
                pass

    async def _monitor_recovered_lead_lag_position(self, cfg: SymbolStrategy, pos_entry: dict):
        """Monitors a post-restart recovered LEAD_LAG position for TP/SL/Kill-Switch."""
        sym = cfg.symbol
        side = pos_entry["side"]
        entry_avg = float(pos_entry["entry_price"])
        filled_qty = float(pos_entry["qty"])
        contracts = float(pos_entry.get("contracts") or 0.0)
        ct_val = float(pos_entry.get("ct_val") or 1.0)
        tp_price = float(pos_entry["tp_price"])
        sl_price = float(pos_entry["sl_price"])
        _, follower_ex = self.get_leader_And_follower_cfg()
        taker_fee = float(follower_ex.get("taker_fee", 0.0005))
        maker_fee = float(follower_ex.get("maker_fee", 0.0002))
        rt_fee = taker_fee + (maker_fee if cfg.use_post_only_tp else taker_fee)
        m_state = self.math_states.get(sym)
        ev = self.book_events.get(sym)
        exit_reason = ""
        keep_uncertain = False
        closed_confirmed = False

        last_rec_sig = (
            round(float(cfg.take_profit_pct), 6),
            round(float(cfg.stop_loss_pct), 6),
            bool(cfg.use_post_only_tp),
        )
        try:
            while sym in self.active_positions and self.active_positions[sym].get("recovered"):
                if self.risk_config.kill_switch_active:
                    exit_reason = "KILL_SWITCH"
                    break
                live_cfg = self.strategies.get(sym, cfg)
                cur_rec_sig = (
                    round(float(live_cfg.take_profit_pct), 6),
                    round(float(live_cfg.stop_loss_pct), 6),
                    bool(live_cfg.use_post_only_tp),
                )
                if cur_rec_sig != last_rec_sig and entry_avg > 0:
                    rt_fee = taker_fee + (maker_fee if live_cfg.use_post_only_tp else taker_fee)
                    prec_live = min(12, max(2, int(live_cfg.price_precision)))
                    tp_price = round(
                        entry_avg * (1.0 + live_cfg.take_profit_pct + rt_fee)
                        if side == "LONG"
                        else entry_avg * max(0.05, 1.0 - live_cfg.take_profit_pct - rt_fee),
                        prec_live,
                    )
                    sl_price = round(
                        entry_avg * max(0.05, 1.0 - live_cfg.stop_loss_pct)
                        if side == "LONG"
                        else entry_avg * (1.0 + live_cfg.stop_loss_pct),
                        prec_live,
                    )
                    pos_entry["tp_price"] = tp_price
                    pos_entry["sl_price"] = sl_price
                    last_rec_sig = cur_rec_sig
                    cfg = live_cfg
                f_curr = m_state.latest_follower if m_state else None
                if f_curr and entry_avg > 0:
                    mark_px = f_curr.bid if side == "LONG" else f_curr.ask
                    raw_ret = (mark_px - entry_avg) / entry_avg if side == "LONG" else (entry_avg - mark_px) / entry_avg
                    curr_net_pct = raw_ret - rt_fee
                    pos_entry["mark_price"] = mark_px
                    pos_entry["unrealized_net_pct"] = round(curr_net_pct, 6)
                    if (side == "LONG" and mark_px >= tp_price) or (side == "SHORT" and mark_px <= tp_price):
                        exit_reason = "TAKE_PROFIT"
                        break
                    if (side == "LONG" and mark_px <= sl_price) or (side == "SHORT" and mark_px >= sl_price):
                        exit_reason = "HARD_SL"
                        break
                if ev:
                    ev.clear()
                    try:
                        await asyncio.wait_for(ev.wait(), timeout=0.05)
                    except asyncio.TimeoutError:
                        pass
                else:
                    await asyncio.sleep(0.05)

            if not exit_reason or self.active_positions.get(sym) is not pos_entry:
                return

            async with self._get_symbol_exec_lock(sym):
                if self.active_positions.get(sym) is not pos_entry:
                    return
                self.symbol_states[sym] = SniperState.EXITING
                exit_res = await self.executor.execute_exit_with_retry(
                    cfg=cfg,
                    side=side,
                    qty=filled_qty,
                    exit_reason=exit_reason,
                    tp_price=tp_price,
                    exchange_cfg=follower_ex,
                    contracts=contracts or None,
                    ct_val=ct_val or None,
                    mgn_mode=str(pos_entry.get("mgn_mode") or "cross"),
                )
            if exit_res.status == "UNCERTAIN":
                keep_uncertain = True
                self.symbol_states[sym] = SniperState.EXIT_UNCERTAIN
                self.append_log("CRITICAL", sym, f"[恢复持仓平仓告警] {sym} {exit_res.raw_msg}", mode="LIVE")
                self._spawn_task(self.sync_live_exchange_positions(trigger="exit_uncertain"))
                return
            exit_avg = exit_res.avg_price
            gross_pnl = (exit_avg - entry_avg) * filled_qty if side == "LONG" else (entry_avg - exit_avg) * filled_qty
            exit_fee = exit_res.fee_usdt if exit_res.fee_usdt > 0 else exit_avg * filled_qty * (maker_fee if exit_res.is_maker else taker_fee)
            total_fee = entry_avg * filled_qty * taker_fee + exit_fee
            net_pnl = gross_pnl - total_fee
            trade_record = {
                "time": now_utc_time_ms_str(),
                "symbol": sym,
                "strategy_type": "LEAD_LAG",
                "leader_ex": follower_ex["exchange_id"],
                "follower_ex": follower_ex["exchange_id"],
                "side": side,
                "trading_mode": "LIVE",
                "order_id": exit_res.order_id,
                "exit_order_type": "MAKER_POST_ONLY" if exit_res.is_maker else "TAKER_IOC",
                "leader_jump_pct": 0.0,
                "follower_lag_pct": 0.0,
                "expected_net_pct": float(cfg.take_profit_pct),
                "actual_slippage_pct": 0.0,
                "beta_est": 1.0,
                "leader_snapshot_price": entry_avg,
                "follower_snapshot_price": entry_avg,
                "reservation_price": tp_price,
                "entry_price": entry_avg,
                "exit_price": exit_avg,
                "filled_qty": filled_qty,
                "gross_pnl_usdt": round(gross_pnl, 4),
                "fee_usdt": round(total_fee, 4),
                "net_pnl_usdt": round(net_pnl, 4),
                "signal_ts_ms": wall_ms(),
                "submit_ts_ms": wall_ms(),
                "ack_ts_ms": wall_ms(),
                "signal_to_fill_ms": round(exit_res.latency_ms, 2),
                "hold_duration_ms": 0,
                "exit_reason": exit_reason,
            }
            self.db.record_trade_async(trade_record, user_id=self.user_id)
            self.db.upsert_position_async(
                sym, follower_ex["exchange_id"], side, 0.0, entry_avg, "", "", "CLOSED", wall_ms(), user_id=self.user_id
            )
            self._accumulate_trade_into_stats(trade_record, is_historical=False, mode_override="LIVE")
            self.exchange_live_positions.pop(f"{sym}:{side}", None)
            closed_confirmed = True
            self.append_log(
                "EXIT_WIN" if net_pnl >= 0 else "EXIT_LOSS",
                sym,
                f"[接管持仓平仓] {sym} {side} ({exit_reason}) | 平仓={exit_avg:.{cfg.price_precision}f} | 净收益: {net_pnl:+.4f} USDT",
                mode="LIVE",
            )
        except asyncio.CancelledError:
            pass
        except Exception as e:
            if not closed_confirmed and self.active_positions.get(sym) is pos_entry:
                keep_uncertain = True
                self.symbol_states[sym] = SniperState.EXIT_UNCERTAIN
                self._spawn_task(self.sync_live_exchange_positions(trigger="recovered_monitor_error"))
            self.append_log("CRITICAL", sym, f"[接管持仓监控异常] {sym} {type(e).__name__}: {str(e)[:120]}", mode="LIVE")
        finally:
            if closed_confirmed and not keep_uncertain and self.active_positions.get(sym) is pos_entry:
                self.active_positions.pop(sym, None)
                self.symbol_states[sym] = SniperState.IDLE

    async def sync_live_exchange_positions(self, trigger: str = "manual") -> Dict[str, Any]:
        """
        Synchronizes real OKX positions into active strategy trackers (`grid_trackers` / `active_positions`)
        and `exchange_live_positions` under per-symbol locks so restart/pause cycles never orphan real holdings
        and natural Maker TP / Conditional SL fills are always settled cleanly instead of wiped.
        """
        if self.is_guest_preview or self.risk_config.trading_mode != "LIVE":
            return {"ok": True, "synced_count": 0, "recovered_count": 0}

        _, follower_ex = self.get_leader_And_follower_cfg()
        taker_fee = float(follower_ex.get("taker_fee", 0.0005))
        maker_fee = float(follower_ex.get("maker_fee", 0.0002))

        # Reconcile pending Maker TP / Conditional SL fills FIRST so vanished positions book PnL truthfully!
        try:
            await self.poll_grid_protective_orders()
        except Exception:
            pass

        async with self._get_pos_sync_lock():
            fetch_started_mono = mono_ms()
            res = await self.executor.fetch_live_positions(follower_ex)
            if not res.get("ok"):
                return {"ok": False, "error": res.get("error", "OKX持仓同步失败")}

            self._last_exchange_pos_sync_mono = mono_ms()
            live_pos_mode = str(res.get("pos_mode") or "")
            if live_pos_mode in ("long_short_mode", "net_mode") and follower_ex.get("auth_status") == "VERIFIED":
                cur_msg = str(follower_ex.get("auth_message") or "")
                new_msg = cur_msg
                if live_pos_mode == "long_short_mode" and "单向买卖持仓" in cur_msg:
                    new_msg = cur_msg.replace("单向买卖持仓", "双向持仓")
                elif live_pos_mode == "net_mode" and "双向持仓" in cur_msg:
                    new_msg = cur_msg.replace("双向持仓", "单向买卖持仓")
                if new_msg != cur_msg:
                    follower_ex["auth_message"] = new_msg
                    ex_id = follower_ex.get("exchange_id", "okx")
                    if ex_id in self.exchanges:
                        self.exchanges[ex_id]["auth_message"] = new_msg
                    await asyncio.to_thread(
                        self.db.update_exchange_auth_status_sync,
                        ex_id,
                        str(follower_ex.get("auth_status") or "VERIFIED"),
                        new_msg,
                        float(follower_ex.get("account_equity_usdt") or 0.0),
                        self.user_id,
                    )
                    mode_cn = "双向持仓 (long_short_mode)" if live_pos_mode == "long_short_mode" else "单向买卖持仓 (net_mode)"
                    self.append_log("INFO", "SYSTEM", f"[OKX持仓模式自动同步] 检测到账户已切换为 {mode_cn}", mode="LIVE")

            live_rows = res.get("positions", [])
            next_ex_map: Dict[str, Dict[str, Any]] = {}
            recovered_syms: List[str] = []
            breached_recovery_exits: List[tuple[SymbolStrategy, LongShortGridTracker, dict]] = []
            state_changed = False

            for lp in live_rows:
                sym = lp["symbol"]
                side = lp["side"]
                key = f"{sym}:{side}"
                cfg = self.strategies.get(sym)
                prec = min(12, max(2, int(cfg.price_precision))) if cfg else 4
                entry_px = float(lp["entry_price"] or 0.0)
                mark_px = float(lp["mark_price"] or entry_px)
                upl_usdt = float(lp["upl_usdt"] or 0.0)
                lever = max(1, int(lp.get("leverage") or (cfg.leverage if cfg else 5)))
                lp_mgn_mode = str(lp.get("mgn_mode") or "cross")
                raw_ret = ((mark_px - entry_px) / entry_px) if (entry_px > 0 and side == "LONG") else (
                    ((entry_px - mark_px) / entry_px) if entry_px > 0 else 0.0
                )
                ll_rt_fee = taker_fee + (maker_fee if (cfg and cfg.use_post_only_tp) else taker_fee)

                pos_summary = {
                    "symbol": sym,
                    "inst_id": lp["inst_id"],
                    "side": side,
                    "qty": lp["qty"],
                    "contracts": lp["contracts"],
                    "ct_val": lp["ct_val"],
                    "notional_usdt": lp["notional_usdt"],
                    "margin_usdt": lp["margin_usdt"],
                    "leverage": lever,
                    "entry_price": entry_px,
                    "mark_price": mark_px,
                    "unrealized_usdt": upl_usdt,
                    "unrealized_net_pct": round(raw_ret - ll_rt_fee, 6),
                    "mgn_mode": lp_mgn_mode,
                    "c_time_ms": lp.get("c_time_ms", 0),
                    "managed_by_strategy": False,
                }
                next_ex_map[key] = pos_summary

                if not cfg or str(getattr(cfg, "exchange_id", "okx") or "okx").lower() != "okx":
                    continue

                async with self._get_symbol_exec_lock(sym):
                    if is_grid_strategy(cfg.strategy_type):
                        tracker = self.grid_trackers.get(sym)
                        if tracker is None:
                            tracker = LongShortGridTracker(sym, strategy_type=cfg.strategy_type)
                            self.grid_trackers[sym] = tracker
                            bbw_inf = self.gateway.get_volatility_regime(sym, cfg.bbw_timeframe)
                            tracker.sync_config(cfg, current_mid=mark_px or entry_px, bbw_info=bbw_inf)
                        eff_grid_rt_fee = self._get_grid_rt_fee(cfg, tracker.active_grid_mode, follower_ex)

                        matching_slots = [
                            lv
                            for lv in tracker.levels.values()
                            if lv.get("side") == side and lv.get("status") in ("ENTERING", "OPEN", "EXITING")
                        ]
                        if not matching_slots:
                            last_exit_m = float(getattr(self, "_last_symbol_exit_mono", {}).get((sym, side), 0.0) or 0.0)
                            if tracker.needs_post_cycle_flat_reconcile() or (
                                last_exit_m > 0.0
                                and (last_exit_m >= fetch_started_mono - 1500.0 or (mono_ms() - last_exit_m) < 6000.0)
                            ):
                                # Skip stale bulk-snapshot position right after a local close (prevents phantom re-adoption & double-loss!)
                                next_ex_map.pop(key, None)
                                continue
                            slot_id = tracker.recover_open_position(
                                side=side,
                                entry_price=entry_px,
                                filled_qty=lp["qty"],
                                contracts=lp["contracts"],
                                ct_val=lp["ct_val"],
                                cfg=cfg,
                                round_trip_fee=eff_grid_rt_fee,
                                mgn_mode=lp_mgn_mode,
                            )
                            lv = tracker.levels[slot_id]
                            gk = f"{sym}:{slot_id}"
                            # Protect recovered grid position on OKX immediately if not under kill switch!
                            sl_breached_on_recover = False
                            if not self.risk_config.kill_switch_active:
                                slot_tp_px = float(lv.get("tp_price") or 0.0) if tracker.should_place_maker_tp_for_slot(slot_id, cfg) else 0.0
                                slot_sl_px = float(lv.get("sl_price") or 0.0)
                                if (slot_tp_px > 0) or slot_sl_px > 0:
                                    await self.executor.place_protective_orders(
                                        cfg=cfg,
                                        side=side,
                                        qty=lp["qty"],
                                        tp_price=slot_tp_px,
                                        sl_price=slot_sl_px,
                                        exchange_cfg=follower_ex,
                                        contracts=lp["contracts"],
                                        ct_val=lp["ct_val"],
                                        order_key=gk,
                                        mgn_mode=lp_mgn_mode,
                                    )
                                    pstat = self.executor.get_slot_protective_status(gk)
                                    lv["maker_tp_order_id"] = pstat["tp_order_id"]
                                    lv["maker_tp_live"] = pstat["tp_is_live"]
                                    if pstat["tp_is_live"] and slot_tp_px > 0:
                                        lv["maker_tp_placed_price"] = slot_tp_px
                                    lv["cond_sl_algo_id"] = pstat["sl_order_id"]
                                    lv["cond_sl_live"] = pstat["sl_is_live"]
                                    sl_breached_on_recover = bool(pstat.get("sl_breached", False))
                            self.active_grid_positions[gk] = {
                                "symbol": sym,
                                "strategy_type": cfg.strategy_type,
                                "grid_mode": tracker.active_grid_mode,
                                "grid_slot_id": slot_id,
                                "mode": "LIVE",
                                "side": side,
                                "qty": lp["qty"],
                                "contracts": lp["contracts"],
                                "ct_val": lp["ct_val"],
                                "notional_usdt": lp["notional_usdt"],
                                "entry_price": entry_px,
                                "mark_price": mark_px,
                                "tp_price": lv["tp_price"],
                                "sl_price": lv["sl_price"],
                                "trail_stop_price": (
                                    tracker.long_trail_stop_price if side == "LONG" else tracker.short_trail_stop_price
                                ),
                                "maker_tp_live": bool(lv.get("maker_tp_live", False)),
                                "cond_sl_live": bool(lv.get("cond_sl_live", False)),
                                "opened_mono_ms": mono_ms(),
                                "unrealized_net_pct": round(raw_ret - eff_grid_rt_fee, 6),
                                "unrealized_usdt": upl_usdt,
                                "leverage": lever,
                                "mgn_mode": lp_mgn_mode,
                                "recovered": True,
                                "managed_by_strategy": True,
                            }
                            if sl_breached_on_recover and lv.get("status") == "OPEN":
                                lv["status"] = "EXITING"
                                breached_recovery_exits.append(
                                    (cfg, tracker, {**lv, "exit_reason": "GRID_SL_BREACHED", "target_price": mark_px or entry_px})
                                )
                                self.append_log(
                                    "CRITICAL",
                                    sym,
                                    f"[恢复持仓止损击穿] {sym} [{slot_id}] 接管挂止损时价格已穿破止损位，立即转入市价紧急止损",
                                    mode="LIVE",
                                )
                            recovered_syms.append(f"{sym}[{slot_id}]")
                            state_changed = True
                        else:
                            for lv in matching_slots:
                                lv["mgn_mode"] = lp_mgn_mode
                                gk = f"{sym}:{lv['slot_id']}"
                                if gk in self.active_grid_positions:
                                    gpos = self.active_grid_positions[gk]
                                    gpos["mark_price"] = mark_px
                                    gpos["mgn_mode"] = lp_mgn_mode
                                    if len(matching_slots) == 1:
                                        gpos["unrealized_usdt"] = upl_usdt
                                        gpos["notional_usdt"] = lp["notional_usdt"]
                                        if (lv.get("recovered") and not lv.get("restored_from_state")) or float(lv.get("entry_price") or 0.0) <= 0:
                                            gpos["contracts"] = lp["contracts"]
                                            gpos["qty"] = lp["qty"]
                                            gpos["entry_price"] = entry_px
                                            lv["contracts"] = lp["contracts"]
                                            lv["filled_qty"] = lp["qty"]
                                            lv["entry_price"] = entry_px
                                        elif (not lv.get("maker_tp_live")) and lp["contracts"] < float(lv.get("contracts") or 0.0):
                                            # Only clamp down when no live Maker TP partial fill is pending reconciliation!
                                            gpos["contracts"] = lp["contracts"]
                                            gpos["qty"] = lp["qty"]
                                            lv["contracts"] = lp["contracts"]
                                            lv["filled_qty"] = lp["qty"]
                            # Multi-slot aggregate contract reconciliation (guarded against fresh fills & transient 50ms races)
                            if len(matching_slots) >= 1 and all(s.get("status") == "OPEN" for s in matching_slots):
                                if not hasattr(self, "_pos_deficit_streak"):
                                    self._pos_deficit_streak: Dict[str, int] = {}
                                now_sync_m = mono_ms()
                                all_settled_age = all(
                                    (now_sync_m - float(s.get("opened_mono_ms") or 0.0)) >= 8000.0
                                    for s in matching_slots
                                )
                                spec_sym = resolve_okx_spec(sym)
                                lot_sz_val = max(1e-8, float(spec_sym.get("lotSz") or 0.01))
                                min_sz_val = max(lot_sz_val, float(spec_sym.get("minSz") or lot_sz_val))
                                ct_val_live = float(lp["ct_val"] or spec_sym.get("ctVal") or 1.0)
                                local_ct_sum = sum(float(s.get("contracts") or 0.0) for s in matching_slots)
                                ex_ct = float(lp["contracts"] or 0.0)
                                if all_settled_age and ex_ct >= local_ct_sum + lot_sz_val:
                                    self._pos_deficit_streak.pop(key, None)
                                    _, q_diff_ct = quantize_decimal_step(
                                        ex_ct - local_ct_sum, str(spec_sym.get("lotSz_str") or "1"), rounding="down"
                                    )
                                    if q_diff_ct >= min_sz_val:
                                        diff_qty = q_diff_ct * ct_val_live
                                        rec_sid = tracker.recover_open_position(
                                            side=side,
                                            entry_price=entry_px,
                                            filled_qty=diff_qty,
                                            contracts=q_diff_ct,
                                            ct_val=ct_val_live,
                                            cfg=cfg,
                                            round_trip_fee=eff_grid_rt_fee,
                                            mgn_mode=lp_mgn_mode,
                                        )
                                        rec_lv = tracker.levels[rec_sid]
                                        rec_gk = f"{sym}:{rec_sid}"
                                        if not self.risk_config.kill_switch_active:
                                            r_tp_px = (
                                                float(rec_lv.get("tp_price") or 0.0)
                                                if tracker.should_place_maker_tp_for_slot(rec_sid, cfg)
                                                else 0.0
                                            )
                                            r_sl_px = float(rec_lv.get("sl_price") or 0.0)
                                            if r_tp_px > 0 or r_sl_px > 0:
                                                await self.executor.place_protective_orders(
                                                    cfg=cfg,
                                                    side=side,
                                                    qty=diff_qty,
                                                    tp_price=r_tp_px,
                                                    sl_price=r_sl_px,
                                                    exchange_cfg=follower_ex,
                                                    contracts=q_diff_ct,
                                                    ct_val=ct_val_live,
                                                    order_key=rec_gk,
                                                    mgn_mode=lp_mgn_mode,
                                                )
                                                rpstat = self.executor.get_slot_protective_status(rec_gk)
                                                rec_lv["maker_tp_order_id"] = rpstat["tp_order_id"]
                                                rec_lv["maker_tp_live"] = rpstat["tp_is_live"]
                                                if rpstat["tp_is_live"] and r_tp_px > 0:
                                                    rec_lv["maker_tp_placed_price"] = r_tp_px
                                                rec_lv["cond_sl_algo_id"] = rpstat["sl_order_id"]
                                                rec_lv["cond_sl_live"] = rpstat["sl_is_live"]
                                        self.active_grid_positions[rec_gk] = {
                                            "symbol": sym,
                                            "strategy_type": cfg.strategy_type,
                                            "grid_mode": tracker.active_grid_mode,
                                            "grid_slot_id": rec_sid,
                                            "mode": "LIVE",
                                            "side": side,
                                            "qty": diff_qty,
                                            "contracts": q_diff_ct,
                                            "ct_val": ct_val_live,
                                            "notional_usdt": round(diff_qty * (mark_px or entry_px), 2),
                                            "entry_price": entry_px,
                                            "mark_price": mark_px,
                                            "tp_price": rec_lv["tp_price"],
                                            "sl_price": rec_lv["sl_price"],
                                            "trail_stop_price": (
                                                tracker.long_trail_stop_price if side == "LONG" else tracker.short_trail_stop_price
                                            ),
                                            "maker_tp_live": bool(rec_lv.get("maker_tp_live", False)),
                                            "cond_sl_live": bool(rec_lv.get("cond_sl_live", False)),
                                            "opened_mono_ms": now_sync_m,
                                            "unrealized_net_pct": round(raw_ret - eff_grid_rt_fee, 6),
                                            "unrealized_usdt": 0.0,
                                            "leverage": lever,
                                            "mgn_mode": lp_mgn_mode,
                                            "recovered": True,
                                            "managed_by_strategy": True,
                                        }
                                        recovered_syms.append(f"{sym}[{rec_sid}+差额{q_diff_ct:g}张]")
                                        state_changed = True
                                elif len(matching_slots) >= 2 and all_settled_age and ex_ct <= local_ct_sum - lot_sz_val:
                                    streak = int(self._pos_deficit_streak.get(key, 0)) + 1
                                    self._pos_deficit_streak[key] = streak
                                    if streak >= 2:
                                        self._pos_deficit_streak.pop(key, None)
                                        rem_def = local_ct_sum - ex_ct
                                        # Trim non-Maker-TP / ephemeral slots first so resting Maker TPs stay intact
                                        trim_order = sorted(
                                            matching_slots,
                                            key=lambda s: (
                                                0 if s.get("ephemeral_recovered") else 1,
                                                0 if not s.get("maker_tp_live") else 1,
                                                -int(s.get("level_idx") or 0),
                                            ),
                                        )
                                        for t_lv in trim_order:
                                            if rem_def < lot_sz_val * 0.5:
                                                break
                                            t_sid = str(t_lv["slot_id"])
                                            t_gk = f"{sym}:{t_sid}"
                                            t_ct = float(t_lv.get("contracts") or 0.0)
                                            if t_ct <= rem_def + lot_sz_val * 0.5:
                                                await self.executor.cancel_slot_protective_orders(
                                                    sym, t_gk, exchange_cfg=follower_ex, cancel_tp=True, cancel_sl=True
                                                )
                                                tracker.clear_external_exit(t_sid)
                                                self.active_grid_positions.pop(t_gk, None)
                                                rem_def -= t_ct
                                                state_changed = True
                                                self.append_log(
                                                    "WARN",
                                                    sym,
                                                    f"[多槽持仓对账收敛] {sym} [{t_sid}] 本地张数总和超出 OKX 实盘持仓，已清理冗余槽位 ({t_ct:g}张)",
                                                    mode="LIVE",
                                                )
                                            elif not t_lv.get("maker_tp_live"):
                                                _, new_t_ct = quantize_decimal_step(
                                                    max(0.0, t_ct - rem_def),
                                                    str(spec_sym.get("lotSz_str") or "1"),
                                                    rounding="down",
                                                )
                                                if new_t_ct >= min_sz_val:
                                                    t_lv["contracts"] = new_t_ct
                                                    t_lv["filled_qty"] = new_t_ct * ct_val_live
                                                    if t_gk in self.active_grid_positions:
                                                        self.active_grid_positions[t_gk]["contracts"] = new_t_ct
                                                        self.active_grid_positions[t_gk]["qty"] = new_t_ct * ct_val_live
                                                    if t_lv.get("cond_sl_live"):
                                                        t_lv["sl_needs_amend"] = True
                                                    rem_def = 0.0
                                                    state_changed = True
                                else:
                                    self._pos_deficit_streak.pop(key, None)
                        pos_summary["managed_by_strategy"] = True

                    elif cfg.strategy_type == "LEAD_LAG":
                        if sym in self.active_positions and self.active_positions[sym].get("side") == side:
                            ap = self.active_positions[sym]
                            ap["mark_price"] = mark_px
                            ap["unrealized_usdt"] = upl_usdt
                            ap["notional_usdt"] = lp["notional_usdt"]
                            ap["mgn_mode"] = lp_mgn_mode
                            pos_summary["managed_by_strategy"] = True
                        elif self.symbol_states.get(sym, SniperState.IDLE) == SniperState.IDLE:
                            tp_px = round(
                                entry_px * (1.0 + cfg.take_profit_pct + ll_rt_fee)
                                if side == "LONG"
                                else entry_px * max(0.05, 1.0 - cfg.take_profit_pct - ll_rt_fee),
                                prec,
                            )
                            sl_px = round(
                                entry_px * max(0.05, 1.0 - cfg.stop_loss_pct)
                                if side == "LONG"
                                else entry_px * (1.0 + cfg.stop_loss_pct),
                                prec,
                            )
                            self.symbol_states[sym] = SniperState.HOLDING
                            pos_rec = {
                                "symbol": sym,
                                "strategy_type": "LEAD_LAG",
                                "mode": "LIVE",
                                "side": side,
                                "qty": lp["qty"],
                                "contracts": lp["contracts"],
                                "ct_val": lp["ct_val"],
                                "notional_usdt": lp["notional_usdt"],
                                "entry_price": entry_px,
                                "mark_price": mark_px,
                                "tp_price": tp_px,
                                "sl_price": sl_px,
                                "opened_mono_ms": mono_ms(),
                                "peak_net_pct": max(0.0, raw_ret - ll_rt_fee),
                                "unrealized_net_pct": round(raw_ret - ll_rt_fee, 6),
                                "unrealized_usdt": upl_usdt,
                                "leverage": lever,
                                "mgn_mode": lp_mgn_mode,
                                "recovered": True,
                                "managed_by_strategy": True,
                            }
                            self.active_positions[sym] = pos_rec
                            self._spawn_task(self._monitor_recovered_lead_lag_position(cfg, pos_rec))
                            recovered_syms.append(f"{sym}[狙击]")
                            state_changed = True
                            pos_summary["managed_by_strategy"] = True

            # Reconcile & clear stale local LIVE slots whose OKX position no longer exists (lock-protected!)
            now_m = mono_ms()
            uncertain_fill_cache: Dict[Tuple[str, str], Dict[str, Any]] = {}
            for gk, gpos in list(self.active_grid_positions.items()):
                if gpos.get("mode") != "LIVE":
                    continue
                key = f"{gpos['symbol']}:{gpos['side']}"
                if key not in next_ex_map:
                    sym = gpos["symbol"]
                    slot_id = gpos.get("grid_slot_id", "")
                    cfg = self.strategies.get(sym)
                    tracker = self.grid_trackers.get(sym)
                    if not tracker:
                        continue
                    async with self._get_symbol_exec_lock(sym):
                        lv = tracker.levels.get(slot_id)
                        age_ms = now_m - float(gpos.get("opened_mono_ms") or 0.0)
                        if lv and lv.get("status") == "OPEN" and (
                            gpos.get("recovered")
                            or gpos.get("restored_from_state")
                            or bool(lv.get("uncertain_exit_reason"))
                            or age_ms > 8000.0
                        ):
                            # Synchronously check protective orders BEFORE wiping so filled TP/SL books PnL & updates risk breakers!
                            c_info = await self.executor.cancel_slot_protective_orders(
                                sym,
                                gk,
                                exchange_cfg=follower_ex,
                                cancel_tp=True,
                                cancel_sl=True,
                                expected_contracts=float(lv.get("contracts") or 0.0),
                            )
                            if cfg and c_info.get("tp_fully_filled"):
                                avg_px = float(c_info.get("tp_avg_px") or lv.get("tp_price") or lv.get("entry_price") or 0.0)
                                self._finalize_grid_slot_trade(
                                    cfg=cfg,
                                    tracker=tracker,
                                    lv=dict(lv),
                                    exit_avg=avg_px,
                                    is_maker=True,
                                    exit_reason=tracker.get_maker_tp_exit_reason(lv),
                                    order_id=c_info.get("tp_order_id") or "maker-tp",
                                    latency_ms=0.0,
                                    exec_mode="LIVE",
                                    actual_exit_fee_usdt=float(c_info.get("tp_fee_usdt") or 0.0),
                                )
                                state_changed = True
                            elif cfg and c_info.get("sl_already_filled"):
                                avg_px = float(c_info.get("sl_avg_px") or lv.get("sl_price") or lv.get("entry_price") or 0.0)
                                self._finalize_grid_slot_trade(
                                    cfg=cfg,
                                    tracker=tracker,
                                    lv=dict(lv),
                                    exit_avg=avg_px,
                                    is_maker=False,
                                    exit_reason=tracker.get_cond_sl_exit_reason(lv),
                                    order_id=c_info.get("sl_order_id") or "cond-sl",
                                    latency_ms=0.0,
                                    exec_mode="LIVE",
                                    actual_exit_fee_usdt=float(c_info.get("sl_fee_usdt") or 0.0),
                                )
                                state_changed = True
                            elif c_info.get("reconcile_uncertain"):
                                # Never wipe slot PnL or orphan live protective orders when OKX query failed transiently!
                                self.append_log(
                                    "WARN",
                                    sym,
                                    f"[持仓对账延后] {sym} [{slot_id}] 保护单终态查询未决，保留槽位待下轮对账重试",
                                    mode="LIVE",
                                )
                            elif cfg and lv.get("uncertain_exit_reason"):
                                u_side = str(lv.get("side") or gpos.get("side") or "LONG")
                                u_reason = str(lv.get("uncertain_exit_reason") or "GRID_SL")
                                u_cache_key = (sym, u_side)
                                if u_cache_key not in uncertain_fill_cache:
                                    peer_u_qty = sum(
                                        max(0.0, float(slv.get("filled_qty") or 0.0))
                                        for slv in tracker.levels.values()
                                        if slv.get("side") == u_side
                                        and slv.get("status") == "OPEN"
                                        and bool(slv.get("uncertain_exit_reason"))
                                    )
                                    fq_u = await self.executor.fetch_recent_close_fill(sym, u_side, follower_ex)
                                    fq_u["_peer_qty_sum"] = max(1e-12, peer_u_qty)
                                    uncertain_fill_cache[u_cache_key] = fq_u
                                fq_info = uncertain_fill_cache[u_cache_key]
                                exit_px_u = float(
                                    fq_info.get("avg_px")
                                    or lv.get("uncertain_exit_px")
                                    or gpos.get("mark_price")
                                    or lv.get("entry_price")
                                    or 0.0
                                )
                                ord_id_u = str(fq_info.get("ord_id") or f"uncertain-settled-{wall_ms()}")
                                tot_fee_u = float(fq_info.get("fee_usdt") or 0.0)
                                slot_q_u = max(0.0, float(lv.get("filled_qty") or 0.0))
                                share_u = min(1.0, slot_q_u / max(1e-12, float(fq_info.get("_peer_qty_sum") or slot_q_u or 1.0)))
                                self._finalize_grid_slot_trade(
                                    cfg=cfg,
                                    tracker=tracker,
                                    lv=dict(lv),
                                    exit_avg=exit_px_u,
                                    is_maker=bool(fq_info.get("is_maker", False)),
                                    exit_reason=u_reason,
                                    order_id=ord_id_u,
                                    latency_ms=0.0,
                                    exec_mode="LIVE",
                                    actual_exit_fee_usdt=(tot_fee_u * share_u) if tot_fee_u > 0 else 0.0,
                                )
                                state_changed = True
                            else:
                                tracker.clear_external_exit(slot_id)
                                self.active_grid_positions.pop(gk, None)
                                state_changed = True

            for sym, ap in list(self.active_positions.items()):
                if ap.get("mode") == "LIVE" and (
                    ap.get("recovered") or self.symbol_states.get(sym) == SniperState.EXIT_UNCERTAIN
                ):
                    key = f"{sym}:{ap['side']}"
                    if key not in next_ex_map and (now_m - float(ap.get("opened_mono_ms") or 0.0) > 8000.0):
                        async with self._get_symbol_exec_lock(sym):
                            self.active_positions.pop(sym, None)
                            if self.symbol_states.get(sym) in (SniperState.HOLDING, SniperState.EXIT_UNCERTAIN):
                                self.symbol_states[sym] = SniperState.IDLE
                            state_changed = True

            # Release any EXIT_UNCERTAIN symbol that OKX confirms has zero open positions
            for sym, st in list(self.symbol_states.items()):
                if st == SniperState.EXIT_UNCERTAIN and not any(k.startswith(f"{sym}:") for k in next_ex_map):
                    self.active_positions.pop(sym, None)
                    self.symbol_states[sym] = SniperState.IDLE
                    state_changed = True

            # Clean stale SQLite positions rows that are closed on OKX
            if trigger in ("startup", "manual", "resume"):
                for db_pos in self.db.load_open_positions_sync(user_id=self.user_id):
                    db_key = f"{db_pos['symbol']}:{db_pos['side']}"
                    if db_key not in next_ex_map:
                        self.db.upsert_position_async(
                            db_pos["symbol"],
                            db_pos["exchange_id"],
                            db_pos["side"],
                            0.0,
                            float(db_pos.get("entry_price") or 0.0),
                            "",
                            "",
                            "CLOSED",
                            int(db_pos.get("opened_at_ms") or 0),
                            user_id=self.user_id,
                        )

            prev_ex_keys = set(self.exchange_live_positions.keys())
            self.exchange_live_positions = next_ex_map
            # Prune uncertain grid notional ONLY for slots no longer actively ENTERING/EXITING
            for uk in list(self._uncertain_grid_notional.keys()):
                u_sym, _, u_sid = uk.partition(":")
                u_trk = self.grid_trackers.get(u_sym)
                u_lv = u_trk.levels.get(u_sid) if u_trk else None
                if not u_lv or u_lv.get("status") not in ("ENTERING", "EXITING"):
                    self._uncertain_grid_notional.pop(uk, None)
            for br_cfg, br_trk, br_item in breached_recovery_exits:
                self._spawn_task(self._run_grid_exit(br_cfg, br_trk, br_item, "LIVE"))
            if state_changed:
                self._save_open_strategy_state()
            elif trigger == "manual" or prev_ex_keys != set(next_ex_map.keys()):
                self._bump_state_rev()
            if recovered_syms:
                self.append_log(
                    "FILL",
                    "SYNC",
                    f"[持仓识别恢复] 已自动接管交易所 {len(recovered_syms)} 个在途持仓并恢复止盈/止损监控: {', '.join(recovered_syms[:8])}{' 等' if len(recovered_syms) > 8 else ''}",
                    mode="LIVE",
                )

            return {
                "ok": True,
                "synced_count": len(next_ex_map),
                "recovered_count": len(recovered_syms),
                "recovered": recovered_syms,
            }

    async def manual_close_position(self, symbol: str, side: str, slot_id: Optional[str] = None) -> Dict[str, Any]:
        """
        Closes a specific strategy slot (without liquidating sibling slots) or whole exchange position:
        1) Cancels & reconciles protective orders FIRST so OKX releases locked availPos (preventing 51169 blocks).
        2) Records every closed slot / position into `trade_logs` (`MANUAL_CLOSE`) & stats immediately.
        3) Applies a 3-minute manual-close cooldown (and recenters flat grid) so the running grid strategy
           NEVER immediately re-opens the exact same slot 1 second later!
        """
        if self.is_guest_preview:
            return {"ok": False, "message": "游客预览模式不可操作实盘持仓"}

        symbol = canonicalize_unified_symbol(symbol)
        leader_ex, _ = self.get_leader_And_follower_cfg()
        follower_ex = self.get_execution_exchange_cfg(self.strategies.get(symbol))
        sym_ex_id = str(follower_ex.get("exchange_id", "okx") or "okx").lower()
        is_non_okx_route = is_usd_equity_symbol(symbol, sym_ex_id) or sym_ex_id != "okx"
        cur_mode = self.risk_config.trading_mode
        use_live_okx = (cur_mode == "LIVE") and (not is_non_okx_route)
        manual_cd_ms = 180_000.0  # 3-minute anti-reopen cooldown after manual close

        m_state = self.math_states.get(symbol)
        f_book = m_state.latest_follower if m_state else None
        live_mid = float(f_book.mid) if (f_book and f_book.mid > 0) else 0.0
        live_exit_ref = (
            (float(f_book.bid) if side == "LONG" else float(f_book.ask))
            if (f_book and f_book.bid > 0 and f_book.ask > 0)
            else live_mid
        )

        async with self._get_symbol_exec_lock(symbol):
            tracker = self.grid_trackers.get(symbol)
            cfg = self.strategies.get(symbol)
            same_side_open = (
                [
                    lv
                    for lv in tracker.levels.values()
                    if lv.get("side") == side and lv.get("status") in ("OPEN", "EXITING")
                ]
                if tracker
                else []
            )
            single_slot_partial = (
                bool(slot_id)
                and tracker is not None
                and slot_id in tracker.levels
                and tracker.levels[slot_id].get("side") == side
                and tracker.levels[slot_id].get("status") in ("OPEN", "EXITING")
                and len(same_side_open) > 1
            )
            ex_pos_meta = dict(self.exchange_live_positions.get(f"{symbol}:{side}", {}) or {})
            real_mgn_mode = str(ex_pos_meta.get("mgn_mode") or "cross")
            if live_exit_ref <= 0:
                live_exit_ref = float(ex_pos_meta.get("mark_price") or ex_pos_meta.get("entry_price") or 0.0)

            target_slots: List[dict] = []
            if tracker:
                if single_slot_partial and slot_id:
                    target_slots = [tracker.levels[slot_id]]
                else:
                    target_slots = list(same_side_open)

            # 1) Reconcile & cancel protective orders BEFORE executing market close (unlocks OKX availPos!)
            remaining_slots: List[dict] = []
            already_settled_cnt = 0
            if use_live_okx and tracker and cfg is not None and target_slots:
                for lv in target_slots:
                    sid = str(lv["slot_id"])
                    gk = f"{symbol}:{sid}"
                    slot_ct = float(lv.get("contracts") or 0.0)
                    slot_ct_val = float(lv.get("ct_val") or 1.0)
                    c_info = await self.executor.cancel_slot_protective_orders(
                        symbol=symbol,
                        slot_key=gk,
                        exchange_cfg=follower_ex,
                        cancel_tp=True,
                        cancel_sl=True,
                        expected_contracts=slot_ct,
                    )
                    if c_info.get("tp_fully_filled"):
                        avg_px = float(c_info.get("tp_avg_px") or lv.get("tp_price") or lv.get("entry_price") or live_exit_ref)
                        self._finalize_grid_slot_trade(
                            cfg=cfg,
                            tracker=tracker,
                            lv=dict(lv),
                            exit_avg=avg_px,
                            is_maker=True,
                            exit_reason=tracker.get_maker_tp_exit_reason(lv),
                            order_id=c_info.get("tp_order_id") or "maker-tp",
                            latency_ms=0.0,
                            exec_mode="LIVE",
                            actual_exit_fee_usdt=float(c_info.get("tp_fee_usdt") or 0.0),
                        )
                        already_settled_cnt += 1
                    elif c_info.get("sl_already_filled"):
                        avg_px = float(c_info.get("sl_avg_px") or lv.get("sl_price") or lv.get("entry_price") or live_exit_ref)
                        self._finalize_grid_slot_trade(
                            cfg=cfg,
                            tracker=tracker,
                            lv=dict(lv),
                            exit_avg=avg_px,
                            is_maker=False,
                            exit_reason=tracker.get_cond_sl_exit_reason(lv),
                            order_id=c_info.get("sl_order_id") or "cond-sl",
                            latency_ms=0.0,
                            exec_mode="LIVE",
                            actual_exit_fee_usdt=float(c_info.get("sl_fee_usdt") or 0.0),
                        )
                        already_settled_cnt += 1
                    elif c_info.get("reconcile_uncertain"):
                        return {"ok": False, "message": f"{symbol} [{sid}] 交易所保护单状态未确认，请稍后重试防重复平仓"}
                    else:
                        prev_p_ct = float(lv.get("partial_maker_ct") or 0.0)
                        prev_p_px = float(lv.get("partial_maker_px") or 0.0)
                        now_p_ct = float(c_info.get("tp_filled_ct") or 0.0)
                        now_p_px = float(c_info.get("tp_avg_px") or 0.0)
                        partial_ct = prev_p_ct + now_p_ct
                        partial_px = (
                            (prev_p_ct * prev_p_px + now_p_ct * now_p_px) / partial_ct
                            if (partial_ct > 0 and prev_p_ct > 0 and now_p_ct > 0)
                            else (now_p_px or prev_p_px)
                        )
                        rem_ct = float(max(Decimal("0"), Decimal(str(max(0.0, slot_ct))) - Decimal(str(max(0.0, now_p_ct)))))
                        if slot_ct > 0 and rem_ct <= 0.0:
                            avg_px = float(partial_px or lv.get("tp_price") or lv.get("entry_price") or live_exit_ref)
                            self._finalize_grid_slot_trade(
                                cfg=cfg,
                                tracker=tracker,
                                lv=dict(lv),
                                exit_avg=avg_px,
                                is_maker=True,
                                exit_reason=tracker.get_maker_tp_exit_reason(lv),
                                order_id=c_info.get("tp_order_id") or "maker-tp",
                                latency_ms=0.0,
                                exec_mode="LIVE",
                                actual_exit_fee_usdt=float(c_info.get("tp_fee_usdt") or 0.0),
                            )
                            already_settled_cnt += 1
                        else:
                            item_copy = dict(lv)
                            item_copy["_partial_maker_ct"] = partial_ct
                            item_copy["_partial_maker_px"] = partial_px
                            item_copy["_partial_maker_fee"] = float(c_info.get("tp_fee_usdt") or 0.0)
                            item_copy["_rem_contracts"] = rem_ct if slot_ct > 0 else 0.0
                            item_copy["_rem_qty"] = (
                                rem_ct * slot_ct_val if (slot_ct > 0 and slot_ct_val > 0) else float(lv.get("filled_qty") or 0.0)
                            )
                            remaining_slots.append(item_copy)
            else:
                for lv in target_slots:
                    sid = str(lv["slot_id"])
                    gk = f"{symbol}:{sid}"
                    self.executor._active_maker_tp_orders.pop(gk, None)
                    self.executor._active_cond_sl_orders.pop(gk, None)
                    item_copy = dict(lv)
                    item_copy["_partial_maker_ct"] = 0.0
                    item_copy["_partial_maker_px"] = 0.0
                    item_copy["_partial_maker_fee"] = 0.0
                    item_copy["_rem_contracts"] = float(lv.get("contracts") or 0.0)
                    item_copy["_rem_qty"] = float(lv.get("filled_qty") or 0.0)
                    remaining_slots.append(item_copy)

            # 2) Execute the actual exchange close and record EVERY closed slot / position into trade_logs!
            now_m = mono_ms()
            if remaining_slots and tracker and cfg is not None:
                total_qty = sum(max(0.0, float(it.get("_rem_qty") or 0.0)) for it in remaining_slots)
                total_contracts = float(
                    sum((Decimal(str(max(0.0, float(it.get("_rem_contracts") or 0.0)))) for it in remaining_slots), Decimal("0"))
                )
                ct_val = float(remaining_slots[0].get("ct_val") or 1.0)
                eff_mgn = str(remaining_slots[0].get("mgn_mode") or real_mgn_mode)
                ref_px = live_exit_ref or float(remaining_slots[0].get("entry_price") or 0.0)

                if use_live_okx:
                    exit_res = await self.executor.execute_exit_with_retry(
                        cfg=cfg,
                        side=side,
                        qty=total_qty,
                        exit_reason="MANUAL_CLOSE",
                        tp_price=ref_px,
                        exchange_cfg=follower_ex,
                        contracts=total_contracts or None,
                        ct_val=ct_val or None,
                        order_key=f"{symbol}:{slot_id}" if single_slot_partial else f"{symbol}:__manual__",
                        allow_close_position_fallback=(not single_slot_partial),
                        mgn_mode=eff_mgn,
                    )
                    if exit_res.status == "UNCERTAIN":
                        return {"ok": False, "message": f"手动平仓未确认: {exit_res.raw_msg}"}
                    fill_avg = float(exit_res.avg_price or ref_px)
                    fill_oid = str(exit_res.order_id or f"manual-{wall_ms()}")
                    fill_lat = float(exit_res.latency_ms or 0.0)
                    fill_fee_total = float(exit_res.fee_usdt or 0.0)
                else:
                    fill_avg = ref_px
                    fill_oid = f"sim-manual-{wall_ms()}"
                    fill_lat = 0.0
                    fill_fee_total = 0.0

                total_rem_notional = sum(
                    max(0.0, float(it.get("_rem_qty") or 0.0)) * max(1e-12, fill_avg) for it in remaining_slots
                )
                for it in remaining_slots:
                    p_ct = float(it.get("_partial_maker_ct") or 0.0)
                    p_px = float(it.get("_partial_maker_px") or 0.0)
                    p_fee = float(it.get("_partial_maker_fee") or 0.0)
                    r_ct = float(it.get("_rem_contracts") or 0.0)
                    r_qty = float(it.get("_rem_qty") or 0.0)
                    slot_ct_tot = p_ct + r_ct
                    if p_ct > 0 and p_px > 0 and slot_ct_tot > 0:
                        blended_px = (p_ct * p_px + r_ct * fill_avg) / slot_ct_tot
                        maker_frac = p_ct / slot_ct_tot
                    else:
                        blended_px = fill_avg
                        maker_frac = 0.0
                    share_fee = (
                        fill_fee_total * ((r_qty * fill_avg) / total_rem_notional)
                        if (fill_fee_total > 0 and total_rem_notional > 0)
                        else 0.0
                    )
                    self._finalize_grid_slot_trade(
                        cfg=cfg,
                        tracker=tracker,
                        lv=it,
                        exit_avg=blended_px,
                        is_maker=False,
                        exit_reason="MANUAL_CLOSE",
                        order_id=fill_oid,
                        latency_ms=fill_lat,
                        exec_mode=cur_mode,
                        maker_fraction=maker_frac,
                        actual_exit_fee_usdt=p_fee + share_fee,
                    )

                # Apply 3-minute anti-reopen cooldown (and recenter flat grid) so it NEVER pops right back up!
                now_after = mono_ms()
                if single_slot_partial and slot_id and slot_id in tracker.levels:
                    lv_closed = tracker.levels[slot_id]
                    lv_closed["armed"] = False
                    lv_closed["cooldown_until_mono"] = max(float(lv_closed.get("cooldown_until_mono") or 0.0), now_after + manual_cd_ms)
                    res = {
                        "ok": True,
                        "message": f"{symbol} [{slot_id}] 已手动平仓并记入历史明细（该格暂停重开 3 分钟）",
                    }
                else:
                    if tracker.active_grid_mode == "REVERSE_OSCILLATING":
                        if not tracker._has_active_slots():
                            if cfg.strategy_type == "MANUAL_DIR_GRID":
                                if not use_live_okx:
                                    tracker.pause_to_standby(outcome="MANUAL_STANDBY", current_mid=live_mid, cfg=cfg)
                                    self._sync_manual_dir_paused_state(cfg, tracker)
                                else:
                                    tracker.strategy.last_cycle_outcome = "MANUAL_STANDBY"
                                    tracker.strategy.restart_reason = "MANUAL_STANDBY"
                                    tracker.strategy.cycle_phase = "PENDING_RECONCILE"
                                    tracker.strategy.needs_flat_reconcile = True
                                    tracker.strategy.reconcile_verified = False
                                    if sym not in self._flat_reconcile_inflight:
                                        self._flat_reconcile_inflight.add(sym)
                                        self._spawn_task(self._run_symbol_flat_reconcile(cfg, tracker, cur_mode))
                            else:
                                if not use_live_okx:
                                    tracker.mark_reconcile_verified_clean()
                                tracker.strategy.restart_cooldown_until_mono = max(
                                    float(getattr(tracker.strategy, "restart_cooldown_until_mono", 0.0)),
                                    now_after + manual_cd_ms,
                                )
                                tracker.strategy.cycle_phase = "COOLDOWN" if not use_live_okx else tracker.strategy.cycle_phase
                                tracker.strategy.restart_reason = "TP_COOLDOWN"
                    else:
                        if not tracker._has_active_slots() and live_mid > 0:
                            tracker.recenter(live_mid, cfg)
                    if cfg.strategy_type != "MANUAL_DIR_GRID":
                        tracker._post_sl_cooldown_until_mono = max(
                            float(tracker._post_sl_cooldown_until_mono or 0.0),
                            now_after + manual_cd_ms,
                        )
                    self.exchange_live_positions.pop(f"{symbol}:{side}", None)
                    close_suffix = (
                        "（已暂停待命，等待手动点击开多/开空）"
                        if cfg.strategy_type == "MANUAL_DIR_GRID"
                        else "（该标的暂停新开仓 3 分钟）"
                    )
                    res = {
                        "ok": True,
                        "message": f"{symbol} ({'多' if side == 'LONG' else '空'}) 已手动平仓并记入历史明细{close_suffix}",
                    }
            elif already_settled_cnt > 0:
                now_after = mono_ms()
                if tracker:
                    tracker._post_sl_cooldown_until_mono = max(
                        float(tracker._post_sl_cooldown_until_mono or 0.0),
                        now_after + manual_cd_ms,
                    )
                res = {
                    "ok": True,
                    "message": f"{symbol} 保护单已成交并已记入历史成交明细（该标的暂停新开仓 3 分钟）",
                }
            else:
                # Non-grid (LEAD_LAG or unmanaged exchange position) full market close
                if use_live_okx:
                    res = await self.executor.close_exchange_position(
                        symbol=symbol, side=side, mgn_mode=real_mgn_mode, exchange_cfg=follower_ex
                    )
                    if not res.get("ok"):
                        return res
                else:
                    self.executor.clear_tracked_symbol_orders(symbol)
                    res = {"ok": True, "message": f"模拟持仓 {symbol} ({side}) 已平仓"}

                ap = self.active_positions.get(symbol)
                entry_px = float((ap or ex_pos_meta).get("entry_price") or 0.0)
                qty_closed = float((ap or ex_pos_meta).get("qty") or 0.0)
                exit_px = live_exit_ref or float((ap or ex_pos_meta).get("mark_price") or entry_px)
                if entry_px > 0 and qty_closed > 0 and exit_px > 0:
                    taker_fee = float(follower_ex.get("taker_fee", 0.0005))
                    gross_pnl = (exit_px - entry_px) * qty_closed if side == "LONG" else (entry_px - exit_px) * qty_closed
                    total_fee = (entry_px + exit_px) * qty_closed * taker_fee
                    net_pnl = gross_pnl - total_fee
                    now_time_str = now_utc_time_ms_str()
                    now_wall = wall_ms()
                    tr_rec = {
                        "time": now_time_str,
                        "symbol": symbol,
                        "strategy_type": cfg.strategy_type if cfg else "LEAD_LAG",
                        "leader_ex": leader_ex["exchange_id"],
                        "follower_ex": follower_ex["exchange_id"],
                        "side": side,
                        "trading_mode": cur_mode,
                        "order_id": f"manual-{symbol}-{now_wall}",
                        "exit_order_type": "TAKER_IOC",
                        "leader_jump_pct": 0.0,
                        "follower_lag_pct": 0.0,
                        "expected_net_pct": 0.0,
                        "actual_slippage_pct": 0.0,
                        "beta_est": 1.0,
                        "leader_snapshot_price": entry_px,
                        "follower_snapshot_price": entry_px,
                        "reservation_price": exit_px,
                        "entry_price": entry_px,
                        "exit_price": exit_px,
                        "filled_qty": qty_closed,
                        "gross_pnl_usdt": round(gross_pnl, 4),
                        "fee_usdt": round(total_fee, 4),
                        "net_pnl_usdt": round(net_pnl, 4),
                        "signal_ts_ms": now_wall,
                        "submit_ts_ms": now_wall,
                        "ack_ts_ms": now_wall,
                        "signal_to_fill_ms": 0.0,
                        "hold_duration_ms": int(max(1.0, now_m - float((ap or {}).get("opened_mono_ms") or now_m))),
                        "exit_reason": "MANUAL_CLOSE",
                    }
                    if not self.is_guest_preview:
                        self.db.record_trade_async(tr_rec, user_id=self.user_id)
                    self._accumulate_trade_into_stats(tr_rec, is_historical=False, mode_override=cur_mode)

                self.exchange_live_positions.pop(f"{symbol}:{side}", None)
                if not hasattr(self, "_last_symbol_exit_mono"):
                    self._last_symbol_exit_mono: Dict[Tuple[str, str], float] = {}
                self._last_symbol_exit_mono[(symbol, side)] = mono_ms()
                if ap and ap.get("side") == side:
                    self.active_positions.pop(symbol, None)
                    self.symbol_states[symbol] = SniperState.IDLE
                    ev = self.book_events.get(symbol)
                    if ev:
                        ev.set()
                    if not self.is_guest_preview:
                        self.db.upsert_position_async(
                            symbol,
                            follower_ex["exchange_id"],
                            side,
                            0.0,
                            float(ap.get("entry_price") or 0.0),
                            "",
                            "",
                            "CLOSED",
                            wall_ms(),
                            user_id=self.user_id,
                        )

        if use_live_okx:
            await self.sync_live_exchange_positions(trigger="manual_close")
        self._save_open_strategy_state()
        self.append_log("WARN", symbol, f"[手动平仓] {res.get('message', symbol)}", mode=cur_mode)
        return res

    async def pause_and_close_symbol(
        self,
        symbol: str,
        reason: Optional[str] = None,
    ) -> Dict[str, Any]:
        """
        Atomically pauses a symbol's strategy (`is_running = False`), cancels ALL open/pending
        regular + algo orders for `symbol`, and closes ALL open positions (`LONG` & `SHORT` across
        Grid slots, `LEAD_LAG`, and unmanaged exchange positions) in both `SHADOW` and `LIVE` modes.
        """
        symbol = canonicalize_unified_symbol(symbol)
        cur_mode = self.risk_config.trading_mode
        cfg = self.strategies.get(symbol)

        # 1) Immediate pre-await gate: set `is_running = False` synchronously so 0 new ticks trigger entries!
        if cfg is not None:
            cfg.is_running = False
            if reason:
                cfg.auto_disabled_reason = reason
            if not self.is_guest_preview:
                self.db.upsert_symbol_sync(cfg, user_id=self.user_id)
            self._bump_state_rev()

        follower_ex = self.get_execution_exchange_cfg(cfg)
        sym_ex_id = str(follower_ex.get("exchange_id", "okx") or "okx").lower()
        is_non_okx_route = is_usd_equity_symbol(symbol, sym_ex_id) or sym_ex_id != "okx"
        use_live_okx = (not self.is_guest_preview) and (cur_mode == "LIVE") and (not is_non_okx_route)

        closed_positions = 0
        canceled_orders = 0
        errors: List[str] = []

        # Pre-mark open grid slots EXITING and disarm ENTERING inside lock before any await
        async with self._get_symbol_exec_lock(symbol):
            tracker = self.grid_trackers.get(symbol)
            if tracker is not None:
                for lv in tracker.levels.values():
                    st = lv.get("status")
                    if st == "OPEN":
                        lv["status"] = "EXITING"
                    elif st in ("ENTERING", "PENDING_LIMIT"):
                        lv["status"] = "IDLE"
                        lv["armed"] = False
                if getattr(tracker.strategy, "cycle_phase", "") == "ENTRY_PENDING":
                    tracker.clear_pending_entry_limit(outcome="MANUAL_STANDBY", cfg=cfg)

        # 2) Close open positions on both LONG and SHORT sides (canceling slot protective orders first)
        sides_to_close: List[str] = []
        for chk_side in ("LONG", "SHORT"):
            tracker_chk = self.grid_trackers.get(symbol)
            has_grid_side = bool(
                tracker_chk
                and any(
                    lv.get("side") == chk_side and lv.get("status") in ("OPEN", "EXITING")
                    for lv in tracker_chk.levels.values()
                )
            ) or any(
                k.startswith(f"{symbol}:") and p.get("side") == chk_side and p.get("mode", cur_mode) == cur_mode
                for k, p in self.active_grid_positions.items()
            )
            ap_chk = self.active_positions.get(symbol)
            has_ll_side = bool(ap_chk and ap_chk.get("side") == chk_side and ap_chk.get("mode", cur_mode) == cur_mode)
            has_live_side = f"{symbol}:{chk_side}" in self.exchange_live_positions
            if has_grid_side or has_ll_side or has_live_side:
                sides_to_close.append(chk_side)

        if self.is_guest_preview:
            # Guest preview mode: settle shadow positions locally (manual_close_position blocks guest live safety)
            leader_ex, _ = self.get_leader_And_follower_cfg()
            m_state = self.math_states.get(symbol)
            f_book = m_state.latest_follower if m_state else None
            canceled_orders += self.executor.clear_tracked_symbol_orders(symbol)
            async with self._get_symbol_exec_lock(symbol):
                tracker = self.grid_trackers.get(symbol)
                if tracker and cfg:
                    for lv in list(tracker.levels.values()):
                        if lv.get("status") in ("OPEN", "EXITING"):
                            side_lv = str(lv.get("side") or "LONG")
                            exit_px = (
                                (float(f_book.bid) if side_lv == "LONG" else float(f_book.ask))
                                if (f_book and f_book.bid > 0 and f_book.ask > 0)
                                else float(lv.get("entry_price") or 0.0)
                            )
                            self._finalize_grid_slot_trade(
                                cfg=cfg,
                                tracker=tracker,
                                lv=dict(lv),
                                exit_avg=exit_px,
                                is_maker=False,
                                exit_reason="MANUAL_CLOSE",
                                order_id=f"guest-pause-{wall_ms()}",
                                latency_ms=0.0,
                                exec_mode="SHADOW",
                            )
                            closed_positions += 1
                ap_g = self.active_positions.pop(symbol, None)
                if ap_g:
                    closed_positions += 1
                    self.symbol_states[symbol] = SniperState.IDLE
        else:
            for side_c in sides_to_close:
                close_res = await self.manual_close_position(symbol=symbol, side=side_c, slot_id=None)
                if close_res.get("ok"):
                    closed_positions += 1
                else:
                    errors.append(close_res.get("message") or f"{side_c} 平仓未确认")

        # 3) Sweep & cancel ALL remaining resting orders & algos (`conditional`, `oco`, `trigger`, `move_order_stop`, `iceberg`, `twap`)
        if use_live_okx:
            cancel_res = await self.executor.cancel_all_symbol_orders_on_exchange(symbol, exchange_cfg=follower_ex)
            canceled_orders += int(cancel_res.get("canceled_total") or 0)
            if not cancel_res.get("ok") and cancel_res.get("has_live_creds"):
                errors.append(cancel_res.get("message") or "撤销挂单异常")
            flat_res = await self.executor.reconcile_and_cleanup_symbol_flat(symbol, exchange_cfg=follower_ex)
            if flat_res.get("cleaned"):
                closed_positions = max(closed_positions, 1)
            if not flat_res.get("is_flat") and self.executor._extract_okx_creds(follower_ex):
                errors.append(flat_res.get("message") or "交易所残余仓位/挂单未清空")
        else:
            canceled_orders += self.executor.clear_tracked_symbol_orders(symbol)

        # 4) Final state cleanup if no errors remain (fail-closed if live exchange close failed!)
        async with self._get_symbol_exec_lock(symbol):
            if not errors:
                for gk in [k for k in list(self.active_grid_positions.keys()) if k.startswith(f"{symbol}:")]:
                    self.active_grid_positions.pop(gk, None)
                for uk in [k for k in list(self._uncertain_grid_notional.keys()) if k.startswith(f"{symbol}:")]:
                    self._uncertain_grid_notional.pop(uk, None)
                self.exchange_live_positions.pop(f"{symbol}:LONG", None)
                self.exchange_live_positions.pop(f"{symbol}:SHORT", None)
                if symbol in self.active_positions:
                    self.active_positions.pop(symbol, None)
                ev = self.book_events.get(symbol)
                if ev:
                    ev.set()
                tracker_clean = self.grid_trackers.get(symbol)
                if tracker_clean is not None:
                    tracker_clean.reset_runtime_state()
                    tracker_clean.mark_reconcile_verified_clean()
                self._flat_reconcile_inflight.discard(symbol)
                self._flat_reconcile_retry_until.pop(symbol, None)
                self.symbol_states[symbol] = SniperState.IDLE
            else:
                self.symbol_states[symbol] = SniperState.EXIT_UNCERTAIN

        if use_live_okx:
            await self.sync_live_exchange_positions(trigger="pause_and_close")
        self._sync_gateway_subscription()
        self._save_open_strategy_state(sync=not self.is_guest_preview)

        if errors:
            err_summary = "；".join(errors)
            msg = f"已暂停 {symbol} 策略运行，但部分平仓/撤单需复查：{err_summary}"
            self.append_log("CRITICAL", symbol, f"[暂停并平仓告警] {msg}", mode=cur_mode)
            return {
                "ok": False,
                "symbol": symbol,
                "paused": True,
                "closed_positions": closed_positions,
                "canceled_orders": canceled_orders,
                "message": msg,
            }

        msg = (
            f"已暂停 {symbol} 运行 · 平仓 {closed_positions} 侧持仓 · 撤销挂单 {canceled_orders} 笔"
            if (closed_positions > 0 or canceled_orders > 0)
            else f"已暂停 {symbol} 策略运行（当前无在途持仓与挂单）"
        )
        self.append_log("WARN", symbol, f"[暂停运行并全平撤单] {msg}", mode=cur_mode)
        return {
            "ok": True,
            "symbol": symbol,
            "paused": True,
            "closed_positions": closed_positions,
            "canceled_orders": canceled_orders,
            "message": msg,
        }

    async def adopt_exchange_position_into_grid(self, symbol: str) -> Dict[str, Any]:
        """Adds an unmanaged exchange open position (e.g., SNDK/NVDA) into LONG_SHORT_GRID strategy management."""
        if self.is_guest_preview:
            return {"ok": False, "message": "游客模式不可修改策略"}
        ex_pos = next(
            (p for p in self.exchange_live_positions.values() if p.get("symbol") == symbol),
            None,
        )
        if not ex_pos:
            return {"ok": False, "message": f"未检测到 {symbol} 的活跃交易所持仓"}

        existing_cfg = self.strategies.get(symbol)
        if existing_cfg:
            existing_cfg.strategy_type = "LONG_SHORT_GRID"
            existing_cfg.is_running = True
            self.add_or_update_symbol(existing_cfg)
        else:
            spec = resolve_okx_spec(symbol)
            tick_str = str(spec.get("tickSz_str") or "")
            p_prec = len(tick_str.rstrip("0").split(".")[1]) if "." in tick_str else 4
            min_base = float(spec.get("minSz") or 0.1) * float(spec.get("ctVal") or 1.0)
            cfg = SymbolStrategy(
                symbol=symbol,
                strategy_type="LONG_SHORT_GRID",
                order_usdt=round(max(5.0, float(ex_pos.get("notional_usdt") or 5.0)), 2),
                leverage=max(1, min(50, int(ex_pos.get("leverage") or 5))),
                price_precision=min(12, max(2, p_prec)),
                qty_precision=2,
                min_qty=round(max(1e-8, min_base), 8),
                grid_side_mode="LONG_SHORT",
                is_running=True,
            )
            self.add_or_update_symbol(cfg)

        sync_res = await self.sync_live_exchange_positions(trigger="adopt")
        self._bump_state_rev()
        return {
            "ok": True,
            "message": f"已将 {symbol} 纳入「多空动态网格」并接管止盈止损监控",
            "sync": sync_res,
        }

    def _register_symbol_internal(self, cfg: SymbolStrategy):
        sym = cfg.symbol
        self._sync_cfg_with_exchange_spec(cfg)
        self.strategies[sym] = cfg
        if sym not in self.math_states:
            m_state = SymbolMathState(sym, tau_seconds=30.0)
            self.math_states[sym] = m_state
            self.symbol_states[sym] = SniperState.IDLE
            self.book_events[sym] = asyncio.Event()
        self.symbol_rolling_pnls.setdefault(("SHADOW", sym), deque(maxlen=100))
        self.symbol_rolling_pnls.setdefault(("LIVE", sym), deque(maxlen=100))
        tracker = self.grid_trackers.get(sym)
        if tracker is None:
            tracker = LongShortGridTracker(sym, strategy_type=cfg.strategy_type)
            self.grid_trackers[sym] = tracker
        f_mid = 0.0
        ms = self.math_states.get(sym)
        if ms and ms.latest_follower:
            f_mid = ms.latest_follower.mid
        tracker.sync_config(cfg, current_mid=f_mid)

    def _seed_initial_ticks(self, sym: str, cfg: SymbolStrategy, m_state: SymbolMathState):
        if self.risk_config.trading_mode == "LIVE":
            l_bbo = self.gateway.real_leader_bbo.get(sym)
            f_bbo = self.gateway.real_follower_bbo.get(sym)
            if l_bbo and f_bbo:
                now_m = mono_ms()
                for i in range(18, 0, -1):
                    t_mono = now_m - i * 45.0
                    m_state.on_follower_tick(f_bbo[0], f_bbo[1], f_bbo[2], f_bbo[3], now_mono=t_mono)
                    m_state.on_leader_tick(l_bbo[0], l_bbo[1], l_bbo[2], l_bbo[3], cfg, is_locked=False, now_mono=t_mono)
                tracker = self.grid_trackers.get(sym)
                if tracker is not None and m_state.latest_follower:
                    tracker.sync_config(cfg, current_mid=m_state.latest_follower.mid)
                return
            # Traditional brokers / USD equities / S&P 500 symbols without an OKX swap WS feed still seed reference ticks & grid levels
            if not is_usd_equity_symbol(sym, getattr(cfg, "exchange_id", "okx")) and get_okx_instrument_spec(sym) is not None:
                return

        f_bbo_fallback = self.gateway.real_follower_bbo.get(sym)
        if f_bbo_fallback and f_bbo_fallback[0] > 0 and f_bbo_fallback[1] > 0:
            base_px = (f_bbo_fallback[0] + f_bbo_fallback[1]) * 0.5
        else:
            base_px = get_default_base_price(sym)
        now_m = mono_ms()
        half_sp = base_px * 0.00015
        basis_r = -0.00035
        for i in range(25, 0, -1):
            t_mono = now_m - i * 40.0
            step_offset = ((i % 4) - 1.5) * 0.00012
            l_mid = base_px * (1.0 + step_offset)
            f_mid = l_mid * math.exp(-basis_r)
            m_state.on_follower_tick(
                f_mid - half_sp * 1.1, f_mid + half_sp * 1.1, 1800.0, 1800.0, now_mono=t_mono
            )
            m_state.on_leader_tick(
                l_mid - half_sp, l_mid + half_sp, 2200.0, 2200.0, cfg, is_locked=False, now_mono=t_mono
            )
        tracker = self.grid_trackers.get(sym)
        if tracker is not None and m_state.latest_follower:
            tracker.sync_config(cfg, current_mid=m_state.latest_follower.mid)

    def add_or_update_symbol(self, cfg: SymbolStrategy):
        cfg.symbol = canonicalize_unified_symbol(cfg.symbol)
        is_new = cfg.symbol not in self.strategies
        prev_cfg = self.strategies.get(cfg.symbol)
        # Prevent switching ANY strategy_type (including cross-grid subtype switches) while positions/in-flight slots are open
        if prev_cfg and (prev_cfg.strategy_type != cfg.strategy_type):
            tracker_prev = self.grid_trackers.get(cfg.symbol)
            has_grid_active = bool(tracker_prev and tracker_prev._has_active_slots()) or any(
                k.startswith(f"{cfg.symbol}:") for k in self.active_grid_positions
            )
            has_ll_active = cfg.symbol in self.active_positions or (
                self.symbol_states.get(cfg.symbol, SniperState.IDLE) != SniperState.IDLE
            )
            if has_grid_active or has_ll_active:
                raise ValueError(
                    f"{cfg.symbol} 当前存在在途持仓或未完成挂单，请先平仓后再切换策略类型（{prev_cfg.strategy_type} → {cfg.strategy_type}）"
                )

        # Clear rolling loss memory whenever user enables or updates a symbol's strategy parameters
        if cfg.strategy_type == "MANUAL_DIR_GRID" and cfg.grid_side_mode != "LONG_SHORT":
            cfg.grid_side_mode = "LONG_SHORT"
        if cfg.is_running:
            for mk in ("SHADOW", "LIVE"):
                dq = self.symbol_rolling_pnls.get((mk, cfg.symbol))
                if dq is not None:
                    dq.clear()
            cfg.auto_disabled_reason = None

        self._grid_block_log_ts.pop(cfg.symbol, None)
        self._register_symbol_internal(cfg)
        if cfg.symbol in self.grid_trackers:
            trk_cur = self.grid_trackers[cfg.symbol]
            in_rev_post_cycle_cd = (
                cfg.strategy_type in ("REVERSE_GRID", "MANUAL_DIR_GRID")
                and getattr(trk_cur.strategy, "cycle_phase", "ACTIVE") in ("PENDING_RECONCILE", "COOLDOWN", "STANDBY")
            )
            should_clear_cd = (
                is_new
                or (prev_cfg is not None and prev_cfg.strategy_type != cfg.strategy_type)
                or (prev_cfg is not None and not prev_cfg.is_running and cfg.is_running)
                or not in_rev_post_cycle_cd
            )
            if should_clear_cd:
                trk_cur.clear_cooldowns()
            # Re-anchor flat paused symbol to latest market mid upon resuming (is_running: False -> True)
            if (
                prev_cfg is not None
                and not prev_cfg.is_running
                and cfg.is_running
                and is_grid_strategy(cfg.strategy_type)
                and not trk_cur._has_active_slots()
                and getattr(trk_cur.strategy, "cycle_phase", "ACTIVE") == "ACTIVE"
            ):
                live_mid = 0.0
                ms_cur = self.math_states.get(cfg.symbol)
                if ms_cur and ms_cur.latest_follower and ms_cur.latest_follower.mid > 0:
                    live_mid = ms_cur.latest_follower.mid
                else:
                    fb_raw = self.gateway.real_follower_bbo.get(cfg.symbol)
                    if fb_raw and fb_raw[0] > 0 and fb_raw[1] > 0:
                        live_mid = (fb_raw[0] + fb_raw[1]) * 0.5
                if (
                    live_mid > 0
                    and trk_cur.center_price > 0
                    and abs(live_mid - trk_cur.center_price) / trk_cur.center_price >= max(0.0001, float(cfg.grid_step_pct))
                ):
                    bbw_inf = self.gateway.get_volatility_regime(cfg.symbol, cfg.bbw_timeframe)
                    trk_cur.recenter(live_mid, cfg, bbw_info=bbw_inf)
        if is_new and cfg.symbol in self.math_states:
            self._seed_initial_ticks(cfg.symbol, cfg, self.math_states[cfg.symbol])
        if not self.is_guest_preview:
            self.db.upsert_symbol_sync(cfg, user_id=self.user_id)
            if (
                not is_new
                and self.risk_config.trading_mode == "LIVE"
                and self._has_running_loop()
            ):
                if prev_cfg is not None and int(prev_cfg.leverage) != int(cfg.leverage):
                    self._spawn_task(
                        self.executor.sync_symbol_leverage(cfg, self.get_execution_exchange_cfg(cfg))
                    )
                if is_grid_strategy(cfg.strategy_type) and cfg.symbol in self.grid_trackers:
                    self._sync_open_grid_slot_orders(cfg, self.grid_trackers[cfg.symbol], "LIVE")
        self._sync_gateway_subscription()
        strat_label_map = {
            "LONG_SHORT_GRID": "传统震荡网格",
            "REVERSE_GRID": "多空震荡网格",
            "TREND_GRID": "顺势突破网格",
            "MANUAL_DIR_GRID": "多空方向选择",
            "LEAD_LAG": "跨所脉冲狙击",
        }
        strat_label = strat_label_map.get(cfg.strategy_type, cfg.strategy_type)
        action_str = "新增并即时激活监控合约" if is_new else (
            f"切换为【{strat_label}】并更新参数" if (prev_cfg and prev_cfg.strategy_type != cfg.strategy_type) else "更新合约策略参数"
        )
        if is_grid_strategy(cfg.strategy_type):
            if cfg.strategy_type in ("REVERSE_GRID", "MANUAL_DIR_GRID"):
                tail_note = (
                    "止盈/止损后自动暂停待命（手动触发开多/开空）"
                    if cfg.strategy_type == "MANUAL_DIR_GRID"
                    else f"冷却={cfg.rev_tp_cooldown_min:g}m/{cfg.rev_sl_cooldown_min:g}m"
                )
                detail = (
                    f"单格={cfg.order_usdt:g}U×{cfg.leverage}x, 档位={cfg.grid_levels}层/侧, "
                    f"间距={cfg.grid_step_pct*100:.2f}%, 回撤={cfg.rev_trail_retracement_pct*100:.2f}%, "
                    f"全局止损={cfg.grid_stop_loss_pct*100:.2f}%({cfg.sl_trigger_px_type}), "
                    f"重锚=±{cfg.grid_range_pct*100:.2f}%, L比例={cfg.rev_l_pcts}, S比例={cfg.rev_s_pcts}, "
                    f"C={cfg.rev_c_pct:g}%, {tail_note}"
                )
            elif cfg.strategy_type == "LONG_SHORT_GRID":
                detail = f"模式={cfg.grid_side_mode}, 档位={cfg.grid_levels}层/侧, 间距={cfg.grid_step_pct*100:.2f}%, 止盈={cfg.grid_take_profit_pct*100:.2f}%, 区间=±{cfg.grid_range_pct*100:.1f}%"
            else:
                detail = (
                    f"模式={cfg.grid_side_mode}, 档位={cfg.grid_levels}层/侧, 间距={cfg.grid_step_pct*100:.2f}%, "
                    f"死区={cfg.trend_dead_zone_mult:g}x, 追踪回撤={cfg.trend_trailing_mult:g}x, "
                    f"递减仓={'开' if cfg.trend_pyramid_decay else '关'}, BBW={cfg.bbw_timeframe}≤{cfg.bbw_squeeze_percentile:g}%"
                )
        else:
            detail = f"方向={cfg.direction}, 窗口={cfg.window_ms}ms, 最小脉冲={cfg.min_jump_pct*100:.2f}%, 目标净利={cfg.take_profit_pct*100:.2f}%"
        self.append_log(
            "INFO",
            cfg.symbol,
            f"[{action_str}] {cfg.symbol} ({strat_label}) 已生效 ({detail})",
        )
        if is_grid_strategy(cfg.strategy_type):
            try:
                asyncio.get_running_loop()
                self._spawn_task(self.gateway.fetch_symbol_bbw(cfg.symbol, cfg.bbw_timeframe))
            except RuntimeError:
                pass
        if not self.is_guest_preview and self.risk_config.trading_mode == "LIVE":
            try:
                asyncio.get_running_loop()
                if any(k.startswith(f"{cfg.symbol}:") for k in self.exchange_live_positions):
                    self._spawn_task(self.sync_live_exchange_positions(trigger="symbol_update"))
            except RuntimeError:
                pass
        self._save_open_strategy_state()

    def remove_symbol(self, symbol: str):
        symbol = canonicalize_unified_symbol(symbol)
        tracker = self.grid_trackers.get(symbol)
        has_grid_active = bool(tracker and tracker._has_active_slots()) or any(
            k.startswith(f"{symbol}:") for k in self.active_grid_positions
        )
        has_live_ex = any(k.startswith(f"{symbol}:") for k in self.exchange_live_positions)
        if (
            symbol in self.strategies
            and symbol not in self.active_positions
            and not has_live_ex
            and self.symbol_states.get(symbol) == SniperState.IDLE
            and not has_grid_active
        ):
            self.strategies.pop(symbol, None)
            self.math_states.pop(symbol, None)
            self.symbol_states.pop(symbol, None)
            self.grid_trackers.pop(symbol, None)
            self.book_events.pop(symbol, None)
            self.symbol_rolling_pnls.pop(("SHADOW", symbol), None)
            self.symbol_rolling_pnls.pop(("LIVE", symbol), None)
            self._grid_block_log_ts.pop(symbol, None)
            self._last_grid_eval_bbo.pop(symbol, None)
            self._active_radar_symbols.discard(symbol)
            self._symbol_exec_locks.pop(symbol, None)
            for uk in [k for k in self._uncertain_grid_notional.keys() if k.startswith(f"{symbol}:")]:
                self._uncertain_grid_notional.pop(uk, None)
            for gk in [k for k in self.active_grid_positions.keys() if k.startswith(f"{symbol}:")]:
                self.active_grid_positions.pop(gk, None)
            self.executor.clear_tracked_symbol_orders(symbol)
            if not self.is_guest_preview:
                self.db.delete_symbol_sync(symbol, user_id=self.user_id)
            self._sync_gateway_subscription()
            self._save_open_strategy_state()
            self.append_log("WARN", symbol, f"[移除合约] 已停止并移除 {symbol} 实时监控")

    def validate_and_batch_update_symbols(self, req: BatchSymbolUpdateRequest) -> Dict[str, Any]:
        """
        Audits all matching stored symbol configs for parameter anomalies (`action='validate'`)
        and optionally applies safe bulk updates (`action='apply'`) without touching open positions.
        """
        _, follower_ex = self.get_leader_And_follower_cfg()
        taker_fee = float(follower_ex.get("taker_fee", 0.0005))
        maker_fee = float(follower_ex.get("maker_fee", 0.0002))
        taker_rt_fee = 2.0 * taker_fee
        maker_rt_fee = taker_fee + maker_fee

        items: List[Dict[str, Any]] = []
        anomaly_symbols = 0
        updated_count = 0
        open_deferred_count = 0

        symbol_filter = (
            {canonicalize_unified_symbol(s) for s in req.symbols if str(s).strip()}
            if req.symbols
            else None
        )

        for sym, cfg in sorted(self.strategies.items()):
            if symbol_filter is not None and sym not in symbol_filter:
                continue
            if req.only_running and not cfg.is_running:
                continue
            if req.strategy_filter == "ALL_GRID" and not is_grid_strategy(cfg.strategy_type):
                continue
            if req.strategy_filter in ("MANUAL_DIR_GRID", "TREND_GRID", "LONG_SHORT_GRID", "REVERSE_GRID", "LEAD_LAG") and cfg.strategy_type != req.strategy_filter:
                continue

            issues: List[str] = []
            fixes: List[str] = []
            tracker = self.grid_trackers.get(sym)
            has_open = bool(tracker and tracker._has_active_slots()) or (sym in self.active_positions)

            spec = get_okx_instrument_spec(sym)
            f_bbo = self.gateway.real_follower_bbo.get(sym)
            ref_px = (f_bbo[0] + f_bbo[1]) * 0.5 if (f_bbo and f_bbo[0] > 0) else 0.0
            if ref_px <= 0:
                ms = self.math_states.get(sym)
                if ms and ms.latest_follower:
                    ref_px = ms.latest_follower.mid

            new_cfg = cfg.model_copy(deep=True)
            changed = False

            min_notional = 0.0
            thinnest_leg_usdt = round(float(new_cfg.order_usdt), 2)
            is_rev_like = new_cfg.strategy_type in ("REVERSE_GRID", "MANUAL_DIR_GRID")
            if is_grid_strategy(new_cfg.strategy_type):
                eff_rt_fee = maker_rt_fee if (new_cfg.use_post_only_tp and new_cfg.strategy_type != "TREND_GRID") else taker_rt_fee
                # 1. Diagnose current config
                if new_cfg.grid_step_pct < 0.0055:
                    issues.append(f"网格步长偏窄 ({new_cfg.grid_step_pct*100:.2f}% < 推荐 0.60%)")
                if not is_rev_like:
                    if new_cfg.grid_take_profit_pct < new_cfg.grid_step_pct - 1e-6:
                        issues.append(
                            f"止盈低于步长倒挂 (TP={new_cfg.grid_take_profit_pct*100:.2f}% < Step={new_cfg.grid_step_pct*100:.2f}%)"
                        )
                    if new_cfg.grid_take_profit_pct <= eff_rt_fee:
                        issues.append(
                            f"止盈未覆盖双边费率 ({new_cfg.grid_take_profit_pct*100:.2f}% ≤ {eff_rt_fee*100:.2f}%)"
                        )
                elif new_cfg.grid_step_pct <= eff_rt_fee:
                    issues.append(
                        f"网格步长未覆盖双边费率 ({new_cfg.grid_step_pct*100:.2f}% ≤ {eff_rt_fee*100:.2f}%)"
                    )
                total_span = int(new_cfg.grid_levels) * float(new_cfg.grid_step_pct)
                if new_cfg.strategy_type not in ("TREND_GRID", "REVERSE_GRID", "MANUAL_DIR_GRID") and total_span > new_cfg.grid_range_pct + 1e-6:
                    issues.append(
                        f"层数×步长超出区间会裁层 ({new_cfg.grid_levels}层×{new_cfg.grid_step_pct*100:.2f}%={total_span*100:.2f}% > 区间±{new_cfg.grid_range_pct*100:.1f}%)"
                    )
                if new_cfg.strategy_type == "LONG_SHORT_GRID" and new_cfg.grid_stop_loss_pct <= new_cfg.grid_range_pct:
                    issues.append(
                        f"止损小于等于区间 (SL={new_cfg.grid_stop_loss_pct*100:.1f}% ≤ Range={new_cfg.grid_range_pct*100:.1f}%)"
                    )
                elif is_rev_like and new_cfg.grid_stop_loss_pct <= new_cfg.grid_step_pct + 1e-6:
                    issues.append(
                        f"全局止损距离小于等于步长 (SL={new_cfg.grid_stop_loss_pct*100:.2f}% ≤ Step={new_cfg.grid_step_pct*100:.2f}%)"
                    )
                sl_roe_pct_cur = new_cfg.grid_stop_loss_pct * max(1, int(new_cfg.leverage)) * 100.0
                if sl_roe_pct_cur > 35.0:
                    issues.append(
                        f"杠杆折算保证金止损偏高 ({new_cfg.grid_stop_loss_pct*100:.1f}%×{new_cfg.leverage}x={sl_roe_pct_cur:.0f}%)"
                    )
                if is_rev_like:
                    rev_n = max(1, int(new_cfg.grid_levels))
                    rev_l_r = parse_level_pct_ratios(new_cfg.rev_l_pcts, rev_n, DEFAULT_TREND_PCT_LIST, min_first_pct=1.0)
                    rev_s_r = parse_level_pct_ratios(new_cfg.rev_s_pcts, rev_n, DEFAULT_OSC_PCT_LIST, min_first_pct=0.0)
                    cap_top = ReverseOscillatingGridStrategy._effective_cap_at_max(new_cfg)
                    active_ratios = [r for r in (rev_l_r[: (rev_n - 1 if cap_top else rev_n)] + rev_s_r) if r > 1e-6]
                    if float(new_cfg.rev_c_pct or 0.0) > 0:
                        active_ratios.append(float(new_cfg.rev_c_pct) / 100.0)
                    if active_ratios:
                        thinnest_leg_usdt = round(float(new_cfg.order_usdt) * min(active_ratios), 2)
                if new_cfg.strategy_type == "TREND_GRID":
                    dz_span = new_cfg.trend_dead_zone_mult * new_cfg.grid_step_pct
                    if dz_span > new_cfg.grid_range_pct:
                        issues.append(
                            f"顺势死区超出重锚区间 ({dz_span*100:.2f}% > {new_cfg.grid_range_pct*100:.1f}%)"
                        )
                    elif new_cfg.trend_dead_zone_mult > 2.0 + 1e-6 or dz_span > max(0.018, new_cfg.grid_step_pct * 2.2) + 1e-6:
                        issues.append(
                            f"顺势首格死区偏宽 ({new_cfg.trend_dead_zone_mult:g}x={dz_span*100:.2f}%)，低波行情易难触发，建议 1.0x~1.5x"
                        )
                    if new_cfg.trend_pyramid_decay and int(new_cfg.grid_levels) > 1:
                        w_list = calc_pyramid_weights(int(new_cfg.grid_levels), True)
                        thinnest_leg_usdt = round(float(new_cfg.order_usdt) * int(new_cfg.grid_levels) * min(w_list), 2)

                # 2. Check OKX contract spec / minimum notional / precision (skip OKX swap checks for traditional brokers)
                is_trad_broker = is_usd_equity_symbol(sym, getattr(new_cfg, "exchange_id", "okx"))
                if spec and not is_trad_broker:
                    min_notional = float(spec.get("minSz") or 0.0) * float(spec.get("ctVal") or 1.0) * ref_px
                    if ref_px > 0 and min_notional > new_cfg.order_usdt * 1.35:
                        issues.append(
                            f"单格金额({new_cfg.order_usdt:.1f}U)低于OKX最小开仓额({min_notional:.1f}U)"
                        )
                    elif (
                        ref_px > 0
                        and min_notional > 0
                        and is_rev_like
                        and min_notional > thinnest_leg_usdt * 1.02
                    ):
                        issues.append(
                            f"多空网格最薄层({thinnest_leg_usdt:.1f}U)低于OKX最小开仓额({min_notional:.1f}U)"
                        )
                    elif (
                        ref_px > 0
                        and min_notional > 0
                        and new_cfg.strategy_type == "TREND_GRID"
                        and new_cfg.trend_pyramid_decay
                        and min_notional > thinnest_leg_usdt * 1.05
                    ):
                        issues.append(
                            f"顺势最薄层L{new_cfg.grid_levels}({thinnest_leg_usdt:.1f}U)低于OKX最小开仓额({min_notional:.1f}U)"
                        )
                    tick_str = str(spec.get("tickSz_str") or "")
                    if "." in tick_str:
                        req_p = min(12, len(tick_str.rstrip("0").split(".")[1]))
                        if req_p > new_cfg.price_precision:
                            issues.append(f"价格精度不足 ({new_cfg.price_precision} < {req_p})")
                            if req.action == "apply" and req.auto_fix_anomalies:
                                new_cfg.price_precision = req_p
                                fixes.append(f"价格精度→{req_p}")
                                changed = True
                    lot_base = float(spec.get("lotSz") or 0.0) * float(spec.get("ctVal") or 1.0)
                    if lot_base > 0:
                        lot_s = f"{lot_base:.12f}".rstrip("0").rstrip(".")
                        req_q = min(12, len(lot_s.split(".")[1])) if "." in lot_s else 0
                        if req_q > new_cfg.qty_precision:
                            issues.append(f"数量精度不足 ({new_cfg.qty_precision} < {req_q})")
                            if req.action == "apply" and req.auto_fix_anomalies:
                                new_cfg.qty_precision = req_q
                                fixes.append(f"数量精度→{req_q}")
                                changed = True

                # 3. Apply requested bulk updates if action == "apply"
                if req.action == "apply":
                    if req.order_usdt is not None and abs(new_cfg.order_usdt - req.order_usdt) > 1e-4:
                        new_cfg.order_usdt = round(float(req.order_usdt), 2)
                        fixes.append(f"名义金额→{new_cfg.order_usdt:g}U")
                        changed = True
                    if req.leverage is not None and int(new_cfg.leverage) != int(req.leverage):
                        new_cfg.leverage = int(req.leverage)
                        fixes.append(f"杠杆→{new_cfg.leverage}x")
                        changed = True
                    if (
                        req.grid_side_mode is not None
                        and is_grid_strategy(new_cfg.strategy_type)
                        and new_cfg.strategy_type != "MANUAL_DIR_GRID"
                        and str(new_cfg.grid_side_mode or "LONG_SHORT") != str(req.grid_side_mode)
                    ):
                        new_cfg.grid_side_mode = req.grid_side_mode
                        fixes.append(f"网格方向→{req.grid_side_mode}")
                        changed = True
                    if (
                        req.direction is not None
                        and not is_grid_strategy(new_cfg.strategy_type)
                        and str(new_cfg.direction or "BOTH") != str(req.direction)
                    ):
                        new_cfg.direction = req.direction
                        fixes.append(f"方向→{req.direction}")
                        changed = True
                    if req.grid_levels is not None and int(new_cfg.grid_levels) != int(req.grid_levels):
                        new_cfg.grid_levels = int(req.grid_levels)
                        fixes.append(f"层数→{new_cfg.grid_levels}层")
                        changed = True
                    if req.grid_step_pct is not None and abs(new_cfg.grid_step_pct - req.grid_step_pct) > 1e-7:
                        new_cfg.grid_step_pct = round(float(req.grid_step_pct), 6)
                        fixes.append(f"步长→{new_cfg.grid_step_pct*100:.2f}%")
                        changed = True
                    if req.grid_take_profit_pct is not None and abs(new_cfg.grid_take_profit_pct - req.grid_take_profit_pct) > 1e-7:
                        new_cfg.grid_take_profit_pct = round(float(req.grid_take_profit_pct), 6)
                        fixes.append(f"止盈→{new_cfg.grid_take_profit_pct*100:.2f}%")
                        changed = True
                    if req.grid_range_pct is not None and abs(new_cfg.grid_range_pct - req.grid_range_pct) > 1e-7:
                        new_cfg.grid_range_pct = round(float(req.grid_range_pct), 4)
                        fixes.append(f"区间→±{new_cfg.grid_range_pct*100:.2f}%")
                        changed = True
                    if req.grid_stop_loss_pct is not None and abs(new_cfg.grid_stop_loss_pct - req.grid_stop_loss_pct) > 1e-7:
                        new_cfg.grid_stop_loss_pct = round(float(req.grid_stop_loss_pct), 6)
                        fixes.append(f"止损→{new_cfg.grid_stop_loss_pct*100:.2f}%")
                        changed = True
                    if req.use_post_only_tp is not None and bool(new_cfg.use_post_only_tp) != bool(req.use_post_only_tp):
                        new_cfg.use_post_only_tp = bool(req.use_post_only_tp)
                        fixes.append("挂单止盈→开启(Maker)" if new_cfg.use_post_only_tp else "挂单止盈→关闭(Taker)")
                        changed = True
                    if (
                        req.sl_trigger_px_type is not None
                        and str(new_cfg.sl_trigger_px_type or "mark") != str(req.sl_trigger_px_type)
                    ):
                        new_cfg.sl_trigger_px_type = req.sl_trigger_px_type
                        fixes.append(
                            "止损触发价→标记价(Mark)" if req.sl_trigger_px_type == "mark" else "止损触发价→最新价(Last)"
                        )
                        changed = True
                    if (
                        req.trend_dead_zone_mult is not None
                        and new_cfg.strategy_type == "TREND_GRID"
                        and abs(new_cfg.trend_dead_zone_mult - req.trend_dead_zone_mult) > 1e-6
                    ):
                        new_cfg.trend_dead_zone_mult = round(float(req.trend_dead_zone_mult), 3)
                        fixes.append(f"死区倍率→{new_cfg.trend_dead_zone_mult:g}x")
                        changed = True
                    if (
                        req.trend_trailing_mult is not None
                        and new_cfg.strategy_type == "TREND_GRID"
                        and abs(new_cfg.trend_trailing_mult - req.trend_trailing_mult) > 1e-6
                    ):
                        new_cfg.trend_trailing_mult = round(float(req.trend_trailing_mult), 3)
                        fixes.append(f"追踪倍率→{new_cfg.trend_trailing_mult:g}x")
                        changed = True
                    if is_rev_like:
                        for attr_k, lbl_k in (
                            ("rev_l_pcts", "顺势L比例"),
                            ("rev_s_pcts", "逆向S比例"),
                            ("rev_c_pct", "C档比例"),
                            ("rev_tp_cooldown_min", "止盈冷却"),
                            ("rev_sl_cooldown_min", "止损冷却"),
                            ("rev_trail_start_level", "追踪触发档"),
                            ("rev_trail_retracement_pct", "追踪回撤"),
                            ("rev_max_level_mode", "顶格模式"),
                            ("rev_breakeven_start_level", "全局保本启动档"),
                        ):
                            req_v = getattr(req, attr_k, None)
                            if req_v is not None and getattr(new_cfg, attr_k, None) != req_v:
                                setattr(new_cfg, attr_k, req_v)
                                if attr_k == "rev_max_level_mode":
                                    mode_txt = "触及顶格全平(CAP_TP)" if req_v == "CAP_TP" else "顶格不封顶追踪(TRAIL_ONLY)"
                                    fixes.append(f"{lbl_k}→{mode_txt}")
                                elif attr_k == "rev_breakeven_start_level":
                                    be_txt = "关闭" if int(req_v) <= 0 else f"穿过S{int(req_v)}/L{int(req_v)}"
                                    fixes.append(f"{lbl_k}→{be_txt}")
                                else:
                                    fixes.append(f"{lbl_k}→已更新")
                                changed = True
                    if req.auto_fix_anomalies:
                        eff_rt_fee = maker_rt_fee if (new_cfg.use_post_only_tp and new_cfg.strategy_type != "TREND_GRID") else taker_rt_fee
                        min_safe_tp = round(max(new_cfg.grid_step_pct, eff_rt_fee + 0.0005), 6)
                        if new_cfg.grid_take_profit_pct < min_safe_tp - 1e-7:
                            new_cfg.grid_take_profit_pct = min_safe_tp
                            fixes.append(f"修正倒挂止盈→{min_safe_tp*100:.2f}%")
                            changed = True
                        # Auto-expand range when N * step > range (unless user explicitly set range or tight SL)
                        new_span = int(new_cfg.grid_levels) * float(new_cfg.grid_step_pct)
                        if (
                            new_cfg.strategy_type != "TREND_GRID"
                            and req.grid_range_pct is None
                            and req.grid_stop_loss_pct is None
                            and new_span > new_cfg.grid_range_pct + 1e-6
                        ):
                            new_rng_auto = round(min(0.80, max(new_span * 1.15, new_span + 0.005)), 4)
                            if abs(new_cfg.grid_range_pct - new_rng_auto) > 1e-6:
                                new_cfg.grid_range_pct = new_rng_auto
                                fixes.append(f"联动扩宽区间→±{new_cfg.grid_range_pct*100:.2f}%")
                                changed = True
                        # Honor explicit user-requested stop-loss: shrink range instead of overwriting their SL!
                        if new_cfg.strategy_type == "LONG_SHORT_GRID" and new_cfg.grid_stop_loss_pct <= new_cfg.grid_range_pct:
                            if req.grid_stop_loss_pct is not None:
                                new_rng = round(max(0.005, new_cfg.grid_stop_loss_pct * 0.85), 4)
                                if abs(new_cfg.grid_range_pct - new_rng) > 1e-6:
                                    new_cfg.grid_range_pct = new_rng
                                    fixes.append(f"匹配区间→±{new_cfg.grid_range_pct*100:.2f}%")
                                    changed = True
                            else:
                                new_cfg.grid_stop_loss_pct = round(min(0.90, new_cfg.grid_range_pct + 0.015), 4)
                                fixes.append(f"修正止损→{new_cfg.grid_stop_loss_pct*100:.1f}%")
                                changed = True
                        elif is_rev_like and new_cfg.grid_stop_loss_pct <= new_cfg.grid_step_pct + 1e-6:
                            new_cfg.grid_stop_loss_pct = round(min(0.90, max(new_cfg.grid_range_pct + 0.003, new_cfg.grid_step_pct * 2.5, new_cfg.grid_step_pct + 0.005)), 4)
                            fixes.append(f"修正单格止损→{new_cfg.grid_stop_loss_pct*100:.2f}%")
                            changed = True
                        if new_cfg.strategy_type == "TREND_GRID":
                            dz_span = new_cfg.trend_dead_zone_mult * new_cfg.grid_step_pct
                            if dz_span > new_cfg.grid_range_pct:
                                new_cfg.grid_range_pct = round(min(0.80, dz_span * 1.5), 4)
                                fixes.append(f"扩宽区间→±{new_cfg.grid_range_pct*100:.1f}%")
                                changed = True
                                if req.grid_stop_loss_pct is None and new_cfg.grid_stop_loss_pct <= new_cfg.grid_range_pct:
                                    new_cfg.grid_stop_loss_pct = round(min(0.90, new_cfg.grid_range_pct + 0.015), 4)
                    # Recompute post-apply thinnest leg for report accuracy
                    if is_rev_like:
                        rev_n2 = max(1, int(new_cfg.grid_levels))
                        rev_l_r2 = parse_level_pct_ratios(new_cfg.rev_l_pcts, rev_n2, DEFAULT_TREND_PCT_LIST, min_first_pct=1.0)
                        rev_s_r2 = parse_level_pct_ratios(new_cfg.rev_s_pcts, rev_n2, DEFAULT_OSC_PCT_LIST, min_first_pct=0.0)
                        cap_top2 = ReverseOscillatingGridStrategy._effective_cap_at_max(new_cfg)
                        active_r2 = [r for r in (rev_l_r2[: (rev_n2 - 1 if cap_top2 else rev_n2)] + rev_s_r2) if r > 1e-6]
                        if float(new_cfg.rev_c_pct or 0.0) > 0:
                            active_r2.append(float(new_cfg.rev_c_pct) / 100.0)
                        thinnest_leg_usdt = round(float(new_cfg.order_usdt) * min(active_r2), 2) if active_r2 else round(float(new_cfg.order_usdt), 2)
                    elif new_cfg.strategy_type == "TREND_GRID" and new_cfg.trend_pyramid_decay and int(new_cfg.grid_levels) > 1:
                        w_list2 = calc_pyramid_weights(int(new_cfg.grid_levels), True)
                        thinnest_leg_usdt = round(float(new_cfg.order_usdt) * int(new_cfg.grid_levels) * min(w_list2), 2)
                    else:
                        thinnest_leg_usdt = round(float(new_cfg.order_usdt), 2)

            elif req.action == "apply":
                if req.order_usdt is not None and abs(new_cfg.order_usdt - req.order_usdt) > 1e-4:
                    new_cfg.order_usdt = round(float(req.order_usdt), 2)
                    fixes.append(f"名义金额→{new_cfg.order_usdt:g}U")
                    changed = True
                if req.leverage is not None and int(new_cfg.leverage) != int(req.leverage):
                    new_cfg.leverage = int(req.leverage)
                    fixes.append(f"杠杆→{new_cfg.leverage}x")
                    changed = True
                if req.direction is not None and str(new_cfg.direction or "BOTH") != str(req.direction):
                    new_cfg.direction = req.direction
                    fixes.append(f"方向→{req.direction}")
                    changed = True
                for attr_ll, lbl_ll in (
                    ("window_ms", "检测窗口"),
                    ("min_jump_pct", "最小跳变"),
                    ("adaptive_z_score", "Z-Score"),
                    ("take_profit_pct", "止盈"),
                    ("stop_loss_pct", "止损"),
                ):
                    rv = getattr(req, attr_ll, None)
                    if rv is not None and getattr(new_cfg, attr_ll, None) != rv:
                        setattr(new_cfg, attr_ll, rv)
                        fixes.append(f"{lbl_ll}→已更新")
                        changed = True

            if issues:
                anomaly_symbols += 1

            if req.action == "apply" and changed:
                for mk in ("SHADOW", "LIVE"):
                    dq = self.symbol_rolling_pnls.get((mk, sym))
                    if dq is not None:
                        dq.clear()
                prev_lev_b = int(cfg.leverage)
                self.strategies[sym] = new_cfg
                if tracker is not None:
                    tracker.sync_config(new_cfg, current_mid=ref_px)
                    if has_open:
                        open_deferred_count += 1
                if not self.is_guest_preview:
                    self.db.upsert_symbol_sync(new_cfg, user_id=self.user_id)
                    if self.risk_config.trading_mode == "LIVE" and self._has_running_loop():
                        if prev_lev_b != int(new_cfg.leverage):
                            self._spawn_task(
                                self.executor.sync_symbol_leverage(new_cfg, self.get_execution_exchange_cfg(new_cfg))
                            )
                        if tracker is not None and is_grid_strategy(new_cfg.strategy_type):
                            self._sync_open_grid_slot_orders(new_cfg, tracker, "LIVE")
                updated_count += 1

            items.append(
                {
                    "symbol": sym,
                    "strategy_type": new_cfg.strategy_type,
                    "is_running": new_cfg.is_running,
                    "has_open_position": has_open,
                    "leverage": new_cfg.leverage,
                    "grid_levels": int(new_cfg.grid_levels),
                    "grid_step_pct": new_cfg.grid_step_pct,
                    "grid_take_profit_pct": new_cfg.grid_take_profit_pct,
                    "grid_range_pct": new_cfg.grid_range_pct,
                    "grid_stop_loss_pct": new_cfg.grid_stop_loss_pct,
                    "sl_roe_pct": round(new_cfg.grid_stop_loss_pct * max(1, int(new_cfg.leverage)) * 100.0, 1),
                    "trend_dead_zone_mult": new_cfg.trend_dead_zone_mult,
                    "trend_trailing_mult": new_cfg.trend_trailing_mult,
                    "use_post_only_tp": bool(new_cfg.use_post_only_tp),
                    "sl_trigger_px_type": str(new_cfg.sl_trigger_px_type or "mark"),
                    "rev_max_level_mode": str(getattr(new_cfg, "rev_max_level_mode", "CAP_TP") or "CAP_TP"),
                    "rev_breakeven_start_level": int(getattr(new_cfg, "rev_breakeven_start_level", 2) if getattr(new_cfg, "rev_breakeven_start_level", None) is not None else 2),
                    "order_usdt": new_cfg.order_usdt,
                    "thinnest_leg_usdt": thinnest_leg_usdt,
                    "okx_min_notional_usdt": round(min_notional, 2),
                    "issues": issues,
                    "fixes_applied": fixes,
                }
            )

        if req.action == "apply" and updated_count > 0:
            self._save_open_strategy_state()
            msg = f"已批量更新 {updated_count} 个存量合约参数" + (
                f"（其中 {open_deferred_count} 个当前持仓合约已同步更新空闲档位与在途止盈止损保护，中枢待本轮平仓后自动重锚）"
                if open_deferred_count > 0
                else ""
            )
            self.append_log("INFO", "SYSTEM", f"[批量参数更新] {msg}")
        elif req.action == "apply":
            msg = "全部匹配合约参数已符合目标配置，无需变更"
        else:
            msg = (
                f"体检完成：共扫描 {len(items)} 个合约，发现 {anomaly_symbols} 个合约存在待优化或异常参数"
                if anomaly_symbols > 0
                else f"体检完成：共扫描 {len(items)} 个合约，全部参数校验正常"
            )

        return {
            "ok": True,
            "action": req.action,
            "scanned_count": len(items),
            "anomaly_count": anomaly_symbols,
            "updated_count": updated_count,
            "open_deferred_count": open_deferred_count,
            "grid_round_trip_fee_pct": round(taker_rt_fee * 100.0, 3),
            "maker_round_trip_fee_pct": round(maker_rt_fee * 100.0, 3),
            "message": msg,
            "items": items,
        }

    # ==================== Manual Directional Grid (`MANUAL_DIR_GRID`) Pool & One-Click Execution ====================

    @staticmethod
    def _normalize_okx_swap_input(raw: str) -> str:
        s = str(raw or "").strip().upper()
        if not s:
            return ""
        if s.endswith("-USDT-SWAP"):
            return okx_inst_id_to_unified(s)
        if "/" not in s and ":" not in s:
            s = f"{s}/USDT:USDT"
        elif s.endswith("/USDT"):
            s = f"{s}:USDT"
        return canonicalize_unified_symbol(s)

    @staticmethod
    def _sanitize_manual_dir_template(raw: Optional[Dict[str, Any]], base: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        tpl = dict(base or DEFAULT_MANUAL_DIR_TEMPLATE)
        if not isinstance(raw, dict):
            return tpl
        float_bounds = {
            "order_usdt": (1.0, 500000.0, 2),
            "grid_step_pct": (0.0005, 0.25, 6),
            "grid_take_profit_pct": (0.0005, 0.30, 6),
            "grid_range_pct": (0.005, 0.80, 4),
            "grid_stop_loss_pct": (0.002, 0.90, 6),
            "slippage_pct": (0.0, 0.05, 6),
            "rev_c_pct": (0.0, 300.0, 2),
            "rev_trail_retracement_pct": (0.001, 0.25, 6),
        }
        for k, (lo, hi, dec) in float_bounds.items():
            if k in raw and raw[k] is not None:
                try:
                    v = float(raw[k])
                    if math.isfinite(v):
                        tpl[k] = round(max(lo, min(hi, v)), dec)
                except (TypeError, ValueError):
                    pass
        int_bounds = {
            "leverage": (1, 100),
            "grid_levels": (1, 20),
            "rev_trail_start_level": (0, 20),
            "rev_breakeven_start_level": (0, 20),
        }
        for k, (lo, hi) in int_bounds.items():
            if k in raw and raw[k] is not None:
                try:
                    tpl[k] = max(lo, min(hi, int(raw[k])))
                except (TypeError, ValueError):
                    pass
        for bk in ("grid_recenter_enabled", "use_post_only_tp"):
            if bk in raw and raw[bk] is not None:
                tpl[bk] = bool(raw[bk])
        if raw.get("sl_trigger_px_type") in ("mark", "last"):
            tpl["sl_trigger_px_type"] = str(raw["sl_trigger_px_type"])
        if raw.get("rev_max_level_mode") in ("CAP_TP", "TRAIL_ONLY"):
            tpl["rev_max_level_mode"] = str(raw["rev_max_level_mode"])
        for sk in ("rev_l_pcts", "rev_s_pcts"):
            if sk in raw and isinstance(raw[sk], str) and raw[sk].strip():
                tpl[sk] = raw[sk].strip()[:120]
        return tpl

    def _load_manual_dir_pool_sync(self):
        if self.is_guest_preview:
            self.manual_dir_pool = list(DEFAULT_MANUAL_DIR_POOL_100)
            self.manual_dir_template = dict(DEFAULT_MANUAL_DIR_TEMPLATE)
            return
        saved = self.db.load_runtime_setting_sync("manual_dir_pool", user_id=self.user_id)
        if isinstance(saved, dict):
            raw_syms = saved.get("symbols")
            if isinstance(raw_syms, list):
                seen: set[str] = set()
                cleaned: List[str] = []
                for s in raw_syms:
                    ns = self._normalize_okx_swap_input(str(s))
                    if ns and ns not in seen:
                        seen.add(ns)
                        cleaned.append(ns)
                self.manual_dir_pool = cleaned
            else:
                self.manual_dir_pool = list(DEFAULT_MANUAL_DIR_POOL_100)
            self.manual_dir_template = self._sanitize_manual_dir_template(saved.get("template"))
            raw_last = saved.get("last_launched_symbols")
            if isinstance(raw_last, list):
                seen_l: set[str] = set()
                cleaned_l: List[str] = []
                for s in raw_last:
                    ns = self._normalize_okx_swap_input(str(s))
                    if ns and ns not in seen_l:
                        seen_l.add(ns)
                        cleaned_l.append(ns)
                self.manual_dir_last_launched = cleaned_l[:100]
        else:
            self.manual_dir_pool = list(DEFAULT_MANUAL_DIR_POOL_100)
            self.manual_dir_template = dict(DEFAULT_MANUAL_DIR_TEMPLATE)
            self.manual_dir_last_launched = []

    def _save_manual_dir_pool_sync(self):
        self._bump_state_rev()
        if self.is_guest_preview:
            return
        try:
            self.db.save_runtime_setting_sync(
                "manual_dir_pool",
                {
                    "symbols": list(self.manual_dir_pool),
                    "template": dict(self.manual_dir_template),
                    "last_launched_symbols": list(self.manual_dir_last_launched[:100]),
                    "updated_at": wall_ms(),
                },
                user_id=self.user_id,
            )
        except Exception:
            pass

    def _sync_manual_dir_paused_state(
        self,
        cfg: Optional[SymbolStrategy],
        tracker: Optional[LongShortGridTracker],
    ):
        """
        Keeps `cfg.is_running` & `cfg.auto_disabled_reason` synchronized with `MANUAL_DIR_GRID`
        STANDBY pauses (after TP, Global SL, manual close, cancel, or launch failure) so Analytics
        cards, Watchlist, and Radar immediately show the symbol as paused (`is_running=False`).
        """
        if cfg is None or tracker is None or cfg.strategy_type != "MANUAL_DIR_GRID":
            return
        st_obj = tracker.strategy
        phase = str(getattr(st_obj, "cycle_phase", "STANDBY") or "STANDBY")
        locked = str(getattr(st_obj, "locked_mode", "NONE") or "NONE")
        if (
            phase == "STANDBY"
            and locked == "NONE"
            and not tracker._has_active_slots()
            and not tracker.needs_post_cycle_flat_reconcile()
            and not isinstance(getattr(st_obj, "pending_entry_order", None), dict)
        ):
            outcome = str(getattr(st_obj, "last_cycle_outcome", "") or "")
            reason_map = {
                "TP_STANDBY": "多空一键开仓已止盈自动暂停待命",
                "SL_STANDBY": "多空一键开仓已全局止损自动暂停待命",
                "MANUAL_STANDBY": "多空一键开仓已手动平仓/撤单暂停待命",
                "LAUNCH_FAILED": "多空一键开仓首单未成，已退回暂停待命",
                "LAUNCH_ABORTED": "多空一键开仓已中止，退回暂停待命",
            }
            target_reason = reason_map.get(outcome, "多空一键开仓暂停待命（等待手动点击开多/开空）")
            changed = bool(cfg.is_running) or (cfg.auto_disabled_reason != target_reason)
            cfg.is_running = False
            cfg.auto_disabled_reason = target_reason
            if changed:
                if not self.is_guest_preview and self.user_id > 0:
                    try:
                        self.db.upsert_symbol_sync(cfg, user_id=self.user_id)
                    except Exception:
                        pass
                self._bump_state_rev()

    @staticmethod
    def _infer_manual_dir_category_and_name(sym: str, spec: Optional[dict] = None) -> Tuple[str, str]:
        meta = DEFAULT_MANUAL_DIR_META_MAP.get(sym)
        if meta:
            return str(meta["category"]), str(meta["name"])
        base = sym.split("/")[0] if "/" in sym else sym
        cat_code = str((spec or {}).get("instCategory") or "").strip()
        if cat_code == "3":
            cat = "US_STOCK"
        elif cat_code == "4":
            cat = "COMMODITY"
        else:
            cat = "CRYPTO"
        name = SP500_SYMBOL_NAMES.get(base, base)
        return cat, name

    @staticmethod
    def _infer_symbol_precision_from_spec(sym: str, ref_px: float, spec: Optional[dict] = None) -> Tuple[int, int, float]:
        if ref_px <= 0:
            p_prec, q_prec, min_q = 4, 2, 0.01
        elif ref_px >= 10000:
            p_prec, q_prec, min_q = 1, 4, 0.001
        elif ref_px >= 1000:
            p_prec, q_prec, min_q = 2, 3, 0.001
        elif ref_px >= 10:
            p_prec, q_prec, min_q = 2, 2, 0.01
        elif ref_px >= 1:
            p_prec, q_prec, min_q = 4, 1, 0.1
        elif ref_px >= 0.01:
            p_prec, q_prec, min_q = 5, 0, 1.0
        else:
            p_prec, q_prec, min_q = 7, 0, 10.0

        if spec:
            tick_str = str(spec.get("tickSz_str") or "")
            if "." in tick_str:
                p_prec = min(12, max(p_prec, len(tick_str.rstrip("0").split(".")[1])))
            lot_str = str(spec.get("lotSz_str") or spec.get("lotSz") or "1")
            ct_str = str(spec.get("ctVal_str") or spec.get("ctVal") or "1")
            try:
                step_dec_str = format((Decimal(lot_str) * Decimal(ct_str)).normalize(), "f")
                if "." in step_dec_str:
                    q_prec = min(12, max(q_prec, len(step_dec_str.rstrip("0").split(".")[1])))
            except Exception:
                pass
            min_base = float(spec.get("minSz") or 0.0) * float(spec.get("ctVal") or 1.0)
            if min_base > 0:
                min_q = round(min_base, 8)
        return p_prec, q_prec, min_q

    def _resolve_live_bbo_for_symbol(
        self, sym: str, allow_default_fallback: bool = False
    ) -> Tuple[float, float, float]:
        f_bbo = self.gateway.real_follower_bbo.get(sym)
        if f_bbo and float(f_bbo[0]) > 0 and float(f_bbo[1]) > 0:
            bid, ask = float(f_bbo[0]), float(f_bbo[1])
            return bid, ask, (bid + ask) * 0.5
        ms = self.math_states.get(sym)
        if ms and ms.latest_follower and ms.latest_follower.bid > 0 and ms.latest_follower.ask > 0:
            bid = float(ms.latest_follower.bid)
            ask = float(ms.latest_follower.ask)
            return bid, ask, (bid + ask) * 0.5
        if allow_default_fallback:
            px = float(get_default_base_price(sym) or 0.0)
            if px > 0:
                return px * 0.9998, px * 1.0002, px
        return 0.0, 0.0, 0.0

    def _build_manual_dir_symbol_cfg(
        self,
        sym: str,
        ref_px: float,
        spec: Optional[dict] = None,
        order_usdt_override: Optional[float] = None,
    ) -> SymbolStrategy:
        tpl = self._sanitize_manual_dir_template(self.manual_dir_template)
        p_prec, q_prec, min_q = self._infer_symbol_precision_from_spec(sym, ref_px, spec)
        eff_order = round(float(order_usdt_override if order_usdt_override is not None else tpl["order_usdt"]), 2)
        return SymbolStrategy(
            symbol=sym,
            exchange_id="okx",
            strategy_type="MANUAL_DIR_GRID",
            is_running=True,
            direction="BOTH",
            order_usdt=eff_order,
            leverage=int(tpl["leverage"]),
            price_precision=p_prec,
            qty_precision=q_prec,
            min_qty=min_q,
            grid_levels=int(tpl["grid_levels"]),
            grid_step_pct=float(tpl["grid_step_pct"]),
            grid_take_profit_pct=float(tpl["grid_take_profit_pct"]),
            grid_range_pct=float(tpl["grid_range_pct"]),
            grid_stop_loss_pct=float(tpl["grid_stop_loss_pct"]),
            sl_trigger_px_type=str(tpl["sl_trigger_px_type"]),
            slippage_pct=float(tpl["slippage_pct"]),
            grid_side_mode="LONG_SHORT",
            grid_recenter_enabled=bool(tpl["grid_recenter_enabled"]),
            use_post_only_tp=bool(tpl["use_post_only_tp"]),
            rev_l_pcts=str(tpl["rev_l_pcts"]),
            rev_s_pcts=str(tpl["rev_s_pcts"]),
            rev_c_pct=float(tpl["rev_c_pct"]),
            rev_trail_start_level=int(tpl["rev_trail_start_level"]),
            rev_trail_retracement_pct=float(tpl["rev_trail_retracement_pct"]),
            rev_max_level_mode=str(tpl["rev_max_level_mode"]),
            rev_breakeven_start_level=int(tpl["rev_breakeven_start_level"]),
        )

    def get_manual_dir_pool_status(self) -> Dict[str, Any]:
        cur_mode = self.risk_config.trading_mode
        tpl = self._sanitize_manual_dir_template(self.manual_dir_template)
        items: List[Dict[str, Any]] = []
        summary = {
            "total": 0,
            "crypto_count": 0,
            "us_stock_count": 0,
            "commodity_count": 0,
            "running_long": 0,
            "running_short": 0,
            "pending_limit": 0,
            "launching": 0,
            "pending_reconcile": 0,
            "tp_standby": 0,
            "sl_standby": 0,
            "manual_standby": 0,
            "standby": 0,
            "paused_other": 0,
            "conflict_other": 0,
            "eligible_now": 0,
            "total_unrealized_usdt": 0.0,
            "total_notional_usdt": 0.0,
        }

        strat_labels = {
            "REVERSE_GRID": "多空震荡网格",
            "LONG_SHORT_GRID": "传统震荡网格",
            "TREND_GRID": "顺势突破网格",
            "LEAD_LAG": "跨所脉冲狙击",
            "MANUAL_DIR_GRID": "多空方向选择",
        }

        pool_order = list(self.manual_dir_pool)
        pool_set = set(pool_order)
        # Also include any manually-created MANUAL_DIR_GRID strategy symbol not yet in pool
        extra_manual = [
            sym
            for sym, c in self.strategies.items()
            if c.strategy_type == "MANUAL_DIR_GRID" and sym not in pool_set
        ]

        for sym in pool_order + extra_manual:
            in_pool = sym in pool_set
            spec = get_okx_instrument_spec(sym)
            cat, cn_name = self._infer_manual_dir_category_and_name(sym, spec)
            _, _, live_mid = self._resolve_live_bbo_for_symbol(sym, allow_default_fallback=self.is_guest_preview)
            if live_mid <= 0:
                live_mid = float(get_default_base_price(sym) or 0.0)
            min_notional = 0.0
            if spec and live_mid > 0:
                min_notional = round(float(spec.get("minSz") or 0.0) * float(spec.get("ctVal") or 1.0) * live_mid, 2)

            cfg = self.strategies.get(sym)
            tracker = self.grid_trackers.get(sym)
            in_strategies = cfg is not None
            eff_order_usdt = float(cfg.order_usdt) if (cfg and cfg.strategy_type == "MANUAL_DIR_GRID") else float(tpl["order_usdt"])
            eff_leverage = int(cfg.leverage) if (cfg and cfg.strategy_type == "MANUAL_DIR_GRID") else int(tpl["leverage"])

            open_slots = 0
            unrealized_usdt = 0.0
            notional_usdt = 0.0
            for gk, pos in self.active_grid_positions.items():
                if pos.get("symbol") == sym and pos.get("mode", cur_mode) == cur_mode:
                    open_slots += 1
                    unrealized_usdt += float(pos.get("unrealized_usdt") or 0.0)
                    notional_usdt += float(pos.get("notional_usdt") or 0.0)

            has_live_ex_pos = (
                cur_mode == "LIVE"
                and (f"{sym}:LONG" in self.exchange_live_positions or f"{sym}:SHORT" in self.exchange_live_positions)
            )
            conflict_strategy = ""
            conflict_strategy_label = ""
            locked_mode = "NONE"
            cycle_phase = "STANDBY"
            last_cycle_outcome = ""
            last_launched_side = ""
            last_cycle_exit_reason = ""
            last_cycle_exit_price = 0.0
            last_cycle_net_pnl = 0.0
            last_cycle_closed_ts_ms = 0
            pending_entry_price = 0.0
            pending_entry_order_id = ""

            if cfg is not None and cfg.strategy_type != "MANUAL_DIR_GRID":
                has_other_open = (
                    open_slots > 0
                    or has_live_ex_pos
                    or sym in self.active_positions
                    or bool(tracker and tracker._has_active_slots())
                )
                conflict_strategy = cfg.strategy_type
                conflict_strategy_label = strat_labels.get(cfg.strategy_type, cfg.strategy_type)
                if cfg.is_running or has_other_open:
                    status = "CONFLICT_OTHER"
                else:
                    status = "PAUSED_OTHER"
            elif cfg is not None and cfg.strategy_type == "MANUAL_DIR_GRID" and tracker is not None:
                snap = tracker.get_snapshot()
                locked_mode = str(snap.get("locked_mode") or "NONE")
                cycle_phase = str(snap.get("cycle_phase") or "STANDBY")
                last_cycle_outcome = str(snap.get("last_cycle_outcome") or "")
                last_launched_side = str(snap.get("last_launched_side") or "")
                last_cycle_exit_reason = str(snap.get("last_cycle_exit_reason") or "")
                last_cycle_exit_price = float(snap.get("last_cycle_exit_price") or 0.0)
                last_cycle_net_pnl = round(float(snap.get("last_cycle_net_pnl") or 0.0), 4)
                last_cycle_closed_ts_ms = int(snap.get("last_cycle_closed_ts_ms") or 0)
                p_ord_s = snap.get("pending_entry_order")
                if isinstance(p_ord_s, dict) and cycle_phase == "ENTRY_PENDING":
                    pending_entry_price = float(p_ord_s.get("limit_price") or 0.0)
                    pending_entry_order_id = str(p_ord_s.get("order_id") or "")
                if locked_mode == "LONG" or (open_slots > 0 and any(p.get("side") == "LONG" for p in self.active_grid_positions.values() if p.get("symbol") == sym)):
                    status = "RUNNING_LONG"
                elif locked_mode == "SHORT" or (open_slots > 0 and any(p.get("side") == "SHORT" for p in self.active_grid_positions.values() if p.get("symbol") == sym)):
                    status = "RUNNING_SHORT"
                elif cycle_phase == "ENTRY_PENDING" and isinstance(p_ord_s, dict):
                    status = "PENDING_LONG" if str(p_ord_s.get("side") or "").upper() == "LONG" else "PENDING_SHORT"
                elif cycle_phase == "LAUNCHING":
                    status = "LAUNCHING"
                elif cycle_phase == "PENDING_RECONCILE" or tracker.needs_post_cycle_flat_reconcile():
                    status = "PENDING_RECONCILE"
                elif has_live_ex_pos:
                    status = "RUNNING_LONG" if f"{sym}:LONG" in self.exchange_live_positions else "RUNNING_SHORT"
                elif last_cycle_outcome == "TP_STANDBY":
                    status = "TP_STANDBY"
                elif last_cycle_outcome == "SL_STANDBY":
                    status = "SL_STANDBY"
                elif last_cycle_outcome == "MANUAL_STANDBY":
                    status = "MANUAL_STANDBY"
                else:
                    status = "STANDBY"
            elif has_live_ex_pos:
                status = "CONFLICT_OTHER"
                conflict_strategy = "EXCHANGE_OPEN"
                conflict_strategy_label = "交易所已有未托管仓位"
            else:
                status = "STANDBY"

            eligible_now = status in ("STANDBY", "TP_STANDBY", "SL_STANDBY", "MANUAL_STANDBY", "PAUSED_OTHER")
            if in_pool:
                summary["total"] += 1
                if cat == "CRYPTO":
                    summary["crypto_count"] += 1
                elif cat == "US_STOCK":
                    summary["us_stock_count"] += 1
                else:
                    summary["commodity_count"] += 1

            if status == "RUNNING_LONG":
                summary["running_long"] += 1
            elif status == "RUNNING_SHORT":
                summary["running_short"] += 1
            elif status in ("PENDING_LONG", "PENDING_SHORT"):
                summary["pending_limit"] += 1
            elif status == "LAUNCHING":
                summary["launching"] += 1
            elif status == "PENDING_RECONCILE":
                summary["pending_reconcile"] += 1
            elif status == "TP_STANDBY":
                summary["tp_standby"] += 1
            elif status == "SL_STANDBY":
                summary["sl_standby"] += 1
            elif status == "MANUAL_STANDBY":
                summary["manual_standby"] += 1
            elif status == "PAUSED_OTHER":
                summary["paused_other"] += 1
            elif status == "CONFLICT_OTHER":
                summary["conflict_other"] += 1
            else:
                summary["standby"] += 1

            if eligible_now:
                summary["eligible_now"] += 1
            if cfg and cfg.strategy_type == "MANUAL_DIR_GRID":
                summary["total_unrealized_usdt"] = round(summary["total_unrealized_usdt"] + unrealized_usdt, 4)
                summary["total_notional_usdt"] = round(summary["total_notional_usdt"] + notional_usdt, 2)

            items.append(
                {
                    "symbol": sym,
                    "base": sym.split("/")[0],
                    "name": cn_name,
                    "category": cat,
                    "in_pool": in_pool,
                    "in_default_100": sym in DEFAULT_MANUAL_DIR_META_MAP,
                    "in_strategies": in_strategies,
                    "live_price": round(live_mid, 6) if live_mid < 10 else round(live_mid, 3),
                    "min_notional_usdt": min_notional,
                    "min_notional_warning": bool(min_notional > 0 and min_notional > eff_order_usdt * 1.02),
                    "order_usdt": round(eff_order_usdt, 2),
                    "leverage": eff_leverage,
                    "status": status,
                    "eligible_now": eligible_now,
                    "locked_mode": locked_mode,
                    "cycle_phase": cycle_phase,
                    "pending_entry_price": pending_entry_price,
                    "pending_entry_order_id": pending_entry_order_id,
                    "last_cycle_outcome": last_cycle_outcome,
                    "last_launched_side": last_launched_side,
                    "last_cycle_exit_reason": last_cycle_exit_reason,
                    "last_cycle_exit_price": last_cycle_exit_price,
                    "last_cycle_net_pnl": last_cycle_net_pnl,
                    "last_cycle_closed_ts_ms": last_cycle_closed_ts_ms,
                    "open_slots": open_slots,
                    "notional_usdt": round(notional_usdt, 2),
                    "unrealized_usdt": round(unrealized_usdt, 4),
                    "conflict_strategy": conflict_strategy,
                    "conflict_strategy_label": conflict_strategy_label,
                }
            )

        _, follower_ex = self.get_leader_And_follower_cfg()
        f_api_key = (follower_ex.get("api_key") or "").strip() if not self.is_guest_preview else ""
        okx_meta = self.executor._get_okx_meta(f_api_key) if f_api_key else {}
        raw_avail = self.executor._usdt_avail_by_key.get(f_api_key, okx_meta.get("usdt_avail_usdt", 0.0)) if f_api_key else 0.0
        usdt_avail = 0.0 if self.is_guest_preview else round(float(raw_avail or 0.0), 2)
        cur_exp = round(self._compute_current_exposure(cur_mode), 2)
        max_exp = round(float(self.risk_config.max_exposure_usdt), 2)

        return {
            "ok": True,
            "engine_boot_id": self._boot_id,
            "state_rev": self._state_rev,
            "pool": items,
            "last_launched_symbols": list(self.manual_dir_last_launched),
            "summary": summary,
            "template": tpl,
            "default_pool_size": len(DEFAULT_MANUAL_DIR_POOL_100),
            "account_budget": {
                "trading_mode": cur_mode,
                "trading_active": bool(self.trading_active_by_mode.get(cur_mode, False)),
                "kill_switch_active": bool(self.risk_config.kill_switch_active),
                "usdt_avail_usdt": usdt_avail,
                "max_exposure_usdt": max_exp,
                "current_exposure_usdt": cur_exp,
                "remaining_exposure_usdt": round(max(0.0, max_exp - cur_exp), 2),
            },
            "batch_status": dict(self._manual_dir_batch_status),
        }

    async def search_manual_dir_okx_catalog(
        self, query: str = "", category: str = "ALL", limit: int = 80
    ) -> Dict[str, Any]:
        if not _OKX_INSTRUMENT_CACHE and self._has_running_loop():
            try:
                await self.gateway.fetch_exchange_instruments()
            except Exception:
                pass

        q = str(query or "").strip().upper()
        cat_filter = str(category or "ALL").strip().upper()
        max_items = max(10, min(300, int(limit or 80)))
        pool_set = set(self.manual_dir_pool)
        results: List[Dict[str, Any]] = []

        # Combine live OKX instrument cache (544 swaps) with default top-100 metadata so search works offline/in tests too
        seen_syms: set[str] = set()
        candidates: List[Tuple[str, Optional[dict]]] = []
        for inst_id, spec in _OKX_INSTRUMENT_CACHE.items():
            if not str(inst_id).endswith("-USDT-SWAP"):
                continue
            if spec.get("state") not in (None, "", "live", "preopen"):
                continue
            sym = okx_inst_id_to_unified(inst_id)
            if sym not in seen_syms:
                seen_syms.add(sym)
                candidates.append((sym, spec))
        for sym in DEFAULT_MANUAL_DIR_POOL_100:
            if sym not in seen_syms:
                seen_syms.add(sym)
                candidates.append((sym, get_okx_instrument_spec(sym)))

        for sym, spec in candidates:
            cat, cn_name = self._infer_manual_dir_category_and_name(sym, spec)
            if cat_filter in ("CRYPTO", "US_STOCK", "COMMODITY") and cat != cat_filter:
                continue
            base = sym.split("/")[0]
            inst_id = to_okx_inst_id(sym)
            if q:
                if (
                    q not in base.upper()
                    and q not in sym.upper()
                    and q not in inst_id.upper()
                    and q not in cn_name.upper()
                ):
                    continue
            _, _, live_mid = self._resolve_live_bbo_for_symbol(sym, allow_default_fallback=False)
            min_notional = 0.0
            if spec and live_mid > 0:
                min_notional = round(float(spec.get("minSz") or 0.0) * float(spec.get("ctVal") or 1.0) * live_mid, 2)
            rank = 0
            if q and base.upper() == q:
                rank = 0
            elif q and base.upper().startswith(q):
                rank = 1
            elif sym in DEFAULT_MANUAL_DIR_META_MAP:
                rank = 2
            else:
                rank = 3
            results.append(
                {
                    "symbol": sym,
                    "base": base,
                    "inst_id": inst_id,
                    "name": cn_name,
                    "category": cat,
                    "in_pool": sym in pool_set,
                    "in_default_100": sym in DEFAULT_MANUAL_DIR_META_MAP,
                    "live_price": round(live_mid, 6) if 0 < live_mid < 10 else round(live_mid, 3),
                    "min_notional_usdt": min_notional,
                    "_rank": rank,
                }
            )

        results.sort(key=lambda r: (r["_rank"], r["base"]))
        trimmed = [{k: v for k, v in r.items() if k != "_rank"} for r in results[:max_items]]
        return {
            "ok": True,
            "total_catalog": len(candidates),
            "matched_count": len(results),
            "items": trimmed,
        }

    async def update_manual_dir_pool(self, req: ManualDirPoolUpdateRequest) -> Dict[str, Any]:
        action = req.action
        added: List[str] = []
        removed: List[str] = []
        rejected: List[Dict[str, str]] = []
        updated_strategies_count = 0

        if action == "reset_default":
            self.manual_dir_pool = list(DEFAULT_MANUAL_DIR_POOL_100)
            msg = f"已恢复 OKX 默认前 {len(self.manual_dir_pool)} 标的池（50 加密 + 50 美股/大宗永续合约）"
        elif action == "add":
            if not _OKX_INSTRUMENT_CACHE and self._has_running_loop() and not self.is_guest_preview:
                try:
                    await self.gateway.fetch_exchange_instruments()
                except Exception:
                    pass
            existing_set = set(self.manual_dir_pool)
            for raw_s in req.symbols or []:
                sym = self._normalize_okx_swap_input(raw_s)
                if not sym:
                    continue
                if sym in existing_set:
                    continue
                spec = get_okx_instrument_spec(sym)
                if spec is None and _OKX_INSTRUMENT_CACHE and self._has_running_loop() and not self.is_guest_preview:
                    try:
                        probe = await self.gateway.probe_okx_swap_and_ticker(sym)
                        spec = probe.get("okx_spec")
                    except Exception:
                        spec = None
                if _OKX_INSTRUMENT_CACHE and spec is None and sym not in DEFAULT_MANUAL_DIR_META_MAP:
                    rejected.append({"symbol": sym, "reason": f"OKX 未上线 {to_okx_inst_id(sym)} 永续合约"})
                    continue
                if spec and spec.get("state") not in (None, "", "live", "preopen"):
                    rejected.append({"symbol": sym, "reason": f"合约状态为 {spec.get('state')}，暂不可交易"})
                    continue
                self.manual_dir_pool.append(sym)
                existing_set.add(sym)
                added.append(sym)
            if added:
                msg = f"已添加 {len(added)} 个标的至多空选择标的池（当前共 {len(self.manual_dir_pool)} 个）"
            elif rejected:
                msg = f"未添加新标的：{rejected[0]['symbol']} ({rejected[0]['reason']})"
            else:
                msg = "所选标的已在标的池中"
        elif action == "remove":
            rm_set = {self._normalize_okx_swap_input(s) for s in (req.symbols or []) if str(s).strip()}
            before = list(self.manual_dir_pool)
            self.manual_dir_pool = [s for s in before if s not in rm_set]
            removed = [s for s in before if s in rm_set]
            msg = f"已从标的池移除 {len(removed)} 个标的（剩余 {len(self.manual_dir_pool)} 个；已开仓位不受影响）"
        elif action == "replace":
            seen: set[str] = set()
            new_pool: List[str] = []
            for raw_s in req.symbols or []:
                sym = self._normalize_okx_swap_input(raw_s)
                if sym and sym not in seen:
                    seen.add(sym)
                    new_pool.append(sym)
            self.manual_dir_pool = new_pool
            msg = f"已更新多空选择标的池，共 {len(self.manual_dir_pool)} 个标的"
        elif action == "update_template":
            self.manual_dir_template = self._sanitize_manual_dir_template(req.template, base=self.manual_dir_template)
            if req.apply_template_to_existing:
                tpl = self.manual_dir_template
                for sym, cfg in list(self.strategies.items()):
                    if cfg.strategy_type != "MANUAL_DIR_GRID":
                        continue
                    new_cfg = cfg.model_copy(
                        update={
                            "order_usdt": float(tpl["order_usdt"]),
                            "leverage": int(tpl["leverage"]),
                            "grid_levels": int(tpl["grid_levels"]),
                            "grid_step_pct": float(tpl["grid_step_pct"]),
                            "grid_take_profit_pct": float(tpl["grid_take_profit_pct"]),
                            "grid_range_pct": float(tpl["grid_range_pct"]),
                            "grid_stop_loss_pct": float(tpl["grid_stop_loss_pct"]),
                            "sl_trigger_px_type": str(tpl["sl_trigger_px_type"]),
                            "slippage_pct": float(tpl["slippage_pct"]),
                            "grid_recenter_enabled": bool(tpl["grid_recenter_enabled"]),
                            "use_post_only_tp": bool(tpl["use_post_only_tp"]),
                            "rev_l_pcts": str(tpl["rev_l_pcts"]),
                            "rev_s_pcts": str(tpl["rev_s_pcts"]),
                            "rev_c_pct": float(tpl["rev_c_pct"]),
                            "rev_trail_start_level": int(tpl["rev_trail_start_level"]),
                            "rev_trail_retracement_pct": float(tpl["rev_trail_retracement_pct"]),
                            "rev_max_level_mode": str(tpl["rev_max_level_mode"]),
                            "rev_breakeven_start_level": int(tpl["rev_breakeven_start_level"]),
                        }
                    )
                    self.strategies[sym] = new_cfg
                    trk = self.grid_trackers.get(sym)
                    if trk is not None:
                        _, _, r_mid = self._resolve_live_bbo_for_symbol(sym, allow_default_fallback=False)
                        trk.sync_config(new_cfg, current_mid=r_mid)
                    if not self.is_guest_preview:
                        self.db.upsert_symbol_sync(new_cfg, user_id=self.user_id)
                        if self.risk_config.trading_mode == "LIVE" and self._has_running_loop():
                            if int(cfg.leverage) != int(new_cfg.leverage):
                                self._spawn_task(
                                    self.executor.sync_symbol_leverage(new_cfg, self.get_execution_exchange_cfg(new_cfg))
                                )
                            if trk is not None:
                                self._sync_open_grid_slot_orders(new_cfg, trk, "LIVE")
                    updated_strategies_count += 1
                self._save_open_strategy_state()
            msg = (
                f"已保存多空方向选择默认参数模板，并同步更新 {updated_strategies_count} 个已注册多空选择标的"
                if req.apply_template_to_existing
                else "已保存多空方向选择默认参数模板"
            )
        else:
            msg = "无变更"

        self._save_manual_dir_pool_sync()
        status_payload = self.get_manual_dir_pool_status()
        status_payload.update(
            {
                "ok": True,
                "action": action,
                "added": added,
                "removed": removed,
                "rejected": rejected,
                "updated_strategies_count": updated_strategies_count,
                "message": msg,
            }
        )
        return status_payload

    async def launch_manual_directional(self, req: ManualDirLaunchRequest) -> Dict[str, Any]:
        side = str(req.side or "").strip().upper()
        if side not in ("LONG", "SHORT"):
            return {"ok": False, "error": "开仓方向无效，仅支持 LONG（一键开多）或 SHORT（一键开空）"}
        side_cn = "开多" if side == "LONG" else "开空"

        # Resolve target symbols (explicit selection or full symbol pool)
        raw_targets = req.symbols if (req.symbols and len(req.symbols) > 0) else list(self.manual_dir_pool)
        seen: set[str] = set()
        target_syms: List[str] = []
        for s in raw_targets:
            ns = self._normalize_okx_swap_input(s)
            if ns and ns not in seen:
                seen.add(ns)
                target_syms.append(ns)

        if not target_syms:
            return {"ok": False, "error": "未选择标的且标的池为空，请先在标的池中添加至少 1 个合约"}

        cur_mode = self.risk_config.trading_mode
        use_live = cur_mode == "LIVE" and not self.is_guest_preview

        # Warm OKX instruments + single-shot REST BBO snapshot for all targets
        if use_live and self._has_running_loop():
            if not _OKX_INSTRUMENT_CACHE:
                try:
                    await self.gateway.fetch_exchange_instruments()
                except Exception:
                    pass
            missing_bbo = [s for s in target_syms if s not in self.gateway.real_follower_bbo]
            if missing_bbo or req.dry_run:
                try:
                    await self.gateway.fetch_real_bbo_snapshot(target_symbols=target_syms, emit_immediately=False)
                except Exception:
                    pass

        _, follower_ex = self.get_leader_And_follower_cfg()
        if use_live and req.dry_run and follower_ex.get("exchange_id") == "okx" and follower_ex.get("has_credentials"):
            f_key = (follower_ex.get("api_key") or "").strip()
            last_bal_m = self.executor._usdt_avail_ts_by_key.get(f_key, 0.0) if f_key else 0.0
            if (mono_ms() - last_bal_m) > 25_000.0:
                try:
                    await self.verify_and_update_exchange("okx", auto_upgrade_okx_mode=False, silent_if_ok=True)
                    _, follower_ex = self.get_leader_And_follower_cfg()
                except Exception:
                    pass

        # Global safety blockers
        blockers: List[str] = []
        warnings: List[str] = []
        if self.risk_config.kill_switch_active:
            blockers.append("全局紧急制动 (Kill Switch) 已开启，请先解除后再建仓")
        if not self.trading_active_by_mode.get(cur_mode, False):
            blockers.append("策略总开关尚未启动，请先点击顶部【启动策略运行】后再一键开多/开空")
        if cur_mode == "LIVE":
            if self.is_guest_preview:
                blockers.append("游客体验模式仅支持模拟盘，请登录后开通 VIP 使用实盘通道")
            elif not self.is_owner_vip_valid_realtime():
                blockers.append("VIP 会员未开通或已到期，无法执行实盘一键开仓")
            elif follower_ex.get("auth_status") != "VERIFIED":
                blockers.append("OKX 实盘 API 密钥尚未验证通过，请先在交易所配置中验证")

        tpl = self._sanitize_manual_dir_template(
            req.template if isinstance(req.template, dict) else self.manual_dir_template,
            base=self.manual_dir_template,
        )
        strat_labels = {
            "REVERSE_GRID": "多空震荡网格",
            "LONG_SHORT_GRID": "传统震荡网格",
            "TREND_GRID": "顺势突破网格",
            "LEAD_LAG": "跨所脉冲狙击",
        }

        eligible: List[Dict[str, Any]] = []
        skipped: List[Dict[str, Any]] = []
        est_base_notional = 0.0
        est_base_margin = 0.0
        est_full_grid_notional = 0.0
        snapped_count = 0
        takeover_count = 0
        osc_under_min_notes: List[str] = []

        for sym in target_syms:
            spec = get_okx_instrument_spec(sym)
            cat, cn_name = self._infer_manual_dir_category_and_name(sym, spec)
            existing = self.strategies.get(sym)
            will_takeover_paused = False

            if existing is not None and existing.strategy_type != "MANUAL_DIR_GRID":
                trk_other = self.grid_trackers.get(sym)
                has_other_open = (
                    sym in self.active_positions
                    or any(k.startswith(f"{sym}:") for k in self.active_grid_positions)
                    or bool(trk_other and trk_other._has_active_slots())
                    or (
                        use_live
                        and (
                            f"{sym}:LONG" in self.exchange_live_positions
                            or f"{sym}:SHORT" in self.exchange_live_positions
                        )
                    )
                )
                other_lbl = strat_labels.get(existing.strategy_type, existing.strategy_type)
                if existing.is_running or has_other_open:
                    skipped.append(
                        {
                            "symbol": sym,
                            "name": cn_name,
                            "category": cat,
                            "reason": f"已在【{other_lbl}】运行中或存在在途持仓，严格保护跳过",
                        }
                    )
                    continue
                if not req.takeover_paused_other:
                    skipped.append(
                        {
                            "symbol": sym,
                            "name": cn_name,
                            "category": cat,
                            "reason": f"原为【{other_lbl}】(已暂停且空仓)，勾选「允许接管已暂停空仓标的」即可切换开仓",
                        }
                    )
                    continue
                will_takeover_paused = True

            if existing is not None and existing.strategy_type == "MANUAL_DIR_GRID":
                trk = self.grid_trackers.get(sym)
                if trk and getattr(trk.strategy, "cycle_phase", "") == "ENTRY_PENDING" and isinstance(getattr(trk.strategy, "pending_entry_order", None), dict):
                    p_o = trk.strategy.pending_entry_order
                    p_dir = "买一开多" if p_o.get("side") == "LONG" else "卖一开空"
                    skipped.append(
                        {
                            "symbol": sym,
                            "name": cn_name,
                            "category": cat,
                            "reason": f"已有{p_dir}挂单(@ {float(p_o.get('limit_price') or 0):g})排队中，如需改向请先撤单",
                        }
                    )
                    continue
                if trk and (
                    trk._has_active_slots()
                    or trk.locked_mode in ("LONG", "SHORT")
                    or trk.needs_post_cycle_flat_reconcile()
                ):
                    cur_dir = "做多" if trk.locked_mode == "LONG" else ("做空" if trk.locked_mode == "SHORT" else "在途")
                    skipped.append(
                        {
                            "symbol": sym,
                            "name": cn_name,
                            "category": cat,
                            "reason": f"当前已有{cur_dir}持仓或正在平仓对账，跳过重复开仓",
                        }
                    )
                    continue

            if use_live and (
                f"{sym}:LONG" in self.exchange_live_positions or f"{sym}:SHORT" in self.exchange_live_positions
            ):
                skipped.append(
                    {
                        "symbol": sym,
                        "name": cn_name,
                        "category": cat,
                        "reason": "OKX 交易所当前存在该标的未平仓位，已保护跳过",
                    }
                )
                continue

            if use_live and _OKX_INSTRUMENT_CACHE and spec is None:
                skipped.append(
                    {
                        "symbol": sym,
                        "name": cn_name,
                        "category": cat,
                        "reason": f"OKX 暂未上线 {to_okx_inst_id(sym)} 永续合约",
                    }
                )
                continue

            bid, ask, mid = self._resolve_live_bbo_for_symbol(sym, allow_default_fallback=not use_live)
            if mid <= 0:
                skipped.append(
                    {
                        "symbol": sym,
                        "name": cn_name,
                        "category": cat,
                        "reason": "暂未获取到实时盘口报价",
                    }
                )
                continue

            use_tpl_params = (
                existing is None
                or will_takeover_paused
                or bool(req.sync_template)
                or isinstance(req.template, dict)
            )
            eff_order = float(tpl["order_usdt"]) if use_tpl_params else float(existing.order_usdt)
            eff_lev = max(1, int(tpl["leverage"]) if use_tpl_params else int(existing.leverage))
            eff_levels = max(1, int(tpl["grid_levels"]) if use_tpl_params else int(existing.grid_levels))
            eff_l_pcts = str(tpl["rev_l_pcts"]) if use_tpl_params else str(existing.rev_l_pcts)
            eff_s_pcts = str(tpl["rev_s_pcts"]) if use_tpl_params else str(existing.rev_s_pcts)
            eff_c_pct = float(tpl["rev_c_pct"]) if use_tpl_params else float(existing.rev_c_pct)

            l_ratios = parse_level_pct_ratios(eff_l_pcts, eff_levels, DEFAULT_TREND_PCT_LIST, min_first_pct=1.0)
            s_ratios = parse_level_pct_ratios(eff_s_pcts, eff_levels, DEFAULT_OSC_PCT_LIST, min_first_pct=0.0)
            base_ratio = max(0.01, float(l_ratios[0]))
            min_notional = 0.0
            if spec and mid > 0:
                min_notional = round(float(spec.get("minSz") or 0.0) * float(spec.get("ctVal") or 1.0) * mid, 2)

            snapped_from = 0.0
            base_notional = eff_order * base_ratio
            if use_live and min_notional > 0 and base_notional < min_notional * 1.01:
                if req.auto_snap_min_notional:
                    snapped_from = eff_order
                    eff_order = round(math.ceil((min_notional * 1.06) / base_ratio * 10.0) / 10.0, 2)
                    base_notional = eff_order * base_ratio
                    snapped_count += 1
                else:
                    skipped.append(
                        {
                            "symbol": sym,
                            "name": cn_name,
                            "category": cat,
                            "reason": f"底仓({base_notional:.1f}U)低于OKX最小开仓额({min_notional:.1f}U)，可勾选「自动按最小额补齐」",
                        }
                    )
                    continue

            if will_takeover_paused:
                takeover_count += 1

            active_s_ratios = [float(r) for r in s_ratios if float(r) > 1e-6]
            if use_live and min_notional > 0 and active_s_ratios:
                thinnest_s_usdt = eff_order * min(active_s_ratios)
                if min_notional > thinnest_s_usdt * 1.35:
                    osc_under_min_notes.append(
                        f"{sym.split('/')[0]}(S档{thinnest_s_usdt:.1f}U<最小{min_notional:.1f}U)"
                    )

            base_margin = base_notional / eff_lev
            full_grid_mult = sum(l_ratios) + sum(s_ratios) + max(0.0, eff_c_pct / 100.0)
            est_base_notional += base_notional
            est_base_margin += base_margin
            est_full_grid_notional += eff_order * full_grid_mult

            eligible.append(
                {
                    "symbol": sym,
                    "name": cn_name,
                    "category": cat,
                    "bid": bid,
                    "ask": ask,
                    "mid": mid,
                    "order_usdt": round(eff_order, 2),
                    "base_notional_usdt": round(base_notional, 2),
                    "base_margin_usdt": round(base_margin, 2),
                    "leverage": eff_lev,
                    "min_notional_usdt": min_notional,
                    "snapped_from_usdt": round(snapped_from, 2) if snapped_from > 0 else 0.0,
                    "is_new_strategy": existing is None or will_takeover_paused,
                    "needs_leverage_sync": existing is None or int(existing.leverage) != eff_lev,
                    "takeover_from_paused": will_takeover_paused,
                    "use_tpl_params": use_tpl_params,
                    "spec": spec,
                }
            )

        f_key = (follower_ex.get("api_key") or "").strip() if use_live else ""
        okx_meta = self.executor._get_okx_meta(f_key) if f_key else {}
        usdt_avail = round(float(self.executor._usdt_avail_by_key.get(f_key, okx_meta.get("usdt_avail_usdt", 0.0)) or 0.0), 2) if use_live else 0.0
        cur_exp = round(self._compute_current_exposure(cur_mode), 2)
        max_exp = round(float(self.risk_config.max_exposure_usdt), 2)
        projected_exp = round(cur_exp + est_base_notional, 2)

        if eligible and projected_exp > max_exp:
            warnings.append(
                f"本次首单名义总额 {est_base_notional:.1f}U + 当前在途敞口 {cur_exp:.1f}U = {projected_exp:.1f}U，超过全局总敞口上限 {max_exp:.1f}U（超出部分将被风控拦截，建议适当调高总敞口或减少选中标的）"
            )
        if use_live and eligible and usdt_avail > 0 and est_base_margin > usdt_avail * 0.92:
            warnings.append(
                f"预计首单需保证金约 {est_base_margin:.2f}U，接近或超过 OKX 当前可用保证金 {usdt_avail:.2f}U（后续逆势补仓还需预留额外保证金）"
            )
        elif use_live and eligible and usdt_avail <= 0:
            warnings.append("未能读取到大于 0 的 OKX 可用 USDT 保证金，请先点击刷新余额确认账户可用资金")
        if snapped_count > 0:
            warnings.append(f"已自动按 OKX 最小开仓额向上补齐 {snapped_count} 个高价合约的单格金额")
        if osc_under_min_notes:
            sample_txt = "、".join(osc_under_min_notes[:6]) + (
                f" 等 {len(osc_under_min_notes)} 个" if len(osc_under_min_notes) > 6 else ""
            )
            warnings.append(
                f"逆向震荡档金额低于 OKX 最小开仓额：{sample_txt}（价格逆向波动时 S1~S{tpl['grid_levels']} 将无法低吸/补仓拉均价，建议调高单格金额或提高逆向 S 档权重）"
            )
        if takeover_count > 0:
            warnings.append(f"包含 {takeover_count} 个原已暂停且空仓的其他策略标的，确认建仓时将自动切换为【多空方向选择】并应用下方策略参数")

        preview_payload = {
            "ok": True,
            "dry_run": bool(req.dry_run),
            "side": side,
            "side_cn": side_cn,
            "trading_mode": cur_mode,
            "requested_count": len(target_syms),
            "eligible_count": len(eligible),
            "skipped_count": len(skipped),
            "snapped_count": snapped_count,
            "takeover_count": takeover_count,
            "active_template": tpl,
            "est_base_notional_usdt": round(est_base_notional, 2),
            "est_base_margin_usdt": round(est_base_margin, 2),
            "est_full_grid_notional_usdt": round(est_full_grid_notional, 2),
            "current_exposure_usdt": cur_exp,
            "projected_exposure_usdt": projected_exp,
            "max_exposure_usdt": max_exp,
            "usdt_avail_usdt": usdt_avail,
            "blockers": blockers,
            "warnings": warnings,
            "eligible": [{k: v for k, v in it.items() if k != "spec"} for it in eligible],
            "skipped": skipped,
        }
        if req.dry_run:
            return preview_payload

        if blockers:
            return {
                **preview_payload,
                "ok": False,
                "error": "；".join(blockers),
            }
        if not eligible:
            return {
                **preview_payload,
                "ok": False,
                "error": "没有可执行开仓的标的（全部已有持仓、受其他策略保护或低于 OKX 最小开仓额）",
            }

        # Persist any user-edited template AND remember this launch cohort for quick re-selection after pause
        launched_order = [it["symbol"] for it in eligible]
        if launched_order:
            self.manual_dir_last_launched = list(dict.fromkeys(launched_order))[:100]
        if isinstance(req.template, dict):
            self.manual_dir_template = dict(tpl)
        if launched_order or isinstance(req.template, dict):
            self._save_manual_dir_pool_sync()

        # Register / activate all eligible MANUAL_DIR_GRID configs BEFORE firing wave entries
        prepared_items: List[Tuple[SymbolStrategy, LongShortGridTracker, Dict[str, Any]]] = []
        for it in eligible:
            sym = it["symbol"]
            existing = self.strategies.get(sym)
            if existing is None or it.get("takeover_from_paused"):
                # Build fresh MANUAL_DIR_GRID config from active template
                prev_tpl = self.manual_dir_template
                self.manual_dir_template = dict(tpl)
                cfg = self._build_manual_dir_symbol_cfg(
                    sym=sym,
                    ref_px=float(it["mid"]),
                    spec=it.get("spec"),
                    order_usdt_override=float(it["order_usdt"]),
                )
                self.manual_dir_template = prev_tpl if not isinstance(req.template, dict) else dict(tpl)
                self._register_symbol_internal(cfg)
                if existing is None and sym in self.math_states:
                    self._seed_initial_ticks(sym, cfg, self.math_states[sym])
            else:
                upd: Dict[str, Any] = {
                    "is_running": True,
                    "auto_disabled_reason": None,
                    "grid_side_mode": "LONG_SHORT",
                }
                if it.get("use_tpl_params"):
                    upd.update(
                        {
                            "order_usdt": float(it["order_usdt"]),
                            "leverage": int(tpl["leverage"]),
                            "grid_levels": int(tpl["grid_levels"]),
                            "grid_step_pct": float(tpl["grid_step_pct"]),
                            "grid_take_profit_pct": float(tpl["grid_take_profit_pct"]),
                            "grid_range_pct": float(tpl["grid_range_pct"]),
                            "grid_stop_loss_pct": float(tpl["grid_stop_loss_pct"]),
                            "sl_trigger_px_type": str(tpl["sl_trigger_px_type"]),
                            "slippage_pct": float(tpl["slippage_pct"]),
                            "grid_recenter_enabled": bool(tpl["grid_recenter_enabled"]),
                            "use_post_only_tp": bool(tpl["use_post_only_tp"]),
                            "rev_l_pcts": str(tpl["rev_l_pcts"]),
                            "rev_s_pcts": str(tpl["rev_s_pcts"]),
                            "rev_c_pct": float(tpl["rev_c_pct"]),
                            "rev_trail_start_level": int(tpl["rev_trail_start_level"]),
                            "rev_trail_retracement_pct": float(tpl["rev_trail_retracement_pct"]),
                            "rev_max_level_mode": str(tpl["rev_max_level_mode"]),
                            "rev_breakeven_start_level": int(tpl["rev_breakeven_start_level"]),
                        }
                    )
                elif abs(float(existing.order_usdt) - float(it["order_usdt"])) > 1e-4:
                    upd["order_usdt"] = float(it["order_usdt"])
                cfg = existing.model_copy(update=upd)
                self.strategies[sym] = cfg
                if sym not in self.grid_trackers:
                    self._register_symbol_internal(cfg)
                else:
                    self.grid_trackers[sym].sync_config(cfg, current_mid=float(it["mid"]))
            for mk in ("SHADOW", "LIVE"):
                dq = self.symbol_rolling_pnls.get((mk, sym))
                if dq is not None:
                    dq.clear()
            if not self.is_guest_preview:
                self.db.upsert_symbol_sync(cfg, user_id=self.user_id)
            prepared_items.append((cfg, self.grid_trackers[sym], it))

        eff_entry_mode = "IOC" if str(getattr(req, "entry_mode", "BBO_LIMIT") or "").upper() == "IOC" else "BBO_LIMIT"
        px_mode_cn = ("买一价挂单" if side == "LONG" else "卖一价挂单") if eff_entry_mode == "BBO_LIMIT" else "对手价吃单(IOC)"
        self._sync_gateway_subscription()
        self.append_log(
            "SIGNAL",
            "SYSTEM",
            f"[多空方向一键{side_cn}·{px_mode_cn}] 正在同时启动 {len(prepared_items)} 个标的建仓（单格 {tpl['order_usdt']:g}U×{tpl['leverage']}x，步长 {tpl['grid_step_pct']*100:.2f}%，预计首单名义 {est_base_notional:.1f}U，跳过 {len(skipped)} 个）",
            mode=cur_mode,
        )

        sem = asyncio.Semaphore(6)
        batch_id = f"mdg-{side.lower()}-{wall_ms()}"

        async def _execute_one(cfg: SymbolStrategy, tracker: LongShortGridTracker, item: Dict[str, Any]) -> Dict[str, Any]:
            sym = cfg.symbol
            async with sem:
                if use_live and item.get("needs_leverage_sync"):
                    try:
                        await self.executor.sync_symbol_leverage(cfg, self.get_execution_exchange_cfg(cfg))
                    except Exception:
                        pass

                mid_now = float(item["mid"])
                last_base_sid = "Q" if side == "LONG" else "QS"
                max_attempts = 1 if eff_entry_mode == "BBO_LIMIT" else 3
                for attempt in range(max_attempts):
                    entry_item: Optional[dict] = None
                    err_msg = ""
                    async with self._get_symbol_exec_lock(sym):
                        bid_n, ask_n, mid_n = self._resolve_live_bbo_for_symbol(sym, allow_default_fallback=not use_live)
                        if mid_n <= 0:
                            bid_n, ask_n, mid_n = float(item["bid"]), float(item["ask"]), float(item["mid"])
                        mid_now = mid_n
                        eff_launch_cfg = (
                            cfg
                            if attempt == 0
                            else cfg.model_copy(update={"slippage_pct": max(float(cfg.slippage_pct), 0.0025 * attempt)})
                        )
                        entry_item, err_msg = tracker.prepare_manual_launch(
                            side=side, bid=bid_n, ask=ask_n, mid=mid_n, cfg=eff_launch_cfg, entry_mode=eff_entry_mode
                        )
                        if entry_item is not None:
                            self.stats_by_mode[cur_mode]["total_signals"] += 1
                            _get_or_init_symbol_stat(self.stats_by_mode[cur_mode], sym)["signals"] += 1

                    if entry_item is None:
                        return {"symbol": sym, "status": "SKIPPED", "message": err_msg or "跳过开仓"}

                    last_base_sid = entry_item["slot_id"]
                    gk = f"{sym}:{last_base_sid}"
                    try:
                        await self._run_grid_entry(cfg, tracker, entry_item, cur_mode)
                    except Exception as exc:
                        if not tracker._has_active_slots():
                            tracker.pause_to_standby(outcome="LAUNCH_FAILED", current_mid=mid_now, cfg=cfg)
                            self._sync_manual_dir_paused_state(cfg, tracker)
                        return {"symbol": sym, "status": "FAILED", "message": f"{type(exc).__name__}: {str(exc)[:80]}"}

                    lv = tracker.levels.get(last_base_sid) or {}
                    if lv.get("status") == "OPEN" and float(lv.get("filled_qty") or 0.0) > 0:
                        return {
                            "symbol": sym,
                            "status": "FILLED",
                            "side": side,
                            "entry_price": float(lv.get("entry_price") or 0.0),
                            "qty": float(lv.get("filled_qty") or 0.0),
                            "order_usdt": float(lv.get("order_usdt") or cfg.order_usdt),
                            "message": f"{'买一' if side == 'LONG' else '卖一'}已成交 @ {float(lv.get('entry_price') or 0.0):.{cfg.price_precision}f}",
                        }
                    p_ord = getattr(tracker.strategy, "pending_entry_order", None)
                    if getattr(tracker.strategy, "cycle_phase", "") == "ENTRY_PENDING" and isinstance(p_ord, dict):
                        lim_px = float(p_ord.get("limit_price") or 0.0)
                        return {
                            "symbol": sym,
                            "status": "PENDING_LIMIT",
                            "side": side,
                            "limit_price": lim_px,
                            "order_id": str(p_ord.get("order_id") or ""),
                            "order_usdt": float(p_ord.get("order_usdt") or cfg.order_usdt),
                            "message": f"已挂{'买一价' if side == 'LONG' else '卖一价'} {lim_px:.{cfg.price_precision}f} 等待成交",
                        }
                    if gk in self._uncertain_grid_notional:
                        return {"symbol": sym, "status": "UNCERTAIN", "message": "实盘发单结果待 OKX 对账确认"}
                    # Structural block already transitioned tracker back to STANDBY -> abort without retry!
                    if getattr(tracker.strategy, "cycle_phase", "") != "LAUNCHING":
                        break
                    # Risk check failure or non-structural IOC miss: wait 150ms and retry with wider slippage
                    if not self._passes_grid_risk_checks(cfg, extra_order_usdt=float(entry_item.get("order_usdt") or cfg.order_usdt)):
                        break
                    if attempt < max_attempts - 1:
                        await asyncio.sleep(0.15)

                if not tracker._has_active_slots() and getattr(tracker.strategy, "cycle_phase", "") == "LAUNCHING":
                    tracker.pause_to_standby(outcome="LAUNCH_FAILED", current_mid=mid_now, cfg=cfg)
                    self._sync_manual_dir_paused_state(cfg, tracker)
                exact_err = str(self._last_grid_entry_error.pop(sym, "") or "").strip()
                return {
                    "symbol": sym,
                    "status": "FAILED",
                    "message": exact_err or "首单未成交或触发风控/保证金拦截，已退回暂停待命",
                }

        # For <= 15 symbols, await exact fills/resting limits inline; for larger waves (up to 100+), run tracked background wave
        if len(prepared_items) <= 15:
            res_list = await asyncio.gather(*[_execute_one(c, t, it) for c, t, it in prepared_items])
            filled_cnt = sum(1 for r in res_list if r["status"] == "FILLED")
            pending_cnt = sum(1 for r in res_list if r["status"] == "PENDING_LIMIT")
            ok_cnt = filled_cnt + pending_cnt
            failed_cnt = sum(1 for r in res_list if r["status"] == "FAILED")
            skipped_exec = sum(1 for r in res_list if r["status"] == "SKIPPED")
            uncertain_cnt = sum(1 for r in res_list if r["status"] == "UNCERTAIN")
            now_ts = wall_ms()
            self._manual_dir_batch_status = {
                "running": False,
                "batch_id": batch_id,
                "side": side,
                "total": len(prepared_items),
                "done": len(res_list),
                "filled": filled_cnt,
                "pending_limit": pending_cnt,
                "failed": failed_cnt,
                "skipped": len(skipped) + skipped_exec,
                "uncertain": uncertain_cnt,
                "started_at": now_ts,
                "finished_at": now_ts,
                "results": list(res_list),
            }
            self._save_open_strategy_state()
            first_fail_reason = next(
                (str(r.get("message") or "") for r in res_list if r.get("status") == "FAILED" and r.get("message")),
                "",
            )
            if pending_cnt > 0 and filled_cnt > 0:
                msg = f"一键{side_cn}完成：已成交 {filled_cnt} 个，挂{'买一' if side == 'LONG' else '卖一'}排队 {pending_cnt} 个"
            elif pending_cnt > 0:
                msg = f"一键{side_cn}已立即挂单{'买一价' if side == 'LONG' else '卖一价'} {pending_cnt}/{len(prepared_items)} 个（成交后自动激活网格）"
            else:
                msg = f"一键{side_cn}完成：成功建仓 {filled_cnt}/{len(prepared_items)} 个"
            if failed_cnt > 0:
                msg += f"，失败/拦截 {failed_cnt} 个"
            if uncertain_cnt > 0:
                msg += f"，待对账 {uncertain_cnt} 个"
            if (len(skipped) + skipped_exec) > 0:
                msg += f"，跳过 {len(skipped) + skipped_exec} 个"
            if ok_cnt == 0 and failed_cnt > 0 and first_fail_reason:
                msg = f"一键{side_cn}未成功（0/{len(prepared_items)} 挂单/成交）：{first_fail_reason}"
            all_failed = ok_cnt == 0 and uncertain_cnt == 0 and failed_cnt > 0
            return {
                **preview_payload,
                "ok": not all_failed,
                "error": msg if all_failed else "",
                "async_batch": False,
                "batch_id": batch_id,
                "entry_mode": eff_entry_mode,
                "filled_count": filled_cnt,
                "pending_limit_count": pending_cnt,
                "failed_count": failed_cnt,
                "uncertain_count": uncertain_cnt,
                "results": list(res_list),
                "message": msg,
            }

        self._manual_dir_batch_status = {
            "running": True,
            "batch_id": batch_id,
            "side": side,
            "total": len(prepared_items),
            "done": 0,
            "filled": 0,
            "pending_limit": 0,
            "failed": 0,
            "skipped": len(skipped),
            "uncertain": 0,
            "started_at": wall_ms(),
            "finished_at": 0,
            "results": [],
        }

        async def _run_wave():
            try:
                async def _tracked(c: SymbolStrategy, t: LongShortGridTracker, it: Dict[str, Any]):
                    r = await _execute_one(c, t, it)
                    st = self._manual_dir_batch_status
                    st["done"] = int(st.get("done", 0)) + 1
                    if r["status"] == "FILLED":
                        st["filled"] = int(st.get("filled", 0)) + 1
                    elif r["status"] == "PENDING_LIMIT":
                        st["pending_limit"] = int(st.get("pending_limit", 0)) + 1
                    elif r["status"] == "FAILED":
                        st["failed"] = int(st.get("failed", 0)) + 1
                    elif r["status"] == "UNCERTAIN":
                        st["uncertain"] = int(st.get("uncertain", 0)) + 1
                    else:
                        st["skipped"] = int(st.get("skipped", 0)) + 1
                    st["results"].append(r)
                    return r

                await asyncio.gather(*[_tracked(c, t, it) for c, t, it in prepared_items])
            finally:
                st = self._manual_dir_batch_status
                st["running"] = False
                st["finished_at"] = wall_ms()
                self._save_open_strategy_state()
                self.append_log(
                    "INFO",
                    "SYSTEM",
                    f"[多空方向批量{side_cn}完成] 共执行 {st['total']} 个：已成交 {st['filled']} 个，挂{'买一' if side == 'LONG' else '卖一'}排队 {st.get('pending_limit', 0)} 个，失败/拦截 {st['failed']} 个",
                    mode=cur_mode,
                )

        self._spawn_task(_run_wave())
        return {
            **preview_payload,
            "ok": True,
            "async_batch": True,
            "batch_id": batch_id,
            "entry_mode": eff_entry_mode,
            "queued_count": len(prepared_items),
            "message": f"已并发派发 {len(prepared_items)} 个标的一键{side_cn}（{px_mode_cn}），实时进度可在控制台查看",
        }

    async def close_manual_directional(self, req: ManualDirCloseRequest) -> Dict[str, Any]:
        filter_set = (
            {self._normalize_okx_swap_input(s) for s in req.symbols if str(s).strip()}
            if req.symbols
            else None
        )
        targets: List[Tuple[str, str]] = []
        pending_cancels: List[Tuple[str, SymbolStrategy, LongShortGridTracker, dict]] = []
        aborted_launching: List[str] = []

        for sym, cfg in list(self.strategies.items()):
            if cfg.strategy_type != "MANUAL_DIR_GRID":
                continue
            if filter_set is not None and sym not in filter_set:
                continue
            tracker = self.grid_trackers.get(sym)
            if not tracker:
                continue
            p_ord = getattr(tracker.strategy, "pending_entry_order", None)
            if getattr(tracker.strategy, "cycle_phase", "") == "ENTRY_PENDING" and isinstance(p_ord, dict):
                pending_cancels.append((sym, cfg, tracker, dict(p_ord)))
            open_sides = {
                str(lv.get("side") or "")
                for lv in tracker.levels.values()
                if lv.get("status") in ("OPEN", "EXITING") and lv.get("side") in ("LONG", "SHORT")
            }
            if open_sides:
                for sd in sorted(open_sides):
                    targets.append((sym, sd))
            elif getattr(tracker.strategy, "cycle_phase", "") == "LAUNCHING":
                _, _, mid = self._resolve_live_bbo_for_symbol(sym, allow_default_fallback=False)
                tracker.pause_to_standby(outcome="MANUAL_STANDBY", current_mid=mid, cfg=cfg)
                self._sync_manual_dir_paused_state(cfg, tracker)
                aborted_launching.append(sym)

        if not targets and not pending_cancels and not aborted_launching:
            return {
                "ok": True,
                "closed_count": 0,
                "failed_count": 0,
                "results": [],
                "message": "当前没有运行中或挂单中的多空方向选择标的，所有标的均处于暂停待命状态",
            }

        canceled_pending = 0
        cancel_results: List[Dict[str, Any]] = []
        for sym, cfg_p, trk_p, p_ord in pending_cancels:
            ord_id = str(p_ord.get("order_id") or "")
            p_side = str(p_ord.get("side") or "LONG")
            follower_ex = self.get_execution_exchange_cfg(cfg_p)
            c_res = await self.executor.cancel_entry_limit_order(sym, ord_id, follower_ex)
            async with self._get_symbol_exec_lock(sym):
                if c_res.get("filled") and float(c_res.get("acc_fill_ct") or 0.0) > 0:
                    await self._activate_pending_bbo_entry_fill(
                        cfg=cfg_p,
                        tracker=trk_p,
                        pending_ord=p_ord,
                        acc_contracts=float(c_res["acc_fill_ct"]),
                        avg_px=float(c_res.get("avg_px") or p_ord.get("limit_price") or 0.0),
                        fee_usdt=float(c_res.get("fee_usdt") or 0.0),
                        exec_mode=self.risk_config.trading_mode,
                        order_id=ord_id,
                    )
                    if (sym, p_side) not in targets:
                        targets.append((sym, p_side))
                else:
                    _, _, mid_p = self._resolve_live_bbo_for_symbol(sym, allow_default_fallback=False)
                    trk_p.clear_pending_entry_limit(outcome="MANUAL_STANDBY", current_mid=mid_p, cfg=cfg_p)
                    self._sync_manual_dir_paused_state(cfg_p, trk_p)
                    if not self.is_guest_preview and ord_id:
                        self.db.update_order_status_async(ord_id, "CANCELED", filled_qty=0.0, user_id=self.user_id)
                    canceled_pending += 1
                    cancel_results.append({"symbol": sym, "side": p_side, "ok": True, "message": "已撤单并切回待命"})

        sem = asyncio.Semaphore(5)

        async def _close_one(sym: str, side: str) -> Dict[str, Any]:
            async with sem:
                try:
                    res = await self.manual_close_position(symbol=sym, side=side)
                    return {
                        "symbol": sym,
                        "side": side,
                        "ok": bool(res.get("ok")),
                        "message": str(res.get("message") or ""),
                    }
                except Exception as exc:
                    return {
                        "symbol": sym,
                        "side": side,
                        "ok": False,
                        "message": f"{type(exc).__name__}: {str(exc)[:80]}",
                    }

        res_list = await asyncio.gather(*[_close_one(sym, sd) for sym, sd in targets]) if targets else []
        closed_cnt = sum(1 for r in res_list if r["ok"]) + canceled_pending + len(aborted_launching)
        failed_cnt = sum(1 for r in res_list if not r["ok"])
        self._save_open_strategy_state()
        parts = []
        if sum(1 for r in res_list if r["ok"]) > 0:
            parts.append(f"平仓 {sum(1 for r in res_list if r['ok'])} 个")
        if canceled_pending > 0:
            parts.append(f"撤单 {canceled_pending} 个")
        if aborted_launching:
            parts.append(f"中止 {len(aborted_launching)} 个")
        msg = f"已处理并切回暂停待命（{'、'.join(parts) if parts else f'{closed_cnt} 个'}）" + (
            f"，失败 {failed_cnt} 个" if failed_cnt > 0 else ""
        )
        return {
            "ok": failed_cnt == 0,
            "closed_count": closed_cnt,
            "canceled_pending_count": canceled_pending,
            "failed_count": failed_cnt,
            "aborted_launching": aborted_launching,
            "results": cancel_results + list(res_list),
            "message": msg,
        }

    # ==================== Watchlist Single & Batch Pause / Resume Controls ====================

    async def toggle_symbol_pause(
        self,
        symbol: str,
        is_running: bool,
        close_positions: bool = False,
    ) -> Dict[str, Any]:
        """
        Toggles an individual monitored symbol between running (`is_running=True`) and paused (`is_running=False`).
        - Soft pause (`is_running=False, close_positions=False`): stops new entries immediately while keeping
          any existing open positions & exchange TP/SL protection intact.
        - Hard pause (`is_running=False, close_positions=True`): delegates to `pause_and_close_symbol` to flatten
          positions & cancel pending orders.
        - Resume (`is_running=True`): clears manual pause reason, re-anchors drifted flat grids, and saves.
        """
        sym = canonicalize_unified_symbol(symbol)
        cfg = self.strategies.get(sym)
        if cfg is None:
            return {"ok": False, "message": f"未找到监控合约 {sym}"}

        if not is_running and close_positions:
            return await self.pause_and_close_symbol(sym, reason="用户手动暂停运行并平仓撤单")

        prev_running = bool(cfg.is_running)
        cfg.is_running = bool(is_running)
        if cfg.is_running:
            cfg.auto_disabled_reason = None
            for mk in ("SHADOW", "LIVE"):
                dq = self.symbol_rolling_pnls.get((mk, sym))
                if dq is not None:
                    dq.clear()
            trk = self.grid_trackers.get(sym)
            if (
                not prev_running
                and trk is not None
                and is_grid_strategy(cfg.strategy_type)
                and not trk._has_active_slots()
                and getattr(trk.strategy, "cycle_phase", "ACTIVE") == "ACTIVE"
            ):
                _, _, live_mid = self._resolve_live_bbo_for_symbol(sym, allow_default_fallback=False)
                if (
                    live_mid > 0
                    and trk.center_price > 0
                    and abs(live_mid - trk.center_price) / trk.center_price >= max(0.0001, float(cfg.grid_step_pct))
                ):
                    bbw_inf = self.gateway.get_volatility_regime(sym, cfg.bbw_timeframe)
                    trk.recenter(live_mid, cfg, bbw_info=bbw_inf)
        else:
            cfg.auto_disabled_reason = "用户手动暂停新开仓"

        if not self.is_guest_preview:
            self.db.upsert_symbol_sync(cfg, user_id=self.user_id)
        self._sync_gateway_subscription()
        self._save_open_strategy_state()
        act_cn = "启用运行" if cfg.is_running else "暂停新开仓"
        self.append_log("INFO", sym, f"[合约状态切换] {sym} 已{act_cn}")
        return {
            "ok": True,
            "symbol": sym,
            "is_running": cfg.is_running,
            "message": f"{sym.replace(':USDT', '')} 已{act_cn}",
        }

    async def batch_toggle_symbols_pause(
        self,
        is_running: bool,
        close_positions: bool = False,
        symbols: Optional[List[str]] = None,
    ) -> Dict[str, Any]:
        """One-click Pause All or Resume All for monitored contracts in the watchlist."""
        filter_set = (
            {canonicalize_unified_symbol(s) for s in symbols if str(s).strip()}
            if symbols
            else None
        )
        targets = [
            sym
            for sym, cfg in self.strategies.items()
            if (filter_set is None or sym in filter_set) and (bool(cfg.is_running) != bool(is_running) or (not is_running and close_positions))
        ]
        if not targets:
            msg = "全部监控合约均已处于运行状态" if is_running else "全部监控合约均已处于暂停状态"
            return {"ok": True, "updated_count": 0, "closed_positions": 0, "failed_count": 0, "message": msg}

        if not is_running and close_positions:
            sem = asyncio.Semaphore(5)

            async def _hard_pause(s: str) -> Dict[str, Any]:
                async with sem:
                    return await self.pause_and_close_symbol(s, reason="用户一键暂停并平仓撤单")

            res_list = await asyncio.gather(*[_hard_pause(s) for s in targets])
            ok_cnt = sum(1 for r in res_list if r.get("ok"))
            fail_cnt = len(res_list) - ok_cnt
            closed_pos = sum(int(r.get("closed_positions", 0) or 0) for r in res_list)
            msg = f"已一键暂停并清理 {ok_cnt} 个合约（平仓 {closed_pos} 笔）" + (f"，失败 {fail_cnt} 个" if fail_cnt else "")
            return {
                "ok": fail_cnt == 0,
                "updated_count": ok_cnt,
                "closed_positions": closed_pos,
                "failed_count": fail_cnt,
                "message": msg,
            }

        updated_cnt = 0
        for sym in targets:
            cfg = self.strategies.get(sym)
            if cfg is None:
                continue
            prev_running = bool(cfg.is_running)
            cfg.is_running = bool(is_running)
            if cfg.is_running:
                cfg.auto_disabled_reason = None
                for mk in ("SHADOW", "LIVE"):
                    dq = self.symbol_rolling_pnls.get((mk, sym))
                    if dq is not None:
                        dq.clear()
                trk = self.grid_trackers.get(sym)
                if (
                    not prev_running
                    and trk is not None
                    and is_grid_strategy(cfg.strategy_type)
                    and not trk._has_active_slots()
                    and getattr(trk.strategy, "cycle_phase", "ACTIVE") == "ACTIVE"
                ):
                    _, _, live_mid = self._resolve_live_bbo_for_symbol(sym, allow_default_fallback=False)
                    if (
                        live_mid > 0
                        and trk.center_price > 0
                        and abs(live_mid - trk.center_price) / trk.center_price >= max(0.0001, float(cfg.grid_step_pct))
                    ):
                        bbw_inf = self.gateway.get_volatility_regime(sym, cfg.bbw_timeframe)
                        trk.recenter(live_mid, cfg, bbw_info=bbw_inf)
            else:
                cfg.auto_disabled_reason = "用户一键暂停新开仓"
            if not self.is_guest_preview:
                self.db.upsert_symbol_sync(cfg, user_id=self.user_id)
            updated_cnt += 1

        self._sync_gateway_subscription()
        self._save_open_strategy_state()
        act_cn = "一键全部启用" if is_running else "一键全部暂停（保留在途持仓与交易所止盈止损）"
        self.append_log("INFO", "SYSTEM", f"[批量合约状态] 已对 {updated_cnt} 个监控合约执行{act_cn}")
        return {
            "ok": True,
            "updated_count": updated_cnt,
            "closed_positions": 0,
            "failed_count": 0,
            "message": f"已{act_cn}，共更新 {updated_cnt} 个合约",
        }

    def get_leader_And_follower_cfg(self) -> tuple[Dict[str, Any], Dict[str, Any]]:
        leader = next(
            (ex for ex in self.exchanges.values() if ex["role"] == "leader" and ex["is_active"]),
            self.exchanges.get("binanceusdm", {"exchange_id": "binanceusdm", "display_name": "Binance USDM", "taker_fee": 0.0004, "maker_fee": 0.00018}),
        )
        active_followers = [ex for ex in self.exchanges.values() if ex["role"] == "follower" and ex["is_active"]]
        okx_ex = self.exchanges.get("okx")
        if okx_ex and okx_ex.get("role") == "follower" and okx_ex.get("is_active") and (
            okx_ex.get("auth_status") == "VERIFIED" or okx_ex.get("has_credentials") or bool(okx_ex.get("api_key"))
        ):
            follower = okx_ex
        else:
            follower = (
                next((ex for ex in active_followers if ex.get("auth_status") == "VERIFIED"), None)
                or next((ex for ex in active_followers if ex.get("has_credentials") or bool(ex.get("api_key"))), None)
                or (okx_ex if okx_ex and okx_ex.get("is_active") else None)
                or next(iter(active_followers), None)
                or self.exchanges.get("okx", {"exchange_id": "okx", "display_name": "OKX Swap", "taker_fee": 0.0005, "maker_fee": 0.00020})
            )
        return leader, follower

    def get_execution_exchange_cfg(self, cfg: Optional[SymbolStrategy] = None) -> Dict[str, Any]:
        """Resolves per-symbol execution venue so traditional-broker symbols NEVER mis-route to OKX."""
        _, default_follower = self.get_leader_And_follower_cfg()
        if cfg is None:
            return default_follower
        sym_ex_id = str(getattr(cfg, "exchange_id", "") or "").strip().lower()
        if not sym_ex_id:
            return default_follower
        if sym_ex_id in self.exchanges:
            return self.exchanges[sym_ex_id]
        return {
            "exchange_id": sym_ex_id,
            "display_name": sym_ex_id.upper(),
            "role": "follower",
            "is_active": False,
            "taker_fee": 0.0003 if is_traditional_broker(sym_ex_id) else 0.0005,
            "maker_fee": 0.0001 if is_traditional_broker(sym_ex_id) else 0.0002,
            "auth_status": "UNCONFIGURED",
            "auth_message": f"{sym_ex_id.upper()} 未配置 API 凭证",
            "account_equity_usdt": 0.0,
        }

    async def verify_and_update_exchange(
        self,
        exchange_id: str,
        auto_upgrade_okx_mode: bool = False,
        silent_if_ok: bool = False,
    ) -> Dict[str, Any]:
        if self.is_guest_preview:
            return {"ok": False, "auth_status": "GUEST_PREVIEW", "auth_message": "游客模式不支持修改交易所密钥", "account_equity_usdt": 0.0}
        for ex in self.db.load_exchanges_sync(user_id=self.user_id):
            self.exchanges[ex["exchange_id"]] = ex
        ex_row = self.exchanges.get(exchange_id)
        if not ex_row:
            return {"ok": False, "auth_status": "ERROR", "auth_message": "交易所不存在", "account_equity_usdt": 0.0}

        res = await self.executor.verify_exchange_credentials(
            ex_row, auto_upgrade_okx_mode=auto_upgrade_okx_mode
        )
        self.db.update_exchange_auth_status_sync(
            exchange_id=exchange_id,
            auth_status=res["auth_status"],
            auth_message=res["auth_message"],
            account_equity_usdt=res.get("account_equity_usdt", 0.0),
            user_id=self.user_id,
        )
        for ex in self.db.load_exchanges_sync(user_id=self.user_id):
            self.exchanges[ex["exchange_id"]] = ex
        self._bump_state_rev()

        disp = ex_row.get("display_name", exchange_id)
        if res["ok"]:
            if not silent_if_ok:
                self.append_log("FILL", "AUTH", f"[API验证通过] {disp}: {res['auth_message']}", mode="LIVE")
                self.append_log("INFO", "AUTH", f"[API验证通过] {disp}: {res['auth_message']}", mode="SHADOW")
        elif res["auth_status"] != "UNCONFIGURED":
            self.append_log("WARN", "AUTH", f"[API配置异常] {disp}: {res['auth_message']}", mode="LIVE")
            self.append_log("WARN", "AUTH", f"[API配置异常] {disp}: {res['auth_message']}", mode="SHADOW")
        return res

    async def refresh_live_account_balance(self) -> Dict[str, Any]:
        """Periodically refreshes real OKX `availEq` & `totalEq` in LIVE mode without noisy log spam."""
        if self.is_guest_preview or self.risk_config.trading_mode != "LIVE":
            return {"ok": False}
        _, follower_ex = self.get_leader_And_follower_cfg()
        ex_id = str(follower_ex.get("exchange_id", "okx") or "okx").lower()
        if ex_id != "okx" or follower_ex.get("auth_status") != "VERIFIED":
            return {"ok": False}
        bal = await self.executor.refresh_okx_account_balance(follower_ex)
        if bal.get("ok"):
            eq_val = float(bal.get("account_equity_usdt") or 0.0)
            if eq_val > 0:
                follower_ex["account_equity_usdt"] = eq_val
                if "okx" in self.exchanges:
                    self.exchanges["okx"]["account_equity_usdt"] = eq_val
                    old_msg = str(self.exchanges["okx"].get("auth_message") or "")
                    if "权益:" in old_msg:
                        new_msg = re.sub(r"权益:\s*[\d.]+\s*USDT", f"权益: {eq_val:.2f} USDT", old_msg)
                        self.exchanges["okx"]["auth_message"] = new_msg
                        follower_ex["auth_message"] = new_msg
            self._bump_state_rev()
        return bal

    async def switch_okx_account_mode(self, exchange_id: str = "okx", target_level: str = "2") -> Dict[str, Any]:
        if self.is_guest_preview:
            return {"ok": False, "message": "游客模式无法操作"}
        for ex in self.db.load_exchanges_sync(user_id=self.user_id):
            self.exchanges[ex["exchange_id"]] = ex
        ex_row = self.exchanges.get(exchange_id)
        if not ex_row:
            return {"ok": False, "message": "交易所配置不存在"}
        res = await self.executor.switch_okx_account_level(ex_row, target_level=target_level)
        if res.get("ok") and res.get("verify_result"):
            ver = res["verify_result"]
            self.db.update_exchange_auth_status_sync(
                exchange_id=exchange_id,
                auth_status=ver["auth_status"],
                auth_message=ver["auth_message"],
                account_equity_usdt=ver.get("account_equity_usdt", 0.0),
                user_id=self.user_id,
            )
            for ex in self.db.load_exchanges_sync(user_id=self.user_id):
                self.exchanges[ex["exchange_id"]] = ex
            self._bump_state_rev()
            self.append_log("FILL", "AUTH", f"[账户模式切换成功] {res['message']}", mode="LIVE")
        else:
            self.append_log("WARN", "AUTH", f"[账户模式切换提示] {res.get('message')}", mode="LIVE")
        return res

    def clear_exchange_credentials(self, exchange_id: str) -> Dict[str, Any]:
        if self.is_guest_preview:
            return {"ok": False, "message": "游客模式无法操作"}
        prev_ex = self.exchanges.get(exchange_id, {})
        disp = "全部交易所" if exchange_id == "ALL" else prev_ex.get("display_name", exchange_id)
        self.db.clear_exchange_credentials_sync(exchange_id, user_id=self.user_id)
        for ex in self.db.load_exchanges_sync(user_id=self.user_id):
            self.exchanges[ex["exchange_id"]] = ex

        _, follower_ex = self.get_leader_And_follower_cfg()
        if exchange_id == "ALL" or follower_ex.get("exchange_id") == exchange_id:
            self.trading_active_by_mode["LIVE"] = False
            self.exchange_live_positions.clear()
            if self._okx_private_ws is not None:
                ws_ref = self._okx_private_ws
                self._okx_private_ws = None
                try:
                    asyncio.get_running_loop()
                    self._spawn_task(ws_ref.stop())
                except RuntimeError:
                    ws_ref._running = False

        msg = f"已清除 {disp} 本地加密保存的 API Key、Secret 及口令数据"
        self.append_log("WARN", "AUTH", f"[清除API密钥] {msg}", mode="LIVE")
        self.append_log("INFO", "AUTH", f"[清除API密钥] {msg}", mode="SHADOW")
        self.persist_runtime_state()
        return {"ok": True, "message": msg}

    async def switch_trading_mode(self, new_mode: str, preserve_user_started: bool = False):
        if self.is_guest_preview and new_mode == "LIVE":
            return
        prev_mode = self.risk_config.trading_mode
        self.risk_config.trading_mode = new_mode

        if prev_mode != new_mode:
            # Strictly isolate active grid slot state across SHADOW <-> LIVE transitions
            for gk in [k for k, v in list(self.active_grid_positions.items()) if v.get("mode", prev_mode) == prev_mode]:
                self.active_grid_positions.pop(gk, None)
            self._uncertain_grid_notional.clear()
            target_sym_stats = self.stats_by_mode.get(new_mode, {}).get("symbol_stats", {})
            for sym, trk in list(self.grid_trackers.items()):
                trk.reset_runtime_state()
                s_st = target_sym_stats.get(sym, {})
                trk.completed_cycles = int(s_st.get("wins", 0) or 0)
                trk.total_net_pnl = round(float(s_st.get("net_pnl", 0.0) or 0.0), 4)

        if new_mode == "LIVE":
            if self._owns_gateway:
                self.gateway.feed_mode = "REAL_WS"
            else:
                self.gateway.set_subscriber_mode(self._subscriber_id, "REAL_WS")

            if prev_mode != "LIVE":
                # Wipe simulated ticks so LIVE mode shows 100% real exchange prices immediately
                for sym, m in self.math_states.items():
                    m.reset_ticks()
                await self.gateway.fetch_real_bbo_snapshot(emit_immediately=False)
                for sym, cfg in self.strategies.items():
                    self._sync_cfg_with_exchange_spec(cfg)
                    m = self.math_states.get(sym)
                    if m:
                        self._seed_initial_ticks(sym, cfg, m)

            _, follower_ex = self.get_leader_And_follower_cfg()
            if follower_ex.get("has_api_key") or follower_ex.get("has_api_secret") or follower_ex.get("has_passphrase"):
                await self.verify_and_update_exchange(follower_ex["exchange_id"])
                _, follower_ex = self.get_leader_And_follower_cfg()

            auth_st = follower_ex.get("auth_status", "UNCONFIGURED")
            auth_msg = follower_ex.get("auth_message", "未配置 API 密钥")
            if auth_st == "VERIFIED":
                if not preserve_user_started:
                    self.trading_active_by_mode["LIVE"] = True
                if not self.is_guest_preview and self.user_id > 0:
                    if self._okx_private_ws is None:
                        self._okx_private_ws = OkxPrivateWsClient(
                            get_creds_fn=self._get_live_okx_ws_creds,
                            on_order_event=self._handle_okx_private_order_event,
                            on_algo_event=self._handle_okx_private_algo_event,
                        )
                    self._okx_private_ws.start()
                    self._spawn_task(self.sync_live_exchange_positions(trigger="mode_switch"))
                self.append_log(
                    "FILL",
                    "LIVE_MODE",
                    f"[切换实盘通道] 已载入 Binance & OKX 真实盘口价格 | 执行所 ({follower_ex.get('display_name')}) {auth_msg} -> {'自动交易运行中' if self.trading_active_by_mode.get('LIVE') else '待命'}",
                    mode="LIVE",
                )
            else:
                self.trading_active_by_mode["LIVE"] = False
                self.append_log(
                    "WARN",
                    "LIVE_MODE",
                    f"[切换实盘通道] 已载入 Binance & OKX 真实盘口价格 | 执行所 ({follower_ex.get('display_name')}) 状态: {auth_msg}",
                    mode="LIVE",
                )
        else:
            if self._okx_private_ws is not None:
                try:
                    await self._okx_private_ws.stop()
                except Exception:
                    pass
            desired = "SIMULATOR" if self.risk_config.feed_source != "REAL_WS" else "REAL_WS"
            if self._owns_gateway:
                self.gateway.feed_mode = desired
            else:
                self.gateway.set_subscriber_mode(self._subscriber_id, desired)
            if prev_mode == "LIVE" and desired == "SIMULATOR":
                for sym, m in self.math_states.items():
                    m.reset_ticks()
                for sym, cfg in self.strategies.items():
                    m = self.math_states.get(sym)
                    if m:
                        self._seed_initial_ticks(sym, cfg, m)
            self.append_log("INFO", "SHADOW_MODE", "[切换模拟盘] 已恢复高频脉冲模拟盘视图", mode="SHADOW")
        self.persist_runtime_state()

    def sync_owner_vip_status(self, user_info: Optional[dict] = None) -> bool:
        """Refreshes cached owner VIP expiration metadata and returns whether live trading is permitted."""
        if self.is_guest_preview or self.user_id <= 0 or (self._get_user_fn is None and user_info is None):
            return True
        info = user_info if user_info is not None else self._get_user_fn(self.user_id)
        self._owner_vip_checked_mono = mono_ms()
        if not info:
            self._owner_is_active = False
            self._owner_is_admin = False
            self._owner_vip_expires_at = 0
            return False
        self._owner_is_active = bool(info.get("is_active", True))
        self._owner_is_admin = bool(info.get("is_admin", False) or info.get("role") == "admin")
        self._owner_vip_expires_at = int(info.get("vip_expires_at") or 0)
        now_s = int(time.time())
        valid = self._owner_is_active and (self._owner_is_admin or self._owner_vip_expires_at > now_s)
        if valid:
            self._owner_vip_enforced_stop = False
        return valid

    def is_owner_vip_valid_realtime(self) -> bool:
        """O(1) per-tick check with 10s DB refresh; blocks orders the exact second VIP expires."""
        if self.is_guest_preview or self.user_id <= 0 or self._get_user_fn is None:
            return True
        now_m = mono_ms()
        if self._owner_vip_checked_mono <= 0.0 or (now_m - self._owner_vip_checked_mono >= 10_000.0):
            return self.sync_owner_vip_status()
        if not self._owner_is_active:
            return False
        if self._owner_is_admin:
            return True
        return self._owner_vip_expires_at > int(time.time())

    async def enforce_vip_expired_stop(
        self,
        reason: str = "VIP 会员已到期，所有运行中的策略已自动停止，无法继续使用交易系统；请续费或使用积分兑换会员",
    ) -> int:
        """Immediately stops automated trading AND pauses EVERY running symbol strategy on VIP expiration/revocation."""
        stopped_strategies = 0
        was_trading = bool(self.trading_active_by_mode.get("LIVE") or self.trading_active_by_mode.get("SHADOW"))
        self.trading_active_by_mode["LIVE"] = False
        self.trading_active_by_mode["SHADOW"] = False

        for cfg in self.strategies.values():
            if cfg.is_running:
                cfg.is_running = False
                cfg.auto_disabled_reason = reason
                stopped_strategies += 1
                if not self.is_guest_preview:
                    try:
                        self.db.upsert_symbol_sync(cfg, user_id=self.user_id)
                    except Exception:
                        pass

        db_stopped = 0
        if not self.is_guest_preview and self.user_id > 0:
            try:
                db_stopped = self.db.stop_all_user_strategies_sync(self.user_id, reason)
            except Exception:
                pass
        stopped_total = max(stopped_strategies, db_stopped)

        if stopped_total > 0 or was_trading or not self._owner_vip_enforced_stop:
            self._owner_vip_enforced_stop = True
            self.persist_runtime_state(sync=True)
            self._save_open_strategy_state()
            detail = (
                f"[会员到期停机] {reason}（已自动停止 {stopped_total} 个运行中策略）"
                if stopped_total > 0
                else f"[会员到期停机] {reason}"
            )
            self.append_log("WARN", "VIP_EXPIRED", detail, mode="LIVE")
            if not self.is_guest_preview:
                self.db.record_risk_event_async("WARN", "VIP_EXPIRED", "SYSTEM", detail, user_id=self.user_id)
        return stopped_total

    async def set_trading_active(self, active: bool) -> Dict[str, Any]:
        cur_mode = self.risk_config.trading_mode
        if not active:
            self.trading_active_by_mode[cur_mode] = False
            self.persist_runtime_state()
            self._save_open_strategy_state()
            mode_label = "实盘通道" if cur_mode == "LIVE" else "影子模拟盘"
            msg = f"已停止{mode_label}自动交易（当前仅实时刷新行情，不会发送任何新订单）"
            self.append_log("WARN", "CONTROL", f"[停止自动交易] {msg}", mode=cur_mode)
            return {"ok": True, "trading_active": False, "message": msg}

        if not self.is_guest_preview and self.user_id > 0 and self._get_user_fn is not None:
            if not self.sync_owner_vip_status():
                await self.enforce_vip_expired_stop()
                return {
                    "ok": False,
                    "require_vip": True,
                    "trading_active": False,
                    "message": "VIP 会员已到期或未开通，所有策略已自动停止，无法启动交易系统；请前往会员中心续费或用积分兑换会员",
                }

        if self.risk_config.kill_switch_active:
            self.risk_config.kill_switch_active = False

        if cur_mode == "SHADOW":
            self.trading_active_by_mode["SHADOW"] = True
            self.persist_runtime_state()
            msg = "影子模拟盘自动狙击交易已启动，正在实时扫描价差脉冲"
            self.append_log("INFO", "CONTROL", f"[开始自动交易] {msg}", mode="SHADOW")
            return {"ok": True, "trading_active": True, "message": msg}

        # LIVE mode: validate Follower credentials before allowing trading to start!
        _, follower_ex = self.get_leader_And_follower_cfg()
        ver_res = await self.verify_and_update_exchange(follower_ex["exchange_id"])
        _, follower_ex = self.get_leader_And_follower_cfg()

        if not ver_res.get("ok") or follower_ex.get("auth_status") != "VERIFIED":
            self.trading_active_by_mode["LIVE"] = False
            self.persist_runtime_state()
            err_detail = follower_ex.get("auth_message") or "未配置有效的执行所 API 密钥"
            msg = f"无法开始实盘交易：{follower_ex.get('display_name')} {err_detail}"
            self.append_log("CRITICAL", "CONTROL", f"[实盘启动阻断] {msg}", mode="LIVE")
            return {"ok": False, "trading_active": False, "message": msg}

        sync_res = await self.sync_live_exchange_positions(trigger="resume")
        self.trading_active_by_mode["LIVE"] = True
        self.persist_runtime_state()
        synced_cnt = int(sync_res.get("synced_count") or 0)
        rec_cnt = int(sync_res.get("recovered_count") or 0)
        sync_note = (
            f" · 已识别并接管交易所 {synced_cnt} 笔在途持仓" + (f"（新恢复 {rec_cnt} 笔）" if rec_cnt > 0 else "")
            if synced_cnt > 0
            else ""
        )
        msg = f"实盘自动交易已启动！{follower_ex.get('display_name')} ({follower_ex.get('auth_message')}){sync_note}"
        self.append_log("FILL", "CONTROL", f"[实盘交易启动] {msg}", mode="LIVE")
        return {"ok": True, "trading_active": True, "message": msg}

    # ==================== High-Frequency Market Data Callbacks ====================
    def _handle_follower_bbo(self, sym: str, bid: float, ask: float, bid_qty: float, ask_qty: float):
        m_state = self.math_states.get(sym)
        if not m_state:
            return
        cfg = self.strategies.get(sym)
        use_full_math = (
            self.is_guest_preview
            or (cfg is not None and cfg.strategy_type == "LEAD_LAG")
            or (sym in self._active_radar_symbols)
        )
        if use_full_math:
            m_state.on_follower_tick(bid, ask, bid_qty, ask_qty)
        else:
            m_state.on_follower_tick_light(bid, ask, bid_qty, ask_qty)
        ev = self.book_events.get(sym)
        if ev:
            ev.set()

        # Keep exchange-authoritative live positions' mark price & USDT PnL updated tick-by-tick
        if not self.is_guest_preview and self.risk_config.trading_mode == "LIVE" and self.exchange_live_positions:
            prec_ex = cfg.price_precision if cfg else 6
            for ex_side in ("LONG", "SHORT"):
                ex_pos = self.exchange_live_positions.get(f"{sym}:{ex_side}")
                if ex_pos:
                    ex_e = float(ex_pos.get("entry_price") or 0.0)
                    ex_q = float(ex_pos.get("qty") or 0.0)
                    if ex_e > 0 and ex_q > 0:
                        ex_mark = bid if ex_side == "LONG" else ask
                        ex_pos["mark_price"] = round(ex_mark, prec_ex)
                        ex_pos["notional_usdt"] = round(ex_q * ex_mark, 4)
                        ex_pos["unrealized_usdt"] = round(
                            ((ex_mark - ex_e) if ex_side == "LONG" else (ex_e - ex_mark)) * ex_q,
                            4,
                        )
                        _, follower_ex_live = self.get_leader_And_follower_cfg()
                        ex_rt_fee = 2.0 * float(follower_ex_live.get("taker_fee", 0.0005))
                        raw_ex_r = (ex_mark - ex_e) / ex_e if ex_side == "LONG" else (ex_e - ex_mark) / ex_e
                        ex_pos["unrealized_net_pct"] = round(raw_ex_r - ex_rt_fee, 6)

        if not cfg:
            return

        # Keep live mark price & real-time unrealized USDT PnL fresh for active LEAD_LAG positions
        ap = self.active_positions.get(sym)
        if ap:
            e_px = float(ap.get("entry_price") or 0.0)
            if e_px > 0:
                mark_px = bid if ap.get("side") == "LONG" else ask
                _, follower_ex_ap = self.get_leader_And_follower_cfg()
                ap_taker = float(follower_ex_ap.get("taker_fee", 0.0005))
                ap_maker = float(follower_ex_ap.get("maker_fee", 0.0002))
                rt_fee_ap = ap_taker + (ap_maker if cfg.use_post_only_tp else ap_taker)
                raw_r = (mark_px - e_px) / e_px if ap.get("side") == "LONG" else (e_px - mark_px) / e_px
                ap["mark_price"] = round(mark_px, cfg.price_precision)
                ap["unrealized_net_pct"] = round(raw_r - rt_fee_ap, 6)
                q = float(ap.get("qty") or 0.0)
                if q > 0:
                    ap["unrealized_usdt"] = round(
                        ((mark_px - e_px) if ap.get("side") == "LONG" else (e_px - mark_px)) * q,
                        4,
                    )

        if not is_grid_strategy(cfg.strategy_type):
            return

        # Deduplicate top-of-book size flickers on OKX `bbo-tbt` when `(bid, ask)` price is unchanged
        now_tick_m = mono_ms()
        prev_eval = self._last_grid_eval_bbo.get(sym)
        if (
            prev_eval is not None
            and prev_eval[0] == bid
            and prev_eval[1] == ask
            and (now_tick_m - prev_eval[2] < 400.0)
            and not self.risk_config.kill_switch_active
        ):
            return
        self._last_grid_eval_bbo[sym] = (bid, ask, now_tick_m)

        tracker = self.grid_trackers.get(sym)
        if not tracker:
            tracker = LongShortGridTracker(sym, strategy_type=cfg.strategy_type)
            self.grid_trackers[sym] = tracker
        mid = (bid + ask) * 0.5
        bbw_info = self.gateway.get_volatility_regime(sym, cfg.bbw_timeframe)
        tracker.sync_config(cfg, current_mid=mid, bbw_info=bbw_info)

        cur_mode = self.risk_config.trading_mode
        if self.is_guest_preview or cur_mode == "SHADOW" or cfg.is_running:
            self.scan_ticks_by_mode[cur_mode] = self.scan_ticks_by_mode.get(cur_mode, 0) + 1

        # Update live mark price & real-time unrealized PnL on open grid positions for `sym` only
        follower_ex = self.get_execution_exchange_cfg(cfg)
        sym_ex_id = str(follower_ex.get("exchange_id", "okx") or "okx").lower()
        is_trad_or_non_okx = is_usd_equity_symbol(sym, sym_ex_id) or sym_ex_id != "okx"
        grid_rt_fee = self._get_grid_rt_fee(cfg, tracker.active_grid_mode, follower_ex)
        has_open_grid_for_sym = False
        sym_prefix = f"{sym}:"
        for gk, gpos in list(self.active_grid_positions.items()):
            if gk.startswith(sym_prefix):
                has_open_grid_for_sym = True
                e_px = float(gpos.get("entry_price") or 0.0)
                if e_px > 0:
                    mark_px = bid if gpos["side"] == "LONG" else ask
                    raw_r = (mark_px - e_px) / e_px if gpos["side"] == "LONG" else (e_px - mark_px) / e_px
                    gpos["mark_price"] = round(mark_px, cfg.price_precision)
                    gpos["unrealized_net_pct"] = round(raw_r - grid_rt_fee, 6)
                    q = float(gpos.get("qty") or 0.0)
                    if q > 0:
                        gpos["unrealized_usdt"] = round(
                            ((mark_px - e_px) if gpos["side"] == "LONG" else (e_px - mark_px)) * q,
                            4,
                        )
                lv_ref = tracker.levels.get(gpos.get("grid_slot_id", ""))
                if lv_ref:
                    gpos["sl_price"] = float(lv_ref.get("sl_price") or gpos.get("sl_price") or 0.0)
                gpos["grid_mode"] = tracker.active_grid_mode
                gpos["trail_stop_price"] = (
                    tracker.long_trail_stop_price if gpos["side"] == "LONG" else tracker.short_trail_stop_price
                )

        vip_ok_rt = self.is_owner_vip_valid_realtime()
        if not vip_ok_rt:
            if (
                self.trading_active_by_mode.get(cur_mode, False)
                or any(c.is_running for c in self.strategies.values())
                or not self._owner_vip_enforced_stop
            ):
                self._spawn_task(self.enforce_vip_expired_stop())
            # Never freeze software TP/SL/trailing exits on already-open positions when VIP expires!
            if not has_open_grid_for_sym and not tracker._has_active_slots():
                return

        allow_recenter = (
            vip_ok_rt
            and cfg.is_running
            and not self.risk_config.kill_switch_active
            and bool(self.trading_active_by_mode.get(cur_mode, False))
        )
        if (
            not allow_recenter
            and not has_open_grid_for_sym
            and not tracker._has_active_slots()
            and not tracker.needs_post_cycle_flat_reconcile()
            and not self.risk_config.kill_switch_active
        ):
            return
        allow_entries = allow_recenter and self._passes_grid_risk_checks(cfg)
        if cur_mode == "LIVE":
            if is_trad_or_non_okx:
                allow_entries = False
                now_blk_m = mono_ms()
                if now_blk_m - self._grid_block_log_ts.get(sym, 0.0) >= 60_000.0:
                    self._grid_block_log_ts[sym] = now_blk_m
                    native_code = to_broker_native_symbol(sym, sym_ex_id)
                    self.append_log(
                        "WARN",
                        sym,
                        f"[实盘通道隔离] {sym} 已绑定 {follower_ex.get('display_name', sym_ex_id.upper())} ({native_code})，该券商暂未开放实盘发单，已隔离拦截防止误发 OKX",
                        mode="LIVE",
                    )
            elif follower_ex.get("auth_status") != "VERIFIED" or not self.gateway.okx_connected:
                allow_entries = False

        api_key = (follower_ex.get("api_key") or "").strip() if not is_trad_or_non_okx else ""
        okx_meta = self.executor._get_okx_meta(api_key) if api_key else {"posMode": "net_mode"}
        is_net_mode = (cur_mode == "LIVE") and (not is_trad_or_non_okx) and (okx_meta.get("posMode", "net_mode") == "net_mode")

        entries, exits = tracker.evaluate_tick(
            bid=bid,
            ask=ask,
            mid=mid,
            cfg=cfg,
            is_net_mode=is_net_mode,
            allow_entries=allow_entries,
            round_trip_fee=grid_rt_fee,
            bbw_info=bbw_info,
            force_exit_all=bool(self.risk_config.kill_switch_active),
            allow_recenter=allow_recenter,
        )
        regime_msg = tracker.consume_regime_log()
        if regime_msg:
            self.append_log("INFO", sym, regime_msg, mode=cur_mode)
            self._save_open_strategy_state()

        # Post-cycle flat reconciliation & residual cleanup (REVERSE_GRID / MANUAL_DIR_GRID restart gate)
        if tracker.needs_post_cycle_flat_reconcile():
            if cur_mode != "LIVE":
                tracker.mark_reconcile_verified_clean()
                self._sync_manual_dir_paused_state(cfg, tracker)
            else:
                if not hasattr(self, "_flat_reconcile_inflight"):
                    self._flat_reconcile_inflight: set[str] = set()
                    self._flat_reconcile_retry_until: Dict[str, float] = {}
                now_rec_m = mono_ms()
                if sym not in self._flat_reconcile_inflight and now_rec_m >= self._flat_reconcile_retry_until.get(sym, 0.0):
                    self._flat_reconcile_inflight.add(sym)
                    self._spawn_task(self._run_symbol_flat_reconcile(cfg, tracker, cur_mode))

        # Keep live trailing stop, breakeven/grid Maker TP & solo/grid SL step-ups synchronized on active_grid_positions
        self._sync_open_grid_slot_orders(cfg, tracker, cur_mode)

        # Group simultaneous same-side exits into a single aggregated exit order so sibling slots never race!
        if exits:
            by_side: Dict[str, List[dict]] = {}
            for ex_item in exits:
                by_side.setdefault(ex_item["side"], []).append(ex_item)
            for side_exits in by_side.values():
                if len(side_exits) == 1:
                    self._spawn_task(self._run_grid_exit(cfg, tracker, side_exits[0], cur_mode))
                else:
                    self._spawn_task(self._run_grid_exits_batch(cfg, tracker, side_exits, cur_mode))

        # Exclude un-vetted sibling entries from exposure while sequentially approving each candidate
        # so multi-entry bursts approve the first candidate cleanly instead of rejecting all!
        pending_entry_slots: set[tuple[str, str]] = {(sym, en["slot_id"]) for en in entries}
        for en_item in entries:
            slot_key_t = (sym, en_item["slot_id"])
            slot_notional = float(en_item.get("order_usdt") or cfg.order_usdt)
            if not self._passes_grid_risk_checks(
                cfg,
                extra_order_usdt=slot_notional,
                exclude_slots=pending_entry_slots,
            ):
                pending_entry_slots.discard(slot_key_t)
                tracker.mark_entry_missed(en_item["slot_id"], backoff_ms=3000.0)
                continue
            # Approved: remove from excluded set so subsequent candidates in this tick see its exposure
            pending_entry_slots.discard(slot_key_t)
            self.stats_by_mode[cur_mode]["total_signals"] += 1
            _get_or_init_symbol_stat(self.stats_by_mode[cur_mode], sym)["signals"] += 1
            self._spawn_task(self._run_grid_entry(cfg, tracker, en_item, cur_mode))

    def _handle_leader_trade(self, sym: str, side: str, price: float, qty: float):
        cfg = self.strategies.get(sym)
        if not self.is_guest_preview and (not cfg or cfg.strategy_type != "LEAD_LAG") and sym not in self._active_radar_symbols:
            return
        m_state = self.math_states.get(sym)
        if m_state:
            m_state.on_leader_trade(side, price, qty)

    def _handle_leader_bbo(self, sym: str, bid: float, ask: float, bid_qty: float, ask_qty: float):
        cfg = self.strategies.get(sym)
        m_state = self.math_states.get(sym)
        if not cfg or not m_state:
            return

        cur_mode = self.risk_config.trading_mode
        if cfg.strategy_type != "LEAD_LAG" and not self.is_guest_preview and sym not in self._active_radar_symbols:
            # Pure-grid non-radar symbol: skip heavy 2400-sample bisect/log/radar math!
            return

        self.scan_ticks_by_mode[cur_mode] = self.scan_ticks_by_mode.get(cur_mode, 0) + 1

        state = self.symbol_states.get(sym, SniperState.IDLE)
        is_locked = state != SniperState.IDLE
        # Keep quiet OKX LEAD_LAG books fresh when the OKX WS socket itself is live & receiving frames
        if (
            cur_mode == "LIVE"
            and cfg.strategy_type == "LEAD_LAG"
            and m_state.latest_follower is not None
            and self.gateway.okx_connected
            and sym in self.gateway.symbols
        ):
            now_l_m = mono_ms()
            if (
                (now_l_m - self.gateway._last_okx_ws_mono) <= 3500.0
                and (now_l_m - self.gateway.real_follower_ts.get(sym, 0.0)) <= 15_000.0
                and (now_l_m - m_state.latest_follower.mono_ts) > cfg.max_book_staleness_ms * 0.5
            ):
                m_state.latest_follower.mono_ts = self.gateway._last_okx_ws_mono
        m_state.on_leader_tick(bid, ask, bid_qty, ask_qty, cfg, is_locked=is_locked)

        # Only LEAD_LAG symbols fire cross-exchange jump sniper entries here
        if cfg.strategy_type != "LEAD_LAG":
            return

        if is_locked:
            ev = self.book_events.get(sym)
            if ev:
                ev.set()
            return

        if not cfg.is_running or self.risk_config.kill_switch_active:
            return

        # Respect explicit Start / Stop Trading state & real-time VIP validity
        if not self.is_owner_vip_valid_realtime():
            if (
                self.trading_active_by_mode.get(cur_mode, False)
                or any(c.is_running for c in self.strategies.values())
                or not self._owner_vip_enforced_stop
            ):
                self._spawn_task(self.enforce_vip_expired_stop())
            return
        if not self.trading_active_by_mode.get(cur_mode, False):
            return

        follower_ex = self.get_execution_exchange_cfg(cfg)
        sym_ex_id = str(follower_ex.get("exchange_id", "okx") or "okx").lower()

        # In LIVE mode, strictly isolate non-OKX / traditional broker symbols and require verified OKX credentials
        if cur_mode == "LIVE":
            if is_usd_equity_symbol(sym, sym_ex_id) or sym_ex_id != "okx":
                return
            if follower_ex.get("auth_status") != "VERIFIED":
                now_m = mono_ms()
                if now_m - self._last_live_cred_warn_mono > 15000.0:
                    self._last_live_cred_warn_mono = now_m
                    self.append_log(
                        "WARN",
                        "LIVE_AUTH",
                        f"[实盘待命] 执行所 ({follower_ex.get('display_name', 'OKX')}) 状态: {follower_ex.get('auth_message', '未验证')}，当前仅更新真实行情不发单",
                        mode="LIVE",
                    )
                return
            if not (self.gateway.binance_connected and self.gateway.okx_connected):
                return

        if not self._passes_global_risk_checks(cfg):
            return

        taker_fee = float(follower_ex.get("taker_fee", 0.0005))
        maker_fee = float(follower_ex.get("maker_fee", 0.0002))

        candidate = m_state.evaluate_signal(cfg, taker_fee=taker_fee, maker_fee=maker_fee)
        if candidate is not None:
            signal_age_ms = mono_ms() - candidate.signal_mono_ms
            if signal_age_ms > cfg.max_signal_age_ms:
                return

            # Synchronous lock before task spawn
            self.symbol_states[sym] = SniperState.SIGNALED
            self.stats["total_signals"] += 1
            _get_or_init_symbol_stat(self.stats, sym)["signals"] += 1
            self._spawn_task(self._run_state_machine(cfg, candidate, self.risk_config.trading_mode))

    def _compute_current_exposure(
        self,
        cur_mode: str,
        exclude_slot: Optional[tuple[str, str]] = None,
        exclude_slots: Optional[set[tuple[str, str]]] = None,
    ) -> float:
        exp = sum(
            float(p.get("notional_usdt", 0.0))
            for p in self.active_positions.values()
            if p.get("mode", cur_mode) == cur_mode
        )
        exp += sum(
            float(p.get("notional_usdt", 0.0))
            for p in self.active_grid_positions.values()
            if p.get("mode", cur_mode) == cur_mode
        )
        # Count in-flight ENTERING grid slots so concurrent bursts cannot overshoot max_exposure_usdt
        for s_sym, trk in self.grid_trackers.items():
            s_cfg = self.strategies.get(s_sym)
            default_u = float(s_cfg.order_usdt) if s_cfg else 0.0
            for sid, lv in trk.levels.items():
                if lv.get("status") in ("ENTERING", "PENDING_LIMIT"):
                    if exclude_slot and exclude_slot == (s_sym, sid):
                        continue
                    if exclude_slots and (s_sym, sid) in exclude_slots:
                        continue
                    exp += float(lv.get("order_usdt") or default_u)
        # Count in-flight SIGNALED / SUBMITTED LEAD_LAG entries
        for s_sym, st in self.symbol_states.items():
            if st in (SniperState.SIGNALED, SniperState.SUBMITTED, SniperState.RECONCILE) and s_sym not in self.active_positions:
                s_cfg = self.strategies.get(s_sym)
                if s_cfg:
                    exp += float(s_cfg.order_usdt)
        if cur_mode == "LIVE":
            exp += sum(
                float(ep.get("notional_usdt", 0.0))
                for ep in self.exchange_live_positions.values()
                if not ep.get("managed_by_strategy")
            )
            exp += sum(
                float(u_notional)
                for u_key, u_notional in self._uncertain_grid_notional.items()
                if u_key not in self.active_grid_positions
            )
        return exp

    def _passes_grid_risk_checks(
        self,
        cfg: SymbolStrategy,
        extra_order_usdt: Optional[float] = None,
        exclude_slot: Optional[tuple[str, str]] = None,
        exclude_slots: Optional[set[tuple[str, str]]] = None,
    ) -> bool:
        risk = self.risk_config
        cur_mode = risk.trading_mode
        cur_stats = self.stats
        self._ensure_daily_pnl_date(cur_stats)
        if risk.kill_switch_active:
            return False
        if cur_stats["daily_net_pnl"] <= -abs(risk.max_daily_loss_usdt):
            return False
        if cur_stats["consecutive_losses"] >= risk.max_consecutive_losses:
            last_loss_m = float(self._last_loss_mono_by_mode.get(cur_mode, 0.0) or 0.0)
            if last_loss_m > 0.0 and (mono_ms() - last_loss_m < 180_000.0):
                return False
            # Cool-off expired: auto-reset consecutive_losses so the system never permanently deadlocks!
            cur_stats["consecutive_losses"] = 0
        add_usdt = float(extra_order_usdt) if extra_order_usdt is not None else float(cfg.order_usdt)
        current_exposure = self._compute_current_exposure(
            cur_mode, exclude_slot=exclude_slot, exclude_slots=exclude_slots
        )
        if current_exposure + add_usdt > risk.max_exposure_usdt:
            return False
        if self.executor.effective_rtt_ms() > risk.latency_circuit_breaker_ms:
            return False
        return True

    def _record_symbol_rolling_pnl_and_check_auto_disable(
        self,
        sym: str,
        cfg: SymbolStrategy,
        net_pnl: float,
        exec_mode: str,
        exit_reason: str = "",
        basket_anchor: Optional[float] = None,
        defer_check: bool = False,
    ):
        r_key = (exec_mode, sym)
        rolling = self.symbol_rolling_pnls.get(r_key)
        if rolling is None:
            rolling = deque(maxlen=100)
            self.symbol_rolling_pnls[r_key] = rolling
        reason_upper = str(exit_reason or "").upper()
        basket_prefix = ""
        for pfx in ("GRID_BREAKEVEN_TP", "GRID_TRAIL_TP", "TREND_TRAIL_TP"):
            if reason_upper.startswith(pfx):
                basket_prefix = pfx
                break
        if not hasattr(self, "_rolling_pnl_last_basket"):
            self._rolling_pnl_last_basket: Dict[Tuple[str, str], Tuple[str, float, float]] = {}
        now_m = mono_ms()
        coalesced = False
        if basket_prefix and len(rolling) > 0:
            prev_b = self._rolling_pnl_last_basket.get(r_key)
            cur_anchor = round(float(basket_anchor or 0.0), 10)
            if (
                prev_b is not None
                and prev_b[0] == basket_prefix
                and abs(prev_b[1] - cur_anchor) <= 1e-9
                and (now_m - prev_b[2]) <= 60_000.0
            ):
                rolling[-1] = round(float(rolling[-1]) + float(net_pnl), 6)
                self._rolling_pnl_last_basket[r_key] = (basket_prefix, cur_anchor, now_m)
                coalesced = True
        if not coalesced:
            rolling.append(float(net_pnl))
            if basket_prefix:
                self._rolling_pnl_last_basket[r_key] = (
                    basket_prefix,
                    round(float(basket_anchor or 0.0), 10),
                    now_m,
                )
            else:
                self._rolling_pnl_last_basket.pop(r_key, None)
        if basket_prefix and defer_check:
            return
        latest_cycle_pnl = float(rolling[-1])
        if not cfg.is_running or latest_cycle_pnl >= 0:
            return
        win_n = max(1, int(self.risk_config.auto_disable_rolling_trades))
        if len(rolling) >= win_n:
            recent_slice = list(rolling)[-win_n:]
            rolling_sum = sum(recent_slice)
            loss_cnt = sum(1 for x in recent_slice if x < 0)
            min_loss_thresh = round(max(0.50, float(cfg.order_usdt) * 0.05), 2)
            if rolling_sum < -min_loss_thresh and loss_cnt >= math.ceil(win_n * 0.55):
                cfg.is_running = False
                cfg.auto_disabled_reason = f"滚动 {win_n} 笔累计净利为负 ({rolling_sum:.2f} USDT)，触发自动熔断停用"
                if not self.is_guest_preview:
                    self.db.upsert_symbol_sync(cfg, user_id=self.user_id)
                    self.db.record_risk_event_async("WARN", "AUTO_DISABLE", sym, cfg.auto_disabled_reason, user_id=self.user_id)
                self.append_log("WARN", sym, f"[风控熔断] {sym} {cfg.auto_disabled_reason}", mode=exec_mode)

    async def _run_grid_entry(
        self,
        cfg: SymbolStrategy,
        tracker: LongShortGridTracker,
        slot_info: dict,
        exec_mode: str,
    ):
        sym = cfg.symbol
        slot_id = slot_info["slot_id"]
        side = slot_info["side"]
        res_px = float(slot_info["reservation_price"])
        trig_px = float(slot_info["trigger_exec_price"])
        leader_ex, _ = self.get_leader_And_follower_cfg()
        follower_ex = self.get_execution_exchange_cfg(cfg)
        grid_rt_fee = self._get_grid_rt_fee(cfg, tracker.active_grid_mode, follower_ex)
        mode_stats = self.stats_by_mode[exec_mode]

        slot_order_usdt = float(slot_info.get("order_usdt") or cfg.order_usdt)
        slot_weight_pct = float(slot_info.get("weight_pct") or 0.0)
        is_trend_mode = tracker.active_grid_mode == "TREND_BREAKOUT"
        is_reverse_osc = tracker.active_grid_mode == "REVERSE_OSCILLATING"
        exec_cfg = cfg.model_copy(update={"order_usdt": slot_order_usdt}) if abs(slot_order_usdt - cfg.order_usdt) > 1e-6 else cfg
        est_qty = slot_order_usdt / max(1e-12, res_px)
        entry_filled_done = False
        try:
            async with self._get_symbol_exec_lock(sym):
                lv_pre = tracker.levels.get(slot_id)
                if not lv_pre or lv_pre.get("status") != "ENTERING":
                    return
                if not self.is_owner_vip_valid_realtime():
                    self._last_grid_entry_error[sym] = "VIP 会员未开通或已到期"
                    tracker.mark_entry_missed(slot_id, backoff_ms=60_000.0)
                    await self.enforce_vip_expired_stop()
                    return
                if (
                    self.risk_config.kill_switch_active
                    or self.risk_config.trading_mode != exec_mode
                    or not self.trading_active_by_mode.get(exec_mode, False)
                    or not cfg.is_running
                    or not self._passes_grid_risk_checks(
                        cfg, extra_order_usdt=slot_order_usdt, exclude_slot=(sym, slot_id)
                    )
                ):
                    if self.risk_config.kill_switch_active:
                        blk_msg = "全局紧急熔断 (Kill Switch) 已开启"
                    elif not self.trading_active_by_mode.get(exec_mode, False):
                        blk_msg = "策略总开关未启动"
                    elif not cfg.is_running:
                        blk_msg = "合约已暂停运行"
                    elif self.stats["daily_net_pnl"] <= -abs(self.risk_config.max_daily_loss_usdt):
                        blk_msg = f"触发单日最大亏损上限 ({self.risk_config.max_daily_loss_usdt:g}U)"
                    elif self.executor.effective_rtt_ms() > self.risk_config.latency_circuit_breaker_ms:
                        blk_msg = f"实盘 RTT 延迟({self.executor.effective_rtt_ms():.0f}ms)超过熔断阈值({self.risk_config.latency_circuit_breaker_ms:g}ms)"
                    else:
                        blk_msg = f"全局风控拦截（总敞口上限 {self.risk_config.max_exposure_usdt:g}U 或连亏冷却）"
                    self._last_grid_entry_error[sym] = blk_msg
                    tracker.mark_entry_missed(slot_id, backoff_ms=3000.0)
                    mode_stats["total_signals"] = max(0, int(mode_stats.get("total_signals", 0)) - 1)
                    st_blk = _get_or_init_symbol_stat(mode_stats, sym)
                    st_blk["signals"] = max(0, int(st_blk.get("signals", 0)) - 1)
                    return

                entry_mode = str(slot_info.get("entry_mode") or "IOC").upper()
                if entry_mode == "BBO_LIMIT":
                    entry_res = await self.executor.place_entry_bbo_limit(
                        cfg=exec_cfg,
                        side=side,
                        qty=est_qty,
                        limit_price=res_px,
                        exchange_cfg=follower_ex,
                    )
                else:
                    entry_res = await self.executor.place_entry_ioc(
                        cfg=exec_cfg,
                        side=side,
                        qty=est_qty,
                        reservation_price=res_px,
                        trigger_price=trig_px,
                        exchange_cfg=follower_ex,
                    )
                if entry_res.status == "PENDING_LIMIT":
                    tracker.mark_entry_pending_limit(
                        slot_id=slot_id,
                        side=side,
                        order_id=entry_res.order_id,
                        cl_ord_id=entry_res.cl_ord_id,
                        limit_price=entry_res.avg_price or res_px,
                        contracts=entry_res.contracts,
                        ct_val=entry_res.ct_val,
                        order_usdt=slot_order_usdt,
                        cfg=cfg,
                    )
                    entry_filled_done = True
                    px_lbl = "买一价" if side == "LONG" else "卖一价"
                    self.append_log(
                        "SIGNAL",
                        sym,
                        f"[{px_lbl}挂单] {sym} [{slot_id}] 已立即挂单 {side} @ {(entry_res.avg_price or res_px):.{cfg.price_precision}f} | 下单额 {slot_order_usdt:.1f}U (ordId={entry_res.order_id})",
                        mode=exec_mode,
                    )
                    if not self.is_guest_preview:
                        self.db.record_order_async(
                            order_id=entry_res.order_id,
                            symbol=sym,
                            exchange_id=follower_ex["exchange_id"],
                            purpose=f"GRID_BBO_LIMIT_{slot_id}",
                            side=side,
                            order_type="BBO_LIMIT",
                            price=entry_res.avg_price or res_px,
                            requested_qty=est_qty,
                            filled_qty=0.0,
                            avg_price=0.0,
                            status="LIVE",
                            latency_ms=entry_res.latency_ms,
                            user_id=self.user_id,
                        )
                    self._save_open_strategy_state()
                    return
                if entry_res.status == "UNCERTAIN":
                    mode_stats["reconciled_count"] += 1
                    entry_res = await self.executor.reconcile_order(
                        exec_cfg,
                        entry_res.order_id,
                        est_qty,
                        res_px,
                        exchange_cfg=follower_ex,
                        ct_val=entry_res.ct_val or None,
                        cl_ord_id=entry_res.cl_ord_id,
                    )

                if entry_res.status == "UNCERTAIN" and exec_mode == "LIVE":
                    # Do NOT treat unresolved live entry as normal MISSED — hold exposure budget, back off 60s, and sync OKX!
                    self._uncertain_grid_notional[f"{sym}:{slot_id}"] = slot_order_usdt
                    tracker.mark_entry_missed(slot_id, backoff_ms=60_000.0)
                    if not self.is_guest_preview:
                        self.db.record_risk_event_async(
                            "CRITICAL", "GRID_ENTRY_UNCERTAIN", sym, f"[{slot_id}] {entry_res.raw_msg}", user_id=self.user_id
                        )
                    self.append_log("CRITICAL", sym, f"[网格开仓待对账] {sym} [{slot_id}] {entry_res.raw_msg}", mode=exec_mode)
                    self._spawn_task(self.sync_live_exchange_positions(trigger="entry_uncertain"))
                    return

                raw_reason = str(entry_res.raw_msg or "")
                is_structural_block = (
                    (entry_res.filled_qty <= 0 or entry_res.status == "MISSED")
                    and any(
                        marker in raw_reason
                        for marker in (
                            "元数据校验拦截",
                            "最小开仓额",
                            "可用保证金",
                            "ctVal 未知",
                            "暂未对接真实实盘",
                            "(51008)",
                            "(51010)",
                            "(51020)",
                            "余额不足",
                        )
                    )
                )

                if not is_structural_block:
                    mode_tag, side_action = tracker.get_entry_log_tags(side)
                    w_note = f" ({slot_weight_pct:g}%权重)" if (tracker.uses_livermore_sl_amend() and slot_weight_pct > 0) else ""
                    self.append_log(
                        "SIGNAL",
                        sym,
                        f"[{mode_tag}] {sym} [{slot_id}] 触发 {side_action} @ {trig_px:.{cfg.price_precision}f} | 下单额 {slot_order_usdt:.1f}U{w_note}",
                        mode=exec_mode,
                    )
                    if not self.is_guest_preview:
                        self.db.record_order_async(
                            order_id=entry_res.order_id,
                            symbol=sym,
                            exchange_id=follower_ex["exchange_id"],
                            purpose=f"GRID_{slot_id}",
                            side=side,
                            order_type="IOC_LIMIT",
                            price=res_px,
                            requested_qty=est_qty,
                            filled_qty=entry_res.filled_qty,
                            avg_price=entry_res.avg_price,
                            status=entry_res.status,
                            latency_ms=entry_res.latency_ms,
                            user_id=self.user_id,
                        )

                if entry_res.filled_qty <= 0 or entry_res.status == "MISSED":
                    self._last_grid_entry_error[sym] = raw_reason or "IOC 限价未成交（盘口价格波动超出滑点容忍）"
                    if is_structural_block:
                        # Local pre-flight size/margin block (zero order sent to exchange!):
                        # back off 120s and NEVER pollute `ioc_missed_count` / `total_signals` as fake "撤单"!
                        tracker.mark_entry_missed(slot_id, backoff_ms=120_000.0)
                        if cfg.strategy_type == "MANUAL_DIR_GRID" and getattr(tracker.strategy, "cycle_phase", "") == "LAUNCHING":
                            tracker.pause_to_standby(outcome="LAUNCH_ABORTED", cfg=cfg)
                            self._sync_manual_dir_paused_state(cfg, tracker)
                        mode_stats["total_signals"] = max(0, int(mode_stats.get("total_signals", 0)) - 1)
                        st_sb = _get_or_init_symbol_stat(mode_stats, sym)
                        st_sb["signals"] = max(0, int(st_sb.get("signals", 0)) - 1)
                        now_m = mono_ms()
                        if now_m - self._grid_block_log_ts.get(sym, 0.0) >= 300_000.0:
                            self._grid_block_log_ts[sym] = now_m
                            self.append_log(
                                "WARN",
                                sym,
                                f"[网格下单受限] {sym} [{slot_id}] {raw_reason}（已自动降频，调高每格下单额或调大该档权重/补充保证金后恢复）",
                                mode=exec_mode,
                            )
                        return
                    tracker.mark_entry_missed(slot_id, backoff_ms=1200.0)
                    mode_stats["ioc_missed_count"] += 1
                    _get_or_init_symbol_stat(mode_stats, sym)["missed"] += 1
                    return

                mode_stats["ioc_filled_count"] += 1
                _get_or_init_symbol_stat(mode_stats, sym)["filled"] += 1
                # Snapshot earlier slots' SL before mark_entry_filled so Livermore step-ups sync live OKX SL algos
                prev_sl_map = {
                    s_id: float(s_lv.get("sl_price") or 0.0)
                    for s_id, s_lv in tracker.levels.items()
                    if s_id != slot_id and s_lv.get("side") == side and s_lv.get("status") == "OPEN"
                }
                live_bbo_post_fill = self.gateway.real_follower_bbo.get(sym)
                exit_ref_px = 0.0
                if live_bbo_post_fill and live_bbo_post_fill[0] > 0 and live_bbo_post_fill[1] > 0:
                    exit_ref_px = float(live_bbo_post_fill[0]) if side == "LONG" else float(live_bbo_post_fill[1])
                tracker.mark_entry_filled(
                    slot_id=slot_id,
                    entry_price=entry_res.avg_price,
                    filled_qty=entry_res.filled_qty,
                    contracts=entry_res.contracts,
                    ct_val=entry_res.ct_val,
                    cfg=cfg,
                    round_trip_fee=grid_rt_fee,
                    exit_ref_price=exit_ref_px,
                )
                entry_filled_done = True
                lv = tracker.levels.get(slot_id, {})
                lv["entry_fee_usdt"] = float(entry_res.fee_usdt or 0.0)
                gk = f"{sym}:{slot_id}"
                self._uncertain_grid_notional.pop(gk, None)

                # Place real OKX Maker Post-Only TP limit order (slot-aware) + Conditional SL algo
                sl_breached_on_place = False
                if exec_mode == "LIVE" and not self.risk_config.kill_switch_active:
                    slot_tp_px = (
                        float(lv.get("tp_price") or 0.0)
                        if tracker.should_place_maker_tp_for_slot(slot_id, cfg)
                        else 0.0
                    )
                    slot_sl_px = float(lv.get("sl_price") or 0.0)
                    if (slot_tp_px > 0) or slot_sl_px > 0:
                        await self.executor.place_protective_orders(
                            cfg=cfg,
                            side=side,
                            qty=entry_res.filled_qty,
                            tp_price=slot_tp_px,
                            sl_price=slot_sl_px,
                            exchange_cfg=follower_ex,
                            contracts=entry_res.contracts or None,
                            ct_val=entry_res.ct_val or None,
                            order_key=gk,
                            mgn_mode=str(lv.get("mgn_mode") or "cross"),
                        )
                        pstat = self.executor.get_slot_protective_status(gk)
                        lv["maker_tp_order_id"] = pstat["tp_order_id"]
                        lv["maker_tp_live"] = pstat["tp_is_live"]
                        if pstat["tp_is_live"] and slot_tp_px > 0:
                            lv["maker_tp_placed_price"] = slot_tp_px
                        lv["maker_tp_touched_mono"] = 0.0
                        lv["cond_sl_algo_id"] = pstat["sl_order_id"]
                        lv["cond_sl_live"] = pstat["sl_is_live"]
                        lv.pop("sl_needs_amend", None)
                        sl_breached_on_place = bool(pstat.get("sl_breached", False))
                        if not self.is_guest_preview:
                            close_dir = "SHORT" if side == "LONG" else "LONG"
                            if pstat["tp_is_live"] and pstat["tp_order_id"]:
                                self.db.record_order_async(
                                    order_id=pstat["tp_order_id"],
                                    symbol=sym,
                                    exchange_id=follower_ex["exchange_id"],
                                    purpose=f"GRID_TP_PO_{slot_id}",
                                    side=close_dir,
                                    order_type="POST_ONLY",
                                    price=slot_tp_px,
                                    requested_qty=entry_res.filled_qty,
                                    filled_qty=0.0,
                                    avg_price=0.0,
                                    status="LIVE",
                                    latency_ms=0.0,
                                    user_id=self.user_id,
                                )
                            if pstat["sl_is_live"] and pstat["sl_order_id"]:
                                self.db.record_order_async(
                                    order_id=pstat["sl_order_id"],
                                    symbol=sym,
                                    exchange_id=follower_ex["exchange_id"],
                                    purpose=f"GRID_SL_COND_{slot_id}",
                                    side=close_dir,
                                    order_type="CONDITIONAL_SL",
                                    price=slot_sl_px,
                                    requested_qty=entry_res.filled_qty,
                                    filled_qty=0.0,
                                    avg_price=0.0,
                                    status="LIVE",
                                    latency_ms=0.0,
                                    user_id=self.user_id,
                                )

                    # If Livermore or REVERSE_GRID group trailing raised earlier slots' SL, atomically amend live OKX SL algos!
                    entry_cascade_trigger: Optional[tuple[str, float]] = None
                    if (tracker.uses_livermore_sl_amend() or tracker.active_grid_mode == "REVERSE_OSCILLATING") and prev_sl_map:
                        for prev_sid, old_sl in prev_sl_map.items():
                            prev_lv = tracker.levels.get(prev_sid)
                            if not prev_lv or prev_lv.get("status") != "OPEN":
                                continue
                            new_sl = float(prev_lv.get("sl_price") or 0.0)
                            if new_sl > 0 and abs(new_sl - old_sl) > 1e-12:
                                upd = await self.executor.update_slot_sl_order(
                                    cfg=cfg,
                                    slot_key=f"{sym}:{prev_sid}",
                                    side=side,
                                    qty=float(prev_lv.get("filled_qty") or 0.0),
                                    new_sl_price=new_sl,
                                    exchange_cfg=follower_ex,
                                    contracts=float(prev_lv.get("contracts") or 0.0) or None,
                                    ct_val=float(prev_lv.get("ct_val") or 1.0) or None,
                                    mgn_mode=str(prev_lv.get("mgn_mode") or "cross"),
                                )
                                upd_st = str(upd.get("status") or "")
                                if upd_st == "updated":
                                    prev_lv["cond_sl_algo_id"] = str(upd.get("algo_id") or "")
                                    prev_lv["cond_sl_live"] = bool(upd.get("sl_is_live", False))
                                    prev_lv.pop("sl_needs_amend", None)
                                    if not self.is_guest_preview and prev_lv["cond_sl_live"] and prev_lv["cond_sl_algo_id"]:
                                        self.db.record_order_async(
                                            order_id=prev_lv["cond_sl_algo_id"],
                                            symbol=sym,
                                            exchange_id=follower_ex["exchange_id"],
                                            purpose=f"GRID_SL_AMEND_{prev_sid}",
                                            side="SHORT" if side == "LONG" else "LONG",
                                            order_type="CONDITIONAL_SL",
                                            price=new_sl,
                                            requested_qty=float(prev_lv.get("filled_qty") or 0.0),
                                            filled_qty=0.0,
                                            avg_price=0.0,
                                            status="LIVE",
                                            latency_ms=0.0,
                                            user_id=self.user_id,
                                        )
                                elif upd_st == "kept_old":
                                    # Keep existing live SL algo tracked & truthful to OKX price so next tick retries alignment!
                                    prev_lv["sl_price"] = old_sl
                                    prev_lv.pop("sl_needs_amend", None)
                                elif upd_st == "old_triggered":
                                    fi = upd.get("fill_info") or {}
                                    prev_lv["cond_sl_algo_id"] = ""
                                    prev_lv["cond_sl_live"] = False
                                    prev_lv.pop("sl_needs_amend", None)
                                    if prev_lv.get("maker_tp_live"):
                                        await self.executor.cancel_slot_protective_orders(
                                            sym, f"{sym}:{prev_sid}", exchange_cfg=follower_ex, cancel_tp=True, cancel_sl=False
                                        )
                                        prev_lv["maker_tp_order_id"] = ""
                                        prev_lv["maker_tp_live"] = False
                                    avg_px = float(fi.get("avg_px") or old_sl or prev_lv.get("entry_price") or 0.0)
                                    prev_reason = tracker.get_cond_sl_exit_reason(prev_lv)
                                    self._finalize_grid_slot_trade(
                                        cfg=cfg,
                                        tracker=tracker,
                                        lv=dict(prev_lv),
                                        exit_avg=avg_px,
                                        is_maker=False,
                                        exit_reason=prev_reason,
                                        order_id=str(fi.get("ord_id") or "cond-sl"),
                                        latency_ms=0.0,
                                        exec_mode=exec_mode,
                                        actual_exit_fee_usdt=float(fi.get("fee_usdt") or 0.0),
                                    )
                                    if tracker.active_grid_mode == "REVERSE_OSCILLATING" and prev_reason in ("GRID_TRAIL_TP", "GRID_GLOBAL_SL"):
                                        entry_cascade_trigger = (prev_reason, avg_px)
                                else:
                                    prev_lv["cond_sl_algo_id"] = ""
                                    prev_lv["cond_sl_live"] = False
                                    self.append_log(
                                        "WARN",
                                        sym,
                                        f"[止损改单降级] {sym} [{prev_sid}] OKX 条件止损重建未挂起，已回退本地软件硬止损守护",
                                        mode=exec_mode,
                                    )
                    if entry_cascade_trigger is not None:
                        c_reason, c_px = entry_cascade_trigger
                        self._spawn_task(
                            self._cascade_reverse_grid_group_exit(cfg, tracker, side, c_reason, c_px, exec_mode, delay_sec=0.15)
                        )

                self.active_grid_positions[gk] = {
                    "symbol": sym,
                    "strategy_type": cfg.strategy_type,
                    "grid_mode": tracker.active_grid_mode,
                    "grid_slot_id": slot_id,
                    "mode": exec_mode,
                    "side": side,
                    "qty": entry_res.filled_qty,
                    "contracts": entry_res.contracts,
                    "ct_val": entry_res.ct_val,
                    "notional_usdt": round(entry_res.filled_qty * entry_res.avg_price, 2),
                    "entry_price": entry_res.avg_price,
                    "mark_price": entry_res.avg_price,
                    "tp_price": lv.get("tp_price", 0.0 if is_trend_mode else entry_res.avg_price),
                    "sl_price": lv.get("sl_price", 0.0),
                    "trail_stop_price": (
                        tracker.long_trail_stop_price if side == "LONG" else tracker.short_trail_stop_price
                    ),
                    "maker_tp_live": bool(lv.get("maker_tp_live", False)),
                    "cond_sl_live": bool(lv.get("cond_sl_live", False)),
                    "opened_mono_ms": mono_ms(),
                    "unrealized_net_pct": round(-grid_rt_fee, 6),
                    "unrealized_usdt": 0.0,
                    "recovered": False,
                    "managed_by_strategy": True,
                }
                if exec_mode == "LIVE":
                    self._sync_cached_exchange_position_from_slots(sym, side)
                # Sync Livermore stepped-up stop-losses & deep-dip breakeven TP to earlier open slots of this symbol
                be_tp_slots: List[str] = []
                for slv in tracker.levels.values():
                    if slv.get("status") == "OPEN" and slv.pop("tp_needs_place", False):
                        be_tp_slots.append(str(slv["slot_id"]))
                for other_gk, other_pos in self.active_grid_positions.items():
                    if other_pos.get("symbol") == sym:
                        other_lv = tracker.levels.get(other_pos.get("grid_slot_id", ""))
                        if other_lv:
                            if float(other_lv.get("sl_price") or 0.0) > 0:
                                other_pos["sl_price"] = float(other_lv["sl_price"])
                                other_pos["cond_sl_live"] = bool(other_lv.get("cond_sl_live", False))
                            if float(other_lv.get("tp_price") or 0.0) > 0:
                                other_pos["tp_price"] = float(other_lv["tp_price"])
                                other_pos["maker_tp_live"] = bool(other_lv.get("maker_tp_live", False))
                entry_regime_msg = tracker.consume_regime_log()
                if entry_regime_msg:
                    self.append_log("INFO", sym, entry_regime_msg, mode=exec_mode)
                self._save_open_strategy_state()
                if be_tp_slots and exec_mode == "LIVE" and not self.risk_config.kill_switch_active:
                    for sid_tp in be_tp_slots:
                        self._spawn_task(self._place_breakeven_maker_tp(cfg, tracker, sid_tp, exec_mode))
                prot_notes = []
                if lv.get("maker_tp_live"):
                    prot_notes.append("Maker挂单止盈已挂")
                if lv.get("cond_sl_live"):
                    prot_notes.append(f"OKX条件止损({cfg.sl_trigger_px_type})已挂")
                prot_suffix = f" | {' / '.join(prot_notes)}" if prot_notes else ""
                self.append_log(
                    "FILL",
                    sym,
                    tracker.format_fill_log(cfg, slot_id, side, entry_res.avg_price, entry_res.filled_qty, lv, prot_suffix),
                    mode=exec_mode,
                )

                # If SL was already breached at placement time or Kill Switch fired while IOC was in flight -> exit immediately!
                if sl_breached_on_place and lv.get("status") == "OPEN":
                    intended_sl_reason = tracker.get_cond_sl_exit_reason(lv)
                    if intended_sl_reason == "GRID_TRAIL_TP":
                        # Trailing TP conditional order rejected by OKX markPx spread gap: verify live BBO first!
                        cur_bbo = self.gateway.real_follower_bbo.get(sym)
                        bbo_breached = True
                        ref_exit_px = entry_res.avg_price
                        if cur_bbo and cur_bbo[0] > 0 and cur_bbo[1] > 0:
                            bbo_bid, bbo_ask = float(cur_bbo[0]), float(cur_bbo[1])
                            sl_chk = float(lv.get("sl_price") or 0.0)
                            if side == "LONG":
                                bbo_breached = sl_chk > 0 and bbo_bid <= sl_chk
                                ref_exit_px = bbo_bid
                            else:
                                bbo_breached = sl_chk > 0 and bbo_ask >= sl_chk
                                ref_exit_px = bbo_ask
                        if bbo_breached:
                            lv["status"] = "EXITING"
                            lv["exiting_is_sl"] = False
                            self.append_log(
                                "INFO",
                                sym,
                                f"[移动止盈触发] {sym} [{slot_id}] 挂出移动止盈条件单时实时盘口已触及保护位，立即执行组移动止盈全平",
                                mode=exec_mode,
                            )
                            self._spawn_task(
                                self._run_grid_exit(
                                    cfg, tracker, {**lv, "exit_reason": "GRID_TRAIL_TP", "target_price": ref_exit_px}, exec_mode
                                )
                            )
                            if tracker.active_grid_mode == "REVERSE_OSCILLATING":
                                self._spawn_task(
                                    self._cascade_reverse_grid_group_exit(
                                        cfg, tracker, side, "GRID_TRAIL_TP", ref_exit_px, exec_mode, delay_sec=0.10
                                    )
                                )
                        else:
                            lv["sl_needs_amend"] = True
                            self.append_log(
                                "WARN",
                                sym,
                                f"[移动止盈挂单延后] {sym} [{slot_id}] OKX标记价瞬时偏离导致移动止盈条件单暂拒，实时盘口未击穿，继续由本地移动止盈与全局止损守护",
                                mode=exec_mode,
                            )
                    else:
                        lv["status"] = "EXITING"
                        lv["exiting_is_sl"] = True
                        self.append_log("CRITICAL", sym, f"[止损已击穿] {sym} [{slot_id}] 挂止损时价格已穿破止损位，立即转入市价紧急止损", mode=exec_mode)
                        self._spawn_task(
                            self._run_grid_exit(
                                cfg, tracker, {**lv, "exit_reason": "GRID_SL_BREACHED", "target_price": entry_res.avg_price}, exec_mode
                            )
                        )
                elif self.risk_config.kill_switch_active and lv.get("status") == "OPEN":
                    lv["status"] = "EXITING"
                    kill_exit = {**lv, "exit_reason": "KILL_SWITCH", "target_price": entry_res.avg_price}
                    self._spawn_task(self._run_grid_exit(cfg, tracker, kill_exit, exec_mode))
        except Exception as e:
            if not entry_filled_done:
                tracker.mark_entry_missed(slot_id, backoff_ms=3000.0)
            self.append_log("WARN", sym, f"[网格开仓异常] {sym} [{slot_id}] {type(e).__name__}: {str(e)[:120]}", mode=exec_mode)

    async def _amend_live_slot_sl(
        self,
        cfg: SymbolStrategy,
        tracker: LongShortGridTracker,
        slot_id: str,
        exec_mode: str,
    ):
        sym = cfg.symbol
        follower_ex = self.get_execution_exchange_cfg(cfg)
        try:
            async with self._get_symbol_exec_lock(sym):
                lv = tracker.levels.get(slot_id)
                if not lv or lv.get("status") != "OPEN":
                    return
                new_sl = float(lv.get("sl_price") or 0.0)
                if new_sl <= 0:
                    return
                side = str(lv.get("side") or "LONG")
                old_sl_aid = str(lv.get("cond_sl_algo_id") or "") if lv.get("cond_sl_live") else ""
                upd = await self.executor.update_slot_sl_order(
                    cfg=cfg,
                    slot_key=f"{sym}:{slot_id}",
                    side=side,
                    qty=float(lv.get("filled_qty") or 0.0),
                    new_sl_price=new_sl,
                    exchange_cfg=follower_ex,
                    contracts=float(lv.get("contracts") or 0.0) or None,
                    ct_val=float(lv.get("ct_val") or 1.0) or None,
                    mgn_mode=str(lv.get("mgn_mode") or "cross"),
                )
                upd_st = str(upd.get("status") or "")
                if upd_st == "updated":
                    new_aid = str(upd.get("algo_id") or "")
                    if not self.is_guest_preview and old_sl_aid and old_sl_aid != new_aid:
                        self.db.update_order_status_async(old_sl_aid, "CANCELED", user_id=self.user_id)
                    lv["cond_sl_algo_id"] = new_aid
                    lv["cond_sl_live"] = bool(upd.get("sl_is_live", False))
                    if not self.is_guest_preview and lv["cond_sl_live"] and lv["cond_sl_algo_id"]:
                        self.db.record_order_async(
                            order_id=lv["cond_sl_algo_id"],
                            symbol=sym,
                            exchange_id=follower_ex["exchange_id"],
                            purpose=f"GRID_SL_AMEND_{slot_id}",
                            side="SHORT" if side == "LONG" else "LONG",
                            order_type="CONDITIONAL_SL",
                            price=new_sl,
                            requested_qty=float(lv.get("filled_qty") or 0.0),
                            filled_qty=0.0,
                            avg_price=0.0,
                            status="LIVE",
                            latency_ms=0.0,
                            user_id=self.user_id,
                        )
                elif upd_st == "old_triggered":
                    fi = upd.get("fill_info") or {}
                    old_tp_id = str(lv.get("maker_tp_order_id") or "") if lv.get("maker_tp_live") else ""
                    lv["cond_sl_algo_id"] = ""
                    lv["cond_sl_live"] = False
                    if lv.get("maker_tp_live"):
                        await self.executor.cancel_slot_protective_orders(
                            sym, f"{sym}:{slot_id}", exchange_cfg=follower_ex, cancel_tp=True, cancel_sl=False
                        )
                        lv["maker_tp_order_id"] = ""
                        lv["maker_tp_live"] = False
                    avg_px = float(fi.get("avg_px") or new_sl or lv.get("entry_price") or 0.0)
                    if not self.is_guest_preview:
                        if old_sl_aid:
                            self.db.update_order_status_async(
                                old_sl_aid, "FILLED", filled_qty=float(lv.get("filled_qty") or 0.0), avg_price=avg_px, user_id=self.user_id
                            )
                        if old_tp_id:
                            self.db.update_order_status_async(old_tp_id, "CANCELED", user_id=self.user_id)
                    amend_reason = tracker.get_cond_sl_exit_reason(lv)
                    self._finalize_grid_slot_trade(
                        cfg=cfg,
                        tracker=tracker,
                        lv=dict(lv),
                        exit_avg=avg_px,
                        is_maker=False,
                        exit_reason=amend_reason,
                        order_id=str(fi.get("ord_id") or "cond-sl"),
                        latency_ms=0.0,
                        exec_mode=exec_mode,
                        actual_exit_fee_usdt=float(fi.get("fee_usdt") or 0.0),
                    )
                    if tracker.active_grid_mode == "REVERSE_OSCILLATING" and amend_reason in ("GRID_TRAIL_TP", "GRID_GLOBAL_SL"):
                        self._spawn_task(
                            self._cascade_reverse_grid_group_exit(cfg, tracker, side, amend_reason, avg_px, exec_mode, delay_sec=0.25)
                        )
                elif upd_st != "kept_old":
                    lv["cond_sl_algo_id"] = ""
                    lv["cond_sl_live"] = False
                gk = f"{sym}:{slot_id}"
                if gk in self.active_grid_positions and lv.get("status") == "OPEN":
                    self.active_grid_positions[gk]["sl_price"] = float(lv.get("sl_price") or new_sl)
                    self.active_grid_positions[gk]["cond_sl_live"] = bool(lv.get("cond_sl_live", False))
                self._save_open_strategy_state()
        except Exception:
            pass

    def _sync_open_grid_slot_orders(
        self,
        cfg: SymbolStrategy,
        tracker: LongShortGridTracker,
        cur_mode: str,
    ):
        """
        Synchronizes `active_grid_positions` metadata and dispatches live OKX order mutations
        (`sl_needs_amend`, `tp_needs_place`, `tp_needs_replace`, `tp_needs_cancel_to_sl`) across ALL grid strategies.
        """
        if tracker.active_grid_mode not in ("TREND_BREAKOUT", "REVERSE_OSCILLATING", "MEAN_REVERSION"):
            return
        sym = cfg.symbol
        amend_slots: List[str] = []
        tp_place_slots: List[str] = []
        tp_replace_slots: List[str] = []
        tp_cancel_to_sl_slots: List[str] = []

        can_exec_live = (
            cur_mode == "LIVE"
            and not self.risk_config.kill_switch_active
            and self._has_running_loop()
        )
        for lv_chk in tracker.levels.values():
            if lv_chk.get("status") != "OPEN":
                continue
            sid_c = str(lv_chk["slot_id"])
            if lv_chk.pop("tp_needs_cancel_to_sl", False):
                tp_cancel_to_sl_slots.append(sid_c)
                lv_chk.pop("tp_needs_place", None)
                lv_chk.pop("tp_needs_replace", None)
                lv_chk.pop("sl_needs_amend", None)
                continue
            if lv_chk.pop("tp_needs_replace", False):
                tp_replace_slots.append(sid_c)
                lv_chk.pop("tp_needs_place", None)
            elif lv_chk.pop("tp_needs_place", False):
                tp_place_slots.append(sid_c)
            if lv_chk.pop("sl_needs_amend", False):
                amend_slots.append(sid_c)

        for gk, gpos in list(self.active_grid_positions.items()):
            if gpos.get("symbol") == sym:
                lv_ref = tracker.levels.get(gpos.get("grid_slot_id", ""))
                if lv_ref:
                    if float(lv_ref.get("sl_price") or 0.0) > 0:
                        gpos["sl_price"] = float(lv_ref["sl_price"])
                    if float(lv_ref.get("tp_price") or 0.0) >= 0:
                        gpos["tp_price"] = float(lv_ref.get("tp_price") or 0.0)
                    gpos["maker_tp_live"] = bool(lv_ref.get("maker_tp_live", False))
                    gpos["cond_sl_live"] = bool(lv_ref.get("cond_sl_live", False))
                gpos["trail_stop_price"] = (
                    tracker.long_trail_stop_price if gpos["side"] == "LONG" else tracker.short_trail_stop_price
                )

        if can_exec_live:
            for sid_c2s in tp_cancel_to_sl_slots:
                self._spawn_task(self._cancel_live_slot_tp_and_arm_sl(cfg, tracker, sid_c2s, cur_mode))
            for sid_rep in tp_replace_slots:
                self._spawn_task(self._replace_live_slot_maker_tp(cfg, tracker, sid_rep, cur_mode))
            for sid_tp in tp_place_slots:
                self._spawn_task(self._place_breakeven_maker_tp(cfg, tracker, sid_tp, cur_mode))
            for sid_amend in amend_slots:
                self._spawn_task(self._amend_live_slot_sl(cfg, tracker, sid_amend, cur_mode))

    async def _place_breakeven_maker_tp(
        self,
        cfg: SymbolStrategy,
        tracker: LongShortGridTracker,
        slot_id: str,
        exec_mode: str,
    ):
        """
        Places a resting OKX Post-Only Maker TP limit order on an OPEN grid slot:
        - Base slot Q/QS when REVERSE_GRID activates deep-dip global breakeven (after S2 / L2), OR
        - Any eligible grid slot when `use_post_only_tp` is enabled mid-position.
        - Fail-closed: if the slot holds a live OKX conditional SL, cancels & reconciles it first so
          OKX `long_short_mode` availPos is cleanly freed (and never places an orphan TP if SL already filled).
        """
        if exec_mode != "LIVE" or self.risk_config.kill_switch_active or not cfg.use_post_only_tp:
            return
        sym = cfg.symbol
        gk = f"{sym}:{slot_id}"
        if not hasattr(self, "_be_tp_inflight"):
            self._be_tp_inflight: set[str] = set()
        if gk in self._be_tp_inflight:
            return
        self._be_tp_inflight.add(gk)
        follower_ex = self.get_execution_exchange_cfg(cfg)
        try:
            async with self._get_symbol_exec_lock(sym):
                if not tracker.should_place_maker_tp_for_slot(slot_id, cfg):
                    return
                lv = tracker.levels.get(slot_id)
                if not lv or lv.get("status") != "OPEN" or lv.get("maker_tp_live"):
                    return
                is_be_base = bool(
                    tracker.active_grid_mode == "REVERSE_OSCILLATING"
                    and lv.get("role") == "BASE"
                    and tracker.deep_dip_breakeven_active
                )
                be_tp_px = float(
                    lv.get("tp_price")
                    or (getattr(tracker.strategy, "full_tp_price", 0.0) if is_be_base else 0.0)
                    or 0.0
                )
                qty = float(lv.get("filled_qty") or 0.0)
                slot_ct = float(lv.get("contracts") or 0.0)
                slot_ct_val = float(lv.get("ct_val") or 1.0)
                slot_sl_px = float(lv.get("sl_price") or 0.0)
                side = str(lv.get("side") or "LONG")
                if be_tp_px <= 0 or qty <= 0:
                    return
                m_state = self.math_states.get(sym)
                f_book = m_state.latest_follower if m_state else None
                if f_book:
                    if (side == "LONG" and f_book.bid >= be_tp_px) or (side == "SHORT" and f_book.ask <= be_tp_px):
                        return

                if lv.get("cond_sl_live"):
                    old_sl_aid = str(lv.get("cond_sl_algo_id") or "")
                    c_info = await self.executor.cancel_slot_protective_orders(
                        symbol=sym,
                        slot_key=gk,
                        exchange_cfg=follower_ex,
                        cancel_tp=False,
                        cancel_sl=True,
                        expected_contracts=slot_ct,
                    )
                    if c_info.get("sl_already_filled"):
                        avg_px = float(c_info.get("sl_avg_px") or slot_sl_px or lv.get("entry_price") or 0.0)
                        sl_reason = tracker.get_cond_sl_exit_reason(lv)
                        if not self.is_guest_preview and old_sl_aid:
                            self.db.update_order_status_async(
                                old_sl_aid, "FILLED", filled_qty=qty, avg_price=avg_px, user_id=self.user_id
                            )
                        lv["cond_sl_algo_id"] = ""
                        lv["cond_sl_live"] = False
                        self._finalize_grid_slot_trade(
                            cfg=cfg,
                            tracker=tracker,
                            lv=dict(lv),
                            exit_avg=avg_px,
                            is_maker=False,
                            exit_reason=sl_reason,
                            order_id=str(c_info.get("sl_order_id") or "cond-sl"),
                            latency_ms=0.0,
                            exec_mode=exec_mode,
                            actual_exit_fee_usdt=float(c_info.get("sl_fee_usdt") or 0.0),
                        )
                        if tracker.active_grid_mode == "REVERSE_OSCILLATING" and sl_reason in ("GRID_TRAIL_TP", "GRID_GLOBAL_SL"):
                            self._spawn_task(
                                self._cascade_reverse_grid_group_exit(
                                    cfg, tracker, side, sl_reason, avg_px, exec_mode, delay_sec=0.15
                                )
                            )
                        self._save_open_strategy_state()
                        return
                    if c_info.get("reconcile_uncertain"):
                        lv["maker_tp_retry_until_mono"] = mono_ms() + 5000.0
                        return
                    if not self.is_guest_preview and old_sl_aid:
                        self.db.update_order_status_async(old_sl_aid, "CANCELED", user_id=self.user_id)
                    lv["cond_sl_algo_id"] = ""
                    lv["cond_sl_live"] = False

                await self.executor.place_protective_orders(
                    cfg=cfg,
                    side=side,
                    qty=qty,
                    tp_price=be_tp_px,
                    sl_price=slot_sl_px,
                    exchange_cfg=follower_ex,
                    contracts=slot_ct or None,
                    ct_val=slot_ct_val or None,
                    order_key=gk,
                    mgn_mode=str(lv.get("mgn_mode") or "cross"),
                )
                pstat = self.executor.get_slot_protective_status(gk)
                lv["maker_tp_order_id"] = pstat["tp_order_id"]
                lv["maker_tp_live"] = pstat["tp_is_live"]
                if pstat["tp_is_live"]:
                    lv["maker_tp_placed_price"] = be_tp_px
                lv["maker_tp_touched_mono"] = 0.0
                lv["cond_sl_algo_id"] = pstat["sl_order_id"]
                lv["cond_sl_live"] = pstat["sl_is_live"]
                if gk in self.active_grid_positions and lv.get("status") == "OPEN":
                    self.active_grid_positions[gk]["tp_price"] = be_tp_px
                    self.active_grid_positions[gk]["maker_tp_live"] = bool(pstat["tp_is_live"])
                    self.active_grid_positions[gk]["cond_sl_live"] = bool(pstat["sl_is_live"])

                close_dir = "SHORT" if side == "LONG" else "LONG"
                if pstat["tp_is_live"] and pstat["tp_order_id"]:
                    lv.pop("maker_tp_retry_until_mono", None)
                    if not self.is_guest_preview:
                        self.db.record_order_async(
                            order_id=pstat["tp_order_id"],
                            symbol=sym,
                            exchange_id=follower_ex["exchange_id"],
                            purpose=f"GRID_BE_TP_PO_{slot_id}" if is_be_base else f"GRID_TP_PO_{slot_id}",
                            side=close_dir,
                            order_type="POST_ONLY",
                            price=be_tp_px,
                            requested_qty=qty,
                            filled_qty=0.0,
                            avg_price=0.0,
                            status="LIVE",
                            latency_ms=0.0,
                            user_id=self.user_id,
                        )
                    self.append_log(
                        "INFO",
                        sym,
                        (
                            f"[全局保本挂单] {sym} [{slot_id}] 已挂出 OKX Post-Only Maker 保本止盈单 @ {be_tp_px:.{cfg.price_precision}f}（省 60% 平仓费 · 插针 0ms 成交）"
                            if is_be_base
                            else f"[止盈挂单同步] {sym} [{slot_id}] 已补挂 OKX Post-Only Maker 止盈单 @ {be_tp_px:.{cfg.price_precision}f}"
                        ),
                        mode=exec_mode,
                    )
                else:
                    lv["maker_tp_retry_until_mono"] = mono_ms() + 5000.0
                    if not self.is_guest_preview and pstat["sl_is_live"] and pstat["sl_order_id"]:
                        self.db.record_order_async(
                            order_id=pstat["sl_order_id"],
                            symbol=sym,
                            exchange_id=follower_ex["exchange_id"],
                            purpose=f"GRID_SL_COND_{slot_id}",
                            side=close_dir,
                            order_type="CONDITIONAL_SL",
                            price=slot_sl_px,
                            requested_qty=qty,
                            filled_qty=0.0,
                            avg_price=0.0,
                            status="LIVE",
                            latency_ms=0.0,
                            user_id=self.user_id,
                        )
                self._save_open_strategy_state()
        except Exception as e:
            lv_err = tracker.levels.get(slot_id)
            if lv_err:
                lv_err["maker_tp_retry_until_mono"] = mono_ms() + 5000.0
            self.append_log("WARN", sym, f"[全局保本挂单异常] {sym} [{slot_id}] {type(e).__name__}: {str(e)[:100]}", mode=exec_mode)
        finally:
            self._be_tp_inflight.discard(gk)

    async def _replace_live_slot_maker_tp(
        self,
        cfg: SymbolStrategy,
        tracker: LongShortGridTracker,
        slot_id: str,
        exec_mode: str,
    ):
        """Fail-closed cancels an outdated resting Maker TP and places a new Post-Only Maker TP at updated `tp_price`."""
        if exec_mode != "LIVE" or self.risk_config.kill_switch_active or not cfg.use_post_only_tp:
            return
        sym = cfg.symbol
        gk = f"{sym}:{slot_id}"
        if not hasattr(self, "_be_tp_inflight"):
            self._be_tp_inflight = set()
        if gk in self._be_tp_inflight:
            return
        self._be_tp_inflight.add(gk)
        follower_ex = self.get_execution_exchange_cfg(cfg)
        try:
            async with self._get_symbol_exec_lock(sym):
                lv = tracker.levels.get(slot_id)
                if not lv or lv.get("status") != "OPEN" or not tracker.should_place_maker_tp_for_slot(slot_id, cfg):
                    return
                new_tp_px = float(lv.get("tp_price") or 0.0)
                slot_sl_px = float(lv.get("sl_price") or 0.0)
                qty = float(lv.get("filled_qty") or 0.0)
                slot_ct = float(lv.get("contracts") or 0.0)
                slot_ct_val = float(lv.get("ct_val") or 1.0)
                side = str(lv.get("side") or "LONG")
                if new_tp_px <= 0 or qty <= 0:
                    return
                m_state = self.math_states.get(sym)
                f_book = m_state.latest_follower if m_state else None
                if f_book:
                    if (side == "LONG" and f_book.bid >= new_tp_px) or (side == "SHORT" and f_book.ask <= new_tp_px):
                        return

                if lv.get("maker_tp_live"):
                    old_tp_id = str(lv.get("maker_tp_order_id") or "")
                    c_info = await self.executor.cancel_slot_protective_orders(
                        symbol=sym,
                        slot_key=gk,
                        exchange_cfg=follower_ex,
                        cancel_tp=True,
                        cancel_sl=False,
                        expected_contracts=slot_ct,
                    )
                    if c_info.get("tp_fully_filled"):
                        avg_px = float(c_info.get("tp_avg_px") or new_tp_px or lv.get("entry_price") or 0.0)
                        tp_reason = tracker.get_maker_tp_exit_reason(lv)
                        if not self.is_guest_preview and old_tp_id:
                            self.db.update_order_status_async(
                                old_tp_id, "FILLED", filled_qty=qty, avg_price=avg_px, user_id=self.user_id
                            )
                        lv["maker_tp_order_id"] = ""
                        lv["maker_tp_live"] = False
                        self._finalize_grid_slot_trade(
                            cfg=cfg,
                            tracker=tracker,
                            lv=dict(lv),
                            exit_avg=avg_px,
                            is_maker=True,
                            exit_reason=tp_reason,
                            order_id=str(c_info.get("tp_order_id") or "maker-tp"),
                            latency_ms=0.0,
                            exec_mode=exec_mode,
                            actual_exit_fee_usdt=float(c_info.get("tp_fee_usdt") or 0.0),
                        )
                        if tracker.active_grid_mode == "REVERSE_OSCILLATING" and tp_reason == "GRID_BREAKEVEN_TP":
                            self._spawn_task(
                                self._cascade_reverse_grid_group_exit(
                                    cfg, tracker, side, tp_reason, avg_px, exec_mode, delay_sec=0.10
                                )
                            )
                        self._save_open_strategy_state()
                        return
                    if c_info.get("reconcile_uncertain"):
                        lv["maker_tp_retry_until_mono"] = mono_ms() + 5000.0
                        return
                    partial_tp_ct = float(c_info.get("tp_filled_ct") or 0.0)
                    if not self.is_guest_preview and old_tp_id:
                        self.db.update_order_status_async(
                            old_tp_id,
                            "PARTIAL_CANCELED" if partial_tp_ct > 0 else "CANCELED",
                            filled_qty=(partial_tp_ct * slot_ct_val) if partial_tp_ct > 0 else 0.0,
                            avg_price=float(c_info.get("tp_avg_px") or 0.0) if partial_tp_ct > 0 else None,
                            user_id=self.user_id,
                        )
                    lv["maker_tp_order_id"] = ""
                    lv["maker_tp_live"] = False
                    if partial_tp_ct > 0 and slot_ct > partial_tp_ct:
                        slot_ct, qty = self._settle_partial_slot_fill(
                            cfg=cfg,
                            tracker=tracker,
                            lv=lv,
                            filled_ct=partial_tp_ct,
                            exit_avg=float(c_info.get("tp_avg_px") or new_tp_px),
                            is_maker=True,
                            exit_reason=tracker.get_maker_tp_exit_reason(lv),
                            order_id=str(c_info.get("tp_order_id") or old_tp_id or "maker-tp"),
                            exec_mode=exec_mode,
                            actual_exit_fee_usdt=float(c_info.get("tp_fee_usdt") or 0.0),
                        )
                        new_tp_px = float(lv.get("tp_price") or new_tp_px)
                        if qty <= 0:
                            self._save_open_strategy_state()
                            return

                await self.executor.place_protective_orders(
                    cfg=cfg,
                    side=side,
                    qty=qty,
                    tp_price=new_tp_px,
                    sl_price=slot_sl_px,
                    exchange_cfg=follower_ex,
                    contracts=slot_ct or None,
                    ct_val=slot_ct_val or None,
                    order_key=gk,
                    mgn_mode=str(lv.get("mgn_mode") or "cross"),
                )
                pstat = self.executor.get_slot_protective_status(gk)
                lv["maker_tp_order_id"] = pstat["tp_order_id"]
                lv["maker_tp_live"] = pstat["tp_is_live"]
                if pstat["tp_is_live"]:
                    lv["maker_tp_placed_price"] = new_tp_px
                lv["maker_tp_touched_mono"] = 0.0
                lv["cond_sl_algo_id"] = pstat["sl_order_id"]
                lv["cond_sl_live"] = pstat["sl_is_live"]
                if gk in self.active_grid_positions and lv.get("status") == "OPEN":
                    self.active_grid_positions[gk]["tp_price"] = new_tp_px
                    self.active_grid_positions[gk]["maker_tp_live"] = bool(pstat["tp_is_live"])
                    self.active_grid_positions[gk]["cond_sl_live"] = bool(pstat["sl_is_live"])

                close_dir = "SHORT" if side == "LONG" else "LONG"
                if pstat["tp_is_live"] and pstat["tp_order_id"]:
                    lv.pop("maker_tp_retry_until_mono", None)
                    if not self.is_guest_preview:
                        self.db.record_order_async(
                            order_id=pstat["tp_order_id"],
                            symbol=sym,
                            exchange_id=follower_ex["exchange_id"],
                            purpose=f"GRID_TP_PO_{slot_id}",
                            side=close_dir,
                            order_type="POST_ONLY",
                            price=new_tp_px,
                            requested_qty=qty,
                            filled_qty=0.0,
                            avg_price=0.0,
                            status="LIVE",
                            latency_ms=0.0,
                            user_id=self.user_id,
                        )
                    self.append_log(
                        "INFO",
                        sym,
                        f"[止盈挂单改价] {sym} [{slot_id}] 已按新参数重挂 OKX Maker 止盈单 → {new_tp_px:.{cfg.price_precision}f}",
                        mode=exec_mode,
                    )
                else:
                    lv["maker_tp_retry_until_mono"] = mono_ms() + 5000.0
                self._save_open_strategy_state()
        except Exception as e:
            lv_err = tracker.levels.get(slot_id)
            if lv_err:
                lv_err["maker_tp_retry_until_mono"] = mono_ms() + 5000.0
            self.append_log("WARN", sym, f"[止盈改单异常] {sym} [{slot_id}] {type(e).__name__}: {str(e)[:100]}", mode=exec_mode)
        finally:
            self._be_tp_inflight.discard(gk)

    async def _cancel_live_slot_tp_and_arm_sl(
        self,
        cfg: SymbolStrategy,
        tracker: LongShortGridTracker,
        slot_id: str,
        exec_mode: str,
    ):
        """
        Fail-closed cancels an OPEN slot's resting Maker TP and arms its Conditional SL on OKX.
        Used when:
        1. `REVERSE_GRID` holds `C`/`CS` with a live Maker TP while base `Q`/`QS` is `IDLE` (so `C -> Q`
           can convert cleanly in-place on rebound without racing a resting sell order on OKX), OR
        2. User disables `use_post_only_tp` mid-position.
        """
        if exec_mode != "LIVE" or self.risk_config.kill_switch_active:
            return
        sym = cfg.symbol
        gk = f"{sym}:{slot_id}"
        if not hasattr(self, "_be_tp_inflight"):
            self._be_tp_inflight = set()
        if gk in self._be_tp_inflight:
            return
        self._be_tp_inflight.add(gk)
        follower_ex = self.get_execution_exchange_cfg(cfg)
        try:
            async with self._get_symbol_exec_lock(sym):
                lv = tracker.levels.get(slot_id)
                if not lv or lv.get("status") != "OPEN" or not lv.get("maker_tp_live"):
                    return
                slot_sl_px = float(lv.get("sl_price") or 0.0)
                old_tp_px = float(lv.get("tp_price") or 0.0)
                qty = float(lv.get("filled_qty") or 0.0)
                slot_ct = float(lv.get("contracts") or 0.0)
                slot_ct_val = float(lv.get("ct_val") or 1.0)
                side = str(lv.get("side") or "LONG")

                old_tp_id = str(lv.get("maker_tp_order_id") or "")
                c_info = await self.executor.cancel_slot_protective_orders(
                    symbol=sym,
                    slot_key=gk,
                    exchange_cfg=follower_ex,
                    cancel_tp=True,
                    cancel_sl=False,
                    expected_contracts=slot_ct,
                )
                if c_info.get("tp_fully_filled"):
                    avg_px = float(c_info.get("tp_avg_px") or old_tp_px or lv.get("entry_price") or 0.0)
                    tp_reason = tracker.get_maker_tp_exit_reason(lv)
                    if not self.is_guest_preview and old_tp_id:
                        self.db.update_order_status_async(
                            old_tp_id, "FILLED", filled_qty=qty, avg_price=avg_px, user_id=self.user_id
                        )
                    lv["maker_tp_order_id"] = ""
                    lv["maker_tp_live"] = False
                    lv.pop("maker_tp_placed_price", None)
                    self._finalize_grid_slot_trade(
                        cfg=cfg,
                        tracker=tracker,
                        lv=dict(lv),
                        exit_avg=avg_px,
                        is_maker=True,
                        exit_reason=tp_reason,
                        order_id=str(c_info.get("tp_order_id") or "maker-tp"),
                        latency_ms=0.0,
                        exec_mode=exec_mode,
                        actual_exit_fee_usdt=float(c_info.get("tp_fee_usdt") or 0.0),
                    )
                    if tracker.active_grid_mode == "REVERSE_OSCILLATING" and tp_reason == "GRID_BREAKEVEN_TP":
                        self._spawn_task(
                            self._cascade_reverse_grid_group_exit(
                                cfg, tracker, side, tp_reason, avg_px, exec_mode, delay_sec=0.10
                            )
                        )
                    self._save_open_strategy_state()
                    return
                if c_info.get("reconcile_uncertain"):
                    lv["maker_tp_retry_until_mono"] = mono_ms() + 5000.0
                    return

                partial_tp_ct = float(c_info.get("tp_filled_ct") or 0.0)
                if not self.is_guest_preview and old_tp_id:
                    self.db.update_order_status_async(
                        old_tp_id,
                        "PARTIAL_CANCELED" if partial_tp_ct > 0 else "CANCELED",
                        filled_qty=(partial_tp_ct * slot_ct_val) if partial_tp_ct > 0 else 0.0,
                        avg_price=float(c_info.get("tp_avg_px") or 0.0) if partial_tp_ct > 0 else None,
                        user_id=self.user_id,
                    )
                lv["maker_tp_order_id"] = ""
                lv["maker_tp_live"] = False
                lv.pop("maker_tp_placed_price", None)
                if partial_tp_ct > 0 and slot_ct > partial_tp_ct:
                    slot_ct, qty = self._settle_partial_slot_fill(
                        cfg=cfg,
                        tracker=tracker,
                        lv=lv,
                        filled_ct=partial_tp_ct,
                        exit_avg=float(c_info.get("tp_avg_px") or old_tp_px),
                        is_maker=True,
                        exit_reason=tracker.get_maker_tp_exit_reason(lv),
                        order_id=str(c_info.get("tp_order_id") or old_tp_id or "maker-tp"),
                        exec_mode=exec_mode,
                        actual_exit_fee_usdt=float(c_info.get("tp_fee_usdt") or 0.0),
                    )

                if not lv.get("cond_sl_live") and slot_sl_px > 0 and qty > 0:
                    await self.executor.place_protective_orders(
                        cfg=cfg,
                        side=side,
                        qty=qty,
                        tp_price=0.0,
                        sl_price=slot_sl_px,
                        exchange_cfg=follower_ex,
                        contracts=slot_ct or None,
                        ct_val=slot_ct_val or None,
                        order_key=gk,
                        mgn_mode=str(lv.get("mgn_mode") or "cross"),
                    )
                    pstat = self.executor.get_slot_protective_status(gk)
                    lv["cond_sl_algo_id"] = pstat["sl_order_id"]
                    lv["cond_sl_live"] = pstat["sl_is_live"]
                    if not self.is_guest_preview and pstat["sl_is_live"] and pstat["sl_order_id"]:
                        close_dir = "SHORT" if side == "LONG" else "LONG"
                        self.db.record_order_async(
                            order_id=pstat["sl_order_id"],
                            symbol=sym,
                            exchange_id=follower_ex["exchange_id"],
                            purpose=f"GRID_SL_COND_{slot_id}",
                            side=close_dir,
                            order_type="CONDITIONAL_SL",
                            price=slot_sl_px,
                            requested_qty=qty,
                            filled_qty=0.0,
                            avg_price=0.0,
                            status="LIVE",
                            latency_ms=0.0,
                            user_id=self.user_id,
                        )

                if gk in self.active_grid_positions and lv.get("status") == "OPEN":
                    self.active_grid_positions[gk]["maker_tp_live"] = False
                    self.active_grid_positions[gk]["cond_sl_live"] = bool(lv.get("cond_sl_live", False))
                self.append_log(
                    "INFO",
                    sym,
                    f"[挂单保护切换] {sym} [{slot_id}] 已撤销 Maker 止盈挂单并切换条件止损保护（支持无底仓原地转底仓 / 动态出场）",
                    mode=exec_mode,
                )
                self._save_open_strategy_state()
        except Exception as e:
            lv_err = tracker.levels.get(slot_id)
            if lv_err:
                lv_err["maker_tp_retry_until_mono"] = mono_ms() + 5000.0
            self.append_log("WARN", sym, f"[挂单切换异常] {sym} [{slot_id}] {type(e).__name__}: {str(e)[:100]}", mode=exec_mode)
        finally:
            self._be_tp_inflight.discard(gk)

    async def _run_symbol_flat_reconcile(
        self,
        cfg: SymbolStrategy,
        tracker: LongShortGridTracker,
        exec_mode: str,
    ):
        """
        Post-cycle exchange flat reconciliation & residual cleanup for REVERSE_GRID:
        confirms exchange has 0 positions and 0 pending orders before unlocking restart cooldown;
        if any residual exists, cancels all orders, market-closes residual, and re-verifies zero.
        """
        sym = cfg.symbol
        follower_ex = self.get_execution_exchange_cfg(cfg)
        try:
            async with self._get_symbol_exec_lock(sym):
                if not tracker.needs_post_cycle_flat_reconcile():
                    return
                res = await self.executor.reconcile_and_cleanup_symbol_flat(sym, follower_ex)
                if res.get("is_flat"):
                    closed_res_list = list(res.get("closed_residuals") or [])
                    if closed_res_list:
                        leader_ex, _ = self.get_leader_And_follower_cfg()
                        taker_fee = float(follower_ex.get("taker_fee", 0.0005))
                        now_wall = wall_ms()
                        for r_idx, cr in enumerate(closed_res_list):
                            r_side = str(cr.get("side") or "LONG")
                            r_qty = float(cr.get("qty") or 0.0)
                            r_ep = float(cr.get("entry_price") or 0.0)
                            r_xp = float(cr.get("close_price") or r_ep)
                            if r_qty <= 0 or r_ep <= 0:
                                continue
                            r_gross = (r_xp - r_ep) * r_qty if r_side == "LONG" else (r_ep - r_xp) * r_qty
                            r_fee = (r_ep * r_qty + r_xp * r_qty) * taker_fee
                            r_net = r_gross - r_fee
                            r_tr = {
                                "time": now_utc_time_ms_str(),
                                "symbol": sym,
                                "strategy_type": cfg.strategy_type,
                                "leader_ex": leader_ex["exchange_id"],
                                "follower_ex": follower_ex["exchange_id"],
                                "side": r_side,
                                "trading_mode": exec_mode,
                                "order_id": f"reconcile-flat-{sym}-{r_side}-{now_wall}-{r_idx}",
                                "exit_order_type": "TAKER_IOC",
                                "leader_jump_pct": 0.0,
                                "follower_lag_pct": float(cfg.grid_step_pct),
                                "expected_net_pct": 0.0,
                                "actual_slippage_pct": 0.0,
                                "beta_est": 1.0,
                                "leader_snapshot_price": r_ep,
                                "follower_snapshot_price": r_ep,
                                "reservation_price": r_xp,
                                "entry_price": r_ep,
                                "exit_price": r_xp,
                                "filled_qty": r_qty,
                                "gross_pnl_usdt": round(r_gross, 4),
                                "fee_usdt": round(r_fee, 4),
                                "net_pnl_usdt": round(r_net, 4),
                                "signal_ts_ms": now_wall,
                                "submit_ts_ms": now_wall,
                                "ack_ts_ms": now_wall,
                                "signal_to_fill_ms": 0.0,
                                "hold_duration_ms": 1,
                                "exit_reason": "GRID_RECONCILE_RESIDUAL",
                            }
                            if not self.is_guest_preview:
                                self.db.record_trade_async(r_tr, user_id=self.user_id)
                            self._accumulate_trade_into_stats(r_tr, is_historical=False, mode_override=exec_mode)
                            tracker.total_net_pnl = round(tracker.total_net_pnl + r_net, 4)
                    tracker.mark_reconcile_verified_clean()
                    self._sync_manual_dir_paused_state(cfg, tracker)
                    self.exchange_live_positions.pop(f"{sym}:LONG", None)
                    self.exchange_live_positions.pop(f"{sym}:SHORT", None)
                    lvl = "WARN" if res.get("cleaned") else "INFO"
                    if cfg.strategy_type == "MANUAL_DIR_GRID":
                        self.append_log(
                            lvl,
                            sym,
                            f"[多空选择对账清零] {sym} {res.get('message', '交易所持仓与挂单均为 0')}，已自动暂停待命（等待手动点击开多/开空）",
                            mode=exec_mode,
                        )
                    else:
                        self.append_log(
                            lvl,
                            sym,
                            f"[多空震荡对账清零] {sym} {res.get('message', '交易所持仓与挂单均为 0')}，已解锁冷却重锚",
                            mode=exec_mode,
                        )
                    self._save_open_strategy_state()
                else:
                    self._flat_reconcile_retry_until[sym] = mono_ms() + 15_000.0
                    self.append_log(
                        "WARN",
                        sym,
                        f"[多空震荡残仓复查] {sym} {res.get('message', '对账未清零')}，15秒后重试对账（未清零前暂停重锚）",
                        mode=exec_mode,
                    )
        except Exception as e:
            self._flat_reconcile_retry_until[sym] = mono_ms() + 15_000.0
            self.append_log("WARN", sym, f"[多空震荡对账异常] {sym} {type(e).__name__}: {str(e)[:100]}", mode=exec_mode)
        finally:
            if hasattr(self, "_flat_reconcile_inflight"):
                self._flat_reconcile_inflight.discard(sym)

    def _sync_cached_exchange_position_from_slots(self, sym: str, side: str):
        ex_key = f"{sym}:{side}"
        ex_p = self.exchange_live_positions.get(ex_key)
        if not ex_p:
            return
        slots = [
            p
            for p in self.active_grid_positions.values()
            if p.get("mode") == "LIVE" and p.get("symbol") == sym and p.get("side") == side and float(p.get("qty") or 0.0) > 0
        ]
        if not slots:
            self.exchange_live_positions.pop(ex_key, None)
            return
        tot_q = sum(float(p.get("qty") or 0.0) for p in slots)
        tot_ct = sum(float(p.get("contracts") or 0.0) for p in slots)
        vwap_ep = sum(float(p.get("entry_price") or 0.0) * float(p.get("qty") or 0.0) for p in slots) / max(1e-12, tot_q)
        mark_px = float(ex_p.get("mark_price") or vwap_ep)
        upl_u = (mark_px - vwap_ep) * tot_q if side == "LONG" else (vwap_ep - mark_px) * tot_q
        notional_u = round(tot_q * mark_px, 4)
        ex_p["qty"] = tot_q
        ex_p["contracts"] = tot_ct
        ex_p["entry_price"] = vwap_ep
        ex_p["notional_usdt"] = notional_u
        ex_p["unrealized_usdt"] = round(upl_u, 4)
        ex_p["unrealized_net_pct"] = round(upl_u / max(1e-9, notional_u), 6) if notional_u > 0 else 0.0

    def _finalize_grid_slot_trade(
        self,
        cfg: SymbolStrategy,
        tracker: LongShortGridTracker,
        lv: dict,
        exit_avg: float,
        is_maker: bool,
        exit_reason: str,
        order_id: str,
        latency_ms: float,
        exec_mode: str,
        maker_fraction: Optional[float] = None,
        actual_exit_fee_usdt: float = 0.0,
    ):
        sym = cfg.symbol
        slot_id = lv["slot_id"]
        side = lv["side"]
        full_order_id = f"grid-{slot_id}-{order_id}"
        is_sl_exit = ("SL" in str(exit_reason)) and str(exit_reason) != "TREND_BE_SL"
        if not hasattr(self, "_last_symbol_exit_mono"):
            self._last_symbol_exit_mono = {}
        self._last_symbol_exit_mono[(sym, side)] = mono_ms()
        cur_lv_live = tracker.levels.get(slot_id)
        if cur_lv_live:
            cur_lv_live.pop("uncertain_exit_reason", None)
            cur_lv_live.pop("uncertain_exit_px", None)
        if order_id and full_order_id in self._finalized_grid_order_ids:
            cur_lv_ref = tracker.levels.get(slot_id)
            if cur_lv_ref and cur_lv_ref.get("status") != "IDLE":
                tracker.mark_exited(slot_id, 0.0, is_sl=is_sl_exit)
            self.active_grid_positions.pop(f"{sym}:{slot_id}", None)
            self._uncertain_grid_notional.pop(f"{sym}:{slot_id}", None)
            return
        if order_id:
            self._finalized_grid_order_ids.append(full_order_id)
        qty = float(lv.get("filled_qty") or 0.0)
        entry_avg = float(lv.get("entry_price") or 0.0)
        is_tp_like = str(exit_reason) in ("GRID_TP", "GRID_BREAKEVEN_TP", "GRID_GROUP_TP", "TAKE_PROFIT")
        if is_tp_like:
            slot_tp = float(lv.get("tp_price") or lv.get("target_price") or exit_avg or entry_avg)
        else:
            slot_tp = float(lv.get("target_price") or lv.get("sl_price") or exit_avg or entry_avg)
        gk = f"{sym}:{slot_id}"

        leader_ex, _ = self.get_leader_And_follower_cfg()
        follower_ex = self.get_execution_exchange_cfg(cfg)
        taker_fee = float(follower_ex.get("taker_fee", 0.0005))
        maker_fee = float(follower_ex.get("maker_fee", 0.0002))

        gross_pnl = (exit_avg - entry_avg) * qty if side == "LONG" else (entry_avg - exit_avg) * qty
        notional_entry = entry_avg * qty
        notional_exit = exit_avg * qty
        if maker_fraction is not None:
            mf = max(0.0, min(1.0, float(maker_fraction)))
            eff_exit_fee_rate = mf * maker_fee + (1.0 - mf) * taker_fee
        else:
            eff_exit_fee_rate = maker_fee if is_maker else taker_fee
        actual_entry_fee = float(lv.get("entry_fee_usdt") or 0.0)
        entry_fee = actual_entry_fee if actual_entry_fee > 0 else (notional_entry * taker_fee)
        exit_fee = float(actual_exit_fee_usdt) if float(actual_exit_fee_usdt or 0.0) > 0 else (notional_exit * eff_exit_fee_rate)
        total_fee = entry_fee + exit_fee
        net_pnl = gross_pnl - total_fee

        now_time_str = now_utc_time_ms_str()
        now_wall = wall_ms()
        opened_wall = int(lv.get("opened_wall_ms") or 0)
        hold_ms = (
            max(1, int(now_wall - opened_wall))
            if opened_wall > 0
            else int(max(1.0, mono_ms() - float(lv.get("opened_mono_ms") or mono_ms())))
        )

        trade_record = {
            "time": now_time_str,
            "symbol": sym,
            "strategy_type": cfg.strategy_type,
            "leader_ex": leader_ex["exchange_id"],
            "follower_ex": follower_ex["exchange_id"],
            "side": side,
            "trading_mode": exec_mode,
            "order_id": f"grid-{slot_id}-{order_id}",
            "exit_order_type": "MAKER_POST_ONLY" if is_maker else "TAKER_IOC",
            "leader_jump_pct": 0.0,
            "follower_lag_pct": float(cfg.grid_step_pct),
            "expected_net_pct": float(cfg.grid_take_profit_pct),
            "actual_slippage_pct": 0.0,
            "beta_est": 1.0,
            "leader_snapshot_price": lv.get("trigger_price", entry_avg),
            "follower_snapshot_price": entry_avg,
            "reservation_price": slot_tp,
            "entry_price": entry_avg,
            "exit_price": exit_avg,
            "filled_qty": qty,
            "gross_pnl_usdt": round(gross_pnl, 4),
            "fee_usdt": round(total_fee, 4),
            "net_pnl_usdt": round(net_pnl, 4),
            "signal_ts_ms": now_wall,
            "submit_ts_ms": now_wall,
            "ack_ts_ms": now_wall,
            "signal_to_fill_ms": round(latency_ms, 2),
            "hold_duration_ms": hold_ms,
            "exit_reason": f"{exit_reason}_{slot_id}",
        }
        if not self.is_guest_preview:
            self.db.record_trade_async(trade_record, user_id=self.user_id)
        has_other_active_legs = any(
            sid != slot_id and slv.get("status") in ("OPEN", "EXITING")
            for sid, slv in tracker.levels.items()
        )
        self._accumulate_trade_into_stats(trade_record, is_historical=False, mode_override=exec_mode)
        self._record_symbol_rolling_pnl_and_check_auto_disable(
            sym,
            cfg,
            net_pnl,
            exec_mode,
            exit_reason=trade_record["exit_reason"],
            basket_anchor=tracker.center_price,
            defer_check=has_other_active_legs,
        )
        tracker.mark_exited(slot_id, net_pnl, is_sl=is_sl_exit)
        if hasattr(tracker.strategy, "record_cycle_slot_exit"):
            tracker.strategy.record_cycle_slot_exit(net_pnl, exit_reason, exit_avg, int(trade_record.get("signal_ts_ms") or wall_ms()))
        self.active_grid_positions.pop(gk, None)
        self._uncertain_grid_notional.pop(gk, None)
        if exec_mode == "LIVE" and not self.is_guest_preview and self._has_running_loop():
            last_bal_m = float(getattr(self, "_last_exit_bal_refresh_mono", 0.0) or 0.0)
            now_bal_m = mono_ms()
            if (now_bal_m - last_bal_m) >= 3000.0:
                self._last_exit_bal_refresh_mono = now_bal_m
                self._spawn_task(self.refresh_live_account_balance())
        if tracker.deep_dip_breakeven_active:
            self._sync_open_grid_slot_orders(cfg, tracker, exec_mode)
        if tracker.needs_post_cycle_flat_reconcile():
            if exec_mode != "LIVE":
                tracker.mark_reconcile_verified_clean()
                self._sync_manual_dir_paused_state(cfg, tracker)
            else:
                if not hasattr(self, "_flat_reconcile_inflight"):
                    self._flat_reconcile_inflight: set[str] = set()
                    self._flat_reconcile_retry_until: Dict[str, float] = {}
                if sym not in self._flat_reconcile_inflight:
                    self._flat_reconcile_inflight.add(sym)
                    self._spawn_task(self._run_symbol_flat_reconcile(cfg, tracker, exec_mode))
        has_more_side = any(
            slv.get("side") == side and slv.get("status") in ("OPEN", "ENTERING", "EXITING")
            for slv in tracker.levels.values()
        )
        if not has_more_side:
            self.exchange_live_positions.pop(f"{sym}:{side}", None)
        elif exec_mode == "LIVE":
            self._sync_cached_exchange_position_from_slots(sym, side)
        mode_str = "Maker被动挂单" if is_maker else "Taker吃单"
        exit_tag = tracker.get_exit_log_tag()
        self.append_log(
            "EXIT_WIN" if net_pnl >= 0 else "EXIT_LOSS",
            sym,
            f"[{exit_tag}] {sym} [{slot_id}] {side} 归因: {exit_reason} ({mode_str}) | 开={entry_avg:.{cfg.price_precision}f} 平={exit_avg:.{cfg.price_precision}f} | 费用: {total_fee:.4f}U | 净收益: {net_pnl:+.4f} USDT",
            mode=exec_mode,
        )

    async def _run_grid_exit(
        self,
        cfg: SymbolStrategy,
        tracker: LongShortGridTracker,
        exit_info: dict,
        exec_mode: str,
    ):
        await self._run_grid_exits_batch(cfg, tracker, [exit_info], exec_mode)

    async def _run_grid_exits_batch(
        self,
        cfg: SymbolStrategy,
        tracker: LongShortGridTracker,
        exit_items: List[dict],
        exec_mode: str,
    ):
        """
        Executes 1 or more same-side grid slot exits serially under the per-symbol lock.
        First reconciles & cancels ALL slots' resting Maker TP / Conditional SL orders on OKX
        so any already-filled Maker TP or triggered SL settles truthfully without double-closing!
        Then aggregates any remaining same-side contracts into a single reduce-only order and NEVER
        invokes OKX full `close-position` fallback if unrelated sibling slots remain open on that side.
        """
        if not exit_items:
            return
        sym = cfg.symbol
        side = exit_items[0]["side"]
        follower_ex = self.get_execution_exchange_cfg(cfg)
        remaining_items: Optional[List[dict]] = None

        try:
            async with self._get_symbol_exec_lock(sym):
                # Filter out slots already settled by poll_grid_protective_orders / private WS while waiting for lock
                live_items = [
                    it for it in exit_items
                    if (tracker.levels.get(it["slot_id"]) or {}).get("status") == "EXITING"
                ]
                if not live_items:
                    return

                exiting_ids = {it["slot_id"] for it in live_items}
                remaining_items = []
                any_settled = False

                if exec_mode == "LIVE":
                    for it in live_items:
                        sid = it["slot_id"]
                        gk = f"{sym}:{sid}"
                        slot_ct = float(it.get("contracts") or 0.0)
                        slot_ct_val = float(it.get("ct_val") or 1.0)
                        c_info = await self.executor.cancel_slot_protective_orders(
                            symbol=sym,
                            slot_key=gk,
                            exchange_cfg=follower_ex,
                            cancel_tp=True,
                            cancel_sl=True,
                            expected_contracts=slot_ct,
                        )
                        old_tp_id = str(c_info.get("tp_order_id") or it.get("maker_tp_order_id") or "")
                        old_sl_id = str(c_info.get("sl_order_id") or it.get("cond_sl_algo_id") or "")
                        if c_info.get("tp_fully_filled"):
                            avg_px = float(c_info.get("tp_avg_px") or it.get("tp_price") or it.get("entry_price") or 0.0)
                            if not self.is_guest_preview:
                                if old_tp_id:
                                    self.db.update_order_status_async(
                                        old_tp_id, "FILLED", filled_qty=float(it.get("filled_qty") or 0.0), avg_price=avg_px, user_id=self.user_id
                                    )
                                if old_sl_id:
                                    self.db.update_order_status_async(old_sl_id, "CANCELED", user_id=self.user_id)
                            self._finalize_grid_slot_trade(
                                cfg=cfg,
                                tracker=tracker,
                                lv=it,
                                exit_avg=avg_px,
                                is_maker=True,
                                exit_reason=tracker.get_maker_tp_exit_reason(it),
                                order_id=str(c_info.get("tp_order_id") or "maker-tp"),
                                latency_ms=0.0,
                                exec_mode=exec_mode,
                                actual_exit_fee_usdt=float(c_info.get("tp_fee_usdt") or 0.0),
                            )
                            any_settled = True
                        elif c_info.get("sl_already_filled"):
                            avg_px = float(c_info.get("sl_avg_px") or it.get("sl_price") or it.get("entry_price") or 0.0)
                            if not self.is_guest_preview:
                                if old_sl_id:
                                    self.db.update_order_status_async(
                                        old_sl_id, "FILLED", filled_qty=float(it.get("filled_qty") or 0.0), avg_price=avg_px, user_id=self.user_id
                                    )
                                if old_tp_id:
                                    self.db.update_order_status_async(old_tp_id, "CANCELED", user_id=self.user_id)
                            self._finalize_grid_slot_trade(
                                cfg=cfg,
                                tracker=tracker,
                                lv=it,
                                exit_avg=avg_px,
                                is_maker=False,
                                exit_reason=str(it.get("exit_reason") or "GRID_SL"),
                                order_id=str(c_info.get("sl_order_id") or "cond-sl"),
                                latency_ms=0.0,
                                exec_mode=exec_mode,
                                actual_exit_fee_usdt=float(c_info.get("sl_fee_usdt") or 0.0),
                            )
                            any_settled = True
                        elif c_info.get("reconcile_uncertain"):
                            # Fail closed: protective order status unknown -> NEVER fire blind market close that could double-close!
                            tracker.revert_exit_failed(sid, backoff_ms=5000.0)
                            self.append_log(
                                "CRITICAL",
                                sym,
                                f"[撤单对账未决] {sym} [{sid}] 保护单状态未确认，暂停本轮市价平仓防重复平仓并触发对账",
                                mode=exec_mode,
                            )
                            self._spawn_task(self.sync_live_exchange_positions(trigger="protective_uncertain"))
                        else:
                            partial_ct = float(c_info.get("tp_filled_ct") or 0.0)
                            if not self.is_guest_preview:
                                if old_tp_id:
                                    self.db.update_order_status_async(
                                        old_tp_id,
                                        "PARTIAL_CANCELED" if partial_ct > 0 else "CANCELED",
                                        filled_qty=(partial_ct * slot_ct_val) if partial_ct > 0 else 0.0,
                                        avg_price=float(c_info.get("tp_avg_px") or 0.0) if partial_ct > 0 else None,
                                        user_id=self.user_id,
                                    )
                                if old_sl_id:
                                    self.db.update_order_status_async(old_sl_id, "CANCELED", user_id=self.user_id)
                            rem_ct_dec = max(Decimal("0"), Decimal(str(max(0.0, slot_ct))) - Decimal(str(max(0.0, partial_ct))))
                            rem_ct = float(rem_ct_dec)
                            if slot_ct > 0 and rem_ct <= 0.0:
                                avg_px = float(c_info.get("tp_avg_px") or it.get("tp_price") or it.get("entry_price") or 0.0)
                                self._finalize_grid_slot_trade(
                                    cfg=cfg,
                                    tracker=tracker,
                                    lv=it,
                                    exit_avg=avg_px,
                                    is_maker=True,
                                    exit_reason=tracker.get_maker_tp_exit_reason(it),
                                    order_id=str(c_info.get("tp_order_id") or "maker-tp"),
                                    latency_ms=0.0,
                                    exec_mode=exec_mode,
                                    actual_exit_fee_usdt=float(c_info.get("tp_fee_usdt") or 0.0),
                                )
                                any_settled = True
                            else:
                                item_copy = dict(it)
                                item_copy["_partial_maker_ct"] = partial_ct
                                item_copy["_partial_maker_px"] = float(c_info.get("tp_avg_px") or 0.0)
                                item_copy["_partial_maker_fee"] = float(c_info.get("tp_fee_usdt") or 0.0)
                                item_copy["_rem_contracts"] = rem_ct if slot_ct > 0 else 0.0
                                item_copy["_rem_qty"] = (
                                    rem_ct * slot_ct_val
                                    if (slot_ct > 0 and slot_ct_val > 0)
                                    else float(it.get("filled_qty") or 0.0)
                                )
                                remaining_items.append(item_copy)
                else:
                    for it in live_items:
                        item_copy = dict(it)
                        item_copy["_partial_maker_ct"] = 0.0
                        item_copy["_partial_maker_px"] = 0.0
                        item_copy["_partial_maker_fee"] = 0.0
                        item_copy["_rem_contracts"] = float(it.get("contracts") or 0.0)
                        item_copy["_rem_qty"] = float(it.get("filled_qty") or 0.0)
                        remaining_items.append(item_copy)

                if not remaining_items:
                    if any_settled:
                        self._save_open_strategy_state()
                    return

                total_qty = sum(max(0.0, float(it.get("_rem_qty") or 0.0)) for it in remaining_items)
                total_contracts = float(
                    sum((Decimal(str(max(0.0, float(it.get("_rem_contracts") or 0.0)))) for it in remaining_items), Decimal("0"))
                )
                ct_val = float(remaining_items[0].get("ct_val") or 1.0)
                eff_mgn = str(remaining_items[0].get("mgn_mode") or "cross")
                primary_reason = str(remaining_items[0].get("exit_reason") or "GRID_TP")
                is_tp_batch = primary_reason in ("GRID_TP", "GRID_BREAKEVEN_TP", "GRID_GROUP_TP", "TAKE_PROFIT")
                if is_tp_batch:
                    ref_tp = float(
                        remaining_items[0].get("tp_price")
                        or remaining_items[0].get("target_price")
                        or remaining_items[0].get("entry_price")
                        or 0.0
                    )
                else:
                    ref_tp = float(
                        remaining_items[0].get("target_price")
                        or remaining_items[0].get("sl_price")
                        or remaining_items[0].get("entry_price")
                        or 0.0
                    )

                # Only allow full `close-position` fallback when NO other same-side slots remain OPEN/ENTERING/EXITING!
                other_open_same_side = sum(
                    1
                    for sid, lv in tracker.levels.items()
                    if sid not in exiting_ids and lv.get("side") == side and lv.get("status") in ("OPEN", "ENTERING", "EXITING")
                )
                allow_full_close_fallback = (other_open_same_side == 0)

                exit_res = await self.executor.execute_exit_with_retry(
                    cfg=cfg,
                    side=side,
                    qty=total_qty,
                    exit_reason=primary_reason,
                    tp_price=ref_tp,
                    exchange_cfg=follower_ex,
                    contracts=total_contracts or None,
                    ct_val=ct_val or None,
                    order_key=f"{sym}:__batch__",
                    allow_close_position_fallback=allow_full_close_fallback,
                    mgn_mode=eff_mgn,
                )
                if exit_res.status == "UNCERTAIN" and exec_mode == "LIVE":
                    # Sequentially deduct any partial market-exit fill across ALL remaining slots (single or multi-slot batch!)
                    # so retry NEVER over-closes already-closed contracts!
                    rem_partial_exit_ct = Decimal(str(max(0.0, float(exit_res.contracts or 0.0))))
                    still_open_sids: List[str] = []
                    for it in remaining_items:
                        sid = it["slot_id"]
                        gk = f"{sym}:{sid}"
                        lv_ref = tracker.levels.get(sid)
                        slot_rem_dec = Decimal(str(max(0.0, float(it.get("_rem_contracts") or 0.0))))
                        deducted_dec = min(slot_rem_dec, rem_partial_exit_ct) if slot_rem_dec > 0 and rem_partial_exit_ct > 0 else Decimal("0")
                        rem_partial_exit_ct -= deducted_dec
                        rem_ct_after = float(max(Decimal("0"), slot_rem_dec - deducted_dec))
                        if lv_ref:
                            if gk not in self.executor._active_maker_tp_orders:
                                lv_ref["maker_tp_order_id"] = ""
                                lv_ref["maker_tp_live"] = False
                                lv_ref["maker_tp_touched_mono"] = 0.0
                            if gk not in self.executor._active_cond_sl_orders:
                                lv_ref["cond_sl_algo_id"] = ""
                                lv_ref["cond_sl_live"] = False
                        if slot_rem_dec > 0 and rem_ct_after <= 0.0 and deducted_dec > 0:
                            # This slot was completely closed by the partial fill before UNCERTAIN -> settle truthfully!
                            p_ct = float(it.get("_partial_maker_ct") or 0.0)
                            d_ct = float(deducted_dec)
                            exit_avg_part = float(exit_res.avg_price or it.get("target_price") or it.get("entry_price") or 0.0)
                            if p_ct > 0 and float(it.get("_partial_maker_px") or 0.0) > 0:
                                blend_px = (p_ct * float(it["_partial_maker_px"]) + d_ct * exit_avg_part) / (p_ct + d_ct)
                                m_frac = p_ct / (p_ct + d_ct)
                            else:
                                blend_px = exit_avg_part
                                m_frac = 0.0
                            self._finalize_grid_slot_trade(
                                cfg=cfg,
                                tracker=tracker,
                                lv=it,
                                exit_avg=blend_px,
                                is_maker=bool(m_frac >= 0.99),
                                exit_reason=str(it.get("exit_reason") or primary_reason),
                                order_id=f"{exit_res.order_id}-part",
                                latency_ms=exit_res.latency_ms,
                                exec_mode=exec_mode,
                                maker_fraction=m_frac,
                                actual_exit_fee_usdt=float(it.get("_partial_maker_fee") or 0.0),
                            )
                            any_settled = True
                            continue
                        if lv_ref and rem_ct_after > 0 and (
                            float(it.get("_partial_maker_ct") or 0.0) > 0 or deducted_dec > 0
                        ):
                            slot_cv = float(it.get("ct_val") or ct_val or 1.0)
                            lv_ref["contracts"] = rem_ct_after
                            lv_ref["filled_qty"] = rem_ct_after * slot_cv
                            if gk in self.active_grid_positions:
                                self.active_grid_positions[gk]["contracts"] = rem_ct_after
                                self.active_grid_positions[gk]["qty"] = rem_ct_after * slot_cv
                        if lv_ref:
                            lv_ref["uncertain_exit_reason"] = str(it.get("exit_reason") or primary_reason)
                            lv_ref["uncertain_exit_px"] = float(exit_res.avg_price or it.get("target_price") or ref_tp or 0.0)
                        tracker.revert_exit_failed(sid, backoff_ms=5000.0)
                        still_open_sids.append(sid)
                    if not self.is_guest_preview:
                        self.db.record_risk_event_async(
                            "CRITICAL", "GRID_EXIT_UNCERTAIN", sym, exit_res.raw_msg, user_id=self.user_id
                        )
                    self.append_log(
                        "CRITICAL",
                        sym,
                        f"[网格平仓告警] {sym} [{','.join(sorted(still_open_sids or [it['slot_id'] for it in remaining_items]))}] {exit_res.raw_msg}（5秒后重试并已触发对账）",
                        mode=exec_mode,
                    )
                    self._spawn_task(self.sync_live_exchange_positions(trigger="exit_uncertain"))
                    if any_settled or float(exit_res.contracts or 0.0) > 0:
                        self._save_open_strategy_state()
                    return

                if (
                    exec_mode == "LIVE"
                    and getattr(exit_res, "exec_type", "") == "ALREADY_FLAT_NO_FILL"
                    and all(bool(it.get("recovered")) for it in remaining_items)
                ):
                    for it in remaining_items:
                        sid_f = str(it["slot_id"])
                        tracker.clear_external_exit(sid_f)
                        self.active_grid_positions.pop(f"{sym}:{sid_f}", None)
                        self._uncertain_grid_notional.pop(f"{sym}:{sid_f}", None)
                    self.exchange_live_positions.pop(f"{sym}:{side}", None)
                    self.append_log(
                        "WARN",
                        sym,
                        f"[快照残影清理] {sym} ({side}) 交易所已确认零持仓且无未结成交，已清理快照竞态恢复槽位（拦截重复计损）",
                        mode=exec_mode,
                    )
                    self._save_open_strategy_state()
                    return

                exit_avg = exit_res.avg_price
                if not self.is_guest_preview and exit_res.order_id and not exit_res.is_maker:
                    self.db.record_order_async(
                        order_id=exit_res.order_id,
                        symbol=sym,
                        exchange_id=follower_ex["exchange_id"],
                        purpose="GRID_EXIT",
                        side="SHORT" if side == "LONG" else "LONG",
                        order_type="EXIT_IOC",
                        price=ref_tp,
                        requested_qty=total_qty,
                        filled_qty=float(exit_res.filled_qty or total_qty),
                        avg_price=exit_avg,
                        status=exit_res.status,
                        latency_ms=exit_res.latency_ms,
                        user_id=self.user_id,
                    )
                total_rem_qty_sum = max(1e-12, sum(max(0.0, float(it.get("_rem_qty") or 0.0)) for it in remaining_items))
                batch_exit_fee = float(exit_res.fee_usdt or 0.0)
                # Finalize outer add-on legs (L3/S3) first and heavy base leg (L1/S1) last so a winning batch ends on L1/S1's win!
                ordered_remaining = sorted(
                    remaining_items, key=lambda x: int(x.get("level_idx") or 1), reverse=True
                )
                for it in ordered_remaining:
                    slot_reason = str(it.get("exit_reason") or primary_reason)
                    p_ct = float(it.get("_partial_maker_ct") or 0.0)
                    r_ct = float(it.get("_rem_contracts") or 0.0)
                    if p_ct > 0 and r_ct > 0 and float(it.get("_partial_maker_px") or 0.0) > 0:
                        blend_px = (p_ct * float(it["_partial_maker_px"]) + r_ct * exit_avg) / (p_ct + r_ct)
                        m_frac = p_ct / (p_ct + r_ct)
                    else:
                        blend_px = exit_avg
                        m_frac = 1.0 if exit_res.is_maker else 0.0
                    slot_share = max(0.0, float(it.get("_rem_qty") or 0.0)) / total_rem_qty_sum
                    slot_actual_exit_fee = (
                        (batch_exit_fee * slot_share if batch_exit_fee > 0 else 0.0)
                        + float(it.get("_partial_maker_fee") or 0.0)
                    )
                    self._finalize_grid_slot_trade(
                        cfg=cfg,
                        tracker=tracker,
                        lv=it,
                        exit_avg=blend_px,
                        is_maker=bool(exit_res.is_maker or m_frac >= 0.99),
                        exit_reason=slot_reason,
                        order_id=exit_res.order_id,
                        latency_ms=exit_res.latency_ms,
                        exec_mode=exec_mode,
                        maker_fraction=m_frac,
                        actual_exit_fee_usdt=slot_actual_exit_fee,
                    )
                self._save_open_strategy_state()
        except Exception as e:
            revert_list = remaining_items if remaining_items is not None else exit_items
            for it in revert_list:
                sid = it["slot_id"]
                gk = f"{sym}:{sid}"
                lv_ref = tracker.levels.get(sid)
                if lv_ref and lv_ref.get("status") == "EXITING":
                    # Only clear protective flags if executor actually removed them; never orphan live OKX orders!
                    if gk not in self.executor._active_maker_tp_orders:
                        lv_ref["maker_tp_live"] = False
                        lv_ref["maker_tp_order_id"] = ""
                    if gk not in self.executor._active_cond_sl_orders:
                        lv_ref["cond_sl_live"] = False
                        lv_ref["cond_sl_algo_id"] = ""
                tracker.revert_exit_failed(sid, backoff_ms=5000.0)
            self.append_log("WARN", sym, f"[网格平仓异常] {sym} {type(e).__name__}: {str(e)[:120]}", mode=exec_mode)

    async def _sync_live_lead_lag_protective_orders(
        self,
        cfg: SymbolStrategy,
        pos_record: dict,
        follower_ex: dict,
        contracts: float = 0.0,
        ct_val: float = 0.0,
    ):
        """Re-syncs live OKX protective Maker TP / Conditional SL when user edits LEAD_LAG TP/SL parameters while holding."""
        sym = cfg.symbol
        if self.risk_config.trading_mode != "LIVE" or self.risk_config.kill_switch_active:
            return
        try:
            async with self._get_symbol_exec_lock(sym):
                if self.active_positions.get(sym) is not pos_record:
                    return
                side = str(pos_record.get("side") or "LONG")
                qty = float(pos_record.get("qty") or 0.0)
                new_tp = float(pos_record.get("tp_price") or 0.0) if cfg.use_post_only_tp else 0.0
                new_sl = float(pos_record.get("sl_price") or 0.0)
                if qty <= 0:
                    return
                c_info = await self.executor.cancel_slot_protective_orders(
                    symbol=sym,
                    slot_key=sym,
                    exchange_cfg=follower_ex,
                    cancel_tp=True,
                    cancel_sl=True,
                    expected_contracts=contracts,
                )
                if c_info.get("tp_fully_filled") or c_info.get("sl_already_filled") or c_info.get("reconcile_uncertain"):
                    return
                tp_oid, sl_oid, _ = await self.executor.place_protective_orders(
                    cfg=cfg,
                    side=side,
                    qty=qty,
                    tp_price=new_tp,
                    sl_price=new_sl,
                    exchange_cfg=follower_ex,
                    contracts=contracts or None,
                    ct_val=ct_val or None,
                )
                pos_record["tp_order_id"] = tp_oid
                pos_record["sl_order_id"] = sl_oid
        except Exception:
            pass

    def _passes_global_risk_checks(self, cfg: SymbolStrategy) -> bool:
        risk = self.risk_config
        cur_mode = risk.trading_mode
        cur_stats = self.stats
        self._ensure_daily_pnl_date(cur_stats)
        if risk.kill_switch_active:
            return False
        if cur_stats["daily_net_pnl"] <= -abs(risk.max_daily_loss_usdt):
            return False
        if cur_stats["consecutive_losses"] >= risk.max_consecutive_losses:
            last_loss_m = float(self._last_loss_mono_by_mode.get(cur_mode, 0.0) or 0.0)
            if last_loss_m > 0.0 and (mono_ms() - last_loss_m < 180_000.0):
                return False
            cur_stats["consecutive_losses"] = 0
        open_count = sum(1 for p in self.active_positions.values() if p.get("mode", cur_mode) == cur_mode)
        in_flight_ll = sum(
            1
            for s_sym, st in self.symbol_states.items()
            if st in (SniperState.SIGNALED, SniperState.SUBMITTED, SniperState.RECONCILE) and s_sym not in self.active_positions
        )
        if open_count + in_flight_ll >= risk.max_concurrent_positions:
            return False
        current_exposure = self._compute_current_exposure(cur_mode)
        if current_exposure + cfg.order_usdt > risk.max_exposure_usdt:
            return False
        if self.executor.effective_rtt_ms() > risk.latency_circuit_breaker_ms:
            return False
        return True

    # ==================== 8-Stage State Machine ====================
    async def _run_state_machine(self, cfg: SymbolStrategy, sig: SignalCandidate, exec_mode: str):
        sym = cfg.symbol
        leader_ex, _ = self.get_leader_And_follower_cfg()
        follower_ex = self.get_execution_exchange_cfg(cfg)
        taker_fee = float(follower_ex.get("taker_fee", 0.0005))
        maker_fee = float(follower_ex.get("maker_fee", 0.0002))
        mode_Stats = self.stats_by_mode[exec_mode]
        keep_locked = False
        position_opened_and_unclosed = False
        pos_record: Optional[Dict[str, Any]] = None

        try:
            self.symbol_states[sym] = SniperState.SUBMITTED
            submit_wall_ms = wall_ms()

            self.append_log(
                "SIGNAL",
                sym,
                f"[信号触发] {sym} 主所 {cfg.window_ms}ms {'拉升' if sig.side == 'LONG' else '下挫'} "
                f"{sig.leader_jump_pct*100:+.2f}% ({sig.z_score:.1f}σ) | "
                f"从所盘口价: {sig.trigger_price:.{cfg.price_precision}f} | "
                f"保留价: {sig.reservation_price:.{cfg.price_precision}f} | "
                f"预期净利: {sig.expected_net_pct*100:+.2f}% (β={sig.beta_used:.2f}) -> 发送限价IOC{ '买' if sig.side == 'LONG' else '卖' }单",
                mode=exec_mode,
            )

            async with self._get_symbol_exec_lock(sym):
                if not self.is_owner_vip_valid_realtime():
                    await self.enforce_vip_expired_stop()
                    return
                if (
                    not cfg.is_running
                    or self.risk_config.kill_switch_active
                    or self.risk_config.trading_mode != exec_mode
                ):
                    self.symbol_states[sym] = SniperState.IDLE
                    return
                entry_res = await self.executor.place_entry_ioc(
                    cfg=cfg,
                    side=sig.side,
                    qty=sig.recommended_qty,
                    reservation_price=sig.reservation_price,
                    trigger_price=sig.trigger_price,
                    exchange_cfg=follower_ex,
                )

                if entry_res.status == "UNCERTAIN":
                    self.symbol_states[sym] = SniperState.RECONCILE
                    mode_Stats["reconciled_count"] += 1
                    self.append_log("WARN", sym, f"[状态对账] {sym} 报单回包未决，执行私有流与持仓核验...", mode=exec_mode)
                    entry_res = await self.executor.reconcile_order(
                        cfg,
                        entry_res.order_id,
                        sig.recommended_qty,
                        sig.reservation_price,
                        exchange_cfg=follower_ex,
                        ct_val=entry_res.ct_val or None,
                        cl_ord_id=entry_res.cl_ord_id,
                    )

                ack_wall_ms = wall_ms()
                signal_to_fill_ms = round(mono_ms() - sig.signal_mono_ms, 2)

                if not self.is_guest_preview:
                    self.db.record_order_async(
                        order_id=entry_res.order_id,
                        symbol=sym,
                        exchange_id=follower_ex["exchange_id"],
                        purpose="ENTRY_IOC",
                        side=sig.side,
                        order_type="IOC_LIMIT",
                        price=sig.reservation_price,
                        requested_qty=sig.recommended_qty,
                        filled_qty=entry_res.filled_qty,
                        avg_price=entry_res.avg_price,
                        status=entry_res.status,
                        latency_ms=entry_res.latency_ms,
                        user_id=self.user_id,
                    )

                if entry_res.status == "UNCERTAIN" and exec_mode == "LIVE":
                    keep_locked = True
                    self.symbol_states[sym] = SniperState.EXIT_UNCERTAIN
                    if not self.is_guest_preview:
                        self.db.record_risk_event_async("CRITICAL", "ENTRY_UNCERTAIN", sym, entry_res.raw_msg, user_id=self.user_id)
                    self.append_log("CRITICAL", sym, f"[开仓状态未决] {sym} {entry_res.raw_msg}，已锁定合约并触发实盘持仓对账", mode=exec_mode)
                    self._spawn_task(self.sync_live_exchange_positions(trigger="entry_uncertain"))
                    return

                if entry_res.filled_qty <= 0 or entry_res.status == "MISSED":
                    mode_Stats["ioc_missed_count"] += 1
                    _get_or_init_symbol_stat(mode_Stats, sym)["missed"] += 1
                    self.append_log(
                        "MISS",
                        sym,
                        f"[未成撤单] {sym} {entry_res.raw_msg} (耗时 {entry_res.latency_ms:.1f}ms, 零成本撤单重置)",
                        mode=exec_mode,
                    )
                    return

                mode_Stats["ioc_filled_count"] += 1
                _get_or_init_symbol_stat(mode_Stats, sym)["filled"] += 1
                self.symbol_states[sym] = SniperState.HOLDING
                position_opened_and_unclosed = True
                filled_qty = entry_res.filled_qty
                entry_contracts = entry_res.contracts
                entry_ct_val = entry_res.ct_val
                entry_avg = entry_res.avg_price
                entry_mono_ms = mono_ms()

                exit_fee_rate = maker_fee if cfg.use_post_only_tp else taker_fee
                round_trip_fee = taker_fee + exit_fee_rate
                if sig.side == "LONG":
                    tp_price = round(entry_avg * (1.0 + cfg.take_profit_pct + round_trip_fee), cfg.price_precision)
                    sl_price = round(entry_avg * (1.0 - cfg.stop_loss_pct), cfg.price_precision)
                else:
                    tp_price = round(entry_avg * (1.0 - cfg.take_profit_pct - round_trip_fee), cfg.price_precision)
                    sl_price = round(entry_avg * (1.0 + cfg.stop_loss_pct), cfg.price_precision)

                tp_oid, sl_oid, post_only_crossed = await self.executor.place_protective_orders(
                    cfg,
                    sig.side,
                    filled_qty,
                    tp_price,
                    sl_price,
                    exchange_cfg=follower_ex,
                    contracts=entry_contracts or None,
                    ct_val=entry_ct_val or None,
                )
                ll_pstat = self.executor.get_slot_protective_status(sym)
                if not self.is_guest_preview and exec_mode == "LIVE":
                    close_dir = "SHORT" if sig.side == "LONG" else "LONG"
                    if ll_pstat["tp_is_live"] and ll_pstat["tp_order_id"]:
                        self.db.record_order_async(
                            order_id=ll_pstat["tp_order_id"],
                            symbol=sym,
                            exchange_id=follower_ex["exchange_id"],
                            purpose="LL_TP_PO",
                            side=close_dir,
                            order_type="POST_ONLY",
                            price=tp_price,
                            requested_qty=filled_qty,
                            filled_qty=0.0,
                            avg_price=0.0,
                            status="LIVE",
                            latency_ms=0.0,
                            user_id=self.user_id,
                        )
                    if ll_pstat["sl_is_live"] and ll_pstat["sl_order_id"]:
                        self.db.record_order_async(
                            order_id=ll_pstat["sl_order_id"],
                            symbol=sym,
                            exchange_id=follower_ex["exchange_id"],
                            purpose="LL_SL_COND",
                            side=close_dir,
                            order_type="CONDITIONAL_SL",
                            price=sl_price,
                            requested_qty=filled_qty,
                            filled_qty=0.0,
                            avg_price=0.0,
                            status="LIVE",
                            latency_ms=0.0,
                            user_id=self.user_id,
                        )

                pos_record = {
                    "symbol": sym,
                    "mode": exec_mode,
                    "side": sig.side,
                    "qty": filled_qty,
                    "notional_usdt": round(filled_qty * entry_avg, 2),
                    "entry_price": entry_avg,
                    "tp_price": tp_price,
                    "sl_price": sl_price,
                    "leader_entry_mid": sig.leader_mid,
                    "leader_jump_pct": sig.leader_jump_pct,
                    "opened_mono_ms": entry_mono_ms,
                    "tp_order_id": tp_oid,
                    "sl_order_id": sl_oid,
                    "peak_net_pct": 0.0,
                    "unrealized_net_pct": 0.0,
                }
                self.active_positions[sym] = pos_record
                if not self.is_guest_preview:
                    self.db.upsert_position_async(
                        sym,
                        follower_ex["exchange_id"],
                        sig.side,
                        filled_qty,
                        entry_avg,
                        tp_oid,
                        sl_oid,
                        "HOLDING",
                        ack_wall_ms,
                        user_id=self.user_id,
                    )

            self.append_log(
                "FILL",
                sym,
                f"[抢单成交] {sym} {'多头' if sig.side == 'LONG' else '空头'} 均价: {entry_avg:.{cfg.price_precision}f} | 数量: {filled_qty} | "
                f"耗时: {signal_to_fill_ms:.1f}ms | 已挂被动止盈: {tp_price:.{cfg.price_precision}f} & 止损: {sl_price:.{cfg.price_precision}f}",
                mode=exec_mode,
            )

            exit_reason = "TIMEOUT"
            peak_net_pct = -999.0
            last_new_high_mono = entry_mono_ms
            trailing_armed = False
            m_state = self.math_states[sym]
            ev = self.book_events[sym]

            if post_only_crossed:
                exit_reason = "TAKE_PROFIT"
            else:
                last_ll_sig = (
                    round(float(cfg.take_profit_pct), 6),
                    round(float(cfg.stop_loss_pct), 6),
                    str(getattr(cfg, "sl_trigger_px_type", "mark") or "mark"),
                    bool(cfg.use_post_only_tp),
                )
                while True:
                    live_cfg = self.strategies.get(sym, cfg)
                    cur_ll_sig = (
                        round(float(live_cfg.take_profit_pct), 6),
                        round(float(live_cfg.stop_loss_pct), 6),
                        str(getattr(live_cfg, "sl_trigger_px_type", "mark") or "mark"),
                        bool(live_cfg.use_post_only_tp),
                    )
                    if cur_ll_sig != last_ll_sig and entry_avg > 0:
                        exit_fee_rate = maker_fee if live_cfg.use_post_only_tp else taker_fee
                        round_trip_fee = taker_fee + exit_fee_rate
                        if sig.side == "LONG":
                            tp_price = round(entry_avg * (1.0 + live_cfg.take_profit_pct + round_trip_fee), live_cfg.price_precision)
                            sl_price = round(entry_avg * (1.0 - live_cfg.stop_loss_pct), live_cfg.price_precision)
                        else:
                            tp_price = round(entry_avg * (1.0 - live_cfg.take_profit_pct - round_trip_fee), live_cfg.price_precision)
                            sl_price = round(entry_avg * (1.0 + live_cfg.stop_loss_pct), live_cfg.price_precision)
                        pos_record["tp_price"] = tp_price
                        pos_record["sl_price"] = sl_price
                        last_ll_sig = cur_ll_sig
                        cfg = live_cfg
                        if exec_mode == "LIVE" and not self.risk_config.kill_switch_active:
                            self._spawn_task(
                                self._sync_live_lead_lag_protective_orders(
                                    live_cfg,
                                    pos_record,
                                    follower_ex,
                                    entry_contracts,
                                    entry_ct_val,
                                )
                            )

                    now_hold_mono = mono_ms()
                    hold_elapsed_ms = now_hold_mono - entry_mono_ms
                    if hold_elapsed_ms >= live_cfg.max_hold_ms:
                        exit_reason = "TAKE_PROFIT" if trailing_armed else "TIMEOUT"
                        break

                    if self.active_positions.get(sym) is not pos_record:
                        # Closed externally (e.g., manual_close_position) -> abort exit cleanly without clobbering new trades
                        position_opened_and_unclosed = False
                        return

                    if self.risk_config.kill_switch_active:
                        exit_reason = "KILL_SWITCH"
                        break

                    f_curr = m_state.latest_follower
                    l_curr = m_state.latest_leader
                    if f_curr and l_curr:
                        if sig.side == "LONG":
                            mark_px = f_curr.bid
                            raw_ret = (mark_px - entry_avg) / entry_avg
                            curr_net_pct = raw_ret - round_trip_fee

                            if mark_px >= tp_price:
                                if not live_cfg.trailing_stop_enabled:
                                    exit_reason = "TAKE_PROFIT"
                                    break
                                if not trailing_armed:
                                    trailing_armed = True
                                    last_new_high_mono = now_hold_mono

                            if curr_net_pct > peak_net_pct + 1e-6:
                                peak_net_pct = curr_net_pct
                                last_new_high_mono = now_hold_mono
                            if trailing_armed:
                                if (peak_net_pct - curr_net_pct) >= live_cfg.trailing_retracement_pct:
                                    exit_reason = "TRAILING_TP"
                                    break
                                if (now_hold_mono - last_new_high_mono) >= 45.0:
                                    exit_reason = "TAKE_PROFIT"
                                    break

                            if mark_px <= sl_price:
                                exit_reason = "HARD_SL"
                                break

                            leader_retrace = (sig.leader_mid - l_curr.mid) / (abs(sig.leader_jump_pct) * sig.leader_mid + 1e-9)
                            if hold_elapsed_ms > 45.0 and not trailing_armed and leader_retrace >= live_cfg.reversal_stop_ratio:
                                exit_reason = "REVERSAL_SL"
                                break

                        else:
                            mark_px = f_curr.ask
                            raw_ret = (entry_avg - mark_px) / entry_avg
                            curr_net_pct = raw_ret - round_trip_fee

                            if mark_px <= tp_price:
                                if not live_cfg.trailing_stop_enabled:
                                    exit_reason = "TAKE_PROFIT"
                                    break
                                if not trailing_armed:
                                    trailing_armed = True
                                    last_new_high_mono = now_hold_mono

                            if curr_net_pct > peak_net_pct + 1e-6:
                                peak_net_pct = curr_net_pct
                                last_new_high_mono = now_hold_mono
                            if trailing_armed:
                                if (peak_net_pct - curr_net_pct) >= live_cfg.trailing_retracement_pct:
                                    exit_reason = "TRAILING_TP"
                                    break
                                if (now_hold_mono - last_new_high_mono) >= 45.0:
                                    exit_reason = "TAKE_PROFIT"
                                    break

                            if mark_px >= sl_price:
                                exit_reason = "HARD_SL"
                                break

                            leader_retrace = (l_curr.mid - sig.leader_mid) / (abs(sig.leader_jump_pct) * sig.leader_mid + 1e-9)
                            if hold_elapsed_ms > 45.0 and not trailing_armed and leader_retrace >= live_cfg.reversal_stop_ratio:
                                exit_reason = "REVERSAL_SL"
                                break

                        if sym in self.active_positions:
                            self.active_positions[sym]["peak_net_pct"] = round(max(0.0, peak_net_pct), 6)
                            self.active_positions[sym]["unrealized_net_pct"] = round(curr_net_pct, 6)

                    ev.clear()
                    remaining_sec = max(0.001, (live_cfg.max_hold_ms - (mono_ms() - entry_mono_ms)) / 1000.0)
                    try:
                        await asyncio.wait_for(ev.wait(), timeout=min(0.015, remaining_sec))
                    except asyncio.TimeoutError:
                        pass

            cfg = self.strategies.get(sym, cfg)

            async with self._get_symbol_exec_lock(sym):
                if self.active_positions.get(sym) is not pos_record:
                    position_opened_and_unclosed = False
                    return
                self.symbol_states[sym] = SniperState.EXITING
                exit_res = await self.executor.execute_exit_with_retry(
                    cfg=cfg,
                    side=sig.side,
                    qty=filled_qty,
                    exit_reason=exit_reason,
                    tp_price=tp_price,
                    exchange_cfg=follower_ex,
                    contracts=entry_contracts or None,
                    ct_val=entry_ct_val or None,
                )
            hold_duration_ms = int(mono_ms() - entry_mono_ms)

            if exit_res.status == "UNCERTAIN" and exec_mode == "LIVE":
                keep_locked = True
                self.symbol_states[sym] = SniperState.EXIT_UNCERTAIN
                if not self.is_guest_preview:
                    self.db.upsert_position_async(
                        sym,
                        follower_ex["exchange_id"],
                        sig.side,
                        filled_qty,
                        entry_avg,
                        tp_oid,
                        sl_oid,
                        "UNCERTAIN",
                        ack_wall_ms,
                        user_id=self.user_id,
                    )
                    self.db.record_risk_event_async("CRITICAL", "EXIT_UNCERTAIN", sym, exit_res.raw_msg, user_id=self.user_id)
                self.append_log("CRITICAL", sym, f"[实盘平仓告警] {sym} {exit_res.raw_msg}（已锁定等待持仓核验）", mode=exec_mode)
                self._spawn_task(self.sync_live_exchange_positions(trigger="exit_uncertain"))
                return

            position_opened_and_unclosed = False
            self.symbol_states[sym] = SniperState.CLOSED
            exit_avg = exit_res.avg_price
            notional_entry = entry_avg * filled_qty
            notional_exit = exit_avg * filled_qty

            if sig.side == "LONG":
                gross_pnl = (exit_avg - entry_avg) * filled_qty
                actual_slip_pct = (entry_avg - sig.trigger_price) / sig.trigger_price
            else:
                gross_pnl = (entry_avg - exit_avg) * filled_qty
                actual_slip_pct = (sig.trigger_price - entry_avg) / sig.trigger_price

            entry_fee = float(entry_res.fee_usdt or 0.0) or (notional_entry * taker_fee)
            exit_fee = float(exit_res.fee_usdt or 0.0) or (notional_exit * (maker_fee if exit_res.is_maker else taker_fee))
            total_fee = entry_fee + exit_fee
            net_pnl = gross_pnl - total_fee
            exit_order_type = "MAKER_POST_ONLY" if exit_res.is_maker else "TAKER_IOC"
            self.exchange_live_positions.pop(f"{sym}:{sig.side}", None)

            trade_record = {
                "time": now_utc_time_ms_str(),
                "symbol": sym,
                "strategy_type": "LEAD_LAG",
                "leader_ex": leader_ex["exchange_id"],
                "follower_ex": follower_ex["exchange_id"],
                "side": sig.side,
                "trading_mode": exec_mode,
                "order_id": entry_res.order_id,
                "exit_order_type": exit_order_type,
                "leader_jump_pct": round(sig.leader_jump_pct, 6),
                "follower_lag_pct": round(sig.follower_lag_pct, 6),
                "expected_net_pct": round(sig.expected_net_pct, 6),
                "actual_slippage_pct": round(actual_slip_pct, 6),
                "beta_est": round(sig.beta_used, 4),
                "leader_snapshot_price": sig.leader_mid,
                "follower_snapshot_price": sig.follower_mid,
                "reservation_price": sig.reservation_price,
                "entry_price": entry_avg,
                "exit_price": exit_avg,
                "filled_qty": filled_qty,
                "gross_pnl_usdt": round(gross_pnl, 4),
                "fee_usdt": round(total_fee, 4),
                "net_pnl_usdt": round(net_pnl, 4),
                "signal_ts_ms": sig.signal_wall_ms,
                "submit_ts_ms": submit_wall_ms,
                "ack_ts_ms": ack_wall_ms,
                "signal_to_fill_ms": signal_to_fill_ms,
                "hold_duration_ms": hold_duration_ms,
                "exit_reason": exit_reason,
            }

            if not self.is_guest_preview:
                if tp_oid:
                    self.db.update_order_status_async(
                        tp_oid,
                        "FILLED" if exit_res.order_id == tp_oid else "CANCELED",
                        filled_qty=filled_qty if exit_res.order_id == tp_oid else None,
                        avg_price=exit_avg if exit_res.order_id == tp_oid else None,
                        user_id=self.user_id,
                    )
                if sl_oid:
                    self.db.update_order_status_async(
                        sl_oid,
                        "FILLED" if exit_res.order_id == sl_oid else "CANCELED",
                        filled_qty=filled_qty if exit_res.order_id == sl_oid else None,
                        avg_price=exit_avg if exit_res.order_id == sl_oid else None,
                        user_id=self.user_id,
                    )
                self.db.record_trade_async(trade_record, user_id=self.user_id)
                self.db.upsert_position_async(
                    sym, follower_ex["exchange_id"], sig.side, 0.0, entry_avg, "", "", "CLOSED", ack_wall_ms, user_id=self.user_id
                )
            self._accumulate_trade_into_stats(trade_record, is_historical=False, mode_override=exec_mode)
            self._record_symbol_rolling_pnl_and_check_auto_disable(sym, cfg, net_pnl, exec_mode)

            self.append_log(
                "EXIT_WIN" if net_pnl >= 0 else "EXIT_LOSS",
                sym,
                f"[平仓闭环] {sym} {'多头' if sig.side == 'LONG' else '空头'} 归因: {exit_reason} ({'被动挂单' if exit_res.is_maker else '主动吃单'}) | "
                f"平仓价: {exit_avg:.{cfg.price_precision}f} | 持仓: {hold_duration_ms}ms | "
                f"手续费: {total_fee:.4f}U | 净收益: {net_pnl:+.4f} USDT",
                mode=exec_mode,
            )

        finally:
            if position_opened_and_unclosed and exec_mode == "LIVE" and not keep_locked:
                # Never unlock to IDLE or pop active_positions if an exception interrupted an open LIVE position!
                keep_locked = True
                self.symbol_states[sym] = SniperState.EXIT_UNCERTAIN
                self.append_log(
                    "CRITICAL",
                    sym,
                    f"[状态机异常保护] {sym} 实盘持仓在途期间发生异常，已锁定合约并立即触发交易所持仓对账",
                    mode=exec_mode,
                )
                self._spawn_task(self.sync_live_exchange_positions(trigger="state_machine_error"))
            if not keep_locked:
                if pos_record is None or self.active_positions.get(sym) is pos_record:
                    self.active_positions.pop(sym, None)
                    self.symbol_states[sym] = SniperState.COOLDOWN
                    await asyncio.sleep(self.risk_config.cooldown_ms / 1000.0)
                    if self.symbol_states.get(sym) == SniperState.COOLDOWN:
                        self.symbol_states[sym] = SniperState.IDLE

    def _accumulate_trade_into_stats(self, tr: Dict[str, Any], is_historical: bool = False, mode_override: Optional[str] = None):
        target_mode = mode_override or tr.get("trading_mode", "SHADOW")
        if target_mode not in self.stats_by_mode:
            target_mode = "SHADOW"
        bucket = self.stats_by_mode[target_mode]
        today_utc = self._ensure_daily_pnl_date(bucket)

        gross = float(tr.get("gross_pnl_usdt", 0.0))
        fee = float(tr.get("fee_usdt", 0.0))
        net = float(tr.get("net_pnl_usdt", 0.0))
        side = tr.get("side", "LONG")
        exit_type = tr.get("exit_order_type", "MAKER_POST_ONLY")
        tr_ts_ms = int(tr.get("ack_ts_ms") or tr.get("submit_ts_ms") or tr.get("signal_ts_ms") or 0)
        if tr_ts_ms <= 0 and tr.get("created_at"):
            tr_ts_ms = parse_db_timestamp_ms(tr.get("created_at"))
        trade_time_str = tr.get("time") or (
            format_ms_utc(tr_ts_ms) if tr_ts_ms > 0 else str(tr.get("created_at", ""))[-8:]
        )

        if is_historical:
            bucket["total_signals"] += 1
            bucket["ioc_filled_count"] += 1

        bucket["total_gross_pnl"] = round(bucket["total_gross_pnl"] + gross, 4)
        bucket["total_fees"] = round(bucket["total_fees"] + fee, 4)
        bucket["total_net_pnl"] = round(bucket["total_net_pnl"] + net, 4)

        include_in_daily = True
        if is_historical:
            if tr_ts_ms > 0:
                tr_day = format_ms_utc(tr_ts_ms, "%Y-%m-%d")
                include_in_daily = (tr_day == today_utc)
            elif tr.get("created_at"):
                include_in_daily = str(tr["created_at"])[:10] == today_utc
            else:
                include_in_daily = False
        if include_in_daily:
            bucket["daily_net_pnl"] = round(bucket["daily_net_pnl"] + net, 4)

        if exit_type == "MAKER_POST_ONLY":
            bucket["maker_tp_count"] += 1
        else:
            bucket["taker_exit_count"] += 1

        if side == "LONG":
            bucket["long_trades"] += 1
            bucket["long_net_pnl"] = round(bucket["long_net_pnl"] + net, 4)
        else:
            bucket["short_trades"] += 1
            bucket["short_net_pnl"] = round(bucket["short_net_pnl"] + net, 4)

        exit_reason_upper = str(tr.get("exit_reason") or "").upper()
        is_tp_basket_leg = exit_reason_upper.startswith(
            ("GRID_BREAKEVEN_TP", "GRID_TRAIL_TP", "TREND_TRAIL_TP")
        )
        if net > 0:
            bucket["win_count"] += 1
            bucket["gross_profit_sum"] = round(bucket["gross_profit_sum"] + net, 4)
            bucket["consecutive_losses"] = 0
        elif net < 0:
            bucket["loss_count"] += 1
            bucket["gross_loss_sum"] = round(bucket["gross_loss_sum"] + abs(net), 4)
            if not is_tp_basket_leg:
                bucket["consecutive_losses"] += 1
                if not is_historical:
                    self._last_loss_mono_by_mode[target_mode] = mono_ms()
        else:
            bucket["consecutive_losses"] = 0

        # Update per-symbol statistics
        sym_stat = _get_or_init_symbol_stat(bucket, tr["symbol"])
        if is_historical:
            sym_stat["signals"] += 1
            sym_stat["filled"] += 1
        sym_stat["trades"] += 1
        sym_stat["gross_pnl"] = round(sym_stat["gross_pnl"] + gross, 4)
        sym_stat["fees"] = round(sym_stat["fees"] + fee, 4)
        sym_stat["net_pnl"] = round(sym_stat["net_pnl"] + net, 4)
        if net > 0:
            sym_stat["wins"] += 1
        elif net < 0:
            sym_stat["losses"] += 1
        if side == "LONG":
            sym_stat["long_trades"] += 1
            sym_stat["long_net_pnl"] = round(sym_stat["long_net_pnl"] + net, 4)
        else:
            sym_stat["short_trades"] += 1
            sym_stat["short_net_pnl"] = round(sym_stat["short_net_pnl"] + net, 4)
        if sym_stat["trades"] == 1 or net > sym_stat["best_trade_pnl"]:
            sym_stat["best_trade_pnl"] = round(net, 4)
        if sym_stat["trades"] == 1 or net < sym_stat["worst_trade_pnl"]:
            sym_stat["worst_trade_pnl"] = round(net, 4)
        hold_ms_val = int(tr.get("hold_duration_ms", 0))
        sym_stat["_hold_ms_sum"] += hold_ms_val
        sym_stat["avg_hold_ms"] = int(sym_stat["_hold_ms_sum"] / max(1, sym_stat["trades"]))
        sym_stat["last_trade_time"] = trade_time_str
        sym_stat["last_trade_ts_ms"] = tr_ts_ms

        sym_cfg = self.strategies.get(tr["symbol"])
        cur_st = str(getattr(sym_cfg, "strategy_type", "LEAD_LAG") or "LEAD_LAG") if sym_cfg else "LEAD_LAG"
        raw_st = str(tr.get("strategy_type") or "").strip()
        reason_s = str(tr.get("exit_reason") or "TAKE_PROFIT")
        oid_s = str(tr.get("order_id") or "")
        if raw_st == "ADAPTIVE_GRID":
            resolved_st = "REVERSE_GRID"
        elif raw_st in ("LEAD_LAG", "LONG_SHORT_GRID", "REVERSE_GRID", "TREND_GRID", "MANUAL_DIR_GRID"):
            resolved_st = raw_st
        elif reason_s.startswith("TREND_"):
            resolved_st = "TREND_GRID"
        elif reason_s.startswith("GRID_") or oid_s.startswith("grid-"):
            resolved_st = cur_st if cur_st in ("LONG_SHORT_GRID", "REVERSE_GRID", "MANUAL_DIR_GRID") else "LONG_SHORT_GRID"
        elif reason_s in ("TAKE_PROFIT", "TRAILING_TP", "REVERSAL_SL", "HARD_SL", "TIMEOUT"):
            resolved_st = "LEAD_LAG"
        else:
            resolved_st = cur_st

        raw_entry_px = float(tr.get("entry_price", 0.0) or 0.0)
        raw_exit_px = float(tr.get("exit_price", 0.0) or 0.0)
        base_prec = min(12, max(2, int(getattr(sym_cfg, "price_precision", 4) or 4))) if sym_cfg else 4
        ref_px = raw_entry_px if raw_entry_px > 0 else raw_exit_px
        if 0 < ref_px < 0.0001:
            disp_prec = max(base_prec + 2, 10)
        elif 0 < ref_px < 0.01:
            disp_prec = max(base_prec + 2, 8)
        elif 0 < ref_px < 1.0:
            disp_prec = max(base_prec + 2, 6)
        else:
            disp_prec = max(base_prec + 1, 4)
        disp_prec = min(12, disp_prec)

        ui_trade = {
            "id": tr.get("id") or tr.get("order_id"),
            "ts_ms": tr_ts_ms,
            "time": trade_time_str,
            "symbol": tr["symbol"],
            "strategy_type": resolved_st,
            "follower_ex": tr.get("follower_ex", "okx"),
            "side": side,
            "trading_mode": target_mode,
            "exit_order_type": exit_type,
            "jump_pct": round(float(tr.get("leader_jump_pct", 0.0)) * 100, 3),
            "expected_net_pct": round(float(tr.get("expected_net_pct", 0.0)) * 100, 3),
            "beta_est": round(float(tr.get("beta_est", 0.88)), 2),
            "entry": round(raw_entry_px, disp_prec),
            "exit": round(raw_exit_px, disp_prec),
            "qty": round(float(tr.get("filled_qty", 0.0)), 6),
            "signal_to_fill_ms": round(float(tr.get("signal_to_fill_ms", 24.0)), 1),
            "hold_ms": int(tr.get("hold_duration_ms", 0)),
            "gross_pnl": round(gross, 4),
            "fee": round(fee, 4),
            "net_pnl": round(net, 4),
            "reason": tr.get("exit_reason", "TAKE_PROFIT"),
        }
        st_counts = bucket.setdefault(
            "strategy_trade_counts",
            {
                "ALL": 0,
                "LEAD_LAG": 0,
                "LONG_SHORT_GRID": 0,
                "REVERSE_GRID": 0,
                "TREND_GRID": 0,
                "MANUAL_DIR_GRID": 0,
            },
        )
        st_counts["ALL"] = int(st_counts.get("ALL", 0)) + 1
        st_counts[resolved_st] = int(st_counts.get(resolved_st, 0)) + 1

        bucket["recent_trades"].insert(0, ui_trade)
        bucket["recent_trades"] = bucket["recent_trades"][:100]

        eq_seq = int(bucket.get("equity_seq", len(bucket["equity_curve"])) or 0) + 1
        bucket["equity_seq"] = eq_seq
        bucket["equity_curve"].append(
            {
                "index": eq_seq,
                "ts_ms": tr_ts_ms,
                "time": ui_trade["time"],
                "net_pnl": bucket["total_net_pnl"],
                "gross_pnl": bucket["total_gross_pnl"],
                "trade_pnl": round(net, 4),
                "trade_gross_pnl": round(gross, 4),
                "symbol": tr["symbol"],
            }
        )
        bucket["equity_curve"] = bucket["equity_curve"][-120:]

    def recenter_symbol_grid(self, symbol: str) -> tuple[bool, str]:
        cfg = self.strategies.get(symbol)
        tracker = self.grid_trackers.get(symbol)
        m_state = self.math_states.get(symbol)
        if not cfg or not tracker:
            return False, "合约不存在"
        f_mid = m_state.latest_follower.mid if (m_state and m_state.latest_follower) else 0.0
        if f_mid <= 0:
            fb = self.gateway.real_follower_bbo.get(symbol)
            if fb:
                f_mid = (fb[0] + fb[1]) * 0.5
        if f_mid <= 0:
            return False, "暂未收到有效盘口中枢价，请稍后重试"
        bbw_info = (
            self.gateway.get_volatility_regime(symbol, cfg.bbw_timeframe)
            if is_grid_strategy(cfg.strategy_type)
            else None
        )
        ok = tracker.recenter(f_mid, cfg, bbw_info=bbw_info)
        if not ok:
            return False, "该合约当前存在未平仓网格持仓，请先平仓后再重锚网格中心"
        regime_msg = tracker.consume_regime_log()
        if regime_msg:
            self.append_log("INFO", symbol, regime_msg)
        mode_cn = tracker.get_mode_display_name()
        self.append_log("INFO", symbol, f"[网格重锚] {symbol} ({mode_cn}) 网格中枢已更新至 {f_mid:.{cfg.price_precision}f}")
        self._save_open_strategy_state()
        return True, f"{symbol} 网格({mode_cn})已以 {f_mid:.{cfg.price_precision}f} 重锚"

    def reset_statistics(self, mode: Optional[str] = None) -> Dict[str, Any]:
        """
        Resets KPI statistics (net/gross PnL, fill rate, win rate, signals, equity curve,
        per-symbol realized breakdown) for the active mode and persists a reset watermark
        so statistics restart cleanly from zero even across service restarts.
        Never touches open positions, exchange orders, API credentials, or strategy parameters.
        """
        target_mode = str(mode or self.risk_config.trading_mode or "LIVE").upper()
        if target_mode not in ("SHADOW", "LIVE"):
            target_mode = self.risk_config.trading_mode

        reset_ts = wall_ms()
        self.stats_reset_at_by_mode[target_mode] = reset_ts
        self.stats_by_mode[target_mode] = _create_empty_stats_bucket()
        self.scan_ticks_by_mode[target_mode] = 0

        for r_key, dq in list(self.symbol_rolling_pnls.items()):
            if r_key[0] == target_mode:
                dq.clear()
        if target_mode == self.risk_config.trading_mode:
            for tracker in self.grid_trackers.values():
                tracker.completed_cycles = 0
                tracker.total_net_pnl = 0.0

        if not self.is_guest_preview and self.user_id > 0:
            try:
                self.db.save_runtime_setting_sync(
                    "stats_reset_at_by_mode",
                    dict(self.stats_reset_at_by_mode),
                    user_id=self.user_id,
                )
            except Exception:
                pass
            self._save_open_strategy_state(sync=True)
        else:
            self._bump_state_rev()

        mode_label = "实盘" if target_mode == "LIVE" else "模拟"
        msg = f"已一键清零{mode_label}净收益、抢单成交、闭环胜率及触发信号统计，现已从 0 重新累计（在途持仓不受影响）"
        self.append_log("INFO", "SYSTEM", f"[统计清零重置] {msg}", mode=target_mode)
        return {
            "ok": True,
            "mode": target_mode,
            "reset_at_ms": reset_ts,
            "message": msg,
        }

    async def _kill_switch_close_symbol_grid(self, cfg: SymbolStrategy, tracker: LongShortGridTracker, cur_mode: str):
        sym = cfg.symbol
        side_groups: Dict[str, List[dict]] = {}
        async with self._get_symbol_exec_lock(sym):
            for slot_id, lv in list(tracker.levels.items()):
                if lv.get("status") == "OPEN":
                    lv["status"] = "EXITING"
                    side_groups.setdefault(lv["side"], []).append({**lv, "exit_reason": "KILL_SWITCH"})
        for side_exits in side_groups.values():
            await self._run_grid_exits_batch(cfg, tracker, side_exits, cur_mode)

    async def trigger_kill_switch(self, active: bool):
        self.risk_config.kill_switch_active = active
        if active:
            for ev in self.book_events.values():
                ev.set()
            cur_mode = self.risk_config.trading_mode
            for sym, tracker in list(self.grid_trackers.items()):
                cfg = self.strategies.get(sym)
                if not cfg:
                    continue
                if getattr(tracker.strategy, "cycle_phase", "") == "ENTRY_PENDING" and isinstance(
                    getattr(tracker.strategy, "pending_entry_order", None), dict
                ):
                    self._spawn_task(self.close_manual_directional(ManualDirCloseRequest(symbols=[sym])))
                if any(lv.get("status") == "OPEN" for lv in tracker.levels.values()):
                    self._spawn_task(self._kill_switch_close_symbol_grid(cfg, tracker, cur_mode))
            # Also sweep any UNMANAGED exchange live positions on OKX so Kill Switch closes 100% of exposure!
            if cur_mode == "LIVE" and not self.is_guest_preview:
                _, follower_ex = self.get_leader_And_follower_cfg()
                for ex_key, ex_pos in list(self.exchange_live_positions.items()):
                    if not ex_pos.get("managed_by_strategy"):
                        u_sym = str(ex_pos.get("symbol") or "")
                        u_side = str(ex_pos.get("side") or "LONG")
                        u_mgn = str(ex_pos.get("mgn_mode") or "cross")
                        if u_sym:
                            self._spawn_task(
                                self.executor.close_exchange_position(
                                    symbol=u_sym, side=u_side, mgn_mode=u_mgn, exchange_cfg=follower_ex
                                )
                            )
            msg = "全局紧急熔断 (Kill Switch) 已触发！所有监控已暂停，挂单已撤销，在途及未托管持仓均已触发强制平仓"
            if not self.is_guest_preview:
                self.db.record_risk_event_async("CRITICAL", "KILL_SWITCH", "ALL", msg, user_id=self.user_id)
            self.append_log("CRITICAL", "SYSTEM", f"[紧急熔断] {msg}")
        else:
            self.stats["consecutive_losses"] = 0
            msg = "全局紧急熔断已解除，恢复毫秒级监控"
            if not self.is_guest_preview:
                self.db.record_risk_event_async("INFO", "KILL_SWITCH", "ALL", msg, user_id=self.user_id)
            self.append_log("INFO", "SYSTEM", f"[熔断解除] {msg}")
            if not self.is_guest_preview and self.risk_config.trading_mode == "LIVE":
                self._spawn_task(self.sync_live_exchange_positions(trigger="kill_release"))
        self.persist_runtime_state()
        self._save_open_strategy_state()

    def inject_test_pulse(self, req: PulseInjectionRequest) -> tuple[bool, str]:
        if self.risk_config.trading_mode == "LIVE":
            return False, "实盘通道禁止注入虚拟脉冲数据，请先切换至「影子模拟盘」进行压力测试"
        if req.follower_scenario == "MM_WITHDRAW_MISS":
            self.executor.force_next_miss(req.symbol)
        self.gateway.inject_pulse(req)
        return True, "已注入脉冲测试序列"

    def _build_reality_gap_analysis(self) -> Dict[str, Any]:
        """
        Quantitative Shadow-to-Live Reality Gap & Decay Estimator.
        Evaluates how much of the Shadow PnL survives in real production after accounting for:
        1. Adverse selection / Winner's Curse on mainstream vs altcoin symbols
        2. Network latency disadvantage vs colocated market makers (<2ms)
        3. Post-Only Maker queue priority failure rate
        """
        shadow_bucket = self.stats_by_mode["SHADOW"]
        s_trades = shadow_bucket["win_count"] + shadow_bucket["loss_count"]
        s_win_rate = (shadow_bucket["win_count"] / s_trades * 100.0) if s_trades > 0 else 72.0
        s_fill_rate = (
            shadow_bucket["ioc_filled_count"]
            / max(1, shadow_bucket["ioc_filled_count"] + shadow_bucket["ioc_missed_count"])
            * 100.0
        ) if shadow_bucket["total_signals"] > 0 else 68.0
        s_net_pnl = shadow_bucket["total_net_pnl"]

        # Estimate realistic live decay factors
        rtt = self.executor.last_rtt_ms
        latency_survival = max(0.12, math.exp(-max(0.0, rtt - 5.0) / 38.0))
        projected_live_fill_rate = round(min(22.0, s_fill_rate * latency_survival * 0.45), 1)
        # Adverse selection reduces win rate by ~18-26 percentage points on filled IOC orders
        adverse_selection_penalty = 21.5 if rtt > 20.0 else 12.5
        projected_live_win_rate = round(max(32.0, s_win_rate - adverse_selection_penalty), 1)

        return {
            "shadow_trades": s_trades,
            "shadow_win_rate_pct": round(s_win_rate, 1),
            "shadow_fill_rate_pct": round(s_fill_rate, 1),
            "shadow_net_pnl_usdt": round(s_net_pnl, 4),
            "projected_live_fill_rate_pct": projected_live_fill_rate,
            "projected_live_win_rate_pct": projected_live_win_rate,
            "breakeven_win_rate_pct": 64.3,
            "colocation_gap_ms": round(max(0.0, rtt - 1.8), 1),
            "mainstream_verdict": "极难盈利 (做市商专线 <2ms 垄断，逆向选择严重)",
            "altcoin_verdict": "具备边际 (中小市值合约 + 二线执行所滞后达 80~250ms)",
        }

    def build_dashboard_snapshot(self, radar_symbol: Optional[str] = None) -> Dict[str, Any]:
        now_m = mono_ms()
        cur_mode = self.risk_config.trading_mode
        if self.is_guest_preview or cur_mode == "SHADOW":
            self.gateway.touch_simulator_demand()
        leader_ex, follower_ex = self.get_leader_And_follower_cfg()
        symbols_telemetry = {}
        radar_data = {}
        target_radar_sym = (radar_symbol or "").strip() or None
        okx_ws_age_ms = now_m - self.gateway._last_okx_ws_mono if self.gateway._last_okx_ws_mono > 0 else 9999.0
        okx_ws_live = bool(self.gateway.okx_connected and okx_ws_age_ms <= 3500.0)
        okx_ping_ms = float(self.gateway.exchange_health.get("okx", {}).get("ping_ms") or 18.0)
        gw_syms_set = set(self.gateway.symbols)

        for sym, cfg in self.strategies.items():
            m = self.math_states.get(sym)
            if not m:
                continue
            l_tick = m.latest_leader
            f_tick = m.latest_follower
            log_basis = m.log_basis_ema or 0.0
            basis_bps = log_basis * 10000.0
            sym_ex_id = str(getattr(cfg, "exchange_id", "okx") or "okx").lower()
            is_equity_sym = is_usd_equity_symbol(sym, sym_ex_id)

            raw_f_age_ms = (now_m - f_tick.mono_ts) if f_tick else 9999.0
            gw_sym_ts = self.gateway.real_follower_ts.get(sym, 0.0)
            if f_tick is not None and gw_sym_ts > 0.0 and cur_mode == "LIVE":
                raw_f_age_ms = min(raw_f_age_ms, max(0.0, now_m - gw_sym_ts))
            if (
                f_tick is not None
                and cur_mode == "LIVE"
                and not is_equity_sym
                and okx_ws_live
                and sym in gw_syms_set
                and gw_sym_ts > 0.0
            ):
                # Event-driven OKX WS (`tickers`/`bbo-tbt`) only pushes on BBO change.
                # While the OKX WS socket itself is live (`okx_ws_age_ms <= 3.5s`), a quiet contract's
                # BBO is confirmed unchanged as of `_last_okx_ws_mono` (real outages >3.5s still alarm!).
                eff_ws_age = max(okx_ping_ms, min(okx_ws_age_ms, 250.0))
                f_age_ms = round(min(max(0.0, raw_f_age_ms), eff_ws_age), 1)
            elif self.is_guest_preview and f_tick is not None and raw_f_age_ms > 1500.0:
                # Simulator just woke up from >45s auto-idle; avoid showing multi-hour idle gap on first frame
                f_tick.mono_ts = now_m
                f_age_ms = 18.0
            else:
                f_age_ms = round(max(0.0, raw_f_age_ms), 1)

            calibrated_l = (l_tick.mid * (2.718281828 ** (-log_basis))) if l_tick else 0.0
            live_spread_bps = (
                ((calibrated_l - f_tick.mid) / f_tick.mid) * 10000.0
                if (l_tick and f_tick and f_tick.mid > 0)
                else 0.0
            )

            disp_prec = max(cfg.price_precision, 8) if (f_tick and 0 < f_tick.mid < 0.0005) else cfg.price_precision
            spec_tel = get_okx_instrument_spec(sym)
            okx_min_notional = (
                round(float(spec_tel.get("minSz") or 0.0) * float(spec_tel.get("ctVal") or 1.0) * f_tick.mid, 2)
                if (spec_tel and f_tick and f_tick.mid > 0)
                else 0.0
            )

            grid_tracker = self.grid_trackers.get(sym)
            grid_snap = grid_tracker.get_snapshot() if (is_grid_strategy(cfg.strategy_type) and grid_tracker) else None
            if grid_snap is not None and target_radar_sym is not None and sym != target_radar_sym:
                # Only the actively viewed symbol renders per-slot `levels`; omit from other ~70 symbols to cut WS size >50%
                grid_snap = {k: v for k, v in grid_snap.items() if k != "levels"}
            eff_state = self.symbol_states.get(sym, SniperState.IDLE).value
            if is_grid_strategy(cfg.strategy_type) and grid_snap:
                if (grid_snap["open_long_count"] + grid_snap["open_short_count"]) > 0:
                    eff_state = "GRID_HOLDING"
                elif cfg.strategy_type == "MANUAL_DIR_GRID":
                    eff_state = (
                        "ENTRY_PENDING"
                        if grid_snap.get("cycle_phase") == "ENTRY_PENDING"
                        else "MANUAL_STANDBY"
                    )
                else:
                    eff_state = "GRID_WATCH"

            sym_base = sym.split("/")[0].replace(".", "").upper()
            asset_type = (
                "US_STOCK"
                if is_equity_sym
                else ("STOCK_PERP" if sym_base in SP500_SYMBOL_NAMES else "CRYPTO_PERP")
            )
            symbols_telemetry[sym] = {
                "symbol": sym,
                "exchange_id": sym_ex_id,
                "native_symbol": to_broker_native_symbol(sym, sym_ex_id),
                "asset_type": asset_type,
                "quote_ccy": "USD" if is_equity_sym else "USDT",
                "live_execution_supported": (not is_equity_sym) and sym_ex_id == "okx",
                "strategy_type": cfg.strategy_type,
                "grid_side_mode": cfg.grid_side_mode,
                "grid": grid_snap,
                "okx_min_notional_usdt": okx_min_notional,
                "state": eff_state,
                "leader_bid": l_tick.bid if l_tick else 0.0,
                "leader_ask": l_tick.ask if l_tick else 0.0,
                "leader_mid": l_tick.mid if l_tick else 0.0,
                "leader_micro": round(l_tick.microprice, disp_prec + 1) if l_tick else 0.0,
                "follower_bid": f_tick.bid if f_tick else 0.0,
                "follower_ask": f_tick.ask if f_tick else 0.0,
                "follower_mid": f_tick.mid if f_tick else 0.0,
                "follower_spread_bps": round(((f_tick.ask - f_tick.bid) / f_tick.mid) * 10000.0, 2) if (f_tick and f_tick.mid > 0) else 0.0,
                "follower_age_ms": f_age_ms,
                "basis_bps": round(basis_bps, 2),
                "basis_abs": round(m.get_price_basis_abs(), disp_prec + 1),
                "basis_frozen": m.basis_frozen,
                "live_spread_bps": round(live_spread_bps, 2),
                "estimated_beta": round(m.estimated_beta, 3),
                "volatility_sigma_bps": round((m.jump_var_ema ** 0.5) * 10000.0, 2),
                "instant_jump_pct": round(m.last_instant_jump * 100.0, 3),
                "max_jump_seen_pct": round(m.max_jump_seen * 100.0, 3),
            }
            if target_radar_sym is None or sym == target_radar_sym:
                radar_data[sym] = list(m.radar_series)[-90:]

        active_bucket = self.stats_by_mode.get(cur_mode, self.stats_by_mode["SHADOW"])
        self._ensure_daily_pnl_date(active_bucket)
        total_closed = active_bucket["win_count"] + active_bucket["loss_count"]
        win_rate = round((active_bucket["win_count"] / total_closed) * 100.0, 1) if total_closed > 0 else 0.0
        fill_attempted = active_bucket["ioc_filled_count"] + active_bucket["ioc_missed_count"]
        fill_rate = round((active_bucket["ioc_filled_count"] / fill_attempted) * 100.0, 1) if fill_attempted > 0 else 0.0
        profit_factor = (
            round(active_bucket["gross_profit_sum"] / active_bucket["gross_loss_sum"], 2)
            if active_bucket["gross_loss_sum"] > 0
            else (99.9 if active_bucket["gross_profit_sum"] > 0 else 0.0)
        )

        mode_positions: List[Dict[str, Any]] = []
        seen_ex_keys = set()
        for p in self.active_positions.values():
            if p.get("mode", "SHADOW") == cur_mode:
                cfg = self.strategies.get(p["symbol"])
                item = dict(p)
                item.setdefault("strategy_type", cfg.strategy_type if cfg else "LEAD_LAG")
                item.setdefault("managed_by_strategy", True)
                mode_positions.append(item)
                seen_ex_keys.add(f"{p['symbol']}:{p['side']}")

        for p in self.active_grid_positions.values():
            if p.get("mode", "SHADOW") == cur_mode:
                item = dict(p)
                item.setdefault("strategy_type", "LONG_SHORT_GRID")
                item.setdefault("managed_by_strategy", True)
                mode_positions.append(item)
                seen_ex_keys.add(f"{p['symbol']}:{p['side']}")

        if cur_mode == "LIVE" and not self.is_guest_preview:
            for ex_key, ex_pos in self.exchange_live_positions.items():
                if ex_key not in seen_ex_keys:
                    mode_positions.append(
                        {
                            "symbol": ex_pos["symbol"],
                            "strategy_type": "UNMANAGED",
                            "managed_by_strategy": False,
                            "mode": "LIVE",
                            "side": ex_pos["side"],
                            "qty": ex_pos["qty"],
                            "contracts": ex_pos["contracts"],
                            "ct_val": ex_pos["ct_val"],
                            "notional_usdt": ex_pos["notional_usdt"],
                            "entry_price": ex_pos["entry_price"],
                            "mark_price": ex_pos["mark_price"],
                            "tp_price": 0.0,
                            "sl_price": 0.0,
                            "leverage": ex_pos["leverage"],
                            "unrealized_net_pct": ex_pos["unrealized_net_pct"],
                            "unrealized_usdt": ex_pos["unrealized_usdt"],
                            "recovered": True,
                        }
                    )

        mode_positions.sort(key=lambda x: (0 if x.get("managed_by_strategy", True) else 1, x.get("symbol", "")))

        pos_by_sym: Dict[str, List[dict]] = {}
        for p in mode_positions:
            pos_by_sym.setdefault(p["symbol"], []).append(p)

        # Aggregate real-time total profit, total loss & net PnL across all open positions.
        # In LIVE mode, anchor on exchange-reconciled net positions (`exchange_live_positions`,
        # updated tick-by-tick from OKX avgPx + live BBO) so multi-slot net_mode grids match
        # exchange PnL accurately without slot-average drift, plus any brand-new un-synced local positions.
        summary_entries: List[Dict[str, Any]] = []
        if cur_mode == "LIVE" and not self.is_guest_preview and self.exchange_live_positions:
            covered_ex_keys = set()
            for ex_k, ex_p in self.exchange_live_positions.items():
                summary_entries.append(ex_p)
                covered_ex_keys.add(ex_k)
            for p in mode_positions:
                pk = f"{p['symbol']}:{p['side']}"
                if pk not in covered_ex_keys:
                    summary_entries.append(p)
        else:
            summary_entries = mode_positions

        total_profit_usdt = 0.0
        total_loss_usdt = 0.0
        total_notional_usdt = 0.0
        profit_count = 0
        loss_count = 0
        flat_count = 0

        for p in summary_entries:
            notional_val = float(p.get("notional_usdt") or 0.0)
            total_notional_usdt += notional_val
            if p.get("unrealized_usdt") is not None:
                upl_val = float(p.get("unrealized_usdt") or 0.0)
            else:
                upl_val = notional_val * float(p.get("unrealized_net_pct") or 0.0)
            if upl_val > 1e-9:
                total_profit_usdt += upl_val
                profit_count += 1
            elif upl_val < -1e-9:
                total_loss_usdt += upl_val
                loss_count += 1
            else:
                flat_count += 1

        total_profit_usdt = round(total_profit_usdt, 4)
        total_loss_usdt = round(total_loss_usdt, 4)
        net_unrealized_usdt = round(total_profit_usdt + total_loss_usdt, 4)
        total_notional_usdt = round(total_notional_usdt, 2)
        active_long_syms = {
            str(p.get("symbol") or "")
            for p in summary_entries
            if str(p.get("side") or "").upper() == "LONG" and p.get("symbol")
        }
        active_short_syms = {
            str(p.get("symbol") or "")
            for p in summary_entries
            if str(p.get("side") or "").upper() == "SHORT" and p.get("symbol")
        }
        active_long_slots = sum(1 for p in mode_positions if str(p.get("side") or "").upper() == "LONG")
        active_short_slots = sum(1 for p in mode_positions if str(p.get("side") or "").upper() == "SHORT")
        position_pnl_summary = {
            "total_positions": len(summary_entries),
            "strategy_slots": len(mode_positions),
            "active_long_symbols_count": len(active_long_syms),
            "active_short_symbols_count": len(active_short_syms),
            "active_long_slots": active_long_slots,
            "active_short_slots": active_short_slots,
            "profit_count": profit_count,
            "loss_count": loss_count,
            "flat_count": flat_count,
            "total_profit_usdt": total_profit_usdt,
            "total_loss_usdt": total_loss_usdt,
            "net_unrealized_usdt": net_unrealized_usdt,
            "total_notional_usdt": total_notional_usdt,
            "net_unrealized_pct": round((net_unrealized_usdt / total_notional_usdt) * 100.0, 2)
            if total_notional_usdt > 0
            else 0.0,
        }

        # Build per-symbol PnL breakdown for all running/monitored contracts + any traded contracts
        sym_stats_map = active_bucket.get("symbol_stats", {})
        ordered_syms = list(self.strategies.keys()) + [
            s for s in sym_stats_map.keys() if s not in self.strategies
        ]
        symbol_pnl_breakdown = []
        for sym in ordered_syms:
            cfg = self.strategies.get(sym)
            raw_st = sym_stats_map.get(sym, {})
            trades_cnt = int(raw_st.get("trades", 0))
            wins_cnt = int(raw_st.get("wins", 0))
            losses_cnt = int(raw_st.get("losses", 0))
            filled_cnt = int(raw_st.get("filled", 0))
            missed_cnt = int(raw_st.get("missed", 0))
            signals_cnt = int(raw_st.get("signals", 0))
            sym_win_rate = round((wins_cnt / trades_cnt) * 100.0, 1) if trades_cnt > 0 else 0.0
            sym_fill_rate = (
                round((filled_cnt / (filled_cnt + missed_cnt)) * 100.0, 1)
                if (filled_cnt + missed_cnt) > 0
                else 0.0
            )
            open_pos_list = pos_by_sym.get(sym, [])
            unrealized_usdt = round(
                sum(
                    float(op["unrealized_usdt"])
                    if op.get("unrealized_usdt") is not None
                    else float(op.get("notional_usdt", 0.0)) * float(op.get("unrealized_net_pct", 0.0))
                    for op in open_pos_list
                ),
                4,
            )
            tel = symbols_telemetry.get(sym, {})
            grid_tel = tel.get("grid") or {}
            symbol_pnl_breakdown.append(
                {
                    "symbol": sym,
                    "strategy_type": cfg.strategy_type if cfg else "LEAD_LAG",
                    "grid_side_mode": cfg.grid_side_mode if cfg else "LONG_SHORT",
                    "is_monitored": cfg is not None,
                    "is_running": bool(cfg.is_running) if cfg else False,
                    "auto_disabled_reason": (cfg.auto_disabled_reason or "") if cfg else "",
                    "last_cycle_outcome": str(grid_tel.get("last_cycle_outcome") or ""),
                    "last_cycle_exit_reason": str(grid_tel.get("last_cycle_exit_reason") or ""),
                    "last_cycle_exit_price": float(grid_tel.get("last_cycle_exit_price") or 0.0),
                    "last_cycle_net_pnl": round(float(grid_tel.get("last_cycle_net_pnl") or 0.0), 4),
                    "last_cycle_closed_ts_ms": int(grid_tel.get("last_cycle_closed_ts_ms") or 0),
                    "direction": cfg.direction if cfg else "BOTH",
                    "order_usdt": float(cfg.order_usdt) if cfg else 300.0,
                    "leverage": int(cfg.leverage) if cfg else 5,
                    "state": tel.get("state", self.symbol_states.get(sym, SniperState.IDLE).value),
                    "follower_mid": tel.get("follower_mid", 0.0),
                    "live_spread_bps": tel.get("live_spread_bps", 0.0),
                    "signals": signals_cnt,
                    "filled": filled_cnt,
                    "missed": missed_cnt,
                    "fill_rate_pct": sym_fill_rate,
                    "trades": trades_cnt,
                    "wins": wins_cnt,
                    "losses": losses_cnt,
                    "win_rate_pct": sym_win_rate,
                    "long_trades": int(raw_st.get("long_trades", 0)),
                    "short_trades": int(raw_st.get("short_trades", 0)),
                    "long_net_pnl": round(float(raw_st.get("long_net_pnl", 0.0)), 4),
                    "short_net_pnl": round(float(raw_st.get("short_net_pnl", 0.0)), 4),
                    "gross_pnl": round(float(raw_st.get("gross_pnl", 0.0)), 4),
                    "fees": round(float(raw_st.get("fees", 0.0)), 4),
                    "net_pnl": round(float(raw_st.get("net_pnl", 0.0)), 4),
                    "unrealized_pnl": unrealized_usdt,
                    "open_positions_count": len(open_pos_list),
                    "best_trade_pnl": round(float(raw_st.get("best_trade_pnl", 0.0)), 4),
                    "worst_trade_pnl": round(float(raw_st.get("worst_trade_pnl", 0.0)), 4),
                    "avg_hold_ms": int(raw_st.get("avg_hold_ms", 0)),
                    "last_trade_time": raw_st.get("last_trade_time", ""),
                    "last_trade_ts_ms": int(raw_st.get("last_trade_ts_ms", 0) or 0),
                }
            )

        user_started = bool(self.trading_active_by_mode.get(cur_mode, False))
        vip_valid_now = self.is_owner_vip_valid_realtime()
        f_auth_status = follower_ex.get("auth_status", "UNCONFIGURED")
        f_auth_msg = follower_ex.get("auth_message", "未配置 API 密钥")
        f_equity = float(follower_ex.get("account_equity_usdt") or 0.0)
        running_contracts = sum(1 for c in self.strategies.values() if c.is_running)
        scan_cnt = self.scan_ticks_by_mode.get(cur_mode, 0)

        if self.risk_config.kill_switch_active:
            eff_active = False
            status_code = "KILL_SWITCH"
            status_label = "已暂停：全局紧急熔断激活"
            status_detail = "点击顶部「解除熔断恢复监控」或「开始交易」恢复自动抢单"
        elif cur_mode == "LIVE" and not self.is_guest_preview and not vip_valid_now:
            eff_active = False
            status_code = "VIP_EXPIRED"
            status_label = "无法交易：VIP 会员已到期或未开通"
            status_detail = "所有运行中的策略已自动停止，请前往会员中心续费或使用积分兑换会员"
        elif cur_mode == "LIVE" and f_auth_status != "VERIFIED":
            eff_active = False
            status_code = "AUTH_ERROR"
            status_label = "无法交易：执行所 API 未就绪"
            status_detail = f"{follower_ex.get('display_name', 'OKX')}: {f_auth_msg}"
        elif not user_started:
            eff_active = False
            status_code = "STOPPED"
            status_label = "已停止 (待命观察)"
            status_detail = "当前仅实时刷新行情与价差，点击「开始交易」启动自动抢单"
        elif cur_mode == "LIVE" and not (self.gateway.binance_connected and self.gateway.okx_connected):
            eff_active = False
            status_code = "WS_CONNECTING"
            status_label = "等待实盘行情流就绪"
            status_detail = "正在同步 Binance 与 OKX 实时盘口流..."
        else:
            eff_active = True
            status_code = "TRADING_ACTIVE"
            status_label = "自动交易运行中"
            status_detail = (
                f"正在毫秒级扫描 {running_contracts} 个合约 · 累计扫描 {scan_cnt:,} 次盘口"
                + (f" · 账户权益 {f_equity:.2f} USDT" if cur_mode == "LIVE" and f_equity > 0 else "")
            )

        effective_has_key = False if self.is_guest_preview else bool(follower_ex.get("has_credentials"))
        effective_auth_status = "GUEST_PREVIEW" if self.is_guest_preview else f_auth_status
        effective_auth_msg = (
            "游客公开体验模式 · 登录后可绑定个人交易所 API 实盘运行"
            if self.is_guest_preview
            else f_auth_msg
        )
        effective_equity = 0.0 if self.is_guest_preview else f_equity
        f_api_key = (follower_ex.get("api_key") or "").strip()
        okx_meta = self.executor._get_okx_meta(f_api_key) if f_api_key else {"posMode": "net_mode"}
        effective_pos_mode = "net_mode" if self.is_guest_preview else str(okx_meta.get("posMode") or "net_mode")
        effective_priv_ws = False if self.is_guest_preview else bool(self._okx_private_ws and self._okx_private_ws.connected)
        raw_avail = self.executor._usdt_avail_by_key.get(f_api_key, okx_meta.get("usdt_avail_usdt", 0.0)) if f_api_key else 0.0
        effective_avail_usdt = 0.0 if self.is_guest_preview else round(float(raw_avail or 0.0), 2)

        owner_vip_rem = (
            (36500 * 86400)
            if self._owner_is_admin
            else max(0, int(self._owner_vip_expires_at) - int(time.time()))
        )
        self._snapshot_seq += 1
        return {
            "ts": wall_ms(),
            "engine_boot_id": self._boot_id,
            "state_rev": self._state_rev,
            "snapshot_seq": self._snapshot_seq,
            "timezone": TZ_LABEL,
            "owner_user_id": self.user_id,
            "owner_vip_status": {
                "can_use_live": bool(vip_valid_now),
                "is_vip": bool(vip_valid_now),
                "is_admin": bool(self._owner_is_admin),
                "vip_expires_at": int(self._owner_vip_expires_at),
                "vip_remaining_seconds": owner_vip_rem if vip_valid_now else 0,
            },
            "is_guest_preview": self.is_guest_preview,
            "trading_mode": cur_mode,
            "feed_source": "HIGH_FREQ_SIM" if self.is_guest_preview else self.gateway.active_source,
            "trading_control": {
                "trading_active": eff_active,
                "user_started": user_started,
                "status_code": status_code,
                "status_label": status_label,
                "status_detail": status_detail,
                "scan_ticks_count": scan_cnt,
                "monitored_running_count": running_contracts,
                "follower_auth_status": effective_auth_status,
                "follower_auth_message": effective_auth_msg,
                "follower_equity_usdt": effective_equity,
            },
            "live_status": {
                "binance_ws_connected": self.gateway.binance_connected,
                "okx_ws_connected": self.gateway.okx_connected,
                "okx_private_ws_connected": effective_priv_ws,
                "usdt_avail_usdt": effective_avail_usdt,
                "follower_has_api_key": effective_has_key,
                "follower_auth_status": effective_auth_status,
                "follower_auth_message": effective_auth_msg,
                "follower_equity_usdt": effective_equity,
                "okx_pos_mode": effective_pos_mode,
                "follower_exchange_name": follower_ex.get("display_name", "OKX Swap"),
                "leader_exchange_name": leader_ex.get("display_name", "Binance USDM"),
                "last_ws_error": self.gateway.last_ws_error,
            },
            "last_order_rtt_ms": self.executor.last_rtt_ms,
            "risk": self.risk_config.model_dump(),
            "exchange_health": self.gateway.exchange_health,
            "telemetry": symbols_telemetry,
            "active_positions": mode_positions,
            "position_pnl_summary": position_pnl_summary,
            "radar_series": radar_data,
            "logs": list(self.logs_by_mode.get(cur_mode, []))[:60],
            "reality_gap": self._build_reality_gap_analysis(),
            "stats": {
                **{k: v for k, v in active_bucket.items() if k != "symbol_stats"},
                "win_rate_pct": win_rate,
                "fill_rate_pct": fill_rate,
                "profit_factor": profit_factor,
                "active_long_symbols_count": len(active_long_syms),
                "active_short_symbols_count": len(active_short_syms),
                "active_long_slots": active_long_slots,
                "active_short_slots": active_short_slots,
                "symbol_pnl_breakdown": symbol_pnl_breakdown,
                "position_pnl_summary": position_pnl_summary,
                "stats_reset_at_ms": int(self.stats_reset_at_by_mode.get(cur_mode, 0) or 0),
            },
        }

    def build_public_preview_snapshot(self, radar_symbol: Optional[str] = None) -> Dict[str, Any]:
        """Always returns a scrubbed read-only market preview snapshot with zero user secrets/balances."""
        snap = self.build_dashboard_snapshot(radar_symbol=radar_symbol)
        snap["is_guest_preview"] = True
        snap["owner_user_id"] = 0
        snap["trading_control"]["follower_auth_status"] = "GUEST_PREVIEW"
        snap["trading_control"]["follower_auth_message"] = "游客体验模式 · 请登录账号绑定个人交易所 API"
        snap["trading_control"]["follower_equity_usdt"] = 0.0
        snap["live_status"]["follower_has_api_key"] = False
        snap["live_status"]["follower_auth_status"] = "GUEST_PREVIEW"
        snap["live_status"]["follower_auth_message"] = "游客体验模式 · 请登录账号绑定个人交易所 API"
        snap["live_status"]["follower_equity_usdt"] = 0.0
        snap["live_status"]["okx_pos_mode"] = "net_mode"
        snap["live_status"]["okx_private_ws_connected"] = False
        snap["live_status"]["usdt_avail_usdt"] = 0.0
        return snap

    async def run_preflight_check(self) -> Dict[str, Any]:
        """Runs a read-only live order feasibility check against the user's follower exchange."""
        _, follower_ex = self.get_leader_And_follower_cfg()
        for ex in self.db.load_exchanges_sync(user_id=self.user_id):
            self.exchanges[ex["exchange_id"]] = ex
        follower_ex = self.exchanges.get(follower_ex.get("exchange_id", "okx"), follower_ex)
        return await self.executor.preflight_check_symbols(
            exchange_cfg=follower_ex,
            strategies=list(self.strategies.values()),
            math_states=self.math_states,
            gateway=self.gateway,
            all_exchanges=self.exchanges,
        )
