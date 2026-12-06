"""00 文档第 3.5 节：富阳验收数字。不要修改期望值。"""
import json
import unittest

from app import config
from app.engine import physics as P

S = json.loads((config.SAMPLES / "FY-2023-03-17.json").read_text(encoding="utf-8"))
M_IN = S["moisture_pct"] / 100
HHV_D = S["hhv_dry_MJkg"]
H_D = S["H_pct"]


def kg(t):
    return t * 1000


class TestFuyangAcceptance(unittest.TestCase):
    def test_raw_lhv_negative(self):
        # 约 −112 J/g（原表 −72.91 J/g，方向一致）
        v = P.lhv_at_moisture(HHV_D, H_D, M_IN)
        self.assertLess(v, 0)
        self.assertAlmostEqual(v, -0.112, delta=0.002)

    def test_press_to_55(self):
        self.assertAlmostEqual(kg(P.product_mass(M_IN, 0.55)), 661, delta=1)
        self.assertAlmostEqual(kg(P.cumulative_water_removed(M_IN, 0.55)), 339, delta=1)
        self.assertAlmostEqual(P.lhv_at_moisture(HHV_D, H_D, 0.55), 1.01, delta=0.01)

    def test_dry_to_10(self):
        self.assertAlmostEqual(kg(P.product_mass(M_IN, 0.10)), 331, delta=1)
        self.assertAlmostEqual(kg(P.cumulative_water_removed(M_IN, 0.10)), 669, delta=1)
        self.assertAlmostEqual(P.lhv_at_moisture(HHV_D, H_D, 0.10), 4.32, delta=0.01)

    def test_route_b_energy(self):
        evap = P.product_mass(M_IN, 0.55) - P.product_mass(M_IN, 0.10)
        self.assertAlmostEqual(kg(evap), 331, delta=1)
        product_heat = P.product_mass(M_IN, 0.10) * P.lhv_at_moisture(HHV_D, H_D, 0.10)
        self.assertAlmostEqual(product_heat, 1.43, delta=0.01)
        low = P.thermal_drying_heat_gj(evap, k=1.0) / product_heat
        high = P.thermal_drying_heat_gj(evap) / product_heat
        self.assertAlmostEqual(low, 0.52, delta=0.01)
        self.assertAlmostEqual(high, 0.94, delta=0.01)

    def test_mass_balance(self):
        for m in (0.55, 0.10, 0.30):
            self.assertAlmostEqual(P.product_mass(M_IN, m) + P.cumulative_water_removed(M_IN, m), 1.0, places=9)
        self.assertAlmostEqual(P.dry_solids(M_IN), 0.2976, places=6)

    def test_blend_fraction(self):
        self.assertAlmostEqual(P.blend_fraction(8.0, 1.0, 18.837), (8.0 - 1.0) / (18.837 - 1.0), places=9)
        self.assertIsNone(P.blend_fraction(8.0, 5.0, 5.0))  # 分母为 0：未知，不是 0


if __name__ == "__main__":
    unittest.main()
