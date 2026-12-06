"""碳减排核算（RULES.md 第 4 节）。纯函数，参数从 data/params/carbon.json 读入后作为 dict 传入。

正数表示减排。单位：tCO2e / 吨进厂湿泥。
"""
from __future__ import annotations

import itertools

from app.engine import physics as P

M_PRESSED = 0.55   # 路线 A、B 共有的压滤终点
M_DRIED = 0.10     # 路线 B 热干化终点


def delta_e_point(m_in: float, hhv_dry: float, h_dry_pct: float, *, ef_grid: float, ef_heat: float,
                  ef_displaced: float, k: float, kwh_per_t_water: float, eta_e: float) -> float:
    """路线 B 相对现状 A 的单点减排量。

    ΔE = p10×LHV10×ef_displaced − evap×2.26×k×ef_heat − evap×kwh/1000×ef_grid − p55×LHV55/3.6×eta_e×ef_grid
    其中 evap = p(55%) − p(10%)，p、LHV 用 engine.physics 中的函数。
    """
    p55, p10 = P.product_mass(m_in, M_PRESSED), P.product_mass(m_in, M_DRIED)
    evap = p55 - p10
    displaced = p10 * P.lhv_at_moisture(hhv_dry, h_dry_pct, M_DRIED) * ef_displaced
    heat = P.thermal_drying_heat_gj(evap, k) * ef_heat
    power = evap * kwh_per_t_water / 1000 * ef_grid
    baseline_credit = p55 * P.lhv_at_moisture(hhv_dry, h_dry_pct, M_PRESSED) / 3.6 * eta_e * ef_grid
    return displaced - heat - power - baseline_credit


def delta_e_interval(sample: dict, params: dict, heat_source: str | list | None = None,
                     displaced_fuel: str | list | None = None) -> tuple[float, float]:
    """对所有参数范围和未固定的选项做角点全组合，返回 (lo, hi)。

    heat_source：None 表示未固定（余热、天然气、燃煤都取）；或其中之一；或其中几项的列表（S5 余热不可用：天然气、燃煤）。
    displaced_fuel：None 表示未固定（煤、天然气都取）；或其中之一；或其中几项的列表。
    """
    return _interval(sample, params,
                     _options(params, "heat_source", heat_source),
                     _options(params, "displaced_fuel", displaced_fuel))


def with_measured(params: dict, measured: dict) -> dict:
    """用实测点值覆盖参数范围（S4 中试回填），返回新的 params，不改动传入的 dict。

    measured: {"drying_kwh_per_t_water": 68, ...}，键必须是 params["params"] 里已有的参数。
    """
    out = dict(params, params=dict(params["params"]))
    for key, v in measured.items():
        if key not in out["params"]:
            raise ValueError(f"没有参数：{key}")
        out["params"][key] = dict(out["params"][key], value=v, range=[v, v])
    return out


def classify_value(interval: tuple[float, float] | None) -> str:
    """None → 未知；lo > 0 → 正；hi ≤ 0 → 负；否则 → 不确定。"""
    if interval is None:
        return "未知"
    lo, hi = interval
    if lo > 0:
        return "正"
    if hi <= 0:
        return "负"
    return "不确定"


def rank_unknowns(sample: dict, params: dict, unknowns: dict, fixed: dict | None = None) -> list[tuple[str, float]]:
    """风险螺旋排序：返回 [(键名, 区间宽度可缩小量)]，从大到小；缩小量为 0 的项不返回。

    unknowns: {"heat_source": [...可能取值], "displaced_fuel": [...]}
    对每一项，计算"固定为各取值时的区间宽度"的最大值（最坏情况），与当前宽度相比得出缩小量。
    fixed: 已固定的选项，例如 {"heat_source": "余热"}（也可以是选项列表）；既不在 unknowns 也不在 fixed 中的项按全部选项计。
    """
    fixed = fixed or {}

    def candidates(choice):
        if unknowns.get(choice):
            return list(unknowns[choice])
        return _options(params, choice, fixed.get(choice))

    def width(heat_opts, fuel_opts):
        lo, hi = _interval(sample, params, heat_opts, fuel_opts)
        return hi - lo

    heat_all, fuel_all = candidates("heat_source"), candidates("displaced_fuel")
    current = width(heat_all, fuel_all)
    gains = []
    for key, values in unknowns.items():
        if not values:
            continue
        worst = max(width([v], fuel_all) if key == "heat_source" else width(heat_all, [v]) for v in values)
        if current - worst > 0:
            gains.append((key, current - worst))
    return sorted(gains, key=lambda kv: -kv[1])


def most_informative_unknown(sample: dict, params: dict, unknowns: dict,
                             fixed: dict | None = None) -> str | None:
    """风险螺旋：在未固定项中，选出被固定后能让区间宽度缩小最多的一项。都不能缩小区间时返回 None。"""
    ranked = rank_unknowns(sample, params, unknowns, fixed)
    return ranked[0][0] if ranked else None


def annualize(interval: tuple[float, float], t_per_day: float, days: int = 365) -> tuple[float, float]:
    lo, hi = interval
    return lo * t_per_day * days, hi * t_per_day * days


def _corners(param: dict) -> list[float]:
    lo, hi = param["range"]
    return [lo] if lo == hi else [lo, hi]


def _options(params: dict, choice: str, fixed: str | list | None) -> list[str]:
    options = params["choices"][choice]["options"]
    if fixed is None:
        return list(options)
    allowed = [fixed] if isinstance(fixed, str) else list(fixed)
    for o in allowed:
        if o not in options:
            raise ValueError(f"{choice} 没有选项：{o}")
    if not allowed:
        raise ValueError(f"{choice} 至少要有一个选项")
    return allowed


def _ef_corners(params: dict, choice: str, option: str) -> list[float]:
    ref = params["choices"][choice]["options"][option]
    if isinstance(ref, str):
        return _corners(params["params"][ref])
    return [float(ref)]


def _interval(sample: dict, params: dict, heat_options: list[str], fuel_options: list[str]) -> tuple[float, float]:
    p = params["params"]
    m_in = sample["moisture_pct"] / 100
    hhv_dry, h_dry = sample["hhv_dry_MJkg"], sample["H_pct"]
    ef_heat_set = sorted({ef for o in heat_options for ef in _ef_corners(params, "heat_source", o)})
    ef_fuel_set = sorted({ef for o in fuel_options for ef in _ef_corners(params, "displaced_fuel", o)})
    values = [
        delta_e_point(m_in, hhv_dry, h_dry, ef_grid=g, ef_heat=eh, ef_displaced=ed, k=k, kwh_per_t_water=kwh, eta_e=eta)
        for g, eh, ed, k, kwh, eta in itertools.product(
            _corners(p["ef_grid_tco2_per_mwh"]), ef_heat_set, ef_fuel_set, _corners(p["drying_k"]),
            _corners(p["drying_kwh_per_t_water"]), _corners(p["incinerator_eta_e"]))
    ]
    return min(values), max(values)
