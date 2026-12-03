"""
compare_models.py — model v1 (deciding) vs model v2 (challenger, + payee signals) and the payee rule (TEJAS step 2b).

Models are compared on the same unseen test set as train.py (70/15/15 by customer, seed 42):
  * rules6 / rules7   the rule engine before / after TEJAS step 2a (payee rule)
  * v1 / v2           the two models' own scores
  * appToday          what the backend decides now: v1 + alert-only rule floor + watchlist hold, seven rules
  * appWithV2         the same decision if v2 replaced v1 (NOT live: v2 only runs next to v1)

The payee rule's three parts (watchlist, possible mule, first large payment to a UPI ID) are measured on the
WHOLE dataset: the rules are fixed numbers, not trained, so every payment is unseen to them and the larger
sample gives steadier counts. A sensitivity table shows what other thresholds would do. Nothing here changes
the rule's numbers; they are reported, and any change is a separate decision.

Limitation: synthetic data. The payee behaviour (how often honest people pay new UPI IDs, how busy mule rings
are, how often a listed mule is paid again) is an assumption of training/generate_data.py, so these numbers show
how the parts behave relative to each other, not real-world accuracy. Fraud counts per scenario are small.

    python -m training.compare_models --data data/synthetic_transactions.csv
"""

from __future__ import annotations

import argparse
import json
import os
import sys

import numpy as np
import pandas as pd
import xgboost as xgb

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from app.features import V1, V2, FeatureSet, probability_to_score
from training.evaluate_floor import apply_app_decision, hard_signal, watchlist_hold
from training.rule_engine import DEFAULTS, PAYEE_RULE
from training.train import (
    OUTPUT_FILES,
    evaluate_scores,
    per_scenario_recall,
    rule_scores_for,
    split_by_customer,
    to_matrix,
)

LEVELS = ("LOW", "MEDIUM", "HIGH", "CRITICAL")


def risk_level(score: np.ndarray) -> np.ndarray:
    """The admin's default bands (decisionForScore)."""
    return np.select([score >= DEFAULTS["criticalMin"], score >= DEFAULTS["highMin"], score >= DEFAULTS["mediumMin"]],
                     ["CRITICAL", "HIGH", "MEDIUM"], default="LOW")


def model_scores(model_dir: str, feature_set: FeatureSet, df: pd.DataFrame) -> np.ndarray:
    booster = xgb.Booster()
    booster.load_model(os.path.join(model_dir, OUTPUT_FILES[feature_set.name][0]))
    prob = booster.predict(xgb.DMatrix(to_matrix(df, feature_set), feature_names=list(feature_set.model_columns)))
    return np.array([probability_to_score(float(p)) for p in prob], dtype=float)


def part_masks(df: pd.DataFrame, rule: dict = PAYEE_RULE) -> dict[str, np.ndarray]:
    """The three parts of fraudDetectionService.payeeCheck, each on its own."""
    vpa = df["payeeIsVpa"] == 1
    return {
        "watchlist": (df["payeeWatchlisted"] == 1).to_numpy(),
        "possibleMule": (vpa & (df["payeeAgeDays"] <= rule["muleMaxAgeDays"])
                         & (df["sendersLast24h"] >= rule["muleMinSenders"])).to_numpy(),
        "firstLargePaymentToUpiId": (vpa & (df["firstTimePayee"] == 1) & (df["hasProfile"] == 1)
                                     & (df["amountToAvgRatio"] > rule["largeRatio"])).to_numpy(),
    }


def fired_stats(mask: np.ndarray, y: np.ndarray) -> dict:
    fired = int(mask.sum())
    fraud = int(y[mask].sum())
    return {"fired": fired, "fraud": fraud, "honest": fired - fraud,
            "precision": round(fraud / fired, 4) if fired else None,
            "fraudCaughtShare": round(fraud / int(y.sum()), 4) if y.sum() else None}


def sensitivity(df: pd.DataFrame, y: np.ndarray) -> dict:
    mule = {}
    for senders in (2, 3, 4, 5):
        for age in (3, 7, 14, 30):
            rule = {**PAYEE_RULE, "muleMinSenders": senders, "muleMaxAgeDays": age}
            mule[f"senders>={senders},age<={age}"] = fired_stats(part_masks(df, rule)["possibleMule"], y)
    first = {}
    for ratio in (2, 3, 5, 10):
        rule = {**PAYEE_RULE, "largeRatio": ratio}
        first[f"ratio>{ratio}"] = fired_stats(part_masks(df, rule)["firstLargePaymentToUpiId"], y)
    return {"possibleMule": mule, "firstLargePaymentToUpiId": first}


def agreement(a: np.ndarray, b: np.ndarray) -> dict:
    la, lb = risk_level(a), risk_level(b)
    table = {x: {z: int(((la == x) & (lb == z)).sum()) for z in LEVELS} for x in LEVELS}
    return {"sameRiskLevelShare": round(float((la == lb).mean()), 5),
            "v1RowsV2Columns": table,
            "meanAbsScoreDifference": round(float(np.abs(a - b).mean()), 3)}


def main(argv=None) -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--data", default="data/synthetic_transactions.csv")
    parser.add_argument("--model-dir", default="model")
    parser.add_argument("--report-dir", default="reports")
    args = parser.parse_args(argv)

    df = pd.read_csv(args.data)
    _, _, test = split_by_customer(df)
    y = test["label"].to_numpy()

    v1 = model_scores(args.model_dir, V1, test)
    v2 = model_scores(args.model_dir, V2, test)
    rules6, rules7 = rule_scores_for(test, V1), rule_scores_for(test, V2)
    hard, hold = hard_signal(test), watchlist_hold(test)
    engines = {
        "rules6": rules6, "rules7": rules7, "v1": v1, "v2": v2,
        "appToday": apply_app_decision(v1, rules7, hard, hold),
        "appWithV2": apply_app_decision(v2, rules7, hard, hold),
    }

    y_all = df["label"].to_numpy()
    report = {
        "dataset": {"file": os.path.basename(args.data), "payments": len(df), "testPayments": len(test),
                    "testFraud": int(y.sum())},
        "engines": {name: evaluate_scores(y, s) for name, s in engines.items()},
        "perScenarioCaughtAtHigh": {name: per_scenario_recall(test, s, DEFAULTS["highMin"])
                                    for name, s in engines.items()},
        "perScenarioCaughtAtMedium": {name: per_scenario_recall(test, s, DEFAULTS["mediumMin"])
                                      for name, s in engines.items()},
        "v1VsV2Agreement": agreement(v1, v2),
        "payeeRule": {
            "numbers": PAYEE_RULE,
            "measuredOn": "whole dataset (fixed rules, nothing trained)",
            "parts": {name: fired_stats(mask, y_all) for name, mask in part_masks(df).items()},
            "baseFraudRate": round(float(y_all.mean()), 5),
        },
        "payeeRuleSensitivity": sensitivity(df, y_all),
    }

    os.makedirs(args.report_dir, exist_ok=True)
    out = os.path.join(args.report_dir, "model_comparison.json")
    with open(out, "w", encoding="utf-8") as fh:
        json.dump(report, fh, indent=2)
    _print(report, out)


def _print(report: dict, out: str) -> None:
    print(f"test set: {report['dataset']['testPayments']:,} payments, {report['dataset']['testFraud']} fraud\n")
    for name, m in report["engines"].items():
        h, md = m["atHigh"], m["atMedium"]
        print(f"{name:<10} PR-AUC {m['prAuc']:.4f} | HIGH P/R {h['precision']:.3f}/{h['recall']:.3f} FP {h['fp']:>4} "
              f"| MEDIUM P/R {md['precision']:.3f}/{md['recall']:.3f} FP {md['fp']:>5}")
    print("\ncaught at HIGH per scenario (" + " | ".join(report["perScenarioCaughtAtHigh"]) + "):")
    scen = report["perScenarioCaughtAtHigh"]
    for s in scen["v1"]:
        cells = " | ".join(f"{scen[e][s]['caughtShare']:>6.1%}" for e in scen)
        print(f"  {s:<20} {cells}   (n={scen['v1'][s]['payments']})")
    a = report["v1VsV2Agreement"]
    print(f"\nv1 vs v2 same risk level: {a['sameRiskLevelShare']:.2%}  mean |Δscore| {a['meanAbsScoreDifference']}")
    print(f"\npayee rule parts on {report['payeeRule']['measuredOn']} (base fraud rate "
          f"{report['payeeRule']['baseFraudRate']:.2%}):")
    for name, st in report["payeeRule"]["parts"].items():
        print(f"  {name:<26} fired {st['fired']:>6,}  fraud {st['fraud']:>4}  precision {st['precision']}")
    print(f"\n→ {out}")


if __name__ == "__main__":
    main()
