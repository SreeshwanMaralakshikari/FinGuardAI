"""
FinGuardAI ML service — Flask application factory.

Endpoints
  GET  /health    no auth. Liveness + model version (Render health check and
                  the backend's wake-up ping).
  GET  /contract  X-API-Key. The feature contract the backend must send.
  POST /predict   X-API-Key. Body {"features": {...}} → score + SHAP explanation.

Champion / challenger (TEJAS step 2b): model v1 always decides. A payload with the five payee signals (the v2
contract) is scored by v1 on its v1 inputs, exactly as before, and ALSO by the challenger v2 when it is loaded;
its result is returned in an extra "challenger" block that the backend stores for comparison only. A v1
payload gets the same answer as before, without the block.

Every response is JSON, including errors: {"error": {"code", "message", ...}}.
"""

from __future__ import annotations

import hmac
import logging
import time
import uuid

from flask import Flask, g, jsonify, request
from werkzeug.exceptions import HTTPException

from app.config import MAX_REQUEST_BYTES, Settings, load_settings
from app.features import (
    PAYEE_FEATURE_NAMES,
    V1,
    V2,
    FeatureValidationError,
    contract_description,
)
from app.model import FraudModel, load_challenger

log = logging.getLogger("finguardai.ml")


def _error(status: int, code: str, message: str, **extra):
    body = {"error": {"code": code, "message": message, **extra}}
    return jsonify(body), status


_LOAD = object()   # create_app(challenger=…) default: load it from the settings


def create_app(settings: Settings | None = None, model: FraudModel | None = None,
               challenger: FraudModel | None | object = _LOAD) -> Flask:
    settings = settings or load_settings()
    logging.basicConfig(level=settings.log_level,
                        format="%(asctime)s %(levelname)s %(name)s %(message)s")
    model = model or FraudModel(settings.model_path, settings.meta_path)
    if challenger is _LOAD:
        challenger = load_challenger(settings)
    log.info("model %s loaded%s", model.version,
             f"; challenger {challenger.version}" if challenger else "; no challenger")

    app = Flask(__name__)
    app.config["MAX_CONTENT_LENGTH"] = MAX_REQUEST_BYTES
    app.json.sort_keys = False

    @app.before_request
    def _start():
        g.started = time.perf_counter()
        incoming = request.headers.get("X-Request-Id", "")
        # Accept the backend's id only if it is short and printable; else make one.
        g.request_id = incoming if 0 < len(incoming) <= 64 and incoming.isprintable() else uuid.uuid4().hex

    @app.after_request
    def _finish(response):
        response.headers["X-Request-Id"] = g.get("request_id", "")
        response.headers["Cache-Control"] = "no-store"
        response.headers["X-Content-Type-Options"] = "nosniff"
        if request.path != "/health":
            elapsed = (time.perf_counter() - g.get("started", time.perf_counter())) * 1000
            log.info("%s %s %s %.1fms id=%s", request.method, request.path,
                     response.status_code, elapsed, g.get("request_id"))
        return response

    def _authorised() -> bool:
        supplied = request.headers.get("X-API-Key", "")
        return hmac.compare_digest(supplied.encode(), settings.api_key.encode())

    @app.get("/health")
    def health():
        return jsonify({"status": "ok", "modelVersion": model.version,
                        "challengerVersion": challenger.version if challenger else None})

    @app.get("/contract")
    def contract():
        if not _authorised():
            return _error(401, "UNAUTHORIZED", "Missing or invalid API key")
        return jsonify({
            "modelVersion": model.version,
            "features": contract_description(),
            # the v2 contract (v1 + payee signals): a payload in this shape is also scored by the challenger
            "challenger": ({"modelVersion": challenger.version, "features": V2.contract_description()}
                           if challenger else None),
        })

    @app.post("/predict")
    def predict():
        if not _authorised():
            return _error(401, "UNAUTHORIZED", "Missing or invalid API key")
        if not request.is_json:
            return _error(415, "UNSUPPORTED_MEDIA_TYPE", "Content-Type must be application/json")
        body = request.get_json(silent=True)
        if not isinstance(body, dict) or "features" not in body:
            return _error(400, "BAD_REQUEST", 'Body must be a JSON object with a "features" object')
        features = body["features"]
        # Any payee signal → the whole v2 contract is required (no partial payee data).
        with_payee = isinstance(features, dict) and any(k in features for k in PAYEE_FEATURE_NAMES)
        try:
            clean = (V2 if with_payee else V1).validate(features)
        except FeatureValidationError as exc:
            return _error(422, "INVALID_FEATURES", "Feature payload does not match the contract",
                          fields=exc.errors)

        result = model.predict({k: clean[k] for k in V1.contract_keys})
        answer = {
            "modelVersion": model.version,
            "fraudProbability": round(result.probability, 6),
            "fraudScore": result.score,
            "baseValue": round(result.base_value, 6),
            "contributions": result.contributions,
            "reasons": result.reasons,
            "reasonFeatures": result.reason_features,
        }
        if with_payee and challenger:
            other = challenger.predict(clean)
            answer["challenger"] = {
                "modelVersion": challenger.version,
                "fraudProbability": round(other.probability, 6),
                "fraudScore": other.score,
                "reasons": other.reasons,
                "reasonFeatures": other.reason_features,
            }
        return jsonify(answer)

    @app.errorhandler(HTTPException)
    def _http_error(exc: HTTPException):
        codes = {404: "NOT_FOUND", 405: "METHOD_NOT_ALLOWED", 413: "PAYLOAD_TOO_LARGE"}
        return _error(exc.code or 500, codes.get(exc.code, "HTTP_ERROR"), exc.description or exc.name)

    @app.errorhandler(Exception)
    def _unexpected(exc: Exception):
        log.exception("unhandled error id=%s", g.get("request_id"))
        return _error(500, "INTERNAL_ERROR", "The ML service failed to score this request")

    return app
