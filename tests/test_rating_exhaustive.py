"""评级规则 v0.2 穷举（RULES.md 第 3 节）。改动规则后必须跑。"""
import itertools
import unittest

from app.engine import rating as R

ORDER = {R.LIMITED: 0, R.PENDING: 1, R.CONDITIONAL: 2, R.GOOD: 3}


class TestGate(unittest.TestCase):
    def test_all_27x8_item_combos(self):
        """三个门槛项 × 三种状态 × 是否有可行步骤，全组合。"""
        for statuses in itertools.product(R.ITEM_STATUSES, repeat=3):
            for steps in itertools.product((False, True), repeat=3):
                items = {k: {"status": s, "feasible_step": f} for k, s, f in zip(R.GATE_KEYS, statuses, steps)}
                with self.subTest(items=items):
                    got = R.gate(items)
                    if any(s == R.VIOLATED and not f for s, f in zip(statuses, steps)):
                        self.assertEqual(got, R.FAIL)
                    elif any(s in (R.TO_VERIFY, R.VIOLATED) for s in statuses):
                        self.assertEqual(got, R.PENDING_GATE)
                    else:
                        self.assertEqual(got, R.PASS)


class TestPotential(unittest.TestCase):
    EXPECTED = {
        (R.PASS, R.POS): R.GOOD, (R.PASS, R.UNCERTAIN): R.CONDITIONAL,
        (R.PASS, R.NEG): R.LIMITED, (R.PASS, R.UNKNOWN): R.PENDING,
        (R.PENDING_GATE, R.POS): R.CONDITIONAL, (R.PENDING_GATE, R.UNCERTAIN): R.PENDING,
        (R.PENDING_GATE, R.NEG): R.LIMITED, (R.PENDING_GATE, R.UNKNOWN): R.PENDING,
        (R.FAIL, R.POS): R.LIMITED, (R.FAIL, R.UNCERTAIN): R.LIMITED,
        (R.FAIL, R.NEG): R.LIMITED, (R.FAIL, R.UNKNOWN): R.LIMITED,
    }

    def test_all_12_cells(self):
        self.assertEqual(len(self.EXPECTED), 12)
        for (g, v), exp in self.EXPECTED.items():
            with self.subTest(gate=g, value=v):
                self.assertEqual(R.potential(g, v), exp)

    def test_monotonic(self):
        """门槛变好或价值变好，结论都不变差。"""
        gate_better = {R.FAIL: R.PENDING_GATE, R.PENDING_GATE: R.PASS}
        value_better = {R.NEG: R.UNCERTAIN, R.UNCERTAIN: R.POS}
        for g in R.GATE_RESULTS:
            for v in R.VALUE_CLASSES:
                base = ORDER[R.potential(g, v)]
                if g in gate_better:
                    self.assertGreaterEqual(ORDER[R.potential(gate_better[g], v)], base, (g, v))
                if v in value_better:
                    self.assertGreaterEqual(ORDER[R.potential(g, value_better[v])], base, (g, v))


class TestEvidence(unittest.TestCase):
    def test_all_256_combos(self):
        keys = ("baseline", "G1", "G2", "G3")
        for kinds in itertools.product(R.EVIDENCE_KINDS, repeat=4):
            d = dict(zip(keys, kinds))
            with self.subTest(kinds=d):
                got = R.evidence_level(d)
                if d["baseline"] == R.EV_NONE_ITEM:
                    exp = R.EV_NONE
                elif all(k == R.EV_CURRENT for k in kinds):
                    exp = R.EV_FULL
                elif sum(k in (R.EV_CURRENT, R.EV_LOCATABLE) for k in kinds) >= 2:
                    exp = R.EV_PARTIAL
                else:
                    exp = R.EV_NONE
                self.assertEqual(got, exp)


if __name__ == "__main__":
    unittest.main()
