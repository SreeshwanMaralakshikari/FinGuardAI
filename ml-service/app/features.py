"""
features.py — the FinGuardAI ML feature contract (single source of truth).

The Node backend builds ONE flat JSON object per payment from data it already
has at scoring time (the transaction being submitted, the customer's
BehaviorProfile, the DeviceReputation document and live velocity counts) and
POSTs it to /predict. This module:

  1. declares every input feature, its type, its allowed range and its meaning;
  2. validates an incoming payload strictly (unknown or missing keys are errors,
     so a renamed field in Node fails loudly instead of silently scoring 0);
  3. converts a validated payload into the model's column order
     (paymentMethod is one-hot encoded here, not in Node);
  4. turns per-feature SHAP contributions into plain-language reasons.

Two feature sets (TEJAS step 2b):
  * V1 — the 15 keys above, used by the deciding model (fg-xgb-1.x). The module-level names
    (CONTRACT_KEYS, MODEL_COLUMNS, validate_features, …) ARE the v1 set, unchanged.
  * V2 — v1 plus five payee signals (who receives the money), used by the challenger model
    (fg-xgb-2.x), which runs next to v1 without deciding. The backend computes them in
    services/payeeService.js (computePayeeSignals) over EARLIER payments only.

The same functions are used by the training pipeline and by the Flask service,
so training and serving can never disagree about column order or encoding.

Conventions the Node feature builder must follow (mirrors the rule engine):
  * "is new" flags are 1 only when the profile list is NON-EMPTY and the value
    is not in it. A customer with no history gets 0 and hasProfile = 0.
  * Ratios use the neutral value 1.0 when there is no profile average/max.
  * deviceReputationScore is 100 when the device has no DeviceReputation
    document yet (same default as fraudDetectionService.deviceCheck).
  * hourOfDay is the payment's local hour in India (Asia/Kolkata), 0-23.
  * Payee signals (v2): firstTimePayee = this customer never paid the payee before;
    payeeAgeDays = whole days since ANYONE first paid it (0 when never paid);
    sendersLast24h = different customers who paid it in the previous 24 h;
    payeeIsVpa = the payee is a UPI ID, not a merchant; payeeWatchlisted = on the active watchlist.
"""

from __future__ import annotations

import math
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

PAYMENT_METHODS: tuple[str, ...] = ("UPI", "CARD", "NET_BANKING", "WALLET")

# Largest payment the app accepts: ₹100 crore. MUST equal MAX_AMOUNT in the backend's
# validators/transactionValidators.js and the form limit in the frontend's
# SubmitTransaction.jsx (a test in each service pins the value). A smaller limit here made the
# service reject very large payments with 422, so they could never be ML-scored.
MAX_AMOUNT = 1_000_000_000


@dataclass(frozen=True)
class NumericFeature:
    name: str
    kind: str            # "float" | "int" | "binary"
    minimum: float
    maximum: float
    description: str
    # Builds a reason sentence from the feature value, or returns None when the
    # value is benign (a positive SHAP push on a benign value is not shown).
    reason: Callable[[float], str | None] | None = None


def _group_indian(digits: str) -> str:
    """'12345678' → '1,23,45,678' (Indian grouping: last three digits, then pairs)."""
    if len(digits) <= 3:
        return digits
    head, tail = digits[:-3], digits[-3:]
    pairs = []
    while len(head) > 2:
        pairs.insert(0, head[-2:])
        head = head[:-2]
    return ",".join([head, *pairs, tail])


def _fmt_inr(value: float) -> str:
    """
    Rupees with Indian digit grouping and at most 2 decimals, trailing zeros dropped —
    the same text the backend's formatRupees (en-IN) produces, so a reason and the SHAP
    value beside it show the amount identically: 150000 → '₹1,50,000', 1234.5 → '₹1,234.5'.
    """
    whole, _, fraction = f"{value:.2f}".partition(".")
    fraction = fraction.rstrip("0")
    return f"₹{_group_indian(whole)}" + (f".{fraction}" if fraction else "")


def _times(value: float) -> str:
    """'21.7×'; large ratios grouped like rupees: 543478.26 → '5,43,478.3×' (same as the backend's label)."""
    whole, _, fraction = f"{value:.1f}".partition(".")
    return f"{_group_indian(whole)}.{fraction}×"


NUMERIC_FEATURES: tuple[NumericFeature, ...] = (
    NumericFeature(
        "amount", "float", 0.01, MAX_AMOUNT,
        "Payment amount in rupees.",
        lambda v: f"Payment amount of {_fmt_inr(v)} raised the risk",
    ),
    NumericFeature(
        "amountToAvgRatio", "float", 0, 1_000_000,
        "amount / customer's rolling average amount (1.0 when no profile).",
        lambda v: f"Amount is {_times(v)} the customer's usual average" if v > 1.5 else None,
    ),
    NumericFeature(
        "amountToMaxRatio", "float", 0, 1_000_000,
        "amount / customer's largest previous amount (1.0 when no profile).",
        lambda v: f"Amount is {_times(v)} the customer's previous largest payment" if v > 1.0 else None,
    ),
    NumericFeature(
        "txnsLastHour", "int", 0, 100_000,
        "Customer's payments in the previous 60 minutes (current one excluded).",
        lambda v: f"{int(v)} payments in the last hour" if v >= 2 else None,
    ),
    NumericFeature(
        "txnsLastDay", "int", 0, 1_000_000,
        "Customer's payments in the previous 24 hours (current one excluded).",
        lambda v: f"{int(v)} payments in the last 24 hours" if v >= 5 else None,
    ),
    NumericFeature(
        "isNewCity", "binary", 0, 1,
        "1 when the city is not among the customer's usual cities.",
        lambda v: "Payment from a city the customer does not usually use" if v == 1 else None,
    ),
    NumericFeature(
        "isNewDevice", "binary", 0, 1,
        "1 when the device is not among the customer's known devices.",
        lambda v: "Payment from a device the customer has not used before" if v == 1 else None,
    ),
    NumericFeature(
        "isNewPaymentMethod", "binary", 0, 1,
        "1 when the payment method is not among the customer's usual methods.",
        lambda v: "Payment method the customer does not usually use" if v == 1 else None,
    ),
    NumericFeature(
        "isUnusualHour", "binary", 0, 1,
        "1 when the hour is not among the customer's usual hours.",
        lambda v: "Payment at an hour the customer does not usually pay" if v == 1 else None,
    ),
    NumericFeature(
        "hourOfDay", "int", 0, 23,
        "Local hour in India (Asia/Kolkata), 0-23.",
        lambda v: f"Payment made at {int(v):02d}:00, a high-risk time of day"
        if (v <= 5 or v >= 23) else None,
    ),
    NumericFeature(
        "deviceReputationScore", "float", 0, 100,
        "Device trust score 0-100 (100 when the device has no history).",
        lambda v: f"Low device trust score ({v:.0f}/100)" if v < 60 else None,
    ),
    NumericFeature(
        "deviceIsBlacklisted", "binary", 0, 1,
        "1 when the device is blacklisted.",
        lambda v: "Device is blacklisted" if v == 1 else None,
    ),
    NumericFeature(
        "isHighRiskMerchant", "binary", 0, 1,
        "1 when the merchant category is in the admin's high-risk list.",
        lambda v: "Merchant category is on the high-risk list" if v == 1 else None,
    ),
    NumericFeature(
        "hasProfile", "binary", 0, 1,
        "1 when the customer has a behaviour profile with at least one payment.",
        lambda v: "New customer with no payment history yet" if v == 0 else None,
    ),
)

# TEJAS step 2b: who receives the money. Reason sentences are shown to the PAYING CUSTOMER too (the backend's
# submit response), so they never reveal other customers' numbers (how many people paid the payee).
MAX_PAYEE_AGE_DAYS = 36_500
PAYEE_FEATURES: tuple[NumericFeature, ...] = (
    NumericFeature(
        "firstTimePayee", "binary", 0, 1,
        "1 when this customer never paid this payee before.",
        lambda v: "First payment to this payee" if v == 1 else None,
    ),
    NumericFeature(
        "payeeAgeDays", "int", 0, MAX_PAYEE_AGE_DAYS,
        "Whole days since anyone first paid this payee (0 when it was never paid before).",
        lambda v: "The payee is a new account" if v <= 7 else None,
    ),
    NumericFeature(
        "sendersLast24h", "int", 0, 1_000_000,
        "Different customers who paid this payee in the previous 24 hours (current payment excluded).",
        lambda v: "The payee is receiving money from many different people" if v >= 3 else None,
    ),
    NumericFeature(
        "payeeIsVpa", "binary", 0, 1,
        "1 when the payee is a UPI ID, 0 when it is a merchant.",
        None,
    ),
    NumericFeature(
        "payeeWatchlisted", "binary", 0, 1,
        "1 when the payee is on the active fraud watchlist.",
        lambda v: "The payee is on the fraud watchlist" if v == 1 else None,
    ),
)

NUMERIC_FEATURE_NAMES: tuple[str, ...] = tuple(f.name for f in NUMERIC_FEATURES)
PAYEE_FEATURE_NAMES: tuple[str, ...] = tuple(f.name for f in PAYEE_FEATURES)
CATEGORICAL_FEATURE = "paymentMethod"

class FeatureValidationError(ValueError):
    """Raised when a payload does not match the contract. `errors` maps key → message."""

    def __init__(self, errors: dict[str, str]):
        self.errors = errors
        super().__init__("; ".join(f"{k}: {v}" for k, v in sorted(errors.items())))


def _validate_numeric(feature: NumericFeature, value: Any) -> tuple[Any, str | None]:
    """(clean value, None) or (None, error message)."""
    # bool is a subclass of int in Python; reject it so true/false is never read as 1/0.
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None, "must be a number"
    if not math.isfinite(value):
        return None, "must be finite"
    if feature.kind in ("int", "binary") and float(value) != int(value):
        return None, "must be a whole number"
    if feature.kind == "binary" and value not in (0, 1):
        return None, "must be 0 or 1"
    if value < feature.minimum or value > feature.maximum:
        return None, f"must be between {feature.minimum:g} and {feature.maximum:g}"
    return (int(value) if feature.kind in ("int", "binary") else float(value)), None


@dataclass(frozen=True)
class FeatureSet:
    """One model's input contract: numeric features (in order) + the one-hot paymentMethod."""
    name: str
    numeric: tuple[NumericFeature, ...]
    numeric_names: tuple[str, ...] = field(init=False)
    contract_keys: tuple[str, ...] = field(init=False)      # every key a payload must have, no more, no fewer
    model_columns: tuple[str, ...] = field(init=False)      # column order the model is trained and served with

    def __post_init__(self):
        names = tuple(f.name for f in self.numeric)
        object.__setattr__(self, "numeric_names", names)
        object.__setattr__(self, "contract_keys", names + (CATEGORICAL_FEATURE,))
        object.__setattr__(self, "model_columns", names + ONE_HOT_COLUMNS)
        object.__setattr__(self, "_by_name", {f.name: f for f in self.numeric})

    def validate(self, payload: Any) -> dict[str, Any]:
        """Validate a raw payload and return a clean dict (numbers as float/int, method upper-case)."""
        if not isinstance(payload, dict):
            raise FeatureValidationError({"features": "must be a JSON object"})
        errors: dict[str, str] = {}
        for key in payload:
            if key not in self.contract_keys:
                errors[str(key)] = "unknown feature"
        clean: dict[str, Any] = {}
        for feature in self.numeric:
            if feature.name not in payload:
                errors[feature.name] = "is required"
                continue
            value, problem = _validate_numeric(feature, payload[feature.name])
            if problem:
                errors[feature.name] = problem
            else:
                clean[feature.name] = value
        method = payload.get(CATEGORICAL_FEATURE)
        if CATEGORICAL_FEATURE not in payload:
            errors[CATEGORICAL_FEATURE] = "is required"
        elif not isinstance(method, str) or method.strip().upper() not in PAYMENT_METHODS:
            errors[CATEGORICAL_FEATURE] = f"must be one of {', '.join(PAYMENT_METHODS)}"
        else:
            clean[CATEGORICAL_FEATURE] = method.strip().upper()
        if errors:
            raise FeatureValidationError(errors)
        return clean

    def to_model_row(self, clean: dict[str, Any]) -> list[float]:
        """Convert a validated payload into one row in model_columns order."""
        row = [float(clean[name]) for name in self.numeric_names]
        row.extend(1.0 if clean[CATEGORICAL_FEATURE] == m else 0.0 for m in PAYMENT_METHODS)
        return row

    def group_contributions(self, column_contribs: list[float]) -> dict[str, float]:
        """
        Fold per-column SHAP values back onto contract features.
        The four paymentMethod_* columns are summed into one 'paymentMethod' value
        (SHAP values are additive, so the sum is exact).
        """
        if len(column_contribs) != len(self.model_columns):
            raise ValueError(f"expected {len(self.model_columns)} contributions, got {len(column_contribs)}")
        grouped = {name: float(column_contribs[i]) for i, name in enumerate(self.numeric_names)}
        offset = len(self.numeric_names)
        grouped[CATEGORICAL_FEATURE] = float(sum(column_contribs[offset:]))
        return grouped

    def build_reason_details(self, clean: dict[str, Any], grouped: dict[str, float]) -> list[tuple[str, str]]:
        """
        (feature, sentence) pairs for the features that pushed the risk UP the most,
        strongest first. The feature name lets the backend classify the alert
        (e.g. isNewDevice → NEW_DEVICE) without parsing the sentence.
        """
        ranked = sorted(grouped.items(), key=lambda kv: kv[1], reverse=True)
        details: list[tuple[str, str]] = []
        for name, contribution in ranked:
            if contribution < REASON_MIN_CONTRIBUTION or len(details) >= MAX_REASONS:
                break
            if name == CATEGORICAL_FEATURE:
                text = f"Payment method {clean[CATEGORICAL_FEATURE]} raised the risk"
            else:
                template = self._by_name[name].reason
                text = template(clean[name]) if template else None
            if text:
                details.append((name, text))
        return details

    def contract_description(self) -> list[dict[str, Any]]:
        """Machine-readable contract, served by GET /contract and stored in the model's meta file."""
        described = [
            {"name": f.name, "type": f.kind, "min": f.minimum, "max": f.maximum, "description": f.description}
            for f in self.numeric
        ]
        described.append({
            "name": CATEGORICAL_FEATURE,
            "type": "enum",
            "values": list(PAYMENT_METHODS),
            "description": "Transaction payment method.",
        })
        return described


# A feature's push must be at least this large (in log-odds) to become a reason.
REASON_MIN_CONTRIBUTION = 0.10
MAX_REASONS = 5

ONE_HOT_COLUMNS: tuple[str, ...] = tuple(f"paymentMethod_{m}" for m in PAYMENT_METHODS)
V1 = FeatureSet("v1", NUMERIC_FEATURES)
V2 = FeatureSet("v2", NUMERIC_FEATURES + PAYEE_FEATURES)
FEATURE_SETS: dict[str, FeatureSet] = {"v1": V1, "v2": V2}

# ─── The v1 contract under its original names (backend, training and tests use these) ───
# Every key the Node backend must send — no more, no fewer.
CONTRACT_KEYS: tuple[str, ...] = V1.contract_keys
# Column order the model is trained and served with.
MODEL_COLUMNS: tuple[str, ...] = V1.model_columns


def validate_features(payload: Any) -> dict[str, Any]:
    """Validate a raw v1 payload (see FeatureSet.validate)."""
    return V1.validate(payload)


def to_model_row(clean: dict[str, Any]) -> list[float]:
    """Convert a validated v1 payload into one row in MODEL_COLUMNS order."""
    return V1.to_model_row(clean)


def group_contributions(column_contribs: list[float]) -> dict[str, float]:
    """v1 SHAP folding (see FeatureSet.group_contributions)."""
    return V1.group_contributions(column_contribs)


def probability_to_score(probability: float) -> int:
    """
    fraudScore = round(100 × p), rounding halves UP like JavaScript Math.round,
    so the score is identical whichever side computes it. Clamped to 0..100.
    """
    return int(min(100, max(0, math.floor(probability * 100 + 0.5))))


def build_reason_details(clean: dict[str, Any], grouped: dict[str, float]) -> list[tuple[str, str]]:
    """v1 reasons (see FeatureSet.build_reason_details)."""
    return V1.build_reason_details(clean, grouped)


def build_reasons(clean: dict[str, Any], grouped: dict[str, float]) -> list[str]:
    """Plain-language reasons only (see build_reason_details)."""
    return [text for _, text in build_reason_details(clean, grouped)]


def contract_description() -> list[dict[str, Any]]:
    """The v1 contract, served by GET /contract and stored in model_meta.json."""
    return V1.contract_description()
