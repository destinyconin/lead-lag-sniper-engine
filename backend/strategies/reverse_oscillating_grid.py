"""
Standalone Mode-Locked Hybrid Reverse Oscillating Grid Strategy (`REVERSE_GRID` — 多空震荡网格).

Completely isolated from LONG_SHORT_GRID, TREND_GRID, ADAPTIVE_GRID, BBW, and EMA indicators.
Implements the full mode-locked base + oscillation scalp + decaying pyramid + group trailing TP specification:

1. Anchor & Mode Lock (`locked_mode`: "NONE" -> "LONG" or "SHORT"):
   - On startup or post-restart, anchors `center_price = C` to live mid price and builds symmetrical
     L1..LN (`C * (1 + i * step)`) and S1..SN (`C * (1 - i * step)`) levels (default N=5, step=0.6%).
   - Whichever first triggers (`L1` upward -> `Q` LONG, or `S1` downward -> `QS` SHORT) locks
     `locked_mode` to `"LONG"` or `"SHORT"` until all slots close, reconcile flat, cool down, and re-anchor.

2. LONG Mode (`locked_mode == "LONG"`, all positions are LONG):
   - `Q` (100% at L1): base position, no fixed TP; managed by L-group trailing TP / L_N full TP / Deep-Dip Global Breakeven / Global SL.
   - Oscillation dip-buy slots (Maker Post-Only TP supported):
       * `C` (100%):  buy at C,  sell at L1 (normal oscillation TP; reaching S2 activates combined-VWAP Global Breakeven)
       * `S1` (100%): buy at S1, sell at C
       * `S2` (100%): buy at S2, sell at S1 (reaching S2 activates Global Breakeven at combined open VWAP + fee/slippage buffer)
       * `S3` (50%):  buy at S3, sell at S2
       * `S4` (30%):  buy at S4, sell at S3
       * `S5..S_N` (20% fixed each): buy at S_i, sell at S_{i-1}
   - Decaying Pyramid trend slots (join L-group with `Q`, no fixed TP):
       * `L2` (50% at L2): activates L-group trailing TP
       * `L3` (30% at L3): joins L-group, recalculates group VWAP & monotonic floor
       * `L4` (10% at L4): joins L-group, recalculates group VWAP & monotonic floor
       * `L5..L_{N-1}` (5% each when N > 5): joins L-group
       * `L_N` (at C + N*step): closes ENTIRE L-group (`Q, L2..L_{N-1}`) for full take-profit (`GRID_GROUP_TP`)
   - L-Group Trailing Take-Profit:
       * `floor = max(prev_floor, group_vwap * (1 + rt_fee))` (monotonically upward only)
       * `trail_stop = max(prev_trail, floor, peak * (1 - retracement))` (`retracement` in 0.8%~1.0%, upward only)
       * When `bid <= trail_stop`: closes entire L-group via `GRID_TRAIL_TP`
   - Global Stop-Loss: `S_N * (1 - global_sl_pct)` (default 5% below S_N).
     Closes ALL open slots via `GRID_GLOBAL_SL` and triggers cooldown.

3. SHORT Mode (`locked_mode == "SHORT"`, exact mirror — all positions are SHORT):
   - `QS` (Q', 100% at S1), `CS` (C', 100% short at C, cover at S1),
     `L1, L2 (100%), L3 (50%), L4 (30%), L5..L_N (20% fixed)` oscillation shorts covering 1 step lower (L2 activates combined-VWAP Global Breakeven),
     `S2 (50%), S3 (30%), S4 (10%), S5..S_{N-1} (5%)` pyramid shorts activating S-group trailing TP,
     `S_N` full group close, Global SL above `L_N` by `global_sl_pct`.

4. Shared Restart, Reconciliation, Cooldowns & Range Drift:
   - Per-slot re-arm hysteresis: after a slot closes, price must return >= 0.03% to its outer side + 1.5s cooldown.
   - After all positions close in a locked cycle:
       * Requires exchange zero-position & zero-order verification (cleanup any residual before re-anchor)
       * Normal TP cycle cooldown: 30 minutes
       * Global SL cooldown: 1 hour
       * Once verified flat & cooldown expires: pulls latest mid as new `center_price`, resets `locked_mode = "NONE"`,
         rebuilds all levels with every slot freshly armed.
   - Idle range drift (`locked_mode == "NONE"`, flat, not in cooldown): if `|mid - C| / C > grid_range_pct` (±3.5%),
     auto-recenters cleanly to latest mid.
"""
from typing import Dict, List, Optional, Tuple
import re
import time

from backend.math_engine import mono_ms
from backend.models import SymbolStrategy
from backend.strategies.base import BaseGridStrategy

# Cooldown constants (default milliseconds; per-symbol overrides come from SymbolStrategy)
SLOT_CLOSE_COOLDOWN_MS = 1500.0        # 1~2s per-slot post-close cooldown
TP_CYCLE_COOLDOWN_MS = 1_800_000.0     # Default 30 min post-TP restart cooldown
GLOBAL_SL_COOLDOWN_MS = 7_200_000.0    # Default 120 min (2 hour) post-global-SL cooldown
REARM_OUTER_BUF_PCT = 0.0003               # 0.03% outer-side re-arm hysteresis
DEEP_DIP_BREAKEVEN_LEVEL = 2               # Trigger global breakeven once S2 (LONG) / L2 (SHORT) is reached
DEEP_DIP_BREAKEVEN_SLIPPAGE_PAD_PCT = 0.0008  # +0.08% slippage safety cushion on top of round-trip fee
DEEP_DIP_BREAKEVEN_MIN_BUFFER_PCT = 0.0018    # Minimum 0.18% breakeven buffer
DEEP_DIP_BREAKEVEN_BUFFER_PCT = DEEP_DIP_BREAKEVEN_MIN_BUFFER_PCT  # Default/compat alias

DEFAULT_TREND_PCT_LIST = [100.0, 70.0, 40.0, 100.0, 0.0]
DEFAULT_OSC_PCT_LIST = [40.0, 40.0, 40.0, 40.0, 40.0]

# Legacy lookup dicts kept for backward compatibility
PYRAMID_LEVEL_RATIOS = {
    2: 0.50,
    3: 0.30,
    4: 0.10,
}
OSC_LEVEL_RATIOS = {
    1: 1.00,
    2: 1.00,
    3: 0.50,
    4: 0.30,
    5: 0.20,
}


def parse_level_pct_ratios(
    raw_pcts: Optional[str],
    count: int,
    fallback_pcts: List[float],
    min_first_pct: float = 0.0,
) -> List[float]:
    """
    Parses a comma/space-separated percentage string (e.g. '100,50,30,10,5') into ratios [1.0, 0.5, ...].
    - Clamps each entry to [0.0, 1000.0]% (ratio 0.0 ~ 10.0).
    - Clamps index 0 to >= min_first_pct (e.g. 1.0% for base slot Q/QS).
    - Pads up to `count` by repeating the last configured value when `count > len(vals)`.
    """
    n = max(1, int(count))
    parsed: List[float] = []
    if raw_pcts is not None and str(raw_pcts).strip():
        for tok in re.split(r"[,;，；\s]+", str(raw_pcts).strip()):
            clean = tok.replace("%", "").strip()
            if not clean:
                continue
            try:
                pct = float(clean)
                if pct == pct:  # guard NaN
                    parsed.append(max(0.0, min(1000.0, pct)))
            except ValueError:
                continue
    if not parsed:
        parsed = list(fallback_pcts)
    parsed[0] = max(min_first_pct, parsed[0])
    while len(parsed) < n:
        parsed.append(parsed[-1])
    return [round(v / 100.0, 6) for v in parsed[:n]]


class ReverseOscillatingGridStrategy(BaseGridStrategy):
    strategy_type = "REVERSE_GRID"
    default_grid_mode = "REVERSE_OSCILLATING"
    default_regime_reason = "多空震荡（待锁定方向 · 涨破L1做多 / 跌破S1做空）"
    _supports_exit_ref_on_fill = True

    def __init__(self, symbol: str):
        super().__init__(symbol)
        self.locked_mode: str = "NONE"  # "NONE" | "LONG" | "SHORT"
        self.group_trail_active: bool = False
        self.deep_dip_breakeven_active: bool = False
        self.breakeven_trigger_level: int = DEEP_DIP_BREAKEVEN_LEVEL
        self.breakeven_tp_price: float = 0.0
        self._last_round_trip_fee: float = 0.0010
        self.breakeven_buffer_pct: float = DEEP_DIP_BREAKEVEN_MIN_BUFFER_PCT
        self.group_vwap: float = 0.0
        self.group_floor_price: float = 0.0
        self.full_tp_price: float = 0.0
        self.global_sl_price: float = 0.0
        self.trail_trigger_level: int = 2
        self.trail_trigger_price: float = 0.0
        self.max_level_mode: str = "CAP_TP"
        self.trail_retracement_pct: float = 0.0080
        self._tp_cooldown_ms: float = TP_CYCLE_COOLDOWN_MS
        self._sl_cooldown_ms: float = GLOBAL_SL_COOLDOWN_MS
        self._cooldown_started_mono: float = 0.0
        self.cycle_phase: str = "ACTIVE"  # "ACTIVE" | "PENDING_RECONCILE" | "COOLDOWN"
        self.needs_flat_reconcile: bool = False
        self.reconcile_verified: bool = True
        self.restart_cooldown_until_mono: float = 0.0
        self.restart_reason: str = ""  # "" | "TP_COOLDOWN" | "GLOBAL_SL_COOLDOWN"
        self._last_cycle_ended_by_sl: bool = False
        self._last_sl_trigger_px_type: str = "mark"
        self._last_use_post_only_tp: bool = True
        self._last_step_pct: float = 0.0080
        self._last_trail_retracement_pct: float = 0.0080
        self._last_breakeven_trigger_level: int = DEEP_DIP_BREAKEVEN_LEVEL
        self._trail_retracement_changed: bool = False

    # ---------------- Strategy capability & formatting hooks ----------------

    def supports_maker_tp(self, cfg: SymbolStrategy) -> bool:
        return bool(cfg.use_post_only_tp)

    def uses_livermore_sl_amend(self) -> bool:
        return False

    def get_rt_fee(self, cfg: SymbolStrategy, taker_fee: float, maker_fee: float) -> float:
        # Oscillation slots can exit Maker, while group trailing / L5 / SL exits are Taker;
        # use conservative Taker+Taker RT fee for group breakeven floor safety.
        return 2.0 * taker_fee

    def get_cond_sl_exit_reason(self, lv: dict) -> str:
        role = str(lv.get("role") or "")
        trail_px = self.long_trail_stop_price if self.locked_mode == "LONG" else self.short_trail_stop_price
        if role in ("BASE", "PYRAMID") and self.group_trail_active and self.group_floor_price > 0 and trail_px > 0:
            return "GRID_TRAIL_TP"
        return "GRID_GLOBAL_SL"

    def get_maker_tp_exit_reason(self, lv: dict) -> str:
        if self.deep_dip_breakeven_active:
            role = str(lv.get("role") or "")
            tp_px = float(lv.get("tp_price") or 0.0)
            if role == "BASE" or (self.full_tp_price > 0 and tp_px > 0 and abs(tp_px - self.full_tp_price) <= 1e-9):
                return "GRID_BREAKEVEN_TP"
        return "GRID_TP"

    def get_entry_log_tags(self, side: str) -> Tuple[str, str]:
        if self.locked_mode == "LONG":
            return ("多空震荡·多头模式", "做多建仓")
        if self.locked_mode == "SHORT":
            return ("多空震荡·空头模式", "做空建仓")
        return ("多空震荡开仓", "涨破L1锁多" if side == "LONG" else "跌破S1锁空")

    def get_exit_log_tag(self) -> str:
        return "多空震荡平仓"

    def get_mode_display_name(self) -> str:
        if self.locked_mode == "LONG":
            return "多空震荡(多)"
        if self.locked_mode == "SHORT":
            return "多空震荡(空)"
        return "多空震荡"

    def format_fill_log(
        self,
        cfg: SymbolStrategy,
        slot_id: str,
        side: str,
        avg_price: float,
        filled_qty: float,
        lv: dict,
        prot_suffix: str,
    ) -> str:
        role = str(lv.get("role") or "")
        prec = cfg.price_precision
        if role == "OSC":
            w_pct = float(lv.get("weight_pct") or 100.0)
            return (
                f"[多空震荡成交] {self.symbol} [{slot_id}] {side} (震荡格 {w_pct:g}%) 均价: {avg_price:.{prec}f} | "
                f"数量: {filled_qty} | 止盈目标: {lv.get('tp_price', 0):.{prec}f} | "
                f"全局止损: {lv.get('sl_price', 0):.{prec}f}{prot_suffix}"
            )
        trail_note = (
            f"组均价: {self.group_vwap:.{prec}f} | 保底: {self.group_floor_price:.{prec}f}"
            if (self.group_trail_active and self.group_floor_price > 0)
            else (
                f"组均价: {self.group_vwap:.{prec}f} | 移动止盈待破保本位锁定"
                if self.group_trail_active
                else f"顶格全平: {self.full_tp_price:.{prec}f}"
            )
        )
        return (
            f"[多空震荡成交] {self.symbol} [{slot_id}] {side} ({'底仓' if role == 'BASE' else '金字塔'}) "
            f"均价: {avg_price:.{prec}f} | 数量: {filled_qty} | {trail_note} | "
            f"止损: {lv.get('sl_price', 0):.{prec}f}{prot_suffix}"
        )

    def needs_post_cycle_flat_reconcile(self) -> bool:
        return bool(self.needs_flat_reconcile)

    def mark_reconcile_verified_clean(self):
        """Called by engine after exchange positions == 0 and pending orders == 0 are confirmed."""
        self.needs_flat_reconcile = False
        self.reconcile_verified = True
        if self.cycle_phase == "PENDING_RECONCILE":
            self.cycle_phase = "COOLDOWN"
            self._update_regime_reason()

    def clear_cooldowns(self):
        super().clear_cooldowns()
        self.restart_cooldown_until_mono = 0.0
        self._cooldown_started_mono = 0.0
        self.restart_reason = ""
        if self.cycle_phase == "COOLDOWN" and self.reconcile_verified and not self._has_active_slots():
            # Keep cycle_phase == "COOLDOWN" with restart_cooldown_until_mono == 0.0 so the very next tick
            # cleanly re-anchors to NONE at live mid instead of re-triggering a new 30m/60m restart timer!
            pass

    def reset_runtime_state(self):
        super().reset_runtime_state()
        self.locked_mode = "NONE"
        self.group_trail_active = False
        self.deep_dip_breakeven_active = False
        self.breakeven_trigger_level = DEEP_DIP_BREAKEVEN_LEVEL
        self.breakeven_tp_price = 0.0
        self.group_vwap = 0.0
        self.group_floor_price = 0.0
        self.full_tp_price = 0.0
        self.global_sl_price = 0.0
        self.trail_trigger_level = 2
        self.trail_trigger_price = 0.0
        self.max_level_mode = "CAP_TP"
        self.trail_retracement_pct = 0.0080
        self._tp_cooldown_ms = TP_CYCLE_COOLDOWN_MS
        self._sl_cooldown_ms = GLOBAL_SL_COOLDOWN_MS
        self._cooldown_started_mono = 0.0
        self.cycle_phase = "ACTIVE"
        self.needs_flat_reconcile = False
        self.reconcile_verified = True
        self.restart_cooldown_until_mono = 0.0
        self.restart_reason = ""
        self._last_cycle_ended_by_sl = False
        self._trail_retracement_changed = False

    # ---------------- Internal helpers ----------------

    @staticmethod
    def _effective_trail_trigger_level(cfg: SymbolStrategy) -> int:
        n = max(1, int(cfg.grid_levels))
        raw_k = int(getattr(cfg, "rev_trail_start_level", 2) if getattr(cfg, "rev_trail_start_level", None) is not None else 2)
        if raw_k <= 0 or raw_k > n:
            return n
        return raw_k

    @classmethod
    def _effective_cap_at_max(cls, cfg: SymbolStrategy) -> bool:
        n = max(1, int(cfg.grid_levels))
        if n < 2:
            return False
        trig_lvl = cls._effective_trail_trigger_level(cfg)
        mode = str(getattr(cfg, "rev_max_level_mode", "CAP_TP") or "CAP_TP").upper()
        if trig_lvl >= n or mode == "TRAIL_ONLY":
            return False
        return True

    @staticmethod
    def _effective_breakeven_trigger_level(cfg: SymbolStrategy) -> int:
        n = max(1, int(cfg.grid_levels))
        raw_val = getattr(cfg, "rev_breakeven_start_level", None)
        raw_k = int(raw_val if raw_val is not None else DEEP_DIP_BREAKEVEN_LEVEL)
        if raw_k <= 0:
            return 0
        return min(raw_k, n)

    def _sync_cfg_scalars(self, cfg: SymbolStrategy):
        self._last_cfg = cfg
        tp_min = max(0.0, float(getattr(cfg, "rev_tp_cooldown_min", 30.0) if getattr(cfg, "rev_tp_cooldown_min", None) is not None else 30.0))
        sl_min = max(0.0, float(getattr(cfg, "rev_sl_cooldown_min", 120.0) if getattr(cfg, "rev_sl_cooldown_min", None) is not None else 120.0))
        self._tp_cooldown_ms = tp_min * 60_000.0
        self._sl_cooldown_ms = sl_min * 60_000.0
        self.trail_trigger_level = self._effective_trail_trigger_level(cfg)
        self.breakeven_trigger_level = self._effective_breakeven_trigger_level(cfg)
        self.max_level_mode = "CAP_TP" if self._effective_cap_at_max(cfg) else "TRAIL_ONLY"
        self.trail_retracement_pct = self._trail_retracement(cfg)

    @staticmethod
    def _trail_retracement(cfg: SymbolStrategy) -> float:
        raw_r = getattr(cfg, "rev_trail_retracement_pct", None)
        if raw_r is not None:
            return max(0.0005, min(0.50, float(raw_r)))
        step = max(0.0001, float(cfg.grid_step_pct))
        if step <= 0.0065:
            return 0.0080
        return min(0.0100, max(0.0080, round(step * 1.25, 4)))

    def _compute_sig_params(self, cfg: SymbolStrategy) -> tuple:
        return (
            cfg.strategy_type,
            self.active_grid_mode,
            cfg.grid_side_mode,
            int(cfg.grid_levels),
            round(float(cfg.order_usdt), 4),
            round(float(cfg.grid_step_pct), 6),
            round(float(cfg.grid_range_pct), 6),
            round(float(cfg.grid_stop_loss_pct), 6),
            int(cfg.price_precision),
            str(getattr(cfg, "sl_trigger_px_type", "mark") or "mark"),
            str(getattr(cfg, "rev_l_pcts", "100,70,40,100,0") or "100,70,40,100,0").strip(),
            str(getattr(cfg, "rev_s_pcts", "40,40,40,40,40") or "40,40,40,40,40").strip(),
            round(float(getattr(cfg, "rev_c_pct", 100.0)), 2),
            round(float(getattr(cfg, "rev_tp_cooldown_min", 30.0)), 2),
            round(float(getattr(cfg, "rev_sl_cooldown_min", 120.0)), 2),
            int(getattr(cfg, "rev_trail_start_level", 2)),
            round(float(getattr(cfg, "rev_trail_retracement_pct", 0.0080)), 6),
            str(getattr(cfg, "rev_max_level_mode", "CAP_TP") or "CAP_TP"),
            int(getattr(cfg, "rev_breakeven_start_level", DEEP_DIP_BREAKEVEN_LEVEL) if getattr(cfg, "rev_breakeven_start_level", None) is not None else DEEP_DIP_BREAKEVEN_LEVEL),
            bool(getattr(cfg, "use_post_only_tp", True)),
        )

    def _update_regime_reason(self):
        if self.cycle_phase == "PENDING_RECONCILE":
            self.last_regime_reason = "多空震荡 · 周期平仓完成，正在对账确认交易所零持仓/零挂单"
        elif self.cycle_phase == "COOLDOWN":
            if self.restart_reason == "GLOBAL_SL_COOLDOWN":
                mins = round(self._sl_cooldown_ms / 60_000.0, 1)
                tag = f"全局止损冷却({mins:g}m)"
            else:
                mins = round(self._tp_cooldown_ms / 60_000.0, 1)
                tag = f"止盈重启冷却({mins:g}m)"
            self.last_regime_reason = f"多空震荡 · {tag}，冷却结束后拉最新价重锚"
        elif self.locked_mode == "LONG":
            if self.group_trail_active:
                if self.group_floor_price > 0:
                    self.last_regime_reason = (
                        f"多头模式(锁定) · L组移动止盈已激活 (回撤 {self.trail_retracement_pct*100:.2f}% · 均价 {self.group_vwap:g} / 保底 {self.group_floor_price:g})"
                    )
                else:
                    self.last_regime_reason = (
                        f"多头模式(锁定) · L组移动止盈待破保本位锁定 (均价 {self.group_vwap:g} · 当前维持全局止损 {self.global_sl_price:g})"
                    )
            elif self.deep_dip_breakeven_active:
                buf_str = f"{float(self.breakeven_buffer_pct or DEEP_DIP_BREAKEVEN_MIN_BUFFER_PCT) * 100:.2f}%"
                be_tag = f"S{self.breakeven_trigger_level}" if self.breakeven_trigger_level > 0 else "深跌档"
                self.last_regime_reason = (
                    f"多头模式(锁定) · 已触及{be_tag}激活全局保本 · 回升至 {self.full_tp_price:g} (持仓均价+{buf_str}) 全平止盈，下方震荡照常高抛低吸"
                )
            else:
                self.last_regime_reason = (
                    f"多头模式(锁定) · 底仓Q持仓 · C/S档震荡套利 · 上破L{self.trail_trigger_level}激活移动止盈({self.trail_retracement_pct*100:.2f}%)"
                )
        elif self.locked_mode == "SHORT":
            if self.group_trail_active:
                if self.group_floor_price > 0:
                    self.last_regime_reason = (
                        f"空头模式(锁定) · S组移动止盈已激活 (回撤 {self.trail_retracement_pct*100:.2f}% · 均价 {self.group_vwap:g} / 保底 {self.group_floor_price:g})"
                    )
                else:
                    self.last_regime_reason = (
                        f"空头模式(锁定) · S组移动止盈待破保本位锁定 (均价 {self.group_vwap:g} · 当前维持全局止损 {self.global_sl_price:g})"
                    )
            elif self.deep_dip_breakeven_active:
                buf_str = f"{float(self.breakeven_buffer_pct or DEEP_DIP_BREAKEVEN_MIN_BUFFER_PCT) * 100:.2f}%"
                be_tag = f"L{self.breakeven_trigger_level}" if self.breakeven_trigger_level > 0 else "深涨档"
                self.last_regime_reason = (
                    f"空头模式(锁定) · 已触及{be_tag}激活全局保本 · 回落至 {self.full_tp_price:g} (持仓均价-{buf_str}) 全平止盈，上方震荡照常高空低平"
                )
            else:
                self.last_regime_reason = (
                    f"空头模式(锁定) · 底仓Q'持仓 · C'/L档震荡套利 · 下破S{self.trail_trigger_level}激活移动止盈({self.trail_retracement_pct*100:.2f}%)"
                )
        else:
            self.last_regime_reason = "多空震荡（待锁定方向 · 涨破L1做多 / 跌破S1做空）"

    def _new_slot(
        self,
        slot_id: str,
        side: str,
        level_idx: int,
        role: str,
        trigger_price: float,
        tp_price: float,
        sl_price: float,
        order_usdt: float,
        weight_pct: float,
        sort_price: float,
        armed: bool = True,
        cd_u: float = 0.0,
        last_c: float = 0.0,
    ) -> dict:
        return {
            "slot_id": slot_id,
            "side": side,
            "level_idx": level_idx,
            "role": role,  # "BASE" | "OSC" | "PYRAMID"
            "grid_mode": "REVERSE_OSCILLATING",
            "trigger_price": trigger_price,
            "tp_price": tp_price,
            "base_tp_price": tp_price,
            "sl_price": sl_price,
            "sort_price": sort_price,
            "order_usdt": round(float(order_usdt), 2),
            "weight_pct": round(float(weight_pct), 1),
            "status": "IDLE",
            "armed": armed,
            "entry_price": 0.0,
            "filled_qty": 0.0,
            "contracts": 0.0,
            "ct_val": 1.0,
            "mgn_mode": "cross",
            "opened_mono_ms": 0.0,
            "opened_wall_ms": 0,
            "last_closed_mono": last_c,
            "cooldown_until_mono": cd_u,
            "maker_tp_touched_mono": 0.0,
            "cond_sl_touched_mono": 0.0,
        }

    def _build_levels(self, cfg: SymbolStrategy, preserve_cooldowns: bool = False):
        """Builds levels for current `locked_mode` (NONE, LONG, or SHORT)."""
        if self.center_price <= 0:
            return
        old_cooldowns = (
            {
                sid: (
                    float(lv.get("cooldown_until_mono") or 0.0),
                    float(lv.get("last_closed_mono") or 0.0),
                )
                for sid, lv in self.levels.items()
            }
            if preserve_cooldowns
            else {}
        )
        self._sync_cfg_scalars(cfg)
        prec = self._calc_prec(cfg)
        step = max(0.0001, float(cfg.grid_step_pct))
        sl_pct = max(0.002, float(cfg.grid_stop_loss_pct))
        n = max(1, int(cfg.grid_levels))
        base_usdt = float(cfg.order_usdt)
        c_px = round(self.center_price, prec)

        l_ratios = parse_level_pct_ratios(
            getattr(cfg, "rev_l_pcts", "100,70,40,100,0"),
            n,
            DEFAULT_TREND_PCT_LIST,
            min_first_pct=1.0,
        )
        s_ratios = parse_level_pct_ratios(
            getattr(cfg, "rev_s_pcts", "40,40,40,40,40"),
            n,
            DEFAULT_OSC_PCT_LIST,
            min_first_pct=0.0,
        )
        c_pct_val = max(0.0, min(1000.0, float(getattr(cfg, "rev_c_pct", 100.0) if getattr(cfg, "rev_c_pct", None) is not None else 100.0)))
        c_ratio = round(c_pct_val / 100.0, 6)
        cap_at_max = self._effective_cap_at_max(cfg)
        trig_lvl = self.trail_trigger_level

        l_px = {i: round(self.center_price * (1.0 + i * step), prec) for i in range(1, n + 1)}
        s_px = {i: round(self.center_price * max(0.05, 1.0 - i * step), prec) for i in range(1, n + 1)}

        long_global_sl = round(s_px[n] * max(0.05, 1.0 - sl_pct), prec)
        short_global_sl = round(l_px[n] * (1.0 + sl_pct), prec)

        new_levels: Dict[str, dict] = {}
        base_ratio = l_ratios[0]

        if self.locked_mode == "NONE":
            self.full_tp_price = 0.0
            self.global_sl_price = 0.0
            self.trail_trigger_price = 0.0
            self.group_trail_active = False
            self.deep_dip_breakeven_active = False
            self.breakeven_tp_price = 0.0
            self.group_vwap = 0.0
            self.group_floor_price = 0.0
            self.long_peak_price = 0.0
            self.short_trough_price = 0.0
            self.long_trail_stop_price = 0.0
            self.short_trail_stop_price = 0.0

            if cfg.grid_side_mode in ("LONG_SHORT", "LONG_ONLY"):
                cd_u, last_c = old_cooldowns.get("Q", (0.0, 0.0))
                new_levels["Q"] = self._new_slot(
                    slot_id="Q",
                    side="LONG",
                    level_idx=1,
                    role="BASE",
                    trigger_price=l_px[1],
                    tp_price=0.0,
                    sl_price=long_global_sl,
                    order_usdt=base_usdt * base_ratio,
                    weight_pct=base_ratio * 100.0,
                    sort_price=l_px[1],
                    armed=True,
                    cd_u=cd_u,
                    last_c=last_c,
                )
            if cfg.grid_side_mode in ("LONG_SHORT", "SHORT_ONLY"):
                cd_u, last_c = old_cooldowns.get("QS", (0.0, 0.0))
                new_levels["QS"] = self._new_slot(
                    slot_id="QS",
                    side="SHORT",
                    level_idx=1,
                    role="BASE",
                    trigger_price=s_px[1],
                    tp_price=0.0,
                    sl_price=short_global_sl,
                    order_usdt=base_usdt * base_ratio,
                    weight_pct=base_ratio * 100.0,
                    sort_price=s_px[1],
                    armed=True,
                    cd_u=cd_u,
                    last_c=last_c,
                )

        elif self.locked_mode == "LONG":
            self.full_tp_price = self._calc_effective_full_tp_price(cfg)
            self.global_sl_price = long_global_sl
            self.trail_trigger_price = l_px[trig_lvl]
            # Base slot Q (at L1, l_ratios[0], no fixed TP)
            cd_u, last_c = old_cooldowns.get("Q", (0.0, 0.0))
            new_levels["Q"] = self._new_slot(
                slot_id="Q",
                side="LONG",
                level_idx=1,
                role="BASE",
                trigger_price=l_px[1],
                tp_price=0.0,
                sl_price=long_global_sl,
                order_usdt=base_usdt * base_ratio,
                weight_pct=base_ratio * 100.0,
                sort_price=l_px[1],
                armed=False,
                cd_u=cd_u,
                last_c=last_c,
            )
            # Pyramid slots: L2..L_{n-1} when cap_at_max=True, or L2..L_n when uncapped TRAIL_ONLY!
            upper_pyr_end = n if cap_at_max else (n + 1)
            for i in range(2, upper_pyr_end):
                ratio = l_ratios[i - 1]
                if ratio <= 1e-6:
                    continue
                sid = f"L{i}"
                cd_u, last_c = old_cooldowns.get(sid, (0.0, 0.0))
                new_levels[sid] = self._new_slot(
                    slot_id=sid,
                    side="LONG",
                    level_idx=i,
                    role="PYRAMID",
                    trigger_price=l_px[i],
                    tp_price=0.0,
                    sl_price=long_global_sl,
                    order_usdt=base_usdt * ratio,
                    weight_pct=ratio * 100.0,
                    sort_price=l_px[i],
                    armed=True,
                    cd_u=cd_u,
                    last_c=last_c,
                )
            # Oscillation dip-buy slot C (buy at C, sell at L1)
            if c_ratio > 1e-6:
                cd_u, last_c = old_cooldowns.get("C", (0.0, 0.0))
                new_levels["C"] = self._new_slot(
                    slot_id="C",
                    side="LONG",
                    level_idx=0,
                    role="OSC",
                    trigger_price=c_px,
                    tp_price=l_px[1],
                    sl_price=long_global_sl,
                    order_usdt=base_usdt * c_ratio,
                    weight_pct=c_ratio * 100.0,
                    sort_price=c_px,
                    armed=True,
                    cd_u=cd_u,
                    last_c=last_c,
                )
            # Oscillation dip-buy slots S1..S_n (customizable s_ratios; sell at C / S_{i-1})
            for i in range(1, n + 1):
                osc_ratio = s_ratios[i - 1]
                if osc_ratio <= 1e-6:
                    continue
                sid = f"S{i}"
                sell_tp = c_px if i == 1 else s_px[i - 1]
                cd_u, last_c = old_cooldowns.get(sid, (0.0, 0.0))
                new_levels[sid] = self._new_slot(
                    slot_id=sid,
                    side="LONG",
                    level_idx=i,
                    role="OSC",
                    trigger_price=s_px[i],
                    tp_price=sell_tp,
                    sl_price=long_global_sl,
                    order_usdt=base_usdt * osc_ratio,
                    weight_pct=osc_ratio * 100.0,
                    sort_price=s_px[i],
                    armed=True,
                    cd_u=cd_u,
                    last_c=last_c,
                )

        elif self.locked_mode == "SHORT":
            self.full_tp_price = self._calc_effective_full_tp_price(cfg)
            self.global_sl_price = short_global_sl
            self.trail_trigger_price = s_px[trig_lvl]
            # Base slot QS (Q' at S1, l_ratios[0], no fixed TP)
            cd_u, last_c = old_cooldowns.get("QS", (0.0, 0.0))
            new_levels["QS"] = self._new_slot(
                slot_id="QS",
                side="SHORT",
                level_idx=1,
                role="BASE",
                trigger_price=s_px[1],
                tp_price=0.0,
                sl_price=short_global_sl,
                order_usdt=base_usdt * base_ratio,
                weight_pct=base_ratio * 100.0,
                sort_price=s_px[1],
                armed=False,
                cd_u=cd_u,
                last_c=last_c,
            )
            upper_pyr_end = n if cap_at_max else (n + 1)
            for i in range(2, upper_pyr_end):
                ratio = l_ratios[i - 1]
                if ratio <= 1e-6:
                    continue
                sid = f"S{i}"
                cd_u, last_c = old_cooldowns.get(sid, (0.0, 0.0))
                new_levels[sid] = self._new_slot(
                    slot_id=sid,
                    side="SHORT",
                    level_idx=i,
                    role="PYRAMID",
                    trigger_price=s_px[i],
                    tp_price=0.0,
                    sl_price=short_global_sl,
                    order_usdt=base_usdt * ratio,
                    weight_pct=ratio * 100.0,
                    sort_price=s_px[i],
                    armed=True,
                    cd_u=cd_u,
                    last_c=last_c,
                )
            if c_ratio > 1e-6:
                cd_u, last_c = old_cooldowns.get("CS", (0.0, 0.0))
                new_levels["CS"] = self._new_slot(
                    slot_id="CS",
                    side="SHORT",
                    level_idx=0,
                    role="OSC",
                    trigger_price=c_px,
                    tp_price=s_px[1],
                    sl_price=short_global_sl,
                    order_usdt=base_usdt * c_ratio,
                    weight_pct=c_ratio * 100.0,
                    sort_price=c_px,
                    armed=True,
                    cd_u=cd_u,
                    last_c=last_c,
                )
            for i in range(1, n + 1):
                osc_ratio = s_ratios[i - 1]
                if osc_ratio <= 1e-6:
                    continue
                sid = f"L{i}"
                cover_tp = c_px if i == 1 else l_px[i - 1]
                cd_u, last_c = old_cooldowns.get(sid, (0.0, 0.0))
                new_levels[sid] = self._new_slot(
                    slot_id=sid,
                    side="SHORT",
                    level_idx=i,
                    role="OSC",
                    trigger_price=l_px[i],
                    tp_price=cover_tp,
                    sl_price=short_global_sl,
                    order_usdt=base_usdt * osc_ratio,
                    weight_pct=osc_ratio * 100.0,
                    sort_price=l_px[i],
                    armed=True,
                    cd_u=cd_u,
                    last_c=last_c,
                )

        self.levels = new_levels
        self._update_regime_reason()

    def _lock_into_mode(self, mode: str, base_slot_id: str, base_snapshot: dict, cfg: SymbolStrategy):
        """Transitions from locked_mode == 'NONE' into 'LONG' or 'SHORT' preserving the filled base slot."""
        self.locked_mode = mode
        self._build_levels(cfg)
        if base_slot_id in self.levels:
            lv = self.levels[base_slot_id]
            for k in (
                "status",
                "armed",
                "entry_price",
                "filled_qty",
                "contracts",
                "ct_val",
                "mgn_mode",
                "opened_mono_ms",
                "opened_wall_ms",
                "maker_tp_order_id",
                "maker_tp_live",
                "cond_sl_algo_id",
                "cond_sl_live",
                "entry_fee_usdt",
                "recovered",
                "restored_from_state",
            ):
                if k in base_snapshot:
                    lv[k] = base_snapshot[k]
            lv["sl_price"] = self.global_sl_price
            lv["tp_price"] = 0.0
        self.full_tp_price = self._calc_effective_full_tp_price(cfg)
        self._update_regime_reason()

    def _calc_breakeven_buffer_pct(self, round_trip_fee: Optional[float] = None) -> float:
        """
        Dynamic global breakeven buffer:
        `max(round_trip_fee + 0.0008, 0.0018)` (~0.18%+), covering round-trip fees plus slippage cushion.
        """
        if round_trip_fee is not None and float(round_trip_fee) > 0:
            self._last_round_trip_fee = float(round_trip_fee)
        rt_fee = float(self._last_round_trip_fee or 0.0010)
        buf = max(rt_fee + DEEP_DIP_BREAKEVEN_SLIPPAGE_PAD_PCT, DEEP_DIP_BREAKEVEN_MIN_BUFFER_PCT)
        self.breakeven_buffer_pct = buf
        return buf

    def _open_slots_vwap(self, cfg: SymbolStrategy, roles: Optional[Tuple[str, ...]] = None) -> float:
        """Computes quantity-weighted average entry price across OPEN/EXITING same-side slots."""
        if self.locked_mode not in ("LONG", "SHORT"):
            return 0.0
        total_qty = 0.0
        weighted_sum = 0.0
        for lv in self.levels.values():
            if lv.get("status") not in ("OPEN", "EXITING") or lv.get("side") != self.locked_mode:
                continue
            if roles is not None and lv.get("role") not in roles:
                continue
            ep = float(lv.get("entry_price") or 0.0)
            if ep <= 0:
                continue
            q = float(lv.get("filled_qty") or 0.0)
            if q <= 0:
                q = max(1e-9, float(lv.get("order_usdt") or cfg.order_usdt) / max(1e-9, ep))
            total_qty += q
            weighted_sum += ep * q
        return (weighted_sum / total_qty) if total_qty > 0 else 0.0

    def _calc_breakeven_tp_price(self, cfg: SymbolStrategy, round_trip_fee: Optional[float] = None) -> float:
        """
        Computes the dynamic global breakeven exit target once deep-dip breakeven (S2 in LONG / L2 in SHORT)
        has been activated, anchored to the true quantity-weighted average cost (`surviving_open_vwap`) of
        same-side positions that remain open at the breakeven line (excluding deeper oscillation slots that
        will already take profit step-by-step at their own adjacent grid `base_tp_price` on the way back):
        - Example (LONG): Q=3, C=2 (tp=3), S1=1 (tp=2), S2=0 (tp=1) -> S2 exits at 1, S1 exits at 2, leaving
          `C + Q` with combined VWAP = 2.5 < Q(3), so global breakeven triggers at `2.5 * (1 + buf)` (< 3)!
        - LONG:  `surviving_open_vwap * (1 + max(rt_fee + 0.08%, 0.18%))` (fallback Q.entry / L1 if flat)
        - SHORT: `surviving_open_vwap * (1 - max(rt_fee + 0.08%, 0.18%))` (fallback QS.entry / S1 if flat)
        """
        if self.center_price <= 0 or self.locked_mode not in ("LONG", "SHORT"):
            return 0.0
        prec = self._calc_prec(cfg)
        step = max(0.0001, float(cfg.grid_step_pct))
        buf_pct = self._calc_breakeven_buffer_pct(round_trip_fee)

        candidates = []
        for lv in self.levels.values():
            if (
                lv.get("status") not in ("OPEN", "EXITING")
                or lv.get("side") != self.locked_mode
                or lv.get("legacy_closing_only")
            ):
                continue
            ep = float(lv.get("entry_price") or 0.0)
            if ep <= 0:
                continue
            q = float(lv.get("filled_qty") or 0.0)
            if q <= 0:
                q = max(1e-9, float(lv.get("order_usdt") or cfg.order_usdt) / max(1e-9, ep))
            base_tp = float(lv.get("base_tp_price") or 0.0)
            if base_tp <= 0 and lv.get("role") == "OSC":
                base_tp = float(lv.get("tp_price") or 0.0)
            candidates.append((lv, ep, q, base_tp))

        if self.locked_mode == "LONG":
            if candidates:
                surviving = list(candidates)
                be_px = 0.0
                for _ in range(len(candidates) + 1):
                    tot_q = sum(x[2] for x in surviving)
                    vwap = sum(x[1] * x[2] for x in surviving) / max(1e-9, tot_q)
                    be_px = round(vwap * (1.0 + buf_pct), prec)
                    if be_px <= vwap:
                        be_px = round(vwap + (10.0 ** (-prec)), prec)
                    nxt = [
                        x
                        for x in surviving
                        if x[0].get("role") != "OSC" or x[3] <= 0 or x[3] >= be_px - 1e-9
                    ]
                    if not nxt or len(nxt) == len(surviving):
                        break
                    surviving = nxt
                return be_px
            l1_px = round(self.center_price * (1.0 + step), prec)
            q_lv = self.levels.get("Q")
            q_entry = (
                float(q_lv.get("entry_price") or 0.0)
                if (q_lv and q_lv.get("status") in ("OPEN", "EXITING"))
                else 0.0
            )
            base_ref = q_entry if q_entry > 0 else l1_px
            be_px = round(base_ref * (1.0 + buf_pct), prec)
            if be_px <= base_ref:
                be_px = round(base_ref + (10.0 ** (-prec)), prec)
            return be_px

        if candidates:
            surviving = list(candidates)
            be_px = 0.0
            for _ in range(len(candidates) + 1):
                tot_q = sum(x[2] for x in surviving)
                vwap = sum(x[1] * x[2] for x in surviving) / max(1e-9, tot_q)
                be_px = round(vwap * max(0.05, 1.0 - buf_pct), prec)
                if be_px >= vwap:
                    be_px = round(max(10.0 ** (-prec), vwap - (10.0 ** (-prec))), prec)
                nxt = [
                    x
                    for x in surviving
                    if x[0].get("role") != "OSC" or x[3] <= 0 or x[3] <= be_px + 1e-9
                ]
                if not nxt or len(nxt) == len(surviving):
                    break
                surviving = nxt
            return be_px
        s1_px = round(self.center_price * max(0.05, 1.0 - step), prec)
        qs_lv = self.levels.get("QS")
        qs_entry = (
            float(qs_lv.get("entry_price") or 0.0)
            if (qs_lv and qs_lv.get("status") in ("OPEN", "EXITING"))
            else 0.0
        )
        base_ref = qs_entry if qs_entry > 0 else s1_px
        be_px = round(base_ref * max(0.05, 1.0 - buf_pct), prec)
        if be_px >= base_ref:
            be_px = round(max(10.0 ** (-prec), base_ref - (10.0 ** (-prec))), prec)
        return be_px

    def _calc_effective_full_tp_price(self, cfg: SymbolStrategy, round_trip_fee: Optional[float] = None) -> float:
        """
        Returns the active global full-close TP target:
        - If `deep_dip_breakeven_active` is True (after reaching S2 in LONG or L2 in SHORT),
          replaces the top-level L_N / S_N target with dynamic combined-VWAP breakeven (`all_open_vwap ± buf`).
        - Otherwise returns L_N / S_N when `CAP_TP` is enabled (floored/capped by open VWAP + fee buffer
          so shrinking levels/step or elevated fills can never trigger an underwater GRID_GROUP_TP),
          or 0.0 under `TRAIL_ONLY`.
        """
        if self.center_price <= 0 or self.locked_mode not in ("LONG", "SHORT"):
            self.breakeven_tp_price = 0.0
            return 0.0
        if self.deep_dip_breakeven_active:
            be_px = self._calc_breakeven_tp_price(cfg, round_trip_fee)
            self.breakeven_tp_price = be_px
            return be_px
        self.breakeven_tp_price = 0.0
        if not self._effective_cap_at_max(cfg):
            return 0.0
        prec = self._calc_prec(cfg)
        step = max(0.0001, float(cfg.grid_step_pct))
        n = max(1, int(cfg.grid_levels))
        all_vwap = self._open_slots_vwap(cfg)
        buf_pct = self._calc_breakeven_buffer_pct(round_trip_fee)
        if self.locked_mode == "LONG":
            raw_tp = round(self.center_price * (1.0 + n * step), prec)
            if all_vwap > 0:
                floor_px = round(all_vwap * (1.0 + buf_pct), prec)
                if floor_px <= all_vwap:
                    floor_px = round(all_vwap + (10.0 ** (-prec)), prec)
                return max(raw_tp, floor_px)
            return raw_tp
        raw_tp = round(self.center_price * max(0.05, 1.0 - n * step), prec)
        if all_vwap > 0:
            ceil_px = round(all_vwap * max(0.05, 1.0 - buf_pct), prec)
            if ceil_px >= all_vwap:
                ceil_px = round(max(10.0 ** (-prec), all_vwap - (10.0 ** (-prec))), prec)
            return min(raw_tp, ceil_px)
        return raw_tp

    def _sync_breakeven_slot_tps(
        self,
        cfg: SymbolStrategy,
        bid: float = 0.0,
        ask: float = 0.0,
        now_m: float = 0.0,
    ):
        """
        Synchronizes `tp_price` and Post-Only Maker TP placement/replacement flags across OPEN same-side
        slots when `deep_dip_breakeven_active` is latched:
        - Base slot (`Q` / `QS`) sets `tp_price = full_tp_price`.
        - Oscillation slots (`C`, `S1..S_N` / `CS`, `L1..L_N`) keep their adjacent grid `base_tp_price`
          while below/above `full_tp_price` (so `S2 -> S1` and `S1 -> C` take profit step-by-step),
          and cap `tp_price` to `full_tp_price` once `full_tp_price` sits inside their target (e.g. `C + Q`
          combined cost + buffer < `L1`).
        """
        if not self.deep_dip_breakeven_active or self.full_tp_price <= 0 or self.locked_mode not in ("LONG", "SHORT"):
            return
        if now_m <= 0:
            now_m = mono_ms()
        is_long = self.locked_mode == "LONG"
        for lv in self.levels.values():
            if lv.get("side") != self.locked_mode or lv.get("legacy_closing_only"):
                continue
            role = str(lv.get("role") or "")
            if role == "BASE":
                target_tp = self.full_tp_price
            elif role == "OSC":
                base_tp = float(lv.get("base_tp_price") or lv.get("tp_price") or 0.0)
                if is_long:
                    target_tp = min(base_tp, self.full_tp_price) if base_tp > 0 else self.full_tp_price
                else:
                    target_tp = max(base_tp, self.full_tp_price) if base_tp > 0 else self.full_tp_price
            else:
                continue

            prev_tp = float(lv.get("maker_tp_placed_price") or lv.get("tp_price") or 0.0)
            lv["tp_price"] = target_tp
            if lv.get("status") != "OPEN":
                continue
            maker_side_ok = (bid <= 0 or bid < target_tp) if is_long else (ask <= 0 or ask > target_tp)
            retry_ok = now_m >= float(lv.get("maker_tp_retry_until_mono") or 0.0)
            if cfg.use_post_only_tp and not lv.get("maker_tp_live") and maker_side_ok and retry_ok:
                lv["tp_needs_place"] = True
            elif (
                cfg.use_post_only_tp
                and lv.get("maker_tp_live")
                and prev_tp > 0
                and abs(prev_tp - target_tp) > 1e-9
                and maker_side_ok
                and retry_ok
            ):
                lv["tp_needs_replace"] = True
            elif lv.get("maker_tp_live") and float(lv.get("maker_tp_touched_mono") or 0.0) > 0.0:
                if (is_long and bid > 0 and bid < target_tp * 0.9995) or (
                    not is_long and ask > 0 and ask > target_tp * 1.0005
                ):
                    lv["maker_tp_touched_mono"] = 0.0

    def _activate_deep_dip_breakeven(self, cfg: SymbolStrategy, round_trip_fee: Optional[float] = None):
        """Latches deep-dip global breakeven mode when price reaches configured S_k (LONG) or L_k (SHORT) and syncs Maker TPs."""
        if self.deep_dip_breakeven_active or self.group_trail_active or self.locked_mode not in ("LONG", "SHORT"):
            return
        self.deep_dip_breakeven_active = True
        self.full_tp_price = self._calc_effective_full_tp_price(cfg, round_trip_fee)
        self._sync_breakeven_slot_tps(cfg)
        prec = self._calc_prec(cfg)
        buf_str = f"{self.breakeven_buffer_pct * 100:.2f}%"
        be_lvl = self.breakeven_trigger_level or DEEP_DIP_BREAKEVEN_LEVEL
        if self.locked_mode == "LONG":
            self._pending_regime_log = (
                f"[多空震荡全局保本激活] {self.symbol} 多头模式触及S{be_lvl}，已激活全局保本止盈目标 → "
                f"{self.full_tp_price:.{prec}f} (在途持仓均价+{buf_str})，下方震荡槽逐格平仓后回升至综合成本线即全平冷却"
            )
        else:
            self._pending_regime_log = (
                f"[多空震荡全局保本激活] {self.symbol} 空头模式触及L{be_lvl}，已激活全局保本止盈目标 → "
                f"{self.full_tp_price:.{prec}f} (在途持仓均价-{buf_str})，上方震荡槽逐格平仓后回落至综合成本线即全平冷却"
            )
        self._update_regime_reason()

    def _deactivate_deep_dip_breakeven(self, cfg: SymbolStrategy):
        """Reverts global breakeven TP back to normal step-by-step oscillation TPs and base-slot global SL."""
        if not self.deep_dip_breakeven_active:
            return
        self.deep_dip_breakeven_active = False
        self.breakeven_tp_price = 0.0
        for lv in self.levels.values():
            if lv.get("side") != self.locked_mode or lv.get("legacy_closing_only"):
                continue
            role = str(lv.get("role") or "")
            if role == "BASE":
                lv["tp_price"] = 0.0
                lv.pop("tp_needs_place", None)
                lv.pop("tp_needs_replace", None)
                if lv.get("status") == "OPEN" and lv.get("maker_tp_live"):
                    lv["tp_needs_cancel_to_sl"] = True
            elif role == "OSC":
                base_tp = float(lv.get("base_tp_price") or lv.get("tp_price") or 0.0)
                if base_tp > 0:
                    prev_tp = float(lv.get("maker_tp_placed_price") or lv.get("tp_price") or 0.0)
                    lv["tp_price"] = base_tp
                    if lv.get("status") == "OPEN" and lv.get("maker_tp_live") and abs(prev_tp - base_tp) > 1e-9:
                        lv["tp_needs_replace"] = True
        self.full_tp_price = self._calc_effective_full_tp_price(cfg, self._last_round_trip_fee)
        self._update_regime_reason()

    def _group_open_slots(self) -> List[dict]:
        """Returns all OPEN slots belonging to the trend group (Q + L2..L_{N-1} in LONG, QS + S2..S_{N-1} in SHORT)."""
        if self.locked_mode not in ("LONG", "SHORT"):
            return []
        return [
            lv
            for lv in self.levels.values()
            if lv["status"] == "OPEN"
            and lv["side"] == self.locked_mode
            and lv.get("role") in ("BASE", "PYRAMID")
            and float(lv.get("entry_price") or 0.0) > 0
        ]

    def _recompute_group_trailing(self, cfg: SymbolStrategy, round_trip_fee: float, ref_price: float = 0.0):
        """
        Recomputes group weighted-average cost (VWAP), monotonic breakeven floor, and monotonic trailing stop.
        - LONG mode:  floor = max(prev_floor, vwap * (1 + rt_fee))
                      trail = max(prev_trail, floor, peak * (1 - retracement))
        - SHORT mode: floor = min(prev_floor, vwap * (1 - rt_fee))
                      trail = min(prev_trail, floor, trough * (1 + retracement))
        """
        group_slots = self._group_open_slots()
        if not group_slots:
            return
        prec = self._calc_prec(cfg)
        rt_fee = max(0.0004, float(round_trip_fee))
        retr = self._trail_retracement(cfg)

        total_qty = 0.0
        weighted_sum = 0.0
        for lv in group_slots:
            q = float(lv.get("filled_qty") or 0.0)
            ep = float(lv.get("entry_price") or 0.0)
            if q <= 0:
                q = max(1e-9, float(lv.get("order_usdt") or cfg.order_usdt) / max(1e-9, ep))
            total_qty += q
            weighted_sum += ep * q
        if total_qty <= 0:
            return

        vwap = weighted_sum / total_qty
        self.group_vwap = round(vwap, prec)

        if not self.group_trail_active:
            return

        if self.locked_mode == "LONG":
            max_entry = max(float(lv.get("entry_price") or 0.0) for lv in group_slots)
            headroom_pct = max(0.0, (max_entry - vwap) / max(1e-12, vwap))
            slip_buf = min(0.0010, max(0.0005, headroom_pct * 0.35)) if headroom_pct > rt_fee + 0.0006 else 0.0004
            raw_floor = round(vwap * (1.0 + rt_fee + slip_buf), prec)
            # Use exitable market price (bid via ref_price) when available so wide-spread ask fills
            # (e.g. stock perps) never prematurely lock floor above the live bid & trigger instant SL breach!
            peak_ref = ref_price if ref_price > 0 else max_entry
            self.long_peak_price = max(self.long_peak_price, peak_ref)
            # Anti-suicide guard: under inverted/custom weights, L1 trigger, or tight multi-slot fills,
            # only lock raw_floor once peak has genuinely cleared raw_floor with a breathing buffer.
            min_clear = raw_floor * (1.0 + min(0.0015, retr * 0.25))
            if self.long_peak_price >= min_clear:
                self.group_floor_price = max(self.group_floor_price, raw_floor) if self.group_floor_price > 0 else raw_floor
            elif self.group_floor_price > 0 and self.group_floor_price < raw_floor - 1e-9:
                # Equal/heavy pyramid leg raised combined raw_floor above earlier subset's locked floor before
                # peak cleared min_clear -> disarm stale underwater floor & revert sibling SLs to global_sl_price!
                self.group_floor_price = 0.0
            # HARD INVARIANT: Never arm a trailing TP stop until group_floor_price (> VWAP) is locked;
            # otherwise peak*(1-retr) can lie BELOW VWAP/entry, turning trailing TP into a tight losing SL!
            if self.group_floor_price <= 0:
                self.long_trail_stop_price = 0.0
                self._trail_retracement_widened = False
                if self.global_sl_price > 0:
                    for lv in group_slots:
                        cur_sl = float(lv.get("sl_price") or 0.0)
                        if cur_sl > 0 and abs(cur_sl - self.global_sl_price) > 1e-9:
                            lv["sl_price"] = self.global_sl_price
                            if lv.get("cond_sl_live"):
                                lv["sl_needs_amend"] = True
                self._update_regime_reason()
                return
            raw_trail = round(self.long_peak_price * (1.0 - retr), prec)
            cand_trail = max(self.group_floor_price, raw_trail)
            self.long_trail_stop_price = (
                cand_trail
                if (self.long_trail_stop_price <= 0 or getattr(self, "_trail_retracement_widened", False))
                else max(self.long_trail_stop_price, cand_trail)
            )
            self._trail_retracement_widened = False
            # Sync ALL group slots' SL atomically to the exact same trail stop price so no slot ever
            # hangs tighter/looser than its siblings on OKX (still throttled on >=0.20% step-up when aligned).
            target_sl = self.long_trail_stop_price
            can_place = (target_sl > 0) and (ref_price <= 0 or ref_price >= target_sl * 1.0008)
            existing_sls = [float(lv.get("sl_price") or 0.0) for lv in group_slots]
            valid_sls = [sl for sl in existing_sls if sl > 0]
            min_cur_sl = min(valid_sls) if valid_sls else 0.0
            max_cur_sl = max(valid_sls) if valid_sls else 0.0
            any_below_floor = any(
                sl <= 0 or (self.group_floor_price > 0 and sl < self.group_floor_price - 1e-9)
                for sl in existing_sls
            )
            any_drift = bool(len(valid_sls) >= 2 and (max_cur_sl - min_cur_sl) > 1e-9)
            step_up = bool(min_cur_sl > 0 and target_sl >= min_cur_sl * 1.0020)
            retr_changed = bool(getattr(self, "_trail_retracement_changed", False))
            if can_place and (any_below_floor or any_drift or step_up or retr_changed):
                self._trail_retracement_changed = False
                for lv in group_slots:
                    cur_sl = float(lv.get("sl_price") or 0.0)
                    if abs(cur_sl - target_sl) > 1e-9:
                        lv["sl_price"] = target_sl
                        lv["sl_needs_amend"] = True
        elif self.locked_mode == "SHORT":
            min_entry = min(float(lv.get("entry_price") or 0.0) for lv in group_slots)
            headroom_pct = max(0.0, (vwap - min_entry) / max(1e-12, vwap))
            slip_buf = min(0.0010, max(0.0005, headroom_pct * 0.35)) if headroom_pct > rt_fee + 0.0006 else 0.0004
            raw_floor = round(vwap * max(0.05, 1.0 - rt_fee - slip_buf), prec)
            # Use exitable market price (ask via ref_price) when available so wide-spread bid fills
            # (e.g. PYPL/NET stock perps) never prematurely lock floor below live ask & trigger 118ms breach!
            trough_ref = ref_price if ref_price > 0 else min_entry
            trough_cands = [p for p in (self.short_trough_price, trough_ref) if p > 0]
            self.short_trough_price = min(trough_cands) if trough_cands else 0.0
            max_clear = raw_floor * max(0.05, 1.0 - min(0.0015, retr * 0.25))
            if 0 < self.short_trough_price <= max_clear:
                self.group_floor_price = min(self.group_floor_price, raw_floor) if self.group_floor_price > 0 else raw_floor
            elif self.group_floor_price > 0 and self.group_floor_price > raw_floor + 1e-9:
                # Equal/heavy pyramid leg lowered combined raw_floor below earlier subset's locked floor before
                # trough cleared max_clear -> disarm stale underwater floor & revert sibling SLs to global_sl_price!
                self.group_floor_price = 0.0
            # HARD INVARIANT: Never arm a trailing TP stop until group_floor_price (< VWAP) is locked;
            # otherwise trough*(1+retr) can lie ABOVE VWAP/entry, turning trailing TP into a tight losing SL!
            if self.group_floor_price <= 0:
                self.short_trail_stop_price = 0.0
                self._trail_retracement_widened = False
                if self.global_sl_price > 0:
                    for lv in group_slots:
                        cur_sl = float(lv.get("sl_price") or 0.0)
                        if cur_sl > 0 and abs(cur_sl - self.global_sl_price) > 1e-9:
                            lv["sl_price"] = self.global_sl_price
                            if lv.get("cond_sl_live"):
                                lv["sl_needs_amend"] = True
                self._update_regime_reason()
                return
            raw_trail = round(self.short_trough_price * (1.0 + retr), prec)
            cand_trail = min(self.group_floor_price, raw_trail)
            self.short_trail_stop_price = (
                cand_trail
                if (self.short_trail_stop_price <= 0 or getattr(self, "_trail_retracement_widened", False))
                else min(self.short_trail_stop_price, cand_trail)
            )
            self._trail_retracement_widened = False
            target_sl = self.short_trail_stop_price
            can_place = (target_sl > 0) and (ref_price <= 0 or ref_price <= target_sl * 0.9992)
            existing_sls = [float(lv.get("sl_price") or 0.0) for lv in group_slots]
            valid_sls = [sl for sl in existing_sls if sl > 0]
            min_cur_sl = min(valid_sls) if valid_sls else 0.0
            max_cur_sl = max(valid_sls) if valid_sls else 0.0
            any_above_floor = any(
                sl <= 0 or (self.group_floor_price > 0 and sl > self.group_floor_price + 1e-9)
                for sl in existing_sls
            )
            any_drift = bool(len(valid_sls) >= 2 and (max_cur_sl - min_cur_sl) > 1e-9)
            step_down = bool(max_cur_sl > 0 and target_sl <= max_cur_sl * 0.9980)
            retr_changed = bool(getattr(self, "_trail_retracement_changed", False))
            if can_place and (any_above_floor or any_drift or step_down or retr_changed):
                self._trail_retracement_changed = False
                for lv in group_slots:
                    cur_sl = float(lv.get("sl_price") or 0.0)
                    if abs(cur_sl - target_sl) > 1e-9:
                        lv["sl_price"] = target_sl
                        lv["sl_needs_amend"] = True

        self._update_regime_reason()

    def _begin_post_cycle_restart(self, now_m: float, is_global_sl: bool):
        """Transitions a completed locked cycle into reconcile + cooldown before re-anchoring to NONE."""
        if self.locked_mode == "NONE":
            return
        self._last_cycle_ended_by_sl = bool(is_global_sl)
        cd_ms = self._sl_cooldown_ms if is_global_sl else self._tp_cooldown_ms
        self._cooldown_started_mono = now_m
        self.restart_cooldown_until_mono = now_m + cd_ms
        self.restart_reason = "GLOBAL_SL_COOLDOWN" if is_global_sl else "TP_COOLDOWN"
        if is_global_sl:
            self._post_sl_cooldown_until_mono = now_m + cd_ms
        self.cycle_phase = "PENDING_RECONCILE"
        self.needs_flat_reconcile = True
        self.reconcile_verified = False
        self.group_trail_active = False
        self.deep_dip_breakeven_active = False
        self.breakeven_tp_price = 0.0
        self.group_vwap = 0.0
        self.group_floor_price = 0.0
        self.long_peak_price = 0.0
        self.short_trough_price = 0.0
        self.long_trail_stop_price = 0.0
        self.short_trail_stop_price = 0.0
        self._update_regime_reason()

    # ---------------- Strategy lifecycle contract ----------------

    def _refresh_idle_levels_in_locked_mode(self, cfg: SymbolStrategy, step_changed: bool = False):
        """
        Rebuilds ONLY still-IDLE template levels when user edits parameters (`order_usdt`, `grid_levels`,
        `grid_step_pct`, `rev_l_pcts`, `rev_s_pcts`, `rev_c_pct`, `rev_max_level_mode`) mid-cycle while
        holding open positions — preserving every non-IDLE (`OPEN`/`ENTERING`/`EXITING`) slot's position
        fields while syncing OPEN OSC `tp_price` safely when `grid_step_pct` changes.
        """
        if self.center_price <= 0 or self.locked_mode not in ("LONG", "SHORT"):
            return
        prev_levels = dict(self.levels)
        self._build_levels(cfg, preserve_cooldowns=True)
        prec = self._calc_prec(cfg)
        step = max(0.0001, float(cfg.grid_step_pct))
        rt_fee = max(0.0004, float(self._last_round_trip_fee or 0.0010))
        for sid, old_lv in prev_levels.items():
            if old_lv.get("status") != "IDLE":
                new_tmpl = self.levels.get(sid)
                if new_tmpl and float(new_tmpl.get("base_tp_price") or 0.0) > 0:
                    old_lv["base_tp_price"] = float(new_tmpl["base_tp_price"])
                self.levels[sid] = old_lv
                if (
                    step_changed
                    and old_lv.get("status") == "OPEN"
                    and old_lv.get("role") == "OSC"
                    and not old_lv.get("legacy_closing_only")
                ):
                    ep = float(old_lv.get("entry_price") or 0.0)
                    old_tp = float(old_lv.get("tp_price") or 0.0)
                    if ep > 0:
                        if old_lv.get("side") == "LONG":
                            min_safe_tp = round(ep * (1.0 + rt_fee + 0.0008), prec)
                            tmpl_tp = float(new_tmpl.get("tp_price") or 0.0) if new_tmpl else 0.0
                            new_tp = (
                                tmpl_tp
                                if tmpl_tp >= min_safe_tp
                                else round(ep * (1.0 + max(step, rt_fee + 0.0008)), prec)
                            )
                            if new_tp <= ep:
                                new_tp = round(ep + (10.0 ** (-prec)), prec)
                        else:
                            max_safe_tp = round(ep * max(0.05, 1.0 - rt_fee - 0.0008), prec)
                            tmpl_tp = float(new_tmpl.get("tp_price") or 0.0) if new_tmpl else 0.0
                            new_tp = (
                                tmpl_tp
                                if (0 < tmpl_tp <= max_safe_tp)
                                else round(ep * max(0.05, 1.0 - max(step, rt_fee + 0.0008)), prec)
                            )
                            if new_tp >= ep:
                                new_tp = round(max(10.0 ** (-prec), ep - (10.0 ** (-prec))), prec)
                        old_lv["base_tp_price"] = new_tp
                        if abs(new_tp - old_tp) > 1e-9:
                            old_lv["tp_price"] = new_tp
                            if old_lv.get("maker_tp_live"):
                                old_lv["tp_needs_replace"] = True
            elif sid in self.levels:
                self.levels[sid]["armed"] = bool(old_lv.get("armed", True))
        self.full_tp_price = self._calc_effective_full_tp_price(cfg, self._last_round_trip_fee)
        if self.deep_dip_breakeven_active and self.full_tp_price > 0:
            self._sync_breakeven_slot_tps(cfg)
        self._update_regime_reason()

    def sync_config(self, cfg: SymbolStrategy, current_mid: float = 0.0, bbw_info: Optional[dict] = None):
        self.active_grid_mode = "REVERSE_OSCILLATING"
        self._sync_cfg_scalars(cfg)
        sig_params = self._compute_sig_params(cfg)
        cur_sl_trig = str(getattr(cfg, "sl_trigger_px_type", "mark") or "mark")
        cur_po_tp = bool(getattr(cfg, "use_post_only_tp", True))
        cur_step = round(float(cfg.grid_step_pct), 6)
        cur_retr = self._trail_retracement(cfg)

        if self.center_price <= 0 and current_mid > 0:
            self.center_price = current_mid
            self.locked_mode = "NONE"
            self.cycle_phase = "ACTIVE"
            self._build_levels(cfg)
            self._last_sl_trigger_px_type = cur_sl_trig
            self._last_use_post_only_tp = cur_po_tp
            self._last_step_pct = cur_step
            self._last_trail_retracement_pct = cur_retr
            self._last_breakeven_trigger_level = self.breakeven_trigger_level
            self._last_user_sig_params = sig_params
            self._last_sig_params = sig_params
            return

        if not self._has_active_slots() and self.locked_mode == "NONE" and sig_params != self._last_sig_params:
            step_now = max(0.0001, float(cfg.grid_step_pct))
            if (
                current_mid > 0
                and self.center_price > 0
                and abs(current_mid - self.center_price) / self.center_price >= step_now * 1.5
            ):
                self.center_price = current_mid
            if self.center_price > 0:
                self._build_levels(cfg)
            self._last_sl_trigger_px_type = cur_sl_trig
            self._last_use_post_only_tp = cur_po_tp
            self._last_step_pct = cur_step
            self._last_trail_retracement_pct = cur_retr
            self._last_breakeven_trigger_level = self.breakeven_trigger_level
            self._last_user_sig_params = sig_params
            self._last_sig_params = sig_params
            self.clear_cooldowns()
        elif (
            not self._has_active_slots()
            and self.cycle_phase in ("PENDING_RECONCILE", "COOLDOWN")
            and sig_params != self._last_sig_params
        ):
            # Immediately apply updated cooldown duration ONLY when user actually changed config parameters
            if self._cooldown_started_mono > 0:
                cd_ms = self._sl_cooldown_ms if self.restart_reason == "GLOBAL_SL_COOLDOWN" else self._tp_cooldown_ms
                self.restart_cooldown_until_mono = self._cooldown_started_mono + cd_ms
                if self.restart_reason == "GLOBAL_SL_COOLDOWN":
                    self._post_sl_cooldown_until_mono = self._cooldown_started_mono + cd_ms
            self._last_sl_trigger_px_type = cur_sl_trig
            self._last_use_post_only_tp = cur_po_tp
            self._last_step_pct = cur_step
            self._last_trail_retracement_pct = cur_retr
            self._last_breakeven_trigger_level = self.breakeven_trigger_level
            self._last_user_sig_params = sig_params
            self._last_sig_params = sig_params
            self._update_regime_reason()
        elif self._has_active_slots() and self.locked_mode in ("LONG", "SHORT"):
            if sig_params != self._last_sig_params:
                sl_trig_changed = bool(self._last_sl_trigger_px_type and cur_sl_trig != self._last_sl_trigger_px_type)
                step_changed = abs(cur_step - float(self._last_step_pct or 0.0)) > 1e-9
                po_tp_changed = (cur_po_tp != bool(self._last_use_post_only_tp))
                be_lvl = self.breakeven_trigger_level
                be_lvl_changed = (be_lvl != self._last_breakeven_trigger_level)
                if self.group_trail_active and abs(cur_retr - float(self._last_trail_retracement_pct or 0.0)) > 1e-7:
                    if cur_retr > float(self._last_trail_retracement_pct or 0.0) + 1e-7:
                        self._trail_retracement_widened = True
                    self._trail_retracement_changed = True
                # Refresh still-IDLE slots with new sizing/step/levels/mode while keeping all OPEN slots intact
                self._refresh_idle_levels_in_locked_mode(cfg, step_changed=step_changed)
                if not self.group_trail_active:
                    has_open_osc_at_or_beyond_be = be_lvl > 0 and any(
                        lv.get("status") == "OPEN"
                        and lv.get("role") == "OSC"
                        and int(lv.get("level_idx") or 0) >= be_lvl
                        for lv in self.levels.values()
                    )
                    if self.deep_dip_breakeven_active and (
                        be_lvl <= 0 or (be_lvl_changed and not has_open_osc_at_or_beyond_be)
                    ):
                        self._deactivate_deep_dip_breakeven(cfg)
                    elif not self.deep_dip_breakeven_active and has_open_osc_at_or_beyond_be:
                        self._activate_deep_dip_breakeven(cfg, self._last_round_trip_fee)
                if sl_trig_changed:
                    for lv in self.levels.values():
                        if lv.get("status") == "OPEN" and lv.get("cond_sl_live"):
                            lv["sl_trig_type_changed"] = True
                if po_tp_changed:
                    if not cur_po_tp:
                        for lv in self.levels.values():
                            if lv.get("status") == "OPEN" and lv.get("maker_tp_live"):
                                lv["tp_needs_cancel_to_sl"] = True
                                lv.pop("tp_needs_place", None)
                                lv.pop("tp_needs_replace", None)
                    else:
                        for sid, lv in self.levels.items():
                            if (
                                lv.get("status") == "OPEN"
                                and not lv.get("maker_tp_live")
                                and self.should_place_maker_tp_for_slot(sid, cfg)
                            ):
                                lv["tp_needs_place"] = True
                self._last_sl_trigger_px_type = cur_sl_trig
                self._last_use_post_only_tp = cur_po_tp
                self._last_step_pct = cur_step
                self._last_trail_retracement_pct = cur_retr
                self._last_breakeven_trigger_level = be_lvl
                self._last_user_sig_params = sig_params
                self._last_sig_params = sig_params
            else:
                # Keep scalar prices aligned even without full sig change (e.g. fee/precision refresh)
                prec = self._calc_prec(cfg)
                step = max(0.0001, float(cfg.grid_step_pct))
                sl_pct = max(0.002, float(cfg.grid_stop_loss_pct))
                n = max(1, int(cfg.grid_levels))
                trig_lvl = self.trail_trigger_level
                if self.locked_mode == "LONG":
                    sn = round(self.center_price * max(0.05, 1.0 - n * step), prec)
                    self.global_sl_price = round(sn * max(0.05, 1.0 - sl_pct), prec)
                    self.full_tp_price = self._calc_effective_full_tp_price(cfg)
                    self.trail_trigger_price = round(self.center_price * (1.0 + trig_lvl * step), prec)
                else:
                    ln = round(self.center_price * (1.0 + n * step), prec)
                    self.global_sl_price = round(ln * (1.0 + sl_pct), prec)
                    self.full_tp_price = self._calc_effective_full_tp_price(cfg)
                    self.trail_trigger_price = round(self.center_price * max(0.05, 1.0 - trig_lvl * step), prec)
                self._update_regime_reason()

    def recenter(self, new_center: float, cfg: SymbolStrategy, bbw_info: Optional[dict] = None) -> bool:
        if new_center <= 0 or self._has_active_slots():
            return False
        self.active_grid_mode = "REVERSE_OSCILLATING"
        self.center_price = new_center
        self.locked_mode = "NONE"
        self.deep_dip_breakeven_active = False
        self.breakeven_tp_price = 0.0
        self.cycle_phase = "ACTIVE"
        self.needs_flat_reconcile = False
        self.reconcile_verified = True
        self.restart_cooldown_until_mono = 0.0
        self.restart_reason = ""
        self._post_sl_cooldown_until_mono = 0.0
        self._build_levels(cfg)
        sig_params = self._compute_sig_params(cfg)
        self._last_sl_trigger_px_type = str(getattr(cfg, "sl_trigger_px_type", "mark") or "mark")
        self._last_use_post_only_tp = bool(getattr(cfg, "use_post_only_tp", True))
        self._last_step_pct = round(float(cfg.grid_step_pct), 6)
        self._last_trail_retracement_pct = self._trail_retracement(cfg)
        self._last_user_sig_params = sig_params
        self._last_sig_params = sig_params
        self._update_regime_reason()
        return True

    def evaluate_tick(
        self,
        bid: float,
        ask: float,
        mid: float,
        cfg: SymbolStrategy,
        is_net_mode: bool,
        allow_entries: bool = True,
        round_trip_fee: float = 0.0010,
        bbw_info: Optional[dict] = None,
        force_exit_all: bool = False,
        allow_recenter: bool = True,
    ) -> Tuple[List[dict], List[dict]]:
        if mid <= 0 or bid <= 0 or ask <= 0:
            return [], []

        if self.center_price <= 0 or not self.levels:
            self.active_grid_mode = "REVERSE_OSCILLATING"
            self.center_price = mid
            self.locked_mode = "NONE"
            self.cycle_phase = "ACTIVE"
            self._build_levels(cfg)
            sig_params = self._compute_sig_params(cfg)
            self._last_user_sig_params = sig_params
            self._last_sig_params = sig_params
            return [], []

        now_m = mono_ms()
        if force_exit_all:
            return [], self._evaluate_kill_switch_exits(bid, ask, now_m)

        self._sync_cfg_scalars(cfg)
        if round_trip_fee > 0:
            self._last_round_trip_fee = float(round_trip_fee)
        exits: List[dict] = []
        entries: List[dict] = []
        prec = self._calc_prec(cfg)
        step = max(0.0001, float(cfg.grid_step_pct))
        n = max(1, int(cfg.grid_levels))
        sl_pct = max(0.002, float(cfg.grid_stop_loss_pct))
        cap_at_max = self._effective_cap_at_max(cfg)
        trig_lvl = self.trail_trigger_level

        # Keep global_sl_price, trail_trigger_price & full_tp_price responsive to live user parameter edits
        if self.locked_mode == "LONG":
            s_n = round(self.center_price * max(0.05, 1.0 - n * step), prec)
            be_lvl = self.breakeven_trigger_level
            if (
                be_lvl > 0
                and not self.deep_dip_breakeven_active
                and not self.group_trail_active
                and self.cycle_phase == "ACTIVE"
                and self._has_active_slots()
                and n >= be_lvl
            ):
                be_trig_px = round(self.center_price * max(0.05, 1.0 - be_lvl * step), prec)
                if be_trig_px > 0 and ask <= be_trig_px:
                    self._activate_deep_dip_breakeven(cfg, round_trip_fee)
            self.full_tp_price = self._calc_effective_full_tp_price(cfg, round_trip_fee)
            if self.deep_dip_breakeven_active and self.full_tp_price > 0:
                self._sync_breakeven_slot_tps(cfg, bid=bid, ask=ask, now_m=now_m)
            elif cfg.use_post_only_tp:
                for lv_osc in self.levels.values():
                    if (
                        lv_osc.get("side") == "LONG"
                        and lv_osc.get("role") == "OSC"
                        and lv_osc.get("status") == "OPEN"
                        and not lv_osc.get("maker_tp_live")
                        and float(lv_osc.get("tp_price") or 0.0) > 0
                        and bid < float(lv_osc["tp_price"])
                        and now_m >= float(lv_osc.get("maker_tp_retry_until_mono") or 0.0)
                    ):
                        lv_osc["tp_needs_place"] = True
            self.trail_trigger_price = round(self.center_price * (1.0 + trig_lvl * step), prec)
            new_gsl = round(s_n * max(0.05, 1.0 - sl_pct), prec)
            self.global_sl_price = new_gsl
            for lv in self.levels.values():
                if lv["side"] != "LONG":
                    continue
                trig_changed = bool(lv.pop("sl_trig_type_changed", False))
                if lv.get("role") == "OSC" or not self.group_trail_active:
                    cur_lv_sl = float(lv.get("sl_price") or 0.0)
                    if abs(cur_lv_sl - new_gsl) > 1e-9 or trig_changed:
                        lv["sl_price"] = new_gsl
                        if (
                            lv["status"] == "OPEN"
                            and bid >= new_gsl * 1.0025
                            and not (lv.get("maker_tp_live") and not lv.get("cond_sl_live"))
                        ):
                            lv["sl_needs_amend"] = True
                elif trig_changed and lv["status"] == "OPEN" and lv.get("cond_sl_live"):
                    cur_lv_sl = float(lv.get("sl_price") or 0.0)
                    if cur_lv_sl > 0 and bid >= cur_lv_sl * 1.0008:
                        lv["sl_needs_amend"] = True
        elif self.locked_mode == "SHORT":
            l_n = round(self.center_price * (1.0 + n * step), prec)
            be_lvl = self.breakeven_trigger_level
            if (
                be_lvl > 0
                and not self.deep_dip_breakeven_active
                and not self.group_trail_active
                and self.cycle_phase == "ACTIVE"
                and self._has_active_slots()
                and n >= be_lvl
            ):
                be_trig_px = round(self.center_price * (1.0 + be_lvl * step), prec)
                if be_trig_px > 0 and bid >= be_trig_px:
                    self._activate_deep_dip_breakeven(cfg, round_trip_fee)
            self.full_tp_price = self._calc_effective_full_tp_price(cfg, round_trip_fee)
            if self.deep_dip_breakeven_active and self.full_tp_price > 0:
                self._sync_breakeven_slot_tps(cfg, bid=bid, ask=ask, now_m=now_m)
            elif cfg.use_post_only_tp:
                for lv_osc in self.levels.values():
                    if (
                        lv_osc.get("side") == "SHORT"
                        and lv_osc.get("role") == "OSC"
                        and lv_osc.get("status") == "OPEN"
                        and not lv_osc.get("maker_tp_live")
                        and float(lv_osc.get("tp_price") or 0.0) > 0
                        and ask > float(lv_osc["tp_price"])
                        and now_m >= float(lv_osc.get("maker_tp_retry_until_mono") or 0.0)
                    ):
                        lv_osc["tp_needs_place"] = True
            self.trail_trigger_price = round(self.center_price * max(0.05, 1.0 - trig_lvl * step), prec)
            new_gsl = round(l_n * (1.0 + sl_pct), prec)
            self.global_sl_price = new_gsl
            for lv in self.levels.values():
                if lv["side"] != "SHORT":
                    continue
                trig_changed = bool(lv.pop("sl_trig_type_changed", False))
                if lv.get("role") == "OSC" or not self.group_trail_active:
                    cur_lv_sl = float(lv.get("sl_price") or 0.0)
                    if abs(cur_lv_sl - new_gsl) > 1e-9 or trig_changed:
                        lv["sl_price"] = new_gsl
                        if (
                            lv["status"] == "OPEN"
                            and ask <= new_gsl * 0.9975
                            and not (lv.get("maker_tp_live") and not lv.get("cond_sl_live"))
                        ):
                            lv["sl_needs_amend"] = True
                elif trig_changed and lv["status"] == "OPEN" and lv.get("cond_sl_live"):
                    cur_lv_sl = float(lv.get("sl_price") or 0.0)
                    if cur_lv_sl > 0 and ask <= cur_lv_sl * 0.9992:
                        lv["sl_needs_amend"] = True

        # 0. Post-cycle reconcile & cooldown -> auto-reanchor to NONE once verified flat and cooldown elapsed
        if self.locked_mode in ("LONG", "SHORT") and not self._has_active_slots():
            if self.cycle_phase == "ACTIVE":
                self._begin_post_cycle_restart(now_m, is_global_sl=self._last_cycle_ended_by_sl)
            if not self.reconcile_verified or self.needs_flat_reconcile:
                return [], []
            if now_m < self.restart_cooldown_until_mono:
                return [], []
            # Cooldown expired & exchange confirmed 0 position + 0 orders -> re-anchor at live mid!
            self.center_price = mid
            self.locked_mode = "NONE"
            self.cycle_phase = "ACTIVE"
            self.restart_cooldown_until_mono = 0.0
            self.restart_reason = ""
            self._post_sl_cooldown_until_mono = 0.0
            self._last_cycle_ended_by_sl = False
            self._build_levels(cfg)
            sig_params = self._compute_sig_params(cfg)
            self._last_user_sig_params = sig_params
            self._last_sig_params = sig_params
            self._pending_regime_log = (
                f"[多空震荡重锚重启] {self.symbol} 对账零仓位且冷却结束，新中枢={mid:.{prec}f}，模式重置为待锁定(NONE)"
            )
            return [], []

        # 1. Evaluate Exits for OPEN slots (Global SL, L5/S5 Full TP, Group Trailing TP, Osc Scalp TP, C->Q Conversion)
        if self.locked_mode == "LONG":
            # 1a. Global Hard Stop-Loss (below S_N by global_sl_pct, e.g. ~92.15) -> close ALL LONG slots!
            if self.global_sl_price > 0 and bid <= self.global_sl_price:
                for lv in self.levels.values():
                    if lv["status"] != "OPEN" or lv["side"] != "LONG":
                        continue
                    if now_m < float(lv.get("exit_retry_until_mono") or 0.0):
                        continue
                    if self._should_fire_software_sl(lv, bid, self.global_sl_price, True, now_m):
                        lv["status"] = "EXITING"
                        lv["exiting_is_sl"] = True
                        exits.append({**lv, "exit_reason": "GRID_GLOBAL_SL", "target_price": bid})
                if exits:
                    return [], exits

            # 1b. Activate or update L-group trailing stop (supports both pyramid-fill activation AND price-crossing activation when L_k has 0% weight)
            q_open_now = bool(self.levels.get("Q") and self.levels["Q"]["status"] == "OPEN")
            osc_busy_now = any(
                lv.get("role") == "OSC" and lv["status"] in ("OPEN", "ENTERING", "EXITING")
                for lv in self.levels.values()
            )
            has_pending_pyr_at_or_below_trig = any(
                lv.get("role") == "PYRAMID"
                and (
                    lv["status"] == "ENTERING"
                    or (
                        lv["status"] == "IDLE"
                        and lv.get("armed", True)
                        and ask <= float(lv.get("trigger_price") or 0.0) * (1.0 + step * 0.75)
                    )
                )
                and int(lv.get("level_idx") or 0) <= trig_lvl
                for lv in self.levels.values()
            )
            has_open_pyr_at_or_above_trig = any(
                lv.get("role") == "PYRAMID"
                and lv["status"] == "OPEN"
                and int(lv.get("level_idx") or 0) >= trig_lvl
                for lv in self.levels.values()
            )
            grp_vwap_now = self._open_slots_vwap(cfg, roles=("BASE", "PYRAMID"))
            safe_mid_activate_long = (
                (has_open_pyr_at_or_above_trig or trig_lvl <= 1)
                and grp_vwap_now > 0
                and bid >= grp_vwap_now * (1.0 + max(0.0004, float(round_trip_fee)) + self.trail_retracement_pct + 0.0010)
            )
            if (
                not self.group_trail_active
                and not self.deep_dip_breakeven_active
                and q_open_now
                and not osc_busy_now
                and not has_pending_pyr_at_or_below_trig
                and ((self.trail_trigger_price > 0 and bid >= self.trail_trigger_price) or safe_mid_activate_long)
            ):
                self.group_trail_active = True
                self.long_peak_price = max(self.long_peak_price, bid)
            if self.group_trail_active:
                self._recompute_group_trailing(cfg, round_trip_fee, ref_price=bid)

            # 1c. Global Full Take-Profit: dynamic combined-VWAP+buf when deep-dip breakeven is active, else L_N under CAP_TP
            if self.full_tp_price > 0 and bid >= self.full_tp_price:
                tp_reason = "GRID_BREAKEVEN_TP" if self.deep_dip_breakeven_active else "GRID_GROUP_TP"
                waiting_on_be_maker = False
                for lv in self.levels.values():
                    if lv["status"] != "OPEN" or lv["side"] != "LONG":
                        continue
                    if now_m < float(lv.get("exit_retry_until_mono") or 0.0):
                        continue
                    placed_tp = float(lv.get("maker_tp_placed_price") or lv.get("tp_price") or 0.0)
                    if (
                        self.deep_dip_breakeven_active
                        and lv.get("maker_tp_live")
                        and 0.0 < placed_tp <= self.full_tp_price + 1e-9
                    ):
                        touched = float(lv.get("maker_tp_touched_mono") or 0.0)
                        if touched <= 0.0:
                            lv["maker_tp_touched_mono"] = now_m
                            touched = now_m
                        if (now_m - touched >= 4500.0) or (bid >= self.full_tp_price * 1.0025):
                            lv["status"] = "EXITING"
                            lv["exiting_is_sl"] = False
                            exits.append({**lv, "exit_reason": tp_reason, "target_price": bid})
                        else:
                            waiting_on_be_maker = True
                    else:
                        lv["status"] = "EXITING"
                        lv["exiting_is_sl"] = False
                        exits.append({**lv, "exit_reason": tp_reason, "target_price": bid})
                if exits:
                    return [], exits
                if waiting_on_be_maker:
                    return [], []

            # 1d. L-Group Trailing Stop Hit -> close 100% of ALL open LONG slots cleanly so cycle reconciles & cools down
            if (
                self.group_trail_active
                and self.group_floor_price > 0
                and self.long_trail_stop_price > 0
                and bid <= self.long_trail_stop_price
            ):
                for lv in self.levels.values():
                    if lv["status"] != "OPEN" or lv["side"] != "LONG":
                        continue
                    if now_m < float(lv.get("exit_retry_until_mono") or 0.0):
                        continue
                    lv["status"] = "EXITING"
                    lv["exiting_is_sl"] = False
                    exits.append({**lv, "exit_reason": "GRID_TRAIL_TP", "target_price": bid})
                if exits:
                    return [], exits

            # 1e. Individual Oscillation Scalp Exits (C, S1..S5) — each slot closes cleanly at its own tp_price!
            for lv in self.levels.values():
                if lv["status"] != "OPEN" or lv["side"] != "LONG" or lv.get("role") != "OSC":
                    continue
                if now_m < float(lv.get("exit_retry_until_mono") or 0.0):
                    continue
                tp_px = float(lv.get("tp_price") or 0.0)
                if tp_px <= 0 or bid < tp_px:
                    if lv.get("maker_tp_live") and float(lv.get("maker_tp_touched_mono") or 0.0) > 0.0 and bid < tp_px * 0.9995:
                        lv["maker_tp_touched_mono"] = 0.0
                    continue

                if lv.get("maker_tp_live"):
                    touched = float(lv.get("maker_tp_touched_mono") or 0.0)
                    if touched <= 0.0:
                        lv["maker_tp_touched_mono"] = now_m
                        touched = now_m
                    if (now_m - touched >= 4500.0) or (bid >= tp_px * 1.0025):
                        lv["status"] = "EXITING"
                        lv["exiting_is_sl"] = False
                        exits.append({**lv, "exit_reason": "GRID_TP", "target_price": bid})
                else:
                    lv["status"] = "EXITING"
                    lv["exiting_is_sl"] = False
                    exits.append({**lv, "exit_reason": "GRID_TP", "target_price": bid})

        elif self.locked_mode == "SHORT":
            # 1a. Global Hard Stop-Loss (above L_N by global_sl_pct, e.g. ~108.15) -> close ALL SHORT slots!
            if self.global_sl_price > 0 and ask >= self.global_sl_price:
                for lv in self.levels.values():
                    if lv["status"] != "OPEN" or lv["side"] != "SHORT":
                        continue
                    if now_m < float(lv.get("exit_retry_until_mono") or 0.0):
                        continue
                    if self._should_fire_software_sl(lv, ask, self.global_sl_price, False, now_m):
                        lv["status"] = "EXITING"
                        lv["exiting_is_sl"] = True
                        exits.append({**lv, "exit_reason": "GRID_GLOBAL_SL", "target_price": ask})
                if exits:
                    return [], exits

            # 1b. Activate or update S-group trailing stop
            qs_open_now = bool(self.levels.get("QS") and self.levels["QS"]["status"] == "OPEN")
            osc_busy_now = any(
                lv.get("role") == "OSC" and lv["status"] in ("OPEN", "ENTERING", "EXITING")
                for lv in self.levels.values()
            )
            has_pending_pyr_at_or_below_trig = any(
                lv.get("role") == "PYRAMID"
                and (
                    lv["status"] == "ENTERING"
                    or (
                        lv["status"] == "IDLE"
                        and lv.get("armed", True)
                        and bid >= float(lv.get("trigger_price") or 0.0) * max(0.05, 1.0 - step * 0.75)
                    )
                )
                and int(lv.get("level_idx") or 0) <= trig_lvl
                for lv in self.levels.values()
            )
            has_open_pyr_at_or_above_trig = any(
                lv.get("role") == "PYRAMID"
                and lv["status"] == "OPEN"
                and int(lv.get("level_idx") or 0) >= trig_lvl
                for lv in self.levels.values()
            )
            grp_vwap_now = self._open_slots_vwap(cfg, roles=("BASE", "PYRAMID"))
            safe_mid_activate_short = (
                (has_open_pyr_at_or_above_trig or trig_lvl <= 1)
                and grp_vwap_now > 0
                and ask <= grp_vwap_now * max(0.05, 1.0 - max(0.0004, float(round_trip_fee)) - self.trail_retracement_pct - 0.0010)
            )
            if (
                not self.group_trail_active
                and not self.deep_dip_breakeven_active
                and qs_open_now
                and not osc_busy_now
                and not has_pending_pyr_at_or_below_trig
                and ((self.trail_trigger_price > 0 and ask <= self.trail_trigger_price) or safe_mid_activate_short)
            ):
                self.group_trail_active = True
                self.short_trough_price = (
                    min(self.short_trough_price, ask) if self.short_trough_price > 0 else ask
                )
            if self.group_trail_active:
                self._recompute_group_trailing(cfg, round_trip_fee, ref_price=ask)

            # 1c. Global Full Take-Profit: dynamic combined-VWAP-buf when deep-dip breakeven is active, else S_N under CAP_TP
            if self.full_tp_price > 0 and ask <= self.full_tp_price:
                tp_reason = "GRID_BREAKEVEN_TP" if self.deep_dip_breakeven_active else "GRID_GROUP_TP"
                waiting_on_be_maker = False
                for lv in self.levels.values():
                    if lv["status"] != "OPEN" or lv["side"] != "SHORT":
                        continue
                    if now_m < float(lv.get("exit_retry_until_mono") or 0.0):
                        continue
                    placed_tp = float(lv.get("maker_tp_placed_price") or lv.get("tp_price") or 0.0)
                    if (
                        self.deep_dip_breakeven_active
                        and lv.get("maker_tp_live")
                        and placed_tp >= self.full_tp_price - 1e-9
                    ):
                        touched = float(lv.get("maker_tp_touched_mono") or 0.0)
                        if touched <= 0.0:
                            lv["maker_tp_touched_mono"] = now_m
                            touched = now_m
                        if (now_m - touched >= 4500.0) or (ask <= self.full_tp_price * 0.9975):
                            lv["status"] = "EXITING"
                            lv["exiting_is_sl"] = False
                            exits.append({**lv, "exit_reason": tp_reason, "target_price": ask})
                        else:
                            waiting_on_be_maker = True
                    else:
                        lv["status"] = "EXITING"
                        lv["exiting_is_sl"] = False
                        exits.append({**lv, "exit_reason": tp_reason, "target_price": ask})
                if exits:
                    return [], exits
                if waiting_on_be_maker:
                    return [], []

            # 1d. S-Group Trailing Stop Hit -> close 100% of ALL open SHORT slots cleanly
            if (
                self.group_trail_active
                and self.group_floor_price > 0
                and self.short_trail_stop_price > 0
                and ask >= self.short_trail_stop_price
            ):
                for lv in self.levels.values():
                    if lv["status"] != "OPEN" or lv["side"] != "SHORT":
                        continue
                    if now_m < float(lv.get("exit_retry_until_mono") or 0.0):
                        continue
                    lv["status"] = "EXITING"
                    lv["exiting_is_sl"] = False
                    exits.append({**lv, "exit_reason": "GRID_TRAIL_TP", "target_price": ask})
                if exits:
                    return [], exits

            # 1e. Individual Oscillation Scalp Exits (CS, L1..L5) — each slot closes cleanly at its own tp_price!
            for lv in self.levels.values():
                if lv["status"] != "OPEN" or lv["side"] != "SHORT" or lv.get("role") != "OSC":
                    continue
                if now_m < float(lv.get("exit_retry_until_mono") or 0.0):
                    continue
                tp_px = float(lv.get("tp_price") or 0.0)
                if tp_px <= 0 or ask > tp_px:
                    if lv.get("maker_tp_live") and float(lv.get("maker_tp_touched_mono") or 0.0) > 0.0 and ask > tp_px * 1.0005:
                        lv["maker_tp_touched_mono"] = 0.0
                    continue

                if lv.get("maker_tp_live"):
                    touched = float(lv.get("maker_tp_touched_mono") or 0.0)
                    if touched <= 0.0:
                        lv["maker_tp_touched_mono"] = now_m
                        touched = now_m
                    if (now_m - touched >= 4500.0) or (ask <= tp_px * 0.9975):
                        lv["status"] = "EXITING"
                        lv["exiting_is_sl"] = False
                        exits.append({**lv, "exit_reason": "GRID_TP", "target_price": ask})
                else:
                    lv["status"] = "EXITING"
                    lv["exiting_is_sl"] = False
                    exits.append({**lv, "exit_reason": "GRID_TP", "target_price": ask})

        # Also handle any legacy opposite-side restored slots safely until flat
        for lv in self.levels.values():
            if lv["status"] != "OPEN" or not lv.get("legacy_closing_only"):
                continue
            if now_m < float(lv.get("exit_retry_until_mono") or 0.0):
                continue
            tp_px = float(lv.get("tp_price") or 0.0)
            sl_px = float(lv.get("sl_price") or 0.0)
            if lv["side"] == "LONG":
                if tp_px > 0 and bid >= tp_px:
                    lv["status"] = "EXITING"
                    exits.append({**lv, "exit_reason": "GRID_TP", "target_price": bid})
                elif sl_px > 0 and bid <= sl_px:
                    lv["status"] = "EXITING"
                    lv["exiting_is_sl"] = True
                    exits.append({**lv, "exit_reason": "GRID_SL", "target_price": bid})
            else:
                if tp_px > 0 and ask <= tp_px:
                    lv["status"] = "EXITING"
                    exits.append({**lv, "exit_reason": "GRID_TP", "target_price": ask})
                elif sl_px > 0 and ask >= sl_px:
                    lv["status"] = "EXITING"
                    lv["exiting_is_sl"] = True
                    exits.append({**lv, "exit_reason": "GRID_SL", "target_price": ask})

        # 2. Idle Range Drift Auto-Recenter (ONLY when locked_mode == NONE, flat, and not in cooldown)
        if allow_recenter and self.locked_mode == "NONE" and not self._has_active_slots():
            eff_range = max(float(cfg.grid_range_pct), step * 1.15)
            if cap_at_max and n >= 2:
                # Close the [N*step, grid_range_pct] blind zone (e.g. +4.0%..+4.6%) so idle NONE grids
                # always re-anchor cleanly BEFORE price crosses the L_N / S_N full-TP boundary.
                eff_range = min(eff_range, max(step * 1.5, (n - 0.25) * step))
            drifted_out = (
                cfg.grid_recenter_enabled
                and now_m >= self._post_sl_cooldown_until_mono
                and now_m >= self.restart_cooldown_until_mono
                and self.center_price > 0
                and abs(mid - self.center_price) / self.center_price > eff_range
            )
            if drifted_out:
                self.center_price = mid
                self._build_levels(cfg)
                sig_params = self._compute_sig_params(cfg)
                self._last_user_sig_params = sig_params
                self._last_sig_params = sig_params
                return [], exits

        if (
            not allow_entries
            or self.cycle_phase != "ACTIVE"
            or now_m < self._post_sl_cooldown_until_mono
            or now_m < self.restart_cooldown_until_mono
            or bool(exits)
            or any(lv.get("status") == "EXITING" for lv in self.levels.values())
        ):
            return [], exits

        # 3. Re-arm disarmed IDLE slots when price returns >= 0.03% to their outer side
        for lv in self.levels.values():
            if lv["status"] != "IDLE" or lv.get("armed", True):
                continue
            t_px = float(lv.get("trigger_price") or 0.0)
            if t_px <= 0:
                continue
            role = str(lv.get("role") or "")
            if self.locked_mode == "LONG":
                if role == "OSC":
                    # Dip-buy slots (C, S1..S5) approach from ABOVE -> outer side is ABOVE trigger by +0.03%
                    if mid >= t_px * (1.0 + REARM_OUTER_BUF_PCT):
                        lv["armed"] = True
                elif role == "PYRAMID":
                    # Breakout-buy slots (L2..L4) approach from BELOW -> outer side is BELOW trigger by -0.03%
                    if mid <= t_px * max(0.05, 1.0 - REARM_OUTER_BUF_PCT):
                        lv["armed"] = True
            elif self.locked_mode == "SHORT":
                if role == "OSC":
                    # Bounce-short slots (CS, L1..L5) approach from BELOW -> outer side is BELOW trigger by -0.03%
                    if mid <= t_px * max(0.05, 1.0 - REARM_OUTER_BUF_PCT):
                        lv["armed"] = True
                elif role == "PYRAMID":
                    # Breakdown-short slots (S2..S4) approach from ABOVE -> outer side is ABOVE trigger by +0.03%
                    if mid >= t_px * (1.0 + REARM_OUTER_BUF_PCT):
                        lv["armed"] = True

        # Prevent concurrent in-flight entries
        if any(lv["status"] == "ENTERING" for lv in self.levels.values()):
            return [], exits

        # 4. Evaluate Entries
        if self.locked_mode == "NONE":
            # First break of L1 (upward -> LONG mode) or S1 (downward -> SHORT mode) locks direction!
            # Anti-chase guard: never chase initial Q/QS more than 0.45*step past L1/S1 (nor past L_N/S_N under CAP_TP).
            # If exposure queues or flash moves carried price past the chase band while idle, cleanly re-anchor C to mid
            # (when recentering is enabled) instead of filling Q/QS right on top of L2/S2!
            q_lv = self.levels.get("Q")
            qs_lv = self.levels.get("QS")
            rt_pad = max(float(round_trip_fee) * 2.0, step * 0.25)
            chase_band = step * 0.45
            q_trig = float(q_lv["trigger_price"]) if q_lv else 0.0
            qs_trig = float(qs_lv["trigger_price"]) if qs_lv else 0.0
            raw_max_long = q_trig * (1.0 + chase_band) if q_trig > 0 else float("inf")
            if cap_at_max and n >= 2:
                cap_max_long = round(self.center_price * (1.0 + n * step), prec) * max(0.05, 1.0 - rt_pad)
                max_long_entry = min(raw_max_long, cap_max_long)
            else:
                max_long_entry = raw_max_long
            raw_min_short = qs_trig * max(0.05, 1.0 - chase_band) if qs_trig > 0 else 0.0
            if cap_at_max and n >= 2:
                cap_min_short = round(self.center_price * max(0.05, 1.0 - n * step), prec) * (1.0 + rt_pad)
                min_short_entry = max(raw_min_short, cap_min_short)
            else:
                min_short_entry = raw_min_short

            chased_past_band = (
                (q_trig > 0 and ask > max_long_entry)
                or (qs_trig > 0 and bid < min_short_entry)
            )
            if chased_past_band:
                if allow_recenter and cfg.grid_recenter_enabled and not self._has_active_slots():
                    self.center_price = mid
                    self._build_levels(cfg)
                    sig_params = self._compute_sig_params(cfg)
                    self._last_user_sig_params = sig_params
                    self._last_sig_params = sig_params
                return entries, exits

            if (
                q_lv
                and q_lv["status"] == "IDLE"
                and q_lv.get("armed", True)
                and now_m >= self._slot_cooldown_until(q_lv)
                and q_trig <= ask <= max_long_entry
            ):
                q_lv["status"] = "ENTERING"
                res_px = round(ask * (1.0 + cfg.slippage_pct), prec)
                entries.append({**q_lv, "reservation_price": res_px, "trigger_exec_price": ask})
            elif (
                qs_lv
                and qs_lv["status"] == "IDLE"
                and qs_lv.get("armed", True)
                and now_m >= self._slot_cooldown_until(qs_lv)
                and min_short_entry <= bid <= qs_trig
            ):
                qs_lv["status"] = "ENTERING"
                res_px = round(bid * max(0.05, 1.0 - cfg.slippage_pct), prec)
                entries.append({**qs_lv, "reservation_price": res_px, "trigger_exec_price": bid})
            return entries, exits

        if self.locked_mode == "LONG":
            # 4a. Pyramid upward breakouts (L2..L_{N-1}) — only when Q is held and oscillation slots below are cleared
            q_open = bool(self.levels.get("Q") and self.levels["Q"]["status"] == "OPEN")
            osc_open = any(
                lv.get("role") == "OSC" and lv["status"] in ("OPEN", "ENTERING", "EXITING")
                for lv in self.levels.values()
            )
            rt_pad = max(float(round_trip_fee) * 2.0, step * 0.25)
            pyr_max_ask = (
                self.full_tp_price * max(0.05, 1.0 - rt_pad)
                if self.full_tp_price > 0
                else float("inf")
            )
            if q_open and not osc_open and not self.deep_dip_breakeven_active and ask < pyr_max_ask:
                pyr_cands = [
                    lv
                    for lv in self.levels.values()
                    if lv.get("role") == "PYRAMID"
                    and lv["status"] == "IDLE"
                    and lv.get("armed", True)
                    and now_m >= self._slot_cooldown_until(lv)
                    and float(lv["trigger_price"]) <= ask <= float(lv["trigger_price"]) * (1.0 + step * 0.75)
                ]
                if pyr_cands:
                    # Fill sequential pyramid levels from lowest crossed upward (L2 -> L3 -> L4)
                    chosen = min(pyr_cands, key=lambda x: int(x["level_idx"]))
                    chosen["status"] = "ENTERING"
                    res_px = round(ask * (1.0 + cfg.slippage_pct), prec)
                    entries.append({**chosen, "reservation_price": res_px, "trigger_exec_price": ask})
                    return entries, exits

            # 4b. Oscillation dip-buys (C, S1..S_N) — disabled once group trailing TP harvest phase is active!
            if not self.group_trail_active and (self.global_sl_price <= 0 or bid > self.global_sl_price):
                osc_cands = [
                    lv
                    for lv in self.levels.values()
                    if lv.get("role") == "OSC"
                    and lv["status"] == "IDLE"
                    and lv.get("armed", True)
                    and now_m >= self._slot_cooldown_until(lv)
                    and ask <= float(lv["trigger_price"])
                ]
                if osc_cands:
                    # Pick closest crossed level (lowest trigger_price <= ask) so gap drops fill at current grid line
                    chosen = min(osc_cands, key=lambda x: float(x["trigger_price"]))
                    chosen["status"] = "ENTERING"
                    res_px = round(ask * (1.0 + cfg.slippage_pct), prec)
                    entries.append({**chosen, "reservation_price": res_px, "trigger_exec_price": ask})
                    return entries, exits

        elif self.locked_mode == "SHORT":
            # 4a. Pyramid downward breakdowns (S2..S_{N-1}) — only when QS is held and oscillation slots above are cleared
            qs_open = bool(self.levels.get("QS") and self.levels["QS"]["status"] == "OPEN")
            osc_open = any(
                lv.get("role") == "OSC" and lv["status"] in ("OPEN", "ENTERING", "EXITING")
                for lv in self.levels.values()
            )
            rt_pad = max(float(round_trip_fee) * 2.0, step * 0.25)
            pyr_min_bid = (
                self.full_tp_price * (1.0 + rt_pad)
                if self.full_tp_price > 0
                else 0.0
            )
            if qs_open and not osc_open and not self.deep_dip_breakeven_active and bid > pyr_min_bid:
                pyr_cands = [
                    lv
                    for lv in self.levels.values()
                    if lv.get("role") == "PYRAMID"
                    and lv["status"] == "IDLE"
                    and lv.get("armed", True)
                    and now_m >= self._slot_cooldown_until(lv)
                    and float(lv["trigger_price"]) * max(0.05, 1.0 - step * 0.75) <= bid <= float(lv["trigger_price"])
                ]
                if pyr_cands:
                    chosen = min(pyr_cands, key=lambda x: int(x["level_idx"]))
                    chosen["status"] = "ENTERING"
                    res_px = round(bid * max(0.05, 1.0 - cfg.slippage_pct), prec)
                    entries.append({**chosen, "reservation_price": res_px, "trigger_exec_price": bid})
                    return entries, exits

            # 4b. Oscillation bounce-shorts (CS, L1..L_N) — disabled once group trailing TP harvest phase is active!
            if not self.group_trail_active and (self.global_sl_price <= 0 or ask < self.global_sl_price):
                osc_cands = [
                    lv
                    for lv in self.levels.values()
                    if lv.get("role") == "OSC"
                    and lv["status"] == "IDLE"
                    and lv.get("armed", True)
                    and now_m >= self._slot_cooldown_until(lv)
                    and bid >= float(lv["trigger_price"])
                ]
                if osc_cands:
                    # Pick closest crossed level (highest trigger_price <= bid)
                    chosen = max(osc_cands, key=lambda x: float(x["trigger_price"]))
                    chosen["status"] = "ENTERING"
                    res_px = round(bid * max(0.05, 1.0 - cfg.slippage_pct), prec)
                    entries.append({**chosen, "reservation_price": res_px, "trigger_exec_price": bid})
                    return entries, exits

        return entries, exits

    def mark_entry_filled(
        self,
        slot_id: str,
        entry_price: float,
        filled_qty: float,
        contracts: float,
        ct_val: float,
        cfg: SymbolStrategy,
        round_trip_fee: float,
        exit_ref_price: float = 0.0,
    ):
        lv = self.levels.get(slot_id)
        if not lv:
            return
        now_m = mono_ms()
        if round_trip_fee > 0:
            self._last_round_trip_fee = float(round_trip_fee)
        trail_ref_px = float(exit_ref_price) if float(exit_ref_price or 0.0) > 0 else float(entry_price)
        lv["status"] = "OPEN"
        lv["armed"] = False
        lv["entry_price"] = entry_price
        lv["filled_qty"] = filled_qty
        lv["contracts"] = contracts
        lv["ct_val"] = ct_val
        lv["opened_mono_ms"] = now_m
        lv["opened_wall_ms"] = int(time.time() * 1000)
        lv["maker_tp_touched_mono"] = 0.0
        lv["cond_sl_touched_mono"] = 0.0

        # Lock direction on initial Q (LONG) or QS (SHORT) fill!
        if self.locked_mode == "NONE" and slot_id in ("Q", "QS"):
            target_mode = "LONG" if slot_id == "Q" else "SHORT"
            self._lock_into_mode(target_mode, slot_id, dict(lv), cfg)
            if self.trail_trigger_level <= 1:
                self.group_trail_active = True
                if target_mode == "LONG":
                    self.long_peak_price = max(self.long_peak_price, trail_ref_px)
                else:
                    self.short_trough_price = (
                        min(self.short_trough_price, trail_ref_px) if self.short_trough_price > 0 else trail_ref_px
                    )
                self._recompute_group_trailing(cfg, round_trip_fee, ref_price=trail_ref_px)
                locked_lv = self.levels.get(slot_id)
                if locked_lv:
                    trail_px = self.long_trail_stop_price if target_mode == "LONG" else self.short_trail_stop_price
                    locked_lv["sl_price"] = trail_px or self.global_sl_price
            self._pending_regime_log = (
                f"[多空震荡锁定] {self.symbol} 首次触及{'L1' if target_mode == 'LONG' else 'S1'}成交底仓[{slot_id}] @ {entry_price:.{cfg.price_precision}f}，"
                f"锁定{'做多' if target_mode == 'LONG' else '做空'}模式（全局止损 {self.global_sl_price:.{cfg.price_precision}f}）"
            )
            return

        self._sync_cfg_scalars(cfg)
        lv = self.levels.get(slot_id)
        if not lv:
            return
        role = str(lv.get("role") or "")
        if role == "PYRAMID":
            # Activate group trailing TP ONLY when reaching/crossing configured trail_trigger_level (e.g. L2 or Ln)!
            lvl_idx = int(lv.get("level_idx") or 2)
            if not self.group_trail_active and lvl_idx >= self.trail_trigger_level:
                self.group_trail_active = True
                if self.locked_mode == "LONG":
                    self.long_peak_price = max(self.long_peak_price, trail_ref_px)
                else:
                    self.short_trough_price = (
                        min(self.short_trough_price, trail_ref_px) if self.short_trough_price > 0 else trail_ref_px
                    )
            self._recompute_group_trailing(cfg, round_trip_fee, ref_price=trail_ref_px)
            # Keep newly filled pyramid slot aligned to the exact same trailing SL as its group siblings
            # (never tighter than siblings if can_place prevented sibling amend).
            if self.group_trail_active:
                trail_px = self.long_trail_stop_price if self.locked_mode == "LONG" else self.short_trail_stop_price
                if self.group_floor_price > 0 and trail_px > 0:
                    peer_sls = [
                        float(s.get("sl_price") or 0.0)
                        for s in self._group_open_slots()
                        if s["slot_id"] != slot_id and float(s.get("sl_price") or 0.0) > 0
                    ]
                    cur_lv_sl = float(lv.get("sl_price") or 0.0)
                    if peer_sls and abs(cur_lv_sl - trail_px) > 1e-9:
                        lv["sl_price"] = min(peer_sls) if self.locked_mode == "LONG" else max(peer_sls)
                    else:
                        lv["sl_price"] = trail_px
                else:
                    lv["sl_price"] = self.global_sl_price
            else:
                lv["sl_price"] = self.global_sl_price
        elif role == "BASE":
            if self.deep_dip_breakeven_active and not self.group_trail_active:
                self.full_tp_price = self._calc_effective_full_tp_price(cfg, round_trip_fee)
                self._sync_breakeven_slot_tps(cfg)
            else:
                lv["tp_price"] = 0.0
            lv["sl_price"] = self.global_sl_price
            if not self.group_trail_active and not self.deep_dip_breakeven_active and self.trail_trigger_level <= 1:
                self.group_trail_active = True
                if self.locked_mode == "LONG":
                    self.long_peak_price = max(self.long_peak_price, trail_ref_px)
                else:
                    self.short_trough_price = (
                        min(self.short_trough_price, trail_ref_px) if self.short_trough_price > 0 else trail_ref_px
                    )
            if self.group_trail_active:
                self._recompute_group_trailing(cfg, round_trip_fee, ref_price=trail_ref_px)
                trail_px = self.long_trail_stop_price if self.locked_mode == "LONG" else self.short_trail_stop_price
                if self.group_floor_price > 0 and trail_px > 0:
                    peer_sls = [
                        float(s.get("sl_price") or 0.0)
                        for s in self._group_open_slots()
                        if s["slot_id"] != slot_id and float(s.get("sl_price") or 0.0) > 0
                    ]
                    cur_lv_sl = float(lv.get("sl_price") or 0.0)
                    if peer_sls and abs(cur_lv_sl - trail_px) > 1e-9:
                        lv["sl_price"] = min(peer_sls) if self.locked_mode == "LONG" else max(peer_sls)
                    else:
                        lv["sl_price"] = trail_px
                else:
                    lv["sl_price"] = self.global_sl_price
        elif role == "OSC":
            # Oscillation scalp slot keeps its adjacent grid-line TP (or breakeven cap) and global SL
            lv["sl_price"] = self.global_sl_price
            # Reaching/filling configured S_k+ (LONG) or L_k+ (SHORT) activates deep-dip global breakeven exit & Maker TPs!
            be_lvl = self.breakeven_trigger_level
            if be_lvl > 0 and int(lv.get("level_idx") or 0) >= be_lvl and not self.group_trail_active:
                if not self.deep_dip_breakeven_active:
                    self._activate_deep_dip_breakeven(cfg, round_trip_fee)
                else:
                    self.full_tp_price = self._calc_effective_full_tp_price(cfg, round_trip_fee)
                    self._sync_breakeven_slot_tps(cfg)
            elif self.deep_dip_breakeven_active and not self.group_trail_active:
                self.full_tp_price = self._calc_effective_full_tp_price(cfg, round_trip_fee)
                self._sync_breakeven_slot_tps(cfg)
        self.full_tp_price = self._calc_effective_full_tp_price(cfg, round_trip_fee)
        self._update_regime_reason()

    def should_place_maker_tp_for_slot(self, slot_id: str, cfg: SymbolStrategy) -> bool:
        """
        Determines whether OKX should place a resting Maker Post-Only TP limit order for `slot_id`:
        - Oscillation scalp slots (C, S1..S_N / CS, L1..L_N) with fixed grid TP ALWAYS place Maker Post-Only TP.
        - Base slot (Q / QS) ALSO places Maker Post-Only TP at `full_tp_price` once deep-dip global
          breakeven is activated (after S2 / L2), achieving 0ms flash-wick fill and lower exit fee.
        - Pyramid slots (L2..L_{N-1} / S2..S_{N-1}) NEVER place fixed Maker TP (managed by trailing / L_N).
        """
        if not cfg.use_post_only_tp:
            return False
        lv = self.levels.get(slot_id)
        if not lv or float(lv.get("tp_price") or 0.0) <= 0:
            return False
        role = str(lv.get("role") or "")
        if role == "BASE":
            return bool(self.deep_dip_breakeven_active and not self.group_trail_active and self.full_tp_price > 0)
        return role == "OSC"

    def recover_open_position(
        self,
        side: str,
        entry_price: float,
        filled_qty: float,
        contracts: float,
        ct_val: float,
        cfg: SymbolStrategy,
        round_trip_fee: float,
        preferred_slot: Optional[str] = None,
        mgn_mode: str = "cross",
    ) -> str:
        if self.center_price <= 0 or not self.levels:
            self.active_grid_mode = "REVERSE_OSCILLATING"
            self.center_price = entry_price
            self.locked_mode = side
            self.cycle_phase = "ACTIVE"
            self._build_levels(cfg)
        elif self.locked_mode == "NONE":
            self.locked_mode = side
            self.cycle_phase = "ACTIVE"
            self._build_levels(cfg)

        if self.locked_mode == side:
            base_sid = "Q" if side == "LONG" else "QS"
            pref = preferred_slot or base_sid
            target_slot = self._select_or_create_recovery_slot(
                side=side,
                entry_price=entry_price,
                filled_qty=filled_qty,
                ct_val=ct_val,
                cfg=cfg,
                preferred_slot=pref,
                mgn_mode=mgn_mode,
                grid_mode="REVERSE_OSCILLATING",
                has_fixed_tp=False,
            )
            lv = self.levels[target_slot]
            if not lv.get("role"):
                lv["role"] = "BASE" if target_slot in ("Q", "QS") else ("OSC" if target_slot in ("C", "CS") else "PYRAMID")
            lv["status"] = "OPEN"
            lv["armed"] = False
            lv["recovered"] = True
            lv["entry_price"] = entry_price
            lv["filled_qty"] = filled_qty
            lv["contracts"] = contracts
            lv["ct_val"] = ct_val
            lv["mgn_mode"] = mgn_mode or lv.get("mgn_mode") or "cross"
            if entry_price > 0 and filled_qty > 0:
                lv["order_usdt"] = round(entry_price * filled_qty, 2)
            lv["opened_mono_ms"] = mono_ms()
            if not int(lv.get("opened_wall_ms") or 0):
                lv["opened_wall_ms"] = int(time.time() * 1000)
            lv["exit_retry_until_mono"] = 0.0
            lv["maker_tp_touched_mono"] = 0.0
            lv["cond_sl_touched_mono"] = 0.0
            lv["sl_price"] = self.global_sl_price or round(
                entry_price * (max(0.05, 1.0 - float(cfg.grid_stop_loss_pct)) if side == "LONG" else (1.0 + float(cfg.grid_stop_loss_pct))),
                self._calc_prec(cfg),
            )
            if round_trip_fee > 0:
                self._last_round_trip_fee = float(round_trip_fee)
            if self.deep_dip_breakeven_active and not self.group_trail_active:
                self.full_tp_price = self._calc_effective_full_tp_price(cfg, round_trip_fee)
                self._sync_breakeven_slot_tps(cfg)
            elif lv.get("role") in ("BASE", "PYRAMID"):
                lv["tp_price"] = 0.0
            self._update_regime_reason()
            return target_slot

        # Legacy opposite-side exchange position during upgrade migration -> track as closing-only so never orphaned!
        target_slot = self._select_or_create_recovery_slot(
            side=side,
            entry_price=entry_price,
            filled_qty=filled_qty,
            ct_val=ct_val,
            cfg=cfg,
            preferred_slot=preferred_slot,
            mgn_mode=mgn_mode,
            grid_mode="REVERSE_OSCILLATING",
            has_fixed_tp=True,
        )
        lv = self.levels[target_slot]
        prec = self._calc_prec(cfg)
        lv["status"] = "OPEN"
        lv["armed"] = False
        lv["recovered"] = True
        lv["legacy_closing_only"] = True
        lv["role"] = "LEGACY"
        lv["entry_price"] = entry_price
        lv["filled_qty"] = filled_qty
        lv["contracts"] = contracts
        lv["ct_val"] = ct_val
        lv["mgn_mode"] = mgn_mode or "cross"
        lv["opened_mono_ms"] = mono_ms()
        if not int(lv.get("opened_wall_ms") or 0):
            lv["opened_wall_ms"] = int(time.time() * 1000)
        if side == "LONG":
            lv["tp_price"] = round(entry_price * (1.0 + float(cfg.grid_take_profit_pct) + round_trip_fee), prec)
            lv["sl_price"] = round(entry_price * max(0.05, 1.0 - float(cfg.grid_stop_loss_pct)), prec)
        else:
            lv["tp_price"] = round(entry_price * max(0.05, 1.0 - float(cfg.grid_take_profit_pct) - round_trip_fee), prec)
            lv["sl_price"] = round(entry_price * (1.0 + float(cfg.grid_stop_loss_pct)), prec)
        return target_slot

    def clear_external_exit(self, slot_id: str):
        lv = self.levels.get(slot_id)
        if not lv:
            return
        if lv.get("ephemeral_recovered") or lv.get("legacy_closing_only"):
            self.levels.pop(slot_id, None)
            if self.locked_mode in ("LONG", "SHORT") and not self._has_active_slots():
                self._begin_post_cycle_restart(mono_ms(), is_global_sl=False)
            return
        now_m = mono_ms()
        lv["status"] = "IDLE"
        lv["armed"] = False
        lv["entry_price"] = 0.0
        lv["filled_qty"] = 0.0
        lv["contracts"] = 0.0
        lv["opened_mono_ms"] = 0.0
        lv["opened_wall_ms"] = 0
        lv["last_closed_mono"] = now_m
        lv["cooldown_until_mono"] = now_m + SLOT_CLOSE_COOLDOWN_MS
        lv["exit_retry_until_mono"] = 0.0
        lv["maker_tp_order_id"] = ""
        lv["maker_tp_live"] = False
        lv["maker_tp_touched_mono"] = 0.0
        lv["cond_sl_algo_id"] = ""
        lv["cond_sl_live"] = False
        lv["cond_sl_touched_mono"] = 0.0
        if lv.get("role") == "BASE":
            lv["tp_price"] = 0.0
        elif lv.get("role") == "OSC":
            lv["tp_price"] = float(lv.get("base_tp_price") or lv.get("tp_price") or 0.0)
        lv.pop("entry_fee_usdt", None)
        lv.pop("tp_needs_place", None)
        lv.pop("tp_needs_replace", None)
        lv.pop("tp_needs_cancel_to_sl", None)
        lv.pop("maker_tp_placed_price", None)
        lv.pop("maker_tp_retry_until_mono", None)
        lv.pop("exiting_is_sl", None)
        lv.pop("recovered", None)
        if self.locked_mode in ("LONG", "SHORT") and not self._has_active_slots():
            self._begin_post_cycle_restart(now_m, is_global_sl=False)
        elif self.deep_dip_breakeven_active and getattr(self, "_last_cfg", None) is not None:
            self.full_tp_price = self._calc_effective_full_tp_price(self._last_cfg, self._last_round_trip_fee)
            self._sync_breakeven_slot_tps(self._last_cfg)
            self._update_regime_reason()

    def mark_exited(self, slot_id: str, net_pnl: float, is_sl: bool = False):
        lv = self.levels.get(slot_id)
        now_m = mono_ms()
        was_global_sl = bool(is_sl)
        if lv:
            if lv.get("ephemeral_recovered") or lv.get("legacy_closing_only"):
                self.levels.pop(slot_id, None)
            else:
                lv["status"] = "IDLE"
                lv["armed"] = False
                lv["entry_price"] = 0.0
                lv["filled_qty"] = 0.0
                lv["contracts"] = 0.0
                lv["opened_mono_ms"] = 0.0
                lv["opened_wall_ms"] = 0
                lv["last_closed_mono"] = now_m
                lv["cooldown_until_mono"] = now_m + SLOT_CLOSE_COOLDOWN_MS
                lv["exit_retry_until_mono"] = 0.0
                lv["maker_tp_order_id"] = ""
                lv["maker_tp_live"] = False
                lv["maker_tp_touched_mono"] = 0.0
                lv["cond_sl_algo_id"] = ""
                lv["cond_sl_live"] = False
                lv["cond_sl_touched_mono"] = 0.0
                if lv.get("role") == "BASE":
                    lv["tp_price"] = 0.0
                elif lv.get("role") == "OSC":
                    lv["tp_price"] = float(lv.get("base_tp_price") or lv.get("tp_price") or 0.0)
                lv.pop("entry_fee_usdt", None)
                lv.pop("tp_needs_place", None)
                lv.pop("tp_needs_replace", None)
                lv.pop("tp_needs_cancel_to_sl", None)
                lv.pop("maker_tp_placed_price", None)
                lv.pop("maker_tp_retry_until_mono", None)
                lv.pop("sl_needs_amend", None)
                lv.pop("exiting_is_sl", None)
                lv.pop("recovered", None)
        if was_global_sl:
            self._last_cycle_ended_by_sl = True
        else:
            self.completed_cycles += 1
            self._last_cycle_ended_by_sl = False
        self.total_net_pnl = round(self.total_net_pnl + net_pnl, 4)

        # If ALL slots in a locked cycle have finished exiting -> begin reconciliation + cooldown restart!
        if self.locked_mode in ("LONG", "SHORT") and not self._has_active_slots():
            self._begin_post_cycle_restart(now_m, is_global_sl=self._last_cycle_ended_by_sl)
        elif self.deep_dip_breakeven_active and getattr(self, "_last_cfg", None) is not None:
            self.full_tp_price = self._calc_effective_full_tp_price(self._last_cfg, self._last_round_trip_fee)
            self._sync_breakeven_slot_tps(self._last_cfg)
            self._update_regime_reason()

    def export_state(self) -> dict:
        disarmed_slots = [sid for sid, lv in self.levels.items() if lv.get("armed") is False]
        serialized_slots = []
        for s_item in self._serialize_open_slots():
            lv_ref = self.levels.get(s_item["slot_id"], {})
            s_item["role"] = str(lv_ref.get("role") or "")
            s_item["legacy_closing_only"] = bool(lv_ref.get("legacy_closing_only", False))
            serialized_slots.append(s_item)
        now_m = mono_ms()
        cd_rem_ms = max(0.0, self.restart_cooldown_until_mono - now_m)
        cd_elapsed_ms = (
            max(0.0, now_m - self._cooldown_started_mono)
            if (self._cooldown_started_mono > 0 and self.cycle_phase in ("PENDING_RECONCILE", "COOLDOWN"))
            else 0.0
        )
        return {
            "strategy_type": self.strategy_type,
            "center_price": float(self.center_price or 0.0),
            "active_grid_mode": "REVERSE_OSCILLATING",
            "locked_mode": self.locked_mode,
            "group_trail_active": bool(self.group_trail_active),
            "deep_dip_breakeven_active": bool(self.deep_dip_breakeven_active),
            "breakeven_trigger_level": int(self.breakeven_trigger_level),
            "breakeven_tp_price": float(self.breakeven_tp_price or 0.0),
            "last_round_trip_fee": float(self._last_round_trip_fee or 0.0010),
            "breakeven_buffer_pct": round(float(self.breakeven_buffer_pct or DEEP_DIP_BREAKEVEN_MIN_BUFFER_PCT), 6),
            "group_vwap": float(self.group_vwap or 0.0),
            "group_floor_price": float(self.group_floor_price or 0.0),
            "full_tp_price": float(self.full_tp_price or 0.0),
            "global_sl_price": float(self.global_sl_price or 0.0),
            "long_peak_price": float(self.long_peak_price or 0.0),
            "short_trough_price": float(self.short_trough_price or 0.0),
            "long_trail_stop_price": float(self.long_trail_stop_price or 0.0),
            "short_trail_stop_price": float(self.short_trail_stop_price or 0.0),
            "cycle_phase": self.cycle_phase,
            "needs_flat_reconcile": bool(self.needs_flat_reconcile),
            "reconcile_verified": bool(self.reconcile_verified),
            "restart_cooldown_rem_ms": round(cd_rem_ms, 1),
            "restart_cooldown_elapsed_ms": round(cd_elapsed_ms, 1),
            "restart_reason": self.restart_reason,
            "completed_cycles": int(self.completed_cycles or 0),
            "total_net_pnl": float(self.total_net_pnl or 0.0),
            "last_bbw_info": None,
            "needs_post_trend_recenter": False,
            "open_slots": serialized_slots,
            "disarmed_slots": disarmed_slots,
        }

    def restore_state(self, data: dict, cfg: SymbolStrategy):
        if not isinstance(data, dict):
            return
        self.active_grid_mode = "REVERSE_OSCILLATING"
        c_px = float(data.get("center_price") or 0.0)
        saved_mode = str(data.get("locked_mode") or "").upper()
        open_slots_raw = list(data.get("open_slots") or [])

        # Infer locked_mode cleanly when migrating legacy persisted state
        if saved_mode in ("NONE", "LONG", "SHORT"):
            self.locked_mode = saved_mode
        elif open_slots_raw:
            sides = [str(s.get("side") or "LONG").upper() for s in open_slots_raw]
            self.locked_mode = "LONG" if sides.count("LONG") >= sides.count("SHORT") else "SHORT"
        else:
            self.locked_mode = "NONE"

        if c_px > 0:
            self.center_price = c_px
            self._build_levels(cfg)
            sig_params = self._compute_sig_params(cfg)
            self._last_user_sig_params = sig_params
            self._last_sig_params = sig_params

        for sid in data.get("disarmed_slots") or []:
            if sid in self.levels:
                self.levels[sid]["armed"] = False

        self.completed_cycles = int(data.get("completed_cycles") or self.completed_cycles)
        self.total_net_pnl = float(data.get("total_net_pnl") or self.total_net_pnl)
        self.group_trail_active = bool(data.get("group_trail_active", False))
        self.deep_dip_breakeven_active = bool(data.get("deep_dip_breakeven_active", False))
        self.breakeven_tp_price = float(data.get("breakeven_tp_price") or 0.0)
        saved_rt_fee = float(data.get("last_round_trip_fee") or 0.0)
        if saved_rt_fee > 0:
            self._last_round_trip_fee = saved_rt_fee
        self._calc_breakeven_buffer_pct()
        self.group_vwap = float(data.get("group_vwap") or 0.0)
        self.group_floor_price = float(data.get("group_floor_price") or 0.0)
        self.long_peak_price = float(data.get("long_peak_price") or 0.0)
        self.short_trough_price = float(data.get("short_trough_price") or 0.0)
        self.long_trail_stop_price = float(data.get("long_trail_stop_price") or 0.0)
        self.short_trail_stop_price = float(data.get("short_trail_stop_price") or 0.0)
        if self.group_floor_price <= 0:
            self.long_trail_stop_price = 0.0
            self.short_trail_stop_price = 0.0
        self.cycle_phase = str(data.get("cycle_phase") or "ACTIVE")
        self.needs_flat_reconcile = bool(data.get("needs_flat_reconcile", False))
        self.reconcile_verified = bool(data.get("reconcile_verified", True))
        self.restart_reason = str(data.get("restart_reason") or "")
        self._last_sl_trigger_px_type = str(getattr(cfg, "sl_trigger_px_type", "mark") or "mark")
        self._last_use_post_only_tp = bool(getattr(cfg, "use_post_only_tp", True))
        self._last_step_pct = round(float(cfg.grid_step_pct), 6)
        self._last_trail_retracement_pct = self._trail_retracement(cfg)
        self._sync_cfg_scalars(cfg)
        self._last_breakeven_trigger_level = self.breakeven_trigger_level
        cd_rem = float(data.get("restart_cooldown_rem_ms") or 0.0)
        if cd_rem > 0:
            now_r = mono_ms()
            self.restart_cooldown_until_mono = now_r + cd_rem
            saved_elapsed = float(data.get("restart_cooldown_elapsed_ms") or 0.0)
            if saved_elapsed > 0:
                self._cooldown_started_mono = max(1.0, now_r - saved_elapsed)
            else:
                total_cd = self._sl_cooldown_ms if self.restart_reason == "GLOBAL_SL_COOLDOWN" else self._tp_cooldown_ms
                self._cooldown_started_mono = max(1.0, now_r - max(0.0, total_cd - cd_rem))
            if self.restart_reason == "GLOBAL_SL_COOLDOWN":
                self._post_sl_cooldown_until_mono = self.restart_cooldown_until_mono

        for slot in open_slots_raw:
            sid = str(slot.get("slot_id") or "")
            if not sid:
                continue
            slot_side = str(slot.get("side") or "LONG").upper()
            is_legacy_opp = bool(slot.get("legacy_closing_only", False)) or (
                self.locked_mode in ("LONG", "SHORT") and slot_side != self.locked_mode
            )
            tmpl_base_tp = float(self.levels[sid].get("base_tp_price") or 0.0) if sid in self.levels else 0.0
            lv = self._restore_common_slot_fields(slot, cfg, grid_mode="REVERSE_OSCILLATING")
            lv["armed"] = False
            if tmpl_base_tp > 0:
                lv["base_tp_price"] = tmpl_base_tp
            elif not float(lv.get("base_tp_price") or 0.0):
                lv["base_tp_price"] = float(lv.get("tp_price") or 0.0)
            if lv.get("maker_tp_live") and float(lv.get("tp_price") or 0.0) > 0:
                lv["maker_tp_placed_price"] = float(lv["tp_price"])
            if is_legacy_opp:
                lv["legacy_closing_only"] = True
                lv["role"] = "LEGACY"
            elif not lv.get("role"):
                lv["role"] = str(slot.get("role") or ("BASE" if sid in ("Q", "QS") else ("OSC" if sid in ("C", "CS") else "PYRAMID")))
        # Auto-infer deep-dip breakeven if an S_k+ (LONG) / L_k+ (SHORT) oscillation slot is already OPEN on restart
        if not self.group_trail_active and self.locked_mode in ("LONG", "SHORT"):
            be_lvl = self.breakeven_trigger_level
            if be_lvl <= 0 and self.deep_dip_breakeven_active:
                self._deactivate_deep_dip_breakeven(cfg)
            elif be_lvl > 0 and any(
                lv.get("status") == "OPEN"
                and lv.get("role") == "OSC"
                and int(lv.get("level_idx") or 0) >= be_lvl
                for lv in self.levels.values()
            ):
                self.deep_dip_breakeven_active = True
            self.full_tp_price = self._calc_effective_full_tp_price(cfg, self._last_round_trip_fee)
            if self.deep_dip_breakeven_active and self.full_tp_price > 0:
                self._sync_breakeven_slot_tps(cfg)
        self._update_regime_reason()

    def get_snapshot(self) -> dict:
        open_long = sum(1 for lv in self.levels.values() if lv["side"] == "LONG" and lv["status"] in ("OPEN", "EXITING"))
        open_short = sum(1 for lv in self.levels.values() if lv["side"] == "SHORT" and lv["status"] in ("OPEN", "EXITING"))
        ordered = sorted(
            self.levels.values(),
            key=lambda x: -float(x.get("sort_price") or x.get("trigger_price") or 0.0),
        )
        now_m = mono_ms()
        cd_rem_sec = round(max(0.0, self.restart_cooldown_until_mono - now_m) / 1000.0, 1)
        return {
            "center_price": self.center_price,
            "active_grid_mode": "REVERSE_OSCILLATING",
            "locked_mode": self.locked_mode,
            "group_trail_active": bool(self.group_trail_active),
            "deep_dip_breakeven_active": bool(self.deep_dip_breakeven_active),
            "breakeven_trigger_level": int(self.breakeven_trigger_level),
            "breakeven_tp_price": float(self.breakeven_tp_price or 0.0),
            "last_round_trip_fee": float(self._last_round_trip_fee or 0.0010),
            "breakeven_buffer_pct": round(float(self.breakeven_buffer_pct or DEEP_DIP_BREAKEVEN_MIN_BUFFER_PCT), 6),
            "group_vwap": float(self.group_vwap or 0.0),
            "group_floor_price": float(self.group_floor_price or 0.0),
            "full_tp_price": float(self.full_tp_price or 0.0),
            "global_sl_price": float(self.global_sl_price or 0.0),
            "trail_trigger_level": int(self.trail_trigger_level or 2),
            "trail_trigger_price": float(self.trail_trigger_price or 0.0),
            "trail_retracement_pct": float(self.trail_retracement_pct or 0.0080),
            "max_level_mode": self.max_level_mode,
            "tp_cooldown_min": round(self._tp_cooldown_ms / 60_000.0, 2),
            "sl_cooldown_min": round(self._sl_cooldown_ms / 60_000.0, 2),
            "cycle_phase": self.cycle_phase,
            "restart_cooldown_rem_sec": cd_rem_sec,
            "restart_reason": self.restart_reason,
            "regime_reason": self.last_regime_reason,
            "long_peak_price": float(self.long_peak_price or 0.0),
            "short_trough_price": float(self.short_trough_price or 0.0),
            "long_trail_stop_price": float(self.long_trail_stop_price or 0.0),
            "short_trail_stop_price": float(self.short_trail_stop_price or 0.0),
            "bbw_timeframe": "",
            "bbw_pct": None,
            "bbw_percentile": None,
            "bb_upper": None,
            "bb_lower": None,
            "ema_fast": None,
            "ema_slow": None,
            "ema_gap_pct": None,
            "trend_bias": "RANGE",
            "breakout_expansion": "NONE",
            "vcp_contraction": False,
            "open_long_count": open_long,
            "open_short_count": open_short,
            "completed_cycles": self.completed_cycles,
            "grid_net_pnl": self.total_net_pnl,
            "levels": [
                {
                    "slot_id": lv["slot_id"],
                    "side": lv["side"],
                    "role": lv.get("role", ""),
                    "grid_mode": lv.get("grid_mode", "REVERSE_OSCILLATING"),
                    "trigger_price": lv["trigger_price"],
                    "tp_price": lv["tp_price"],
                    "sl_price": lv["sl_price"],
                    "order_usdt": lv.get("order_usdt", 0.0),
                    "weight_pct": lv.get("weight_pct", 0.0),
                    "maker_tp_live": bool(lv.get("maker_tp_live", False)),
                    "cond_sl_live": bool(lv.get("cond_sl_live", False)),
                    "armed": bool(lv.get("armed", True)),
                    "status": lv["status"],
                    "entry_price": lv["entry_price"],
                }
                for lv in ordered
            ],
        }
