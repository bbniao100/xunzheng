"""物理推导（00 文档第 3.2 节）。所有量按"每吨进厂湿泥"计。

约定：
- 含水率 M 用小数（0.7024），不用百分数。
- 质量单位：吨（t）。测试里换算为 kg。
- 热值单位：MJ/kg（数值上等于 GJ/t）。
- 元素含量 H_d 用干基百分数（5.43）。
"""
from __future__ import annotations

LATENT_HEAT_GJ_PER_T = 2.26     # 水的汽化潜热
DEFAULT_DRYING_K = 1.8          # 松山实证的工况系数


def dry_solids(m_in: float) -> float:
    """干固 ds = 1 − M_in"""
    return 1.0 - m_in


def product_mass(m_in: float, m: float) -> float:
    """产品质量 p(M) = ds ÷ (1 − M)，单位 t/t 湿泥"""
    return dry_solids(m_in) / (1.0 - m)


def cumulative_water_removed(m_in: float, m: float) -> float:
    """累计脱水量 = 1 − p(M)，单位 t/t 湿泥"""
    return 1.0 - product_mass(m_in, m)


def lhv_at_moisture(hhv_dry_mj_kg: float, h_dry_pct: float, m: float) -> float:
    """产品低位热值（MJ/kg）≈ [HHV_d×1000×(1−M) − 206×H_d×(1−M) − 23×M×100] ÷ 1000。估算值。"""
    solids = 1.0 - m
    return (hhv_dry_mj_kg * 1000 * solids - 206 * h_dry_pct * solids - 23 * m * 100) / 1000


def thermal_drying_heat_gj(evaporated_t: float, k: float = DEFAULT_DRYING_K) -> float:
    """热干化需热（GJ）= 蒸发水量(t) × 2.26 × k。k=1 为理论下限。"""
    return evaporated_t * LATENT_HEAT_GJ_PER_T * k


def blend_fraction(target_lhv: float, sludge_lhv: float, waste_lhv: float) -> float | None:
    """线性掺配比例 f = (目标 − 污泥) ÷ (工业固废 − 污泥)。分母为 0 时返回 None（未知），不要返回 0。"""
    denom = waste_lhv - sludge_lhv
    if denom == 0:
        return None
    return (target_lhv - sludge_lhv) / denom
