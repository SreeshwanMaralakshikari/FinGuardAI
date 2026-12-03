"""
model.py — loads the trained booster once and scores one payment at a time.

Explanations use XGBoost's own TreeSHAP (predict(pred_contribs=True)). It is the
same exact algorithm as shap.TreeExplainer, without shipping the shap, pandas
and scikit-learn packages to the server (tests/test_model.py proves the values
match). The contributions are in log-odds and add up exactly to the model's raw
output: baseValue + Σ contributions = logit(probability).

TEJAS step 2b: a model is loaded with its feature set (v1 = the deciding model, v2 = the challenger with the
payee signals). load_challenger() returns the v2 model, or None when it is switched off or not shipped.
"""

from __future__ import annotations

import json
import logging
import os
import threading
from dataclasses import dataclass

import numpy as np
import xgboost as xgb

from app.features import V1, V2, FeatureSet, probability_to_score

log = logging.getLogger("finguardai.ml")


class ModelLoadError(RuntimeError):
    pass


@dataclass(frozen=True)
class Prediction:
    probability: float
    score: int
    base_value: float
    contributions: list      # [{"feature", "value", "shap"}] sorted by |shap| desc
    reasons: list            # plain-language sentences, strongest first
    reason_features: list    # the contract feature behind each sentence (same order)


class FraudModel:
    def __init__(self, model_path: str, meta_path: str, feature_set: FeatureSet = V1):
        self.feature_set = feature_set
        columns = list(feature_set.model_columns)
        try:
            with open(meta_path, encoding="utf-8") as fh:
                self.meta = json.load(fh)
            booster = xgb.Booster()
            booster.load_model(model_path)
        except (OSError, ValueError, xgb.core.XGBoostError) as exc:
            raise ModelLoadError(f"could not load model from {model_path}: {exc}") from exc

        # Fail at start-up, not on the first payment, if code and model disagree.
        meta_name = os.path.basename(meta_path)
        if list(self.meta.get("modelColumns", [])) != columns:
            raise ModelLoadError(f"{meta_name} columns do not match the {feature_set.name} feature set (app.features)")
        if booster.feature_names is not None and list(booster.feature_names) != columns:
            raise ModelLoadError(f"booster feature names do not match the {feature_set.name} feature set (app.features)")

        booster.set_param({"nthread": 1})   # tiny inputs; avoid oversubscribing a small instance
        self._booster = booster
        self._lock = threading.Lock()       # serialise predict calls; each takes ~1 ms
        self.version = str(self.meta.get("modelVersion", "unknown"))

    def predict(self, clean: dict) -> Prediction:
        fs = self.feature_set
        row = np.asarray([fs.to_model_row(clean)], dtype=np.float32)
        dmatrix = xgb.DMatrix(row, feature_names=list(fs.model_columns))
        with self._lock:
            probability = float(self._booster.predict(dmatrix)[0])
            contribs = self._booster.predict(dmatrix, pred_contribs=True)[0]

        column_contribs = [float(v) for v in contribs[:-1]]
        base_value = float(contribs[-1])                       # last column is the bias
        grouped = fs.group_contributions(column_contribs)

        contributions = sorted(
            (
                {
                    "feature": name,
                    "value": clean[name],
                    "shap": round(shap_value, 6),
                }
                for name, shap_value in grouped.items()
            ),
            key=lambda item: abs(item["shap"]),
            reverse=True,
        )
        details = fs.build_reason_details(clean, grouped)
        return Prediction(
            probability=probability,
            score=probability_to_score(probability),
            base_value=base_value,
            contributions=contributions,
            reasons=[text for _, text in details],
            reason_features=[name for name, _ in details],
        )


def load_challenger(settings) -> FraudModel | None:
    """
    The v2 challenger, or None when ML_CHALLENGER=off or its files are not shipped. A challenger whose files are
    present but broken fails the start-up (like v1): a bad deploy must not go unnoticed.
    """
    if not settings.challenger_enabled:
        log.info("challenger model switched off (ML_CHALLENGER=off)")
        return None
    paths = (settings.challenger_model_path, settings.challenger_meta_path)
    if not any(os.path.exists(p) for p in paths):
        log.info("no challenger model in %s", settings.model_dir)
        return None
    return FraudModel(*paths, feature_set=V2)
