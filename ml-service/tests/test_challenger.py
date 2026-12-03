"""
TEJAS step 2b: the v2 feature set, the challenger model next to v1, the payee world of the generator, the payee
rule port and the app decision used in training/compare_models.py.
"""

import hashlib
import itertools
import json
import math
import os
import shutil
from typing import ClassVar

import numpy as np
import pandas as pd
import pytest

from app.config import Settings
from app.features import (
    CONTRACT_KEYS,
    MODEL_COLUMNS,
    PAYEE_FEATURE_NAMES,
    V1,
    V2,
    FeatureValidationError,
    contract_description,
    validate_features,
)
from app.model import FraudModel, ModelLoadError, load_challenger
from app.server import create_app
from tests.conftest import (
    ACCOUNT_TAKEOVER,
    MODEL_DIR,
    QUIET_PAYEE,
    TEST_KEY,
    valid_features,
    valid_features_v2,
)

PAYEE = list(PAYEE_FEATURE_NAMES)


def logit(p):
    return math.log(p / (1 - p))


# ─── feature sets ──────────────────────────────────────────────────────────────
class TestFeatureSets:
    def test_v1_is_the_unchanged_contract(self):
        assert V1.contract_keys == CONTRACT_KEYS and len(CONTRACT_KEYS) == 15
        assert V1.model_columns == MODEL_COLUMNS and len(MODEL_COLUMNS) == 18
        assert V1.contract_description() == contract_description()
        assert validate_features(valid_features()) == V1.validate(valid_features())

    def test_v2_is_v1_plus_five_payee_signals(self):
        assert PAYEE == ["firstTimePayee", "payeeAgeDays", "sendersLast24h", "payeeIsVpa", "payeeWatchlisted"]
        assert V2.contract_keys == V1.numeric_names + tuple(PAYEE) + ("paymentMethod",)
        assert V2.model_columns[:14] == V1.model_columns[:14]
        assert V2.model_columns[-4:] == V1.model_columns[-4:]
        assert len(V2.model_columns) == 23

    def test_v1_refuses_payee_keys_and_v2_requires_all_five(self):
        with pytest.raises(FeatureValidationError) as exc:
            V1.validate(valid_features_v2())
        assert set(exc.value.errors) == set(PAYEE) and set(exc.value.errors.values()) == {"unknown feature"}
        with pytest.raises(FeatureValidationError) as exc:
            V2.validate({**valid_features(), "firstTimePayee": 1})
        assert set(exc.value.errors) == set(PAYEE) - {"firstTimePayee"}

    @pytest.mark.parametrize("key,value,message", [
        ("firstTimePayee", 2, "must be 0 or 1"),
        ("payeeWatchlisted", True, "must be a number"),
        ("payeeAgeDays", -1, "must be between 0 and 36500"),
        ("payeeAgeDays", 2.5, "must be a whole number"),
        ("sendersLast24h", float("inf"), "must be finite"),
    ])
    def test_v2_bounds(self, key, value, message):
        with pytest.raises(FeatureValidationError) as exc:
            V2.validate(valid_features_v2(**{key: value}))
        assert exc.value.errors == {key: message}

    def test_payee_reasons_never_show_other_customers_numbers(self):
        """The paying customer sees these sentences (the backend's submit response)."""
        by_name = {f.name: f for f in V2.numeric}
        assert by_name["sendersLast24h"].reason(17) == "The payee is receiving money from many different people"
        assert by_name["sendersLast24h"].reason(2) is None
        assert by_name["payeeAgeDays"].reason(3) == "The payee is a new account"
        assert by_name["payeeAgeDays"].reason(8) is None
        assert by_name["payeeIsVpa"].reason is None
        assert by_name["payeeWatchlisted"].reason(1) == "The payee is on the fraud watchlist"
        assert by_name["firstTimePayee"].reason(0) is None


# ─── the challenger model ─────────────────────────────────────────────────────
class TestChallengerModel:
    def test_meta_matches_code(self, challenger):
        assert challenger.version == "fg-xgb-2.0.0" == challenger.meta["modelVersion"]
        assert challenger.meta["featureSet"] == "v2"
        assert challenger.meta["modelColumns"] == list(V2.model_columns)
        assert challenger.meta["contract"] == V2.contract_description()
        assert challenger.meta["dataset"]["source"].startswith("synthetic")
        assert challenger.feature_set is V2

    @pytest.mark.parametrize("overrides", [{}, ACCOUNT_TAKEOVER, {"payeeIsVpa": 1, "firstTimePayee": 1, "payeeAgeDays": 0,
                                                                   "sendersLast24h": 6}])
    def test_shap_adds_up_and_covers_every_contract_key(self, challenger, overrides):
        result = challenger.predict(V2.validate(valid_features_v2(**overrides)))
        assert {c["feature"] for c in result.contributions} == set(V2.contract_keys)
        total = result.base_value + sum(c["shap"] for c in result.contributions)
        p = min(max(result.probability, 1e-7), 1 - 1e-7)
        assert total == pytest.approx(logit(p), abs=1e-3)
        assert set(result.reason_features) <= set(V2.contract_keys)

    def test_payee_monotonic_constraints_hold(self, challenger):
        """A riskier payee value never lowers the probability (training/train.py MONOTONE_PAYEE)."""
        from training.train import MONOTONE_PAYEE
        sweeps = {"firstTimePayee": [0, 1], "payeeAgeDays": [3000, 365, 30, 7, 1, 0],
                  "sendersLast24h": [0, 1, 2, 3, 6, 20], "payeeWatchlisted": [0, 1]}
        assert set(sweeps) == set(MONOTONE_PAYEE)
        bases = [valid_features_v2(), valid_features_v2(**ACCOUNT_TAKEOVER, payeeIsVpa=1),
                 valid_features_v2(amountToAvgRatio=6.0, payeeIsVpa=1, paymentMethod="UPI")]
        for base in bases:
            for name, values in sweeps.items():
                probs = [challenger.predict(V2.validate({**base, name: v})).probability for v in values]
                assert all(b >= a - 1e-6 for a, b in itertools.pairwise(probs)), (name, base, probs)

    def test_one_payee_signal_alone_does_not_alert(self, challenger):
        """Honest customers pay new people and new shops every day: one payee fact must not raise an alert."""
        for overrides in ({"firstTimePayee": 1}, {"payeeIsVpa": 1}, {"payeeAgeDays": 0},
                          {"payeeIsVpa": 1, "firstTimePayee": 1, "payeeAgeDays": 0}):
            assert challenger.predict(V2.validate(valid_features_v2(**overrides))).score < 25, overrides

    def test_scam_pattern_scores_higher_than_v1_sees_it(self, model, challenger):
        """A known customer paying a NEW person's UPI ID 8× the usual amount from their own phone (the D2 scam case)."""
        scam = valid_features(amount=8000.0, amountToAvgRatio=8.0, amountToMaxRatio=2.5)
        v1 = model.predict(validate_features(scam)).score
        v2 = challenger.predict(V2.validate({**scam, "firstTimePayee": 1, "payeeAgeDays": 0, "sendersLast24h": 0,
                                             "payeeIsVpa": 1, "payeeWatchlisted": 0})).score
        assert v2 > v1

    def test_v2_meta_with_v1_feature_set_fails(self):
        with pytest.raises(ModelLoadError, match="v1 feature set"):
            FraudModel(os.path.join(MODEL_DIR, "fraud_model_v2.json"), os.path.join(MODEL_DIR, "model_meta_v2.json"))

    def test_load_challenger_off_missing_and_broken(self, tmp_path):
        base = {"api_key": TEST_KEY, "log_level": "WARNING"}
        assert load_challenger(Settings(model_dir=MODEL_DIR, challenger_enabled=False, **base)) is None
        assert load_challenger(Settings(model_dir=str(tmp_path), **base)) is None           # not shipped
        assert load_challenger(Settings(model_dir=MODEL_DIR, **base)).version == "fg-xgb-2.0.0"
        shutil.copy(os.path.join(MODEL_DIR, "fraud_model_v2.json"), tmp_path / "fraud_model_v2.json")
        with pytest.raises(ModelLoadError):                                                  # meta missing
            load_challenger(Settings(model_dir=str(tmp_path), **base))

    @pytest.mark.parametrize("value,expected", [(None, True), ("on", True), ("off", False), ("OFF", False),
                                                ("0", False), ("false", False)])
    def test_ml_challenger_setting(self, value, expected):
        from app.config import load_settings
        env = {"ML_API_KEY": TEST_KEY, **({"ML_CHALLENGER": value} if value is not None else {})}
        assert load_settings(env).challenger_enabled is expected


# ─── the API ─────────────────────────────────────────────────────────────────
class TestApi:
    def test_v1_payload_is_answered_exactly_as_before(self, client, auth, model):
        res = client.post("/predict", json={"features": valid_features(**ACCOUNT_TAKEOVER)}, headers=auth)
        body = res.get_json()
        assert res.status_code == 200 and "challenger" not in body
        assert body["fraudScore"] == model.predict(validate_features(valid_features(**ACCOUNT_TAKEOVER))).score

    def test_v2_payload_v1_decides_unchanged_and_challenger_is_added(self, client, auth, model, challenger):
        v1_body = client.post("/predict", json={"features": valid_features(**ACCOUNT_TAKEOVER)}, headers=auth).get_json()
        payload = valid_features_v2(**ACCOUNT_TAKEOVER, payeeIsVpa=1, firstTimePayee=1, payeeAgeDays=0)
        body = client.post("/predict", json={"features": payload}, headers=auth).get_json()
        assert {k: v for k, v in body.items() if k != "challenger"} == v1_body     # v1's answer is untouched
        expected = challenger.predict(V2.validate(payload))
        assert body["challenger"] == {
            "modelVersion": "fg-xgb-2.0.0",
            "fraudProbability": round(expected.probability, 6),
            "fraudScore": expected.score,
            "reasons": expected.reasons,
            "reasonFeatures": expected.reason_features,
        }
        assert list(body)[-1] == "challenger"

    def test_partial_payee_data_is_a_422(self, client, auth):
        res = client.post("/predict", json={"features": {**valid_features(), "payeeIsVpa": 1}}, headers=auth)
        assert res.status_code == 422
        assert set(res.get_json()["error"]["fields"]) == set(PAYEE) - {"payeeIsVpa"}

    def test_challenger_off_v2_payload_still_scored_by_v1(self, settings, model, auth):
        app = create_app(settings=settings, model=model, challenger=None)
        app.testing = True
        c = app.test_client()
        res = c.post("/predict", json={"features": valid_features_v2()}, headers=auth)
        assert res.status_code == 200 and "challenger" not in res.get_json()
        assert c.get("/health").get_json()["challengerVersion"] is None
        assert c.get("/contract", headers=auth).get_json()["challenger"] is None

    def test_contract_lists_the_challenger_contract(self, client, auth):
        body = client.get("/contract", headers=auth).get_json()
        assert body["features"] == contract_description()
        assert body["challenger"]["modelVersion"] == "fg-xgb-2.0.0"
        assert [f["name"] for f in body["challenger"]["features"]] == list(V2.contract_keys)

    def test_a_v2_payload_fits_the_request_size_limit(self):
        from app.config import MAX_REQUEST_BYTES
        assert len(json.dumps({"features": valid_features_v2(amount=999999999.99)})) < MAX_REQUEST_BYTES / 4


# ─── generator: payees ────────────────────────────────────────────────────────
class TestGeneratorPayees:
    # Fingerprints of the v1 columns, taken from the generator BEFORE payees were added (3 Dec 2026). The payee
    # draws use a separate random stream, so the dataset model v1 was trained on can never change.
    V1_FINGERPRINTS: ClassVar[dict] = {
        (80, 20, 7): "9d6ea545a429a5a742e98dbb23e9a1a26c32bc10d57146082950392719454217",
        (300, 40, 42): "8c39c3f0950c7e403ded25c906efd213987035892102d59af10e4e19c74a3156",
    }

    def test_v1_columns_are_unchanged(self):
        from training.generate_data import simulate
        cols = list(CONTRACT_KEYS) + ["label", "scenario", "customerId", "dayIndex"]
        for (n, days, seed), expected in self.V1_FINGERPRINTS.items():
            rows = simulate(n, days, seed=seed)
            got = hashlib.sha256(json.dumps([[r[c] for c in cols] for r in rows]).encode()).hexdigest()
            assert got == expected, (n, days, seed)

    def test_payee_signals_are_valid_and_vary(self):
        from training.generate_data import simulate
        rows = simulate(300, 40, seed=42)
        df = pd.DataFrame(rows)
        assert set(df["payeeIsVpa"]) == {0, 1} and set(df["firstTimePayee"]) == {0, 1}
        assert (df["payeeAgeDays"] >= 365).any() and (df["payeeAgeDays"] == 0).any()
        assert ((df["payeeIsVpa"] == 0) | (df["paymentMethod"] == "UPI")).all()   # a UPI ID is paid by UPI only

    def test_signals_follow_the_backend_definitions(self):
        """PayeeWorld.signals mirrors payeeService.computePayeeSignals: earlier payments only, 24 h window."""
        from training.generate_data import PREHISTORY_DAY, PayeeWorld
        w = PayeeWorld(seed=1, n_customers=10, days=10)
        key = "vpa:test01@okbank"
        assert w.signals(key, 1, 5.0) == {"firstTimePayee": 1, "payeeAgeDays": 0, "sendersLast24h": 0,
                                          "payeeIsVpa": 1, "payeeWatchlisted": 0}
        w.record(key, 1, 5.0)
        w.record(key, 2, 5.5)
        w.record(key, 2, 5.6)                                 # same sender twice → counted once
        assert w.signals(key, 1, 5.9) == {"firstTimePayee": 0, "payeeAgeDays": 0, "sendersLast24h": 2,
                                          "payeeIsVpa": 1, "payeeWatchlisted": 0}
        assert w.signals(key, 3, 6.0)["sendersLast24h"] == 2   # exactly 24 h later: still inside (>= now - 24 h)
        assert w.signals(key, 3, 6.55)["sendersLast24h"] == 1  # customer 1's payment left the window
        assert w.signals(key, 3, 7.0)["payeeAgeDays"] == 2
        assert w.signals("merchant:grocery-000", 3, 0.5)["payeeAgeDays"] == math.floor(0.5 - PREHISTORY_DAY)
        assert w.signals("merchant:grocery-000", 3, 0.5)["payeeIsVpa"] == 0

    def test_watchlist_follows_reports_and_honest_entries_are_removed(self):
        from training.generate_data import PayeeWorld
        w = PayeeWorld(seed=3, n_customers=10, days=10)
        listed = [k for k in (f"vpa:m{i}@okbank" for i in range(200)) if not w.report(k, 1.0, "blocked", True)]
        on = sum(w.listed(k, 20.0) for k in listed)
        assert 100 < on < 180                                  # 70 % of seen fraud reports lead to a listing
        assert all(not w.listed(k, 1.0) for k in listed)       # never before the case is confirmed
        honest = [f"vpa:p{i}@okbank" for i in range(400)]
        for k in honest:
            w.report(k, 1.0, "approved", False)
        assert 0 < sum(w.listed(k, 10.0) for k in honest) < 160
        assert sum(w.listed(k, 60.0) for k in honest) == 0     # wrong entries are removed after review
        w.report("merchant:food-001", 1.0, "blocked", True)
        assert not w.listed("merchant:food-001", 30.0)         # merchants are never listed automatically


# ─── rule engine: payee rule port ────────────────────────────────────────────
class TestPayeeRulePort:
    """Same cases as the backend's tests/tejas.payeeScoring.units.test.js (payeeCheck)."""

    def points(self, **o):
        from training.rule_engine import payee_points
        return payee_points(valid_features_v2(**o))

    def test_numbers_match_the_backend(self):
        from training.rule_engine import PAYEE_RULE
        assert PAYEE_RULE == {"watchlistPoints": 50, "mulePoints": 25, "muleMaxAgeDays": 7, "muleMinSenders": 3,
                              "firstLargePoints": 10, "largeRatio": 3, "max": 60}

    def test_quiet_payee_and_v1_rows_score_zero(self):
        from training.rule_engine import payee_points, rule_score_row
        assert self.points() == 0
        assert payee_points(valid_features()) == 0
        assert rule_score_row(valid_features(isHighRiskMerchant=1)) == rule_score_row(
            valid_features_v2(isHighRiskMerchant=1)) == 35

    def test_watchlist_follows_the_high_band(self):
        from training.rule_engine import DEFAULTS, payee_points
        assert self.points(payeeWatchlisted=1) == 50
        assert payee_points(valid_features_v2(payeeWatchlisted=1), {**DEFAULTS, "highMin": 70}) == 70
        assert self.points(payeeWatchlisted=1, payeeIsVpa=0) == 50          # merchants too

    @pytest.mark.parametrize("age,senders,vpa,expected", [
        (0, 3, 1, 25), (7, 3, 1, 25), (8, 50, 1, 0), (0, 2, 1, 0), (0, 40, 0, 0)])
    def test_possible_mule(self, age, senders, vpa, expected):
        assert self.points(payeeAgeDays=age, sendersLast24h=senders, payeeIsVpa=vpa) == expected

    @pytest.mark.parametrize("ratio,first,profile,vpa,expected", [
        (3.5, 1, 1, 1, 10), (3.0, 1, 1, 1, 0), (9.0, 0, 1, 1, 0), (9.0, 1, 0, 1, 0), (9.0, 1, 1, 0, 0)])
    def test_first_large_payment_to_a_upi_id(self, ratio, first, profile, vpa, expected):
        assert self.points(amountToAvgRatio=ratio, firstTimePayee=first, hasProfile=profile, payeeIsVpa=vpa) == expected

    def test_cap_and_total(self):
        from training.rule_engine import rule_score_row
        assert self.points(payeeWatchlisted=1, payeeIsVpa=1, payeeAgeDays=0, sendersLast24h=5,
                           firstTimePayee=1, amountToAvgRatio=9.0) == 60
        # amount 15 (3.5× the average) + payee 10 = 25: MEDIUM, as in the backend API test
        assert rule_score_row(valid_features_v2(amountToAvgRatio=3.5, firstTimePayee=1, payeeIsVpa=1)) == 25


# ─── app decision (compare_models) ───────────────────────────────────────────
class TestAppDecision:
    def test_hold_matches_the_backend(self):
        """Same table as the backend's applyRuleFloor hold tests."""
        from training.evaluate_floor import apply_app_decision
        ml = np.array([3, 3, 3, 80, 3, 3], dtype=float)
        rule = np.array([50, 100, 20, 50, 80, 20], dtype=float)
        hard = np.array([False, False, False, False, True, True])
        hold = np.array([True, True, True, True, False, False])
        assert apply_app_decision(ml, rule, hard, hold).tolist() == [50, 100, 50, 80, 49, 3]

    def test_watchlist_hold_needs_the_column(self):
        from training.evaluate_floor import watchlist_hold
        assert watchlist_hold(pd.DataFrame({"amount": [1.0, 2.0]})).tolist() == [False, False]
        assert watchlist_hold(pd.DataFrame({"payeeWatchlisted": [0, 1]})).tolist() == [False, True]

    def test_v2_monotone_string_and_output_files(self):
        from training.train import (
            MONOTONE_CONSTRAINTS,
            OUTPUT_FILES,
            monotone_constraints,
        )
        assert monotone_constraints(V1) == MONOTONE_CONSTRAINTS
        signs = dict(zip(V2.model_columns, monotone_constraints(V2).strip("()").split(","), strict=True))
        assert signs["firstTimePayee"] == "1" and signs["payeeAgeDays"] == "-1"
        assert signs["sendersLast24h"] == "1" and signs["payeeWatchlisted"] == "1" and signs["payeeIsVpa"] == "0"
        assert OUTPUT_FILES["v1"][0] == "fraud_model.json" and OUTPUT_FILES["v2"][0] == "fraud_model_v2.json"

    def test_reports_are_consistent_with_the_shipped_models(self):
        root = os.path.dirname(MODEL_DIR)
        with open(os.path.join(root, "reports", "model_comparison.json"), encoding="utf-8") as fh:
            cmp = json.load(fh)
        with open(os.path.join(MODEL_DIR, "model_meta_v2.json"), encoding="utf-8") as fh:
            meta = json.load(fh)
        assert cmp["engines"]["v2"]["prAuc"] == meta["testMetrics"]["ml"]["prAuc"]
        with open(os.path.join(MODEL_DIR, "model_meta.json"), encoding="utf-8") as fh:
            meta1 = json.load(fh)
        assert cmp["engines"]["v1"]["prAuc"] == meta1["testMetrics"]["ml"]["prAuc"]
        assert cmp["engines"]["rules6"] == meta1["testMetrics"]["ruleEngine"]
        assert cmp["payeeRule"]["numbers"]["max"] == 60
        assert QUIET_PAYEE["payeeAgeDays"] > 7
