"""
Standalone Manual Directional Oscillating Grid Strategy (`MANUAL_DIR_GRID` — 多空方向选择).

Shares 100% of `ReverseOscillatingGridStrategy`'s execution engine once launched (oscillation
dip-buys/bounce-shorts, Maker Post-Only TPs, decaying/customizable pyramid levels, monotonic
group trailing TP, configurable deep-dip global breakeven TP, global hard SL, and post-cycle
OKX flat reconciliation), with two explicit directional-control differences:

1. Manual-Only Entry Trigger (`STANDBY` -> `LAUNCHING` -> `ACTIVE`):
   - NEVER opens a new cycle automatically on price crossings while in `STANDBY`.
   - Starts ONLY when the user explicitly clicks 「一键开多」 (`LONG`) or 「一键开空」 (`SHORT`)
     on one or more selected symbols (or the entire symbol pool).
   - On launch at live market price `P`:
       * LONG:  anchors `center_price = P / (1 + step)` so `L1 (Q) == P` opens immediately at market,
                with `L2..L_N` pyramid levels above and `C, S1..S_N` oscillation dip-buy levels below.
       * SHORT: anchors `center_price = P / (1 - step)` so `S1 (QS) == P` opens immediately at market,
                with `S2..S_N` pyramid levels below and `CS, L1..L_N` oscillation bounce-short levels above.

2. Automatic Post-Cycle Pause (`PENDING_RECONCILE` -> `STANDBY`):
   - As soon as a cycle finishes (via `GRID_TRAIL_TP`, `GRID_GROUP_TP`, `GRID_BREAKEVEN_TP`,
     `GRID_GLOBAL_SL`, or manual close) and OKX flat reconciliation verifies 0 position & 0 orders,
     the symbol transitions straight into `STANDBY` pause (`locked_mode = "NONE"`) and waits
     indefinitely until the user manually clicks 「一键开多」 or 「一键开空」 again.
"""
from typing import Dict, List, Optional, Tuple

from backend.math_engine import mono_ms
from backend.models import SymbolStrategy
from backend.strategies.reverse_oscillating_grid import ReverseOscillatingGridStrategy

# Default OKX Top-100 Live USDT-SWAP Symbol Pool:
# 50 Top Market-Cap & High-Liquidity Crypto Swaps + 50 Top US Stock / ETF / Pre-IPO / Commodity Swaps
# (100% verified live on OKX V5 `/api/v5/public/instruments?instType=SWAP`; `ANT/USDT:USDT` maps to `ANTHROPIC-USDT-SWAP`).
DEFAULT_MANUAL_DIR_CRYPTO_50: List[Tuple[str, str]] = [
    ("BTC/USDT:USDT", "比特币 (Bitcoin)"),
    ("ETH/USDT:USDT", "以太坊 (Ethereum)"),
    ("SOL/USDT:USDT", "Solana"),
    ("BNB/USDT:USDT", "币安币 (BNB)"),
    ("XRP/USDT:USDT", "瑞波币 (XRP)"),
    ("DOGE/USDT:USDT", "狗狗币 (Dogecoin)"),
    ("ADA/USDT:USDT", "艾达币 (Cardano)"),
    ("TRX/USDT:USDT", "波场 (TRON)"),
    ("AVAX/USDT:USDT", "雪崩 (Avalanche)"),
    ("LINK/USDT:USDT", "Chainlink"),
    ("SUI/USDT:USDT", "Sui"),
    ("SHIB/USDT:USDT", "柴犬币 (Shiba Inu)"),
    ("XLM/USDT:USDT", "恒星币 (Stellar)"),
    ("HBAR/USDT:USDT", "Hedera"),
    ("BCH/USDT:USDT", "比特币现金 (BCH)"),
    ("LTC/USDT:USDT", "莱特币 (Litecoin)"),
    ("DOT/USDT:USDT", "波卡 (Polkadot)"),
    ("UNI/USDT:USDT", "Uniswap"),
    ("PEPE/USDT:USDT", "Pepe"),
    ("AAVE/USDT:USDT", "Aave"),
    ("NEAR/USDT:USDT", "NEAR Protocol"),
    ("OKB/USDT:USDT", "OKB"),
    ("HYPE/USDT:USDT", "Hyperliquid"),
    ("ICP/USDT:USDT", "Internet Computer"),
    ("APT/USDT:USDT", "Aptos"),
    ("ETC/USDT:USDT", "以太经典 (ETC)"),
    ("TAO/USDT:USDT", "Bittensor (TAO)"),
    ("ONDO/USDT:USDT", "Ondo Finance"),
    ("ARB/USDT:USDT", "Arbitrum"),
    ("OP/USDT:USDT", "Optimism"),
    ("FIL/USDT:USDT", "Filecoin"),
    ("RENDER/USDT:USDT", "Render"),
    ("INJ/USDT:USDT", "Injective"),
    ("ALGO/USDT:USDT", "Algorand"),
    ("ATOM/USDT:USDT", "Cosmos"),
    ("STX/USDT:USDT", "Stacks"),
    ("IMX/USDT:USDT", "Immutable"),
    ("WLD/USDT:USDT", "Worldcoin"),
    ("TIA/USDT:USDT", "Celestia"),
    ("JUP/USDT:USDT", "Jupiter"),
    ("ENA/USDT:USDT", "Ethena"),
    ("ZEC/USDT:USDT", "Zcash"),
    ("CRV/USDT:USDT", "Curve DAO"),
    ("LDO/USDT:USDT", "Lido DAO"),
    ("GRT/USDT:USDT", "The Graph"),
    ("PENDLE/USDT:USDT", "Pendle"),
    ("SEI/USDT:USDT", "Sei"),
    ("WIF/USDT:USDT", "dogwifhat"),
    ("PENGU/USDT:USDT", "Pudgy Penguins"),
    ("TRUMP/USDT:USDT", "Official Trump"),
]

DEFAULT_MANUAL_DIR_US_STOCK_50: List[Tuple[str, str]] = [
    ("NVDA/USDT:USDT", "英伟达 (NVIDIA)"),
    ("AAPL/USDT:USDT", "苹果 (Apple)"),
    ("MSFT/USDT:USDT", "微软 (Microsoft)"),
    ("AMZN/USDT:USDT", "亚马逊 (Amazon)"),
    ("GOOGL/USDT:USDT", "谷歌 (Alphabet)"),
    ("META/USDT:USDT", "Meta Platforms"),
    ("TSLA/USDT:USDT", "特斯拉 (Tesla)"),
    ("AVGO/USDT:USDT", "博通 (Broadcom)"),
    ("TSM/USDT:USDT", "台积电 (TSMC)"),
    ("BRKB/USDT:USDT", "伯克希尔 B"),
    ("LLY/USDT:USDT", "礼来 (Eli Lilly)"),
    ("WMT/USDT:USDT", "沃尔玛 (Walmart)"),
    ("JPM/USDT:USDT", "摩根大通 (JPMorgan)"),
    ("ORCL/USDT:USDT", "甲骨文 (Oracle)"),
    ("V/USDT:USDT", "Visa"),
    ("XOM/USDT:USDT", "埃克森美孚 (Exxon)"),
    ("JNJ/USDT:USDT", "强生 (J&J)"),
    ("NFLX/USDT:USDT", "奈飞 (Netflix)"),
    ("COST/USDT:USDT", "开市客 (Costco)"),
    ("AMD/USDT:USDT", "超威半导体 (AMD)"),
    ("PLTR/USDT:USDT", "Palantir"),
    ("BAC/USDT:USDT", "美国银行 (BofA)"),
    ("ASML/USDT:USDT", "阿斯麦 (ASML)"),
    ("CSCO/USDT:USDT", "思科 (Cisco)"),
    ("IBM/USDT:USDT", "IBM"),
    ("CRM/USDT:USDT", "Salesforce"),
    ("GE/USDT:USDT", "通用电气 (GE Aerospace)"),
    ("ABBV/USDT:USDT", "艾伯维 (AbbVie)"),
    ("KO/USDT:USDT", "可口可乐 (Coca-Cola)"),
    ("PEP/USDT:USDT", "百事 (PepsiCo)"),
    ("MRK/USDT:USDT", "默沙东 (Merck)"),
    ("MCD/USDT:USDT", "麦当劳 (McDonald's)"),
    ("UNH/USDT:USDT", "联合健康 (UNH)"),
    ("DIS/USDT:USDT", "迪士尼 (Disney)"),
    ("INTC/USDT:USDT", "英特尔 (Intel)"),
    ("QCOM/USDT:USDT", "高通 (Qualcomm)"),
    ("MU/USDT:USDT", "美光科技 (Micron)"),
    ("ARM/USDT:USDT", "ARM Holdings"),
    ("AMAT/USDT:USDT", "应用材料 (AMAT)"),
    ("LRCX/USDT:USDT", "泛林集团 (Lam Research)"),
    ("KLAC/USDT:USDT", "科磊 (KLA)"),
    ("APP/USDT:USDT", "AppLovin"),
    ("COIN/USDT:USDT", "Coinbase"),
    ("MSTR/USDT:USDT", "MicroStrategy"),
    ("HOOD/USDT:USDT", "Robinhood"),
    ("SPY/USDT:USDT", "标普500 ETF (SPY)"),
    ("QQQ/USDT:USDT", "纳指100 ETF (QQQ)"),
    ("ANT/USDT:USDT", "Anthropic (AI 独角兽)"),
    ("SPCX/USDT:USDT", "SpaceX / SPCX"),
    ("XAU/USDT:USDT", "现货黄金永续 (XAU)"),
]

DEFAULT_MANUAL_DIR_POOL_100: List[str] = [s for s, _ in DEFAULT_MANUAL_DIR_CRYPTO_50] + [
    s for s, _ in DEFAULT_MANUAL_DIR_US_STOCK_50
]

DEFAULT_MANUAL_DIR_META_MAP: Dict[str, Dict[str, str]] = {
    **{sym: {"name": name, "category": "CRYPTO"} for sym, name in DEFAULT_MANUAL_DIR_CRYPTO_50},
    **{
        sym: {"name": name, "category": "COMMODITY" if sym == "XAU/USDT:USDT" else "US_STOCK"}
        for sym, name in DEFAULT_MANUAL_DIR_US_STOCK_50
    },
}

MANUAL_LAUNCH_RETRY_WINDOW_MS = 15_000.0


class ManualDirectionalGridStrategy(ReverseOscillatingGridStrategy):
    strategy_type = "MANUAL_DIR_GRID"
    default_grid_mode = "REVERSE_OSCILLATING"
    default_regime_reason = "方向选择待命 · 请手动点击「一键开多」或「一键开空」开始建仓"

    def __init__(self, symbol: str):
        super().__init__(symbol)
        self.cycle_phase: str = "STANDBY"  # "STANDBY" | "LAUNCHING" | "ENTRY_PENDING" | "ACTIVE" | "PENDING_RECONCILE"
        self.manual_launch_side: str = ""  # "" | "LONG" | "SHORT"
        self.manual_launch_deadline_mono: float = 0.0
        self.pending_entry_order: Optional[dict] = None  # Resting BBO limit order on exchange
        self.last_cycle_outcome: str = ""  # "" | "TP_STANDBY" | "SL_STANDBY" | "MANUAL_STANDBY"
        self.last_launched_side: str = ""  # "" | "LONG" | "SHORT"
        self.cycle_realized_pnl: float = 0.0
        self.last_cycle_exit_reason: str = ""
        self.last_cycle_exit_price: float = 0.0
        self.last_cycle_net_pnl: float = 0.0
        self.last_cycle_closed_ts_ms: int = 0
        self.last_regime_reason = self.default_regime_reason

    def record_cycle_slot_exit(self, net_pnl: float, exit_reason: str, exit_price: float, ts_ms: int = 0):
        """Tracks cumulative realized PnL and final exit metadata for the current manual directional cycle."""
        self.cycle_realized_pnl = round(float(self.cycle_realized_pnl or 0.0) + float(net_pnl or 0.0), 4)
        self.last_cycle_exit_reason = str(exit_reason or "")
        if float(exit_price or 0.0) > 0:
            self.last_cycle_exit_price = float(exit_price)
        self.last_cycle_net_pnl = self.cycle_realized_pnl
        if int(ts_ms or 0) > 0:
            self.last_cycle_closed_ts_ms = int(ts_ms)

    def get_entry_log_tags(self, side: str) -> Tuple[str, str]:
        return ("方向选择建仓", "顺势买多" if side == "LONG" else "顺势卖空")

    def _build_levels(self, cfg: SymbolStrategy, *args, **kwargs):
        # Direction is explicitly chosen via manual 「一键开多」 / 「一键开空」, so ALWAYS build both Q and QS
        # regardless of any legacy `grid_side_mode` (`LONG_ONLY` / `SHORT_ONLY`).
        eff_cfg = cfg if cfg.grid_side_mode == "LONG_SHORT" else cfg.model_copy(update={"grid_side_mode": "LONG_SHORT"})
        super()._build_levels(eff_cfg, *args, **kwargs)

    def get_exit_log_tag(self) -> str:
        return "多空选择平仓"

    def get_mode_display_name(self) -> str:
        return "多空方向选择"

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
        base_log = super().format_fill_log(cfg, slot_id, side, avg_price, filled_qty, lv, prot_suffix)
        return base_log.replace("[多空震荡成交]", "[方向选择成交]", 1)

    def _update_regime_reason(self):
        if self.cycle_phase == "PENDING_RECONCILE":
            self.last_regime_reason = "平仓对账清零中 · 确认交易所零仓位与零挂单后自动进入暂停待命"
            return
        if self.cycle_phase == "ENTRY_PENDING" and isinstance(self.pending_entry_order, dict):
            p_side = str(self.pending_entry_order.get("side") or self.manual_launch_side or "")
            p_px = float(self.pending_entry_order.get("limit_price") or 0.0)
            px_lbl = "买一价" if p_side == "LONG" else "卖一价"
            dir_cn = "开多" if p_side == "LONG" else "开空"
            px_txt = f" {p_px:g}" if p_px > 0 else ""
            self.last_regime_reason = f"已立即挂单{px_lbl}{px_txt}等待{dir_cn}成交 · 成交后自动激活震荡网格"
            return
        if self.cycle_phase == "LAUNCHING" and self.manual_launch_side in ("LONG", "SHORT"):
            side_cn = "做多" if self.manual_launch_side == "LONG" else "做空"
            self.last_regime_reason = f"手动一键开{side_cn}建仓中 · 正在发送首单底仓"
            return
        if self.locked_mode == "NONE" or self.cycle_phase == "STANDBY":
            last_dir = "做多" if self.last_launched_side == "LONG" else ("做空" if self.last_launched_side == "SHORT" else "")
            if self.last_cycle_outcome == "SL_STANDBY":
                self.last_regime_reason = (
                    f"上轮{last_dir}已触发全局止损并暂停待命 · 等待手动点击「一键开多」或「一键开空」"
                )
            elif self.last_cycle_outcome == "TP_STANDBY":
                self.last_regime_reason = (
                    f"上轮{last_dir}已止盈完成并暂停待命 · 等待手动点击「一键开多」或「一键开空」"
                )
            elif self.last_cycle_outcome == "MANUAL_STANDBY":
                self.last_regime_reason = "已手动平仓并暂停待命 · 等待手动点击「一键开多」或「一键开空」"
            else:
                self.last_regime_reason = self.default_regime_reason
            return
        super()._update_regime_reason()
        if self.last_regime_reason.startswith("多头模式(锁定)"):
            self.last_regime_reason = self.last_regime_reason.replace("多头模式(锁定)", "手动开多运行中", 1)
        elif self.last_regime_reason.startswith("空头模式(锁定)"):
            self.last_regime_reason = self.last_regime_reason.replace("空头模式(锁定)", "手动开空运行中", 1)

    def _begin_post_cycle_restart(self, now_m: float, is_global_sl: bool):
        """After TP or Global SL closes all slots, require flat reconcile then pause in STANDBY (no auto-reopen)."""
        if self.locked_mode == "NONE":
            return
        self._last_cycle_ended_by_sl = bool(is_global_sl)
        self._cooldown_started_mono = 0.0
        self.restart_cooldown_until_mono = 0.0
        self._post_sl_cooldown_until_mono = 0.0
        self.manual_launch_side = ""
        self.manual_launch_deadline_mono = 0.0
        self.last_cycle_outcome = "SL_STANDBY" if is_global_sl else "TP_STANDBY"
        self.restart_reason = self.last_cycle_outcome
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

    def mark_reconcile_verified_clean(self):
        """Once exchange confirms 0 position & 0 pending orders, pause cleanly in STANDBY waiting for manual click."""
        self.needs_flat_reconcile = False
        self.reconcile_verified = True
        self.locked_mode = "NONE"
        self.cycle_phase = "STANDBY"
        self.manual_launch_side = ""
        self.manual_launch_deadline_mono = 0.0
        self.restart_cooldown_until_mono = 0.0
        self._post_sl_cooldown_until_mono = 0.0
        if not self.last_cycle_outcome:
            self.last_cycle_outcome = "SL_STANDBY" if self._last_cycle_ended_by_sl else "TP_STANDBY"
        self.restart_reason = self.last_cycle_outcome
        if self._last_cfg is not None and self.center_price > 0:
            self._build_levels(self._last_cfg)
        self._update_regime_reason()

    def pause_to_standby(self, outcome: str = "MANUAL_STANDBY", current_mid: float = 0.0, cfg: Optional[SymbolStrategy] = None):
        """Transitions a flat symbol directly into STANDBY pause (e.g. after manual close)."""
        self.locked_mode = "NONE"
        self.cycle_phase = "STANDBY"
        self.manual_launch_side = ""
        self.manual_launch_deadline_mono = 0.0
        self.pending_entry_order = None
        self.needs_flat_reconcile = False
        self.reconcile_verified = True
        self.restart_cooldown_until_mono = 0.0
        self._post_sl_cooldown_until_mono = 0.0
        self.group_trail_active = False
        self.deep_dip_breakeven_active = False
        self.breakeven_tp_price = 0.0
        self.group_vwap = 0.0
        self.group_floor_price = 0.0
        self.long_peak_price = 0.0
        self.short_trough_price = 0.0
        self.long_trail_stop_price = 0.0
        self.short_trail_stop_price = 0.0
        self.last_cycle_outcome = outcome
        self.restart_reason = outcome
        if current_mid > 0:
            self.center_price = current_mid
        eff_cfg = cfg or self._last_cfg
        if eff_cfg is not None and self.center_price > 0:
            self._build_levels(eff_cfg)
        self._update_regime_reason()

    def prepare_manual_launch(
        self,
        side: str,
        bid: float,
        ask: float,
        mid: float,
        cfg: SymbolStrategy,
        entry_mode: str = "BBO_LIMIT",
    ) -> Tuple[Optional[dict], str]:
        """
        Anchors levels around current live BBO so the base slot (`Q` for LONG or `QS` for SHORT)
        submits immediately without waiting for grid patrol:
        - `BBO_LIMIT` (default): places a real resting limit order at Best Bid (`bid`, 买一价) for LONG
          or Best Ask (`ask`, 卖一价) for SHORT.
        - `IOC`: submits an aggressive IOC taker order at `ask*(1+slip)` / `bid*(1-slip)`.
        Returns `(None, reason)` if the symbol already holds open positions, has a live pending limit entry,
        or awaits flat reconcile.
        """
        target_side = str(side or "").upper()
        if target_side not in ("LONG", "SHORT"):
            return None, "无效开仓方向（仅支持 LONG 或 SHORT）"
        if self._has_active_slots() or self.locked_mode in ("LONG", "SHORT"):
            cur_cn = "做多" if self.locked_mode == "LONG" else "做空"
            return None, f"当前已有{cur_cn}在途仓位，跳过重复开仓"
        if self.cycle_phase == "ENTRY_PENDING" and isinstance(self.pending_entry_order, dict):
            p_side = "做多" if self.pending_entry_order.get("side") == "LONG" else "做空"
            p_px = float(self.pending_entry_order.get("limit_price") or 0.0)
            return None, f"当前已有{p_side}挂单 (@ {p_px:g}) 等待成交，如需改单请先撤单"
        if self.needs_flat_reconcile or not self.reconcile_verified:
            return None, "平仓对账清零尚未完成，请稍后重试"

        eff_entry_mode = "IOC" if str(entry_mode or "").upper() == "IOC" else "BBO_LIMIT"
        if eff_entry_mode == "BBO_LIMIT":
            # Buy at Best Bid (买一价) for LONG; Sell at Best Ask (卖一价) for SHORT!
            ref_exec = (bid if target_side == "LONG" else ask) or mid
        else:
            ref_exec = (ask if target_side == "LONG" else bid) or mid
        if ref_exec <= 0:
            return None, "暂未获取到实时盘口报价"

        self.active_grid_mode = "REVERSE_OSCILLATING"
        self._sync_cfg_scalars(cfg)
        prec = self._calc_prec(cfg)
        step = max(0.0001, float(cfg.grid_step_pct))
        # Anchor center_price 1 step behind launch price so L1(Q)==ref_exec (LONG) or S1(QS)==ref_exec (SHORT)
        if target_side == "LONG":
            self.center_price = round(ref_exec / (1.0 + step), prec)
        else:
            self.center_price = round(ref_exec / max(0.05, 1.0 - step), prec)

        self.locked_mode = "NONE"
        self.cycle_phase = "LAUNCHING"
        self.manual_launch_side = target_side
        self.manual_launch_deadline_mono = mono_ms() + MANUAL_LAUNCH_RETRY_WINDOW_MS
        self.pending_entry_order = None
        self.last_launched_side = target_side
        self.last_cycle_outcome = ""
        self.cycle_realized_pnl = 0.0
        self.restart_reason = ""
        self.restart_cooldown_until_mono = 0.0
        self._post_sl_cooldown_until_mono = 0.0
        self.group_trail_active = False
        self.deep_dip_breakeven_active = False
        self.breakeven_tp_price = 0.0
        self.group_vwap = 0.0
        self.group_floor_price = 0.0
        self.long_peak_price = 0.0
        self.short_trough_price = 0.0
        self.long_trail_stop_price = 0.0
        self.short_trail_stop_price = 0.0

        self._build_levels(cfg)
        sig_params = self._compute_sig_params(cfg)
        self._last_user_sig_params = sig_params
        self._last_sig_params = sig_params

        base_sid = "Q" if target_side == "LONG" else "QS"
        base_lv = self.levels.get(base_sid)
        if not base_lv:
            self.cycle_phase = "STANDBY"
            self.manual_launch_side = ""
            self._update_regime_reason()
            return None, f"未能构建底仓槽位 {base_sid}"

        base_lv["status"] = "ENTERING"
        base_lv["armed"] = True
        base_lv["cooldown_until_mono"] = 0.0
        if eff_entry_mode == "BBO_LIMIT":
            res_px = round(ref_exec, prec)
        else:
            res_px = (
                round(ref_exec * (1.0 + cfg.slippage_pct), prec)
                if target_side == "LONG"
                else round(ref_exec * max(0.05, 1.0 - cfg.slippage_pct), prec)
            )
        self._update_regime_reason()
        return {
            **base_lv,
            "reservation_price": res_px,
            "trigger_exec_price": ref_exec,
            "entry_mode": eff_entry_mode,
        }, ""

    def mark_entry_pending_limit(
        self,
        slot_id: str,
        side: str,
        order_id: str,
        cl_ord_id: str,
        limit_price: float,
        contracts: float,
        ct_val: float,
        order_usdt: float,
        cfg: SymbolStrategy,
    ):
        """Records a live resting OKX BBO limit order while waiting for Maker fill."""
        self.cycle_phase = "ENTRY_PENDING"
        self.manual_launch_side = str(side or "").upper()
        self.manual_launch_deadline_mono = 0.0
        self.last_launched_side = self.manual_launch_side
        self.pending_entry_order = {
            "slot_id": str(slot_id),
            "side": self.manual_launch_side,
            "order_id": str(order_id),
            "cl_ord_id": str(cl_ord_id or ""),
            "limit_price": float(limit_price),
            "contracts": float(contracts or 0.0),
            "ct_val": float(ct_val or 1.0),
            "order_usdt": float(order_usdt or cfg.order_usdt),
            "placed_mono": mono_ms(),
        }
        lv = self.levels.get(slot_id)
        if lv is not None:
            lv["status"] = "PENDING_LIMIT"
            lv["entry_price"] = float(limit_price)
            lv["contracts"] = float(contracts or 0.0)
            lv["ct_val"] = float(ct_val or 1.0)
        self._update_regime_reason()

    def clear_pending_entry_limit(
        self,
        outcome: str = "MANUAL_STANDBY",
        current_mid: float = 0.0,
        cfg: Optional[SymbolStrategy] = None,
    ):
        self.pending_entry_order = None
        if self.locked_mode == "NONE" and not self._has_active_slots():
            self.pause_to_standby(outcome=outcome, current_mid=current_mid, cfg=cfg)
        else:
            self._update_regime_reason()

    def sync_config(self, cfg: SymbolStrategy, current_mid: float = 0.0, bbw_info: Optional[dict] = None):
        if self.cycle_phase == "ENTRY_PENDING" and isinstance(self.pending_entry_order, dict):
            self._sync_cfg_scalars(cfg)
            self._update_regime_reason()
            return
        was_standby = (self.locked_mode == "NONE" and not self._has_active_slots() and self.cycle_phase != "LAUNCHING")
        super().sync_config(cfg, current_mid=current_mid, bbw_info=bbw_info)
        if was_standby and self.locked_mode == "NONE" and not self._has_active_slots() and not self.needs_flat_reconcile:
            self.cycle_phase = "STANDBY"
            self._update_regime_reason()

    def recenter(self, new_center: float, cfg: SymbolStrategy, bbw_info: Optional[dict] = None) -> bool:
        if self.cycle_phase == "ENTRY_PENDING" and isinstance(self.pending_entry_order, dict):
            return False
        ok = super().recenter(new_center, cfg, bbw_info=bbw_info)
        if ok and self.locked_mode == "NONE":
            self.cycle_phase = "STANDBY"
            self.manual_launch_side = ""
            self.manual_launch_deadline_mono = 0.0
            self._update_regime_reason()
        return ok

    def clear_cooldowns(self):
        super().clear_cooldowns()
        if self.locked_mode == "NONE" and not self._has_active_slots() and self.cycle_phase != "ENTRY_PENDING":
            self.cycle_phase = "STANDBY"
            self.manual_launch_side = ""
            self.manual_launch_deadline_mono = 0.0
            self._update_regime_reason()

    def reset_runtime_state(self):
        super().reset_runtime_state()
        self.cycle_phase = "STANDBY"
        self.manual_launch_side = ""
        self.manual_launch_deadline_mono = 0.0
        self.pending_entry_order = None
        self.last_cycle_outcome = ""
        self._update_regime_reason()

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
        was_none = self.locked_mode == "NONE"
        if was_none and slot_id in ("Q", "QS") and entry_price > 0:
            self.pending_entry_order = None
            self.active_grid_mode = "REVERSE_OSCILLATING"
            self._sync_cfg_scalars(cfg)
            prec = self._calc_prec(cfg)
            step = max(0.0001, float(cfg.grid_step_pct))
            if slot_id == "Q":
                self.center_price = round(entry_price / (1.0 + step), prec)
            else:
                self.center_price = round(entry_price / max(0.05, 1.0 - step), prec)
            self._build_levels(cfg)
        super().mark_entry_filled(
            slot_id=slot_id,
            entry_price=entry_price,
            filled_qty=filled_qty,
            contracts=contracts,
            ct_val=ct_val,
            cfg=cfg,
            round_trip_fee=round_trip_fee,
            exit_ref_price=exit_ref_price,
        )
        if was_none and self.locked_mode in ("LONG", "SHORT"):
            self.cycle_phase = "ACTIVE"
            self.manual_launch_side = ""
            self.manual_launch_deadline_mono = 0.0
            self.pending_entry_order = None
            self.last_launched_side = self.locked_mode
            self.last_cycle_outcome = ""
            self.cycle_realized_pnl = 0.0
            side_cn = "做多" if self.locked_mode == "LONG" else "做空"
            self._pending_regime_log = (
                f"[方向选择建仓] {self.symbol} 手动一键开{side_cn}成交底仓[{slot_id}] @ {entry_price:.{cfg.price_precision}f}，"
                f"进入{side_cn}震荡网格周期（全局止损 {self.global_sl_price:.{cfg.price_precision}f}，止盈/止损后自动暂停）"
            )
            self._update_regime_reason()

    def mark_entry_missed(self, slot_id: str, backoff_ms: float = 1200.0):
        super().mark_entry_missed(slot_id, backoff_ms=backoff_ms)
        if self.locked_mode == "NONE" and slot_id in ("Q", "QS") and self.cycle_phase == "LAUNCHING":
            # Abort immediately on structural blocks (insufficient margin / min notional) or expired retry window
            if backoff_ms >= 30_000.0 or mono_ms() >= self.manual_launch_deadline_mono:
                self.cycle_phase = "STANDBY"
                self.manual_launch_side = ""
                self.manual_launch_deadline_mono = 0.0
                self._update_regime_reason()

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

        now_m = mono_ms()
        if force_exit_all:
            return [], self._evaluate_kill_switch_exits(bid, ask, now_m)

        # Locked active cycle (LONG or SHORT): delegate 100% of grid/trailing/breakeven/SL logic to ReverseOscillatingGridStrategy,
        # except when all slots have finished closing -> pause in STANDBY after flat reconcile (never auto-restart)!
        if self.locked_mode in ("LONG", "SHORT"):
            if not self._has_active_slots():
                if self.cycle_phase == "ACTIVE":
                    self._begin_post_cycle_restart(now_m, is_global_sl=self._last_cycle_ended_by_sl)
                if not self.reconcile_verified or self.needs_flat_reconcile:
                    return [], []
                outcome = "SL_STANDBY" if self._last_cycle_ended_by_sl else "TP_STANDBY"
                was_sl = self._last_cycle_ended_by_sl
                self.pause_to_standby(outcome=outcome, current_mid=mid, cfg=cfg)
                self._pending_regime_log = (
                    f"[方向选择止{'损' if was_sl else '盈'}暂停] {self.symbol} 已对账清零并暂停待命，等待手动点击开多/开空"
                )
                return [], []
            return super().evaluate_tick(
                bid=bid,
                ask=ask,
                mid=mid,
                cfg=cfg,
                is_net_mode=is_net_mode,
                allow_entries=allow_entries,
                round_trip_fee=round_trip_fee,
                bbw_info=bbw_info,
                force_exit_all=False,
                allow_recenter=allow_recenter,
            )

        # Flat / NONE mode:
        # 1) Resting BBO Limit order on exchange (`ENTRY_PENDING`): hold steady, wait for Private WS / poller fill!
        if self.cycle_phase == "ENTRY_PENDING" and isinstance(self.pending_entry_order, dict):
            self._sync_cfg_scalars(cfg)
            return [], []

        # 2) ONLY enter when explicitly armed by a manual click (`cycle_phase == "LAUNCHING"`).
        self._sync_cfg_scalars(cfg)
        prec = self._calc_prec(cfg)
        step = max(0.0001, float(cfg.grid_step_pct))

        if self.cycle_phase == "LAUNCHING" and self.manual_launch_side in ("LONG", "SHORT"):
            if now_m >= self.manual_launch_deadline_mono:
                self.cycle_phase = "STANDBY"
                self.manual_launch_side = ""
                self.manual_launch_deadline_mono = 0.0
                self._update_regime_reason()
                return [], []
            if not allow_entries or any(lv["status"] in ("ENTERING", "EXITING") for lv in self.levels.values()):
                return [], []
            base_sid = "Q" if self.manual_launch_side == "LONG" else "QS"
            base_lv = self.levels.get(base_sid)
            if base_lv and base_lv["status"] == "IDLE" and now_m >= self._slot_cooldown_until(base_lv):
                ref_exec = ask if self.manual_launch_side == "LONG" else bid
                if self.manual_launch_side == "LONG":
                    self.center_price = round(ref_exec / (1.0 + step), prec)
                else:
                    self.center_price = round(ref_exec / max(0.05, 1.0 - step), prec)
                self._build_levels(cfg)
                base_lv = self.levels.get(base_sid)
                if base_lv:
                    base_lv["status"] = "ENTERING"
                    res_px = (
                        round(ref_exec * (1.0 + cfg.slippage_pct), prec)
                        if self.manual_launch_side == "LONG"
                        else round(ref_exec * max(0.05, 1.0 - cfg.slippage_pct), prec)
                    )
                    return [{**base_lv, "reservation_price": res_px, "trigger_exec_price": ref_exec}], []
            return [], []

        # Resting STANDBY mode: keep preview levels fresh around live mid, ZERO automatic entries!
        if self.cycle_phase != "STANDBY":
            self.cycle_phase = "STANDBY"
            self._update_regime_reason()
        if (
            self.center_price <= 0
            or not self.levels
            or abs(mid - self.center_price) / max(1e-12, self.center_price) > max(0.005, step)
        ):
            self.center_price = mid
            self._build_levels(cfg)
            sig_params = self._compute_sig_params(cfg)
            self._last_user_sig_params = sig_params
            self._last_sig_params = sig_params
        return [], []

    def export_state(self) -> dict:
        data = super().export_state()
        data["strategy_type"] = self.strategy_type
        data["last_cycle_outcome"] = self.last_cycle_outcome
        data["last_launched_side"] = self.last_launched_side
        data["cycle_realized_pnl"] = round(float(self.cycle_realized_pnl or 0.0), 4)
        data["last_cycle_exit_reason"] = self.last_cycle_exit_reason
        data["last_cycle_exit_price"] = float(self.last_cycle_exit_price or 0.0)
        data["last_cycle_net_pnl"] = round(float(self.last_cycle_net_pnl or 0.0), 4)
        data["last_cycle_closed_ts_ms"] = int(self.last_cycle_closed_ts_ms or 0)
        if self.cycle_phase == "ENTRY_PENDING" and isinstance(self.pending_entry_order, dict):
            data["cycle_phase"] = "ENTRY_PENDING"
            data["pending_entry_order"] = dict(self.pending_entry_order)
        elif self.locked_mode == "NONE" and not data.get("open_slots"):
            data["cycle_phase"] = "STANDBY"
            data["pending_entry_order"] = None
        return data

    def restore_state(self, data: dict, cfg: SymbolStrategy):
        super().restore_state(data, cfg)
        if not isinstance(data, dict):
            return
        self.last_cycle_outcome = str(data.get("last_cycle_outcome") or "")
        self.last_launched_side = str(data.get("last_launched_side") or "")
        self.cycle_realized_pnl = round(float(data.get("cycle_realized_pnl") or 0.0), 4)
        self.last_cycle_exit_reason = str(data.get("last_cycle_exit_reason") or "")
        self.last_cycle_exit_price = float(data.get("last_cycle_exit_price") or 0.0)
        self.last_cycle_net_pnl = round(float(data.get("last_cycle_net_pnl") or 0.0), 4)
        self.last_cycle_closed_ts_ms = int(data.get("last_cycle_closed_ts_ms") or 0)
        self.manual_launch_side = ""
        self.manual_launch_deadline_mono = 0.0
        restored_pending = data.get("pending_entry_order")
        if (
            self.locked_mode == "NONE"
            and not self._has_active_slots()
            and data.get("cycle_phase") == "ENTRY_PENDING"
            and isinstance(restored_pending, dict)
            and str(restored_pending.get("order_id") or "").strip()
        ):
            self.cycle_phase = "ENTRY_PENDING"
            self.manual_launch_side = str(restored_pending.get("side") or "").upper()
            self.pending_entry_order = dict(restored_pending)
            p_sid = str(restored_pending.get("slot_id") or ("Q" if self.manual_launch_side == "LONG" else "QS"))
            if p_sid in self.levels:
                self.levels[p_sid]["status"] = "PENDING_LIMIT"
                self.levels[p_sid]["entry_price"] = float(restored_pending.get("limit_price") or 0.0)
        elif self.locked_mode == "NONE" and not self._has_active_slots():
            self.pending_entry_order = None
            self.cycle_phase = "STANDBY"
            self.restart_cooldown_until_mono = 0.0
            self._post_sl_cooldown_until_mono = 0.0
        elif self.cycle_phase == "COOLDOWN":
            self.pending_entry_order = None
            self.cycle_phase = "STANDBY" if self.reconcile_verified else "PENDING_RECONCILE"
        self._update_regime_reason()

    def get_snapshot(self) -> dict:
        snap = super().get_snapshot()
        snap["manual_only"] = True
        snap["manual_launch_side"] = self.manual_launch_side
        snap["pending_entry_order"] = dict(self.pending_entry_order) if isinstance(self.pending_entry_order, dict) else None
        snap["last_cycle_outcome"] = self.last_cycle_outcome
        snap["last_launched_side"] = self.last_launched_side
        snap["last_cycle_exit_reason"] = self.last_cycle_exit_reason
        snap["last_cycle_exit_price"] = float(self.last_cycle_exit_price or 0.0)
        snap["last_cycle_net_pnl"] = round(float(self.last_cycle_net_pnl or 0.0), 4)
        snap["last_cycle_closed_ts_ms"] = int(self.last_cycle_closed_ts_ms or 0)
        return snap
