"""Bitvavo Bitcoin spot trading and withdrawal adapter."""

import hashlib
import hmac
import json
import time
from contextlib import contextmanager
from datetime import UTC, datetime
from decimal import Decimal
from urllib.parse import urlencode

import requests

from app.exchanges.exchange_errors import DefinitiveRejection, ExchangeError, WithdrawalHistoryLimit
from app.exchanges.permissions import probe_timeout
from app.exchanges.read_cache import ReadCache

BASE_URL = "https://api.bitvavo.com/v2"


class Bitvavo:
    probe_deadline: float | None = None

    def __init__(self, api_key=None, api_secret=None):
        self.key = api_key
        self.secret = api_secret
        if not self.key or not self.secret:
            raise ValueError("Configure the Bitvavo API key and secret in Settings")
        self.session = requests.Session()
        self.exchange_name = "BITVAVO"
        self.supports_withdrawal_idempotency = True
        self._reads = ReadCache()
        self._markets = {}
        self._fee_rate = None

    def request(self, method, path, params=None, body=None, private=False):
        payload = json.dumps(body, separators=(",", ":")) if body is not None else ""
        headers = {"Content-Type": "application/json"}
        signed_path = path + ("?" + urlencode(params) if params else "")
        if private:
            timestamp = str(int(time.time() * 1000))
            message = timestamp + method + "/v2" + signed_path + payload
            signature = hmac.new(self.secret.encode(), message.encode(), hashlib.sha256).hexdigest()
            headers.update(
                {
                    "Bitvavo-Access-Key": self.key,
                    "Bitvavo-Access-Timestamp": timestamp,
                    "Bitvavo-Access-Signature": signature,
                    "Bitvavo-Access-Window": "10000",
                }
            )
        if method != "GET":
            self._reads.invalidate()
        response = self.session.request(
            method,
            BASE_URL + path,
            params=params,
            data=payload if payload else None,
            headers=headers,
            timeout=probe_timeout(self.probe_deadline, 15),
            allow_redirects=not private,
        )
        if private and 300 <= response.status_code < 400:
            raise ExchangeError("Unexpected redirect from Bitvavo", code=response.status_code)
        try:
            payload = response.json()
        except ValueError:
            response.raise_for_status()
            if path == "/crypto/withdrawal" and response.status_code == 201 and response.content == b"":
                return {}  # Accepted; match destination/time/gross amount in history later.
            raise
        raw_code = payload.get("errorCode") if isinstance(payload, dict) else None
        code = raw_code if type(raw_code) is int else None
        safe = {
            102,
            200,
            201,
            202,
            203,
            204,
            205,
            206,
            210,
            211,
            212,
            213,
            215,
            216,
            217,
            219,
            231,
            300,
            301,
            302,
            303,
            304,
            305,
            306,
            307,
            308,
            309,
            310,
            311,
            312,
            313,
            314,
            317,
            318,
            319,
            320,
            322,
            402,
            403,
            405,
            406,
            408,
            409,
            410,
            411,
            413,
            414,
            434,
            435,
            436,
            437,
            438,
            439,
        }
        if response.status_code < 500 and code in safe:
            self.invalidate_market()
            category = "permission_denied" if code in (307, 310, 311, 312, 319, 320) else "rejected"
            raise DefinitiveRejection(str(payload.get("error", code)), code=code, category=category)
        if response.status_code >= 400:
            raise ExchangeError(
                str(payload.get("error", "Exchange request failed"))
                if isinstance(payload, dict)
                else "Exchange request failed",
                code=code,
            )
        return payload

    @contextmanager
    def balance_snapshot(self):
        with self._reads.cycle():
            yield

    def invalidate_market(self):
        self._markets = {}
        self._fee_rate = None

    def market(self, symbol, refresh=False):
        cached = self._markets.get(symbol)
        if refresh or cached is None or time.monotonic() - cached[0] >= 60:
            markets = self.request("GET", "/markets", params={"market": symbol})
            if isinstance(markets, dict):
                markets = [markets]
            value = next((m for m in markets if m.get("market", "").upper() == symbol), None)
            if value is None:
                raise ValueError(f"Bitvavo market {symbol} does not exist")
            self._markets[symbol] = (time.monotonic(), value)
        return self._markets[symbol][1]

    def price(self, symbol):
        ticker = self._reads.read(("price", symbol), lambda: self.request("GET", f"/{symbol}/ticker/price"))
        return Decimal(ticker["price"])

    def estimate_taker_fee(self, symbol, quote_amount):
        if self._fee_rate is None or time.monotonic() - self._fee_rate[0] >= 300:
            account = self.request("GET", "/account", private=True)
            self._fee_rate = (time.monotonic(), Decimal(str(account["fees"]["taker"])))
        return Decimal(str(quote_amount)) * self._fee_rate[1]

    def balance(self, currency):
        accounts = self._reads.read("balances", lambda: self.request("GET", "/balance", private=True))
        return next(
            (Decimal(a.get("available", "0")) for a in accounts if a.get("symbol", "").upper() == currency), Decimal(0)
        )

    def booked_balance(self, currency):
        accounts = self._reads.read("balances", lambda: self.request("GET", "/balance", private=True))
        return next(
            (
                Decimal(a.get("available", "0")) + Decimal(a["inOrder"])
                for a in accounts
                if a.get("symbol", "").upper() == currency
            ),
            Decimal(0),
        )

    def validate_withdrawal_settings(self, settings):
        if not settings.get("withdraw_address"):
            raise ValueError("WITHDRAW_ADDRESS is required for Bitvavo automatic withdrawals")
        if not settings.get("withdraw_network"):
            raise ValueError("WITHDRAW_NETWORK is required for Bitvavo automatic withdrawals")

    def withdrawal_request(self, amount, idempotency_key, settings):
        return {
            "symbol": "BTC",
            "network": settings["withdraw_network"],
            "address": settings["withdraw_address"],
            "amount": format(amount, "f"),
            "deductFeeFromAmount": True,
            "idempotencyKey": idempotency_key,
        }

    def withdraw_btc(self, withdrawal):
        if withdrawal.get("symbol") != "BTC":
            raise ValueError("Only Bitcoin withdrawals are supported")
        payload = dict(withdrawal)
        payload["asset"] = payload.pop("symbol")
        return self.request("POST", "/crypto/withdrawal", body=payload, private=True)

    def buy_btc(self, quote, amount, client_order_id):
        body = {
            "market": f"BTC-{quote.upper()}",
            "side": "buy",
            "orderType": "market",
            "amount": str(amount),
            "operatorId": 1,
            "clientOrderId": client_order_id,
        }
        return self.request("POST", "/order", body=body, private=True)

    def fiat_deposits(self, currency, start_ms=0, end_ms=None):
        """Fiat history includes an explicit completed/canceled status."""
        windows = [(int(start_ms), int(end_ms) if end_ms is not None else int(time.time() * 1000))]
        result = []
        for _ in range(200):
            if not windows:
                break
            start, end = windows.pop()
            rows = self.request(
                "GET",
                "/depositHistory",
                params={"symbol": currency, "start": start, "end": end, "limit": 1000},
                private=True,
            )
            if not isinstance(rows, list) or any(not isinstance(item, dict) for item in rows):
                raise ValueError("Bitvavo deposit history could not be verified")
            if len(rows) < 1000:
                result.extend(rows)
                continue
            if start >= end:
                raise ValueError("Bitvavo deposit history exceeds the limit at one timestamp")
            middle = (start + end) // 2
            windows.extend([(start, middle), (middle + 1, end)])
        if windows:
            raise ValueError("Bitvavo deposit-history page limit reached")
        deposits = []
        occurrences = {}
        for item in result:
            if item.get("symbol") != currency or item.get("status") != "completed":
                continue
            # Fiat history has no transaction ID. Preserve identical entries using their occurrence number.
            fingerprint = hashlib.sha256(
                json.dumps(
                    {k: item.get(k) for k in ("timestamp", "symbol", "amount", "fee", "address")}, sort_keys=True
                ).encode()
            ).hexdigest()
            occurrences[fingerprint] = occurrences.get(fingerprint, 0) + 1
            deposits.append(
                {
                    "id": fingerprint + ":" + str(occurrences[fingerprint]),
                    "timestamp": int(item["timestamp"]),
                    "symbol": currency,
                    "amount": str(item["amount"]),
                    "fee": str(item.get("fee", "0")),
                    "status": "completed",
                }
            )
        return deposits

    def non_deposit_balance_change(self, currency, start_ms, end_ms, baseline, current, deposit_total=Decimal(0)):
        """Reconcile complete account history against sales and confirmed deposits."""
        if baseline is None:
            return False
        rows = []
        seen = set()
        expected_pages = None
        for page in range(1, 201):
            result = self.request(
                "GET",
                "/account/history",
                params={
                    "fromDate": start_ms,
                    "toDate": end_ms,
                    "page": page,
                    "maxItems": 100,
                },
                private=True,
            )
            if not isinstance(result, dict) or not isinstance(result.get("items"), list):
                raise ValueError("Bitvavo account history could not be verified")
            total = result.get("totalPages")
            if type(total) is not int or not 1 <= total <= 200 or result.get("currentPage") != page:
                raise ValueError("Invalid Bitvavo account-history pagination")
            if expected_pages is not None and expected_pages != total:
                raise ValueError("Bitvavo account history changed while paging")
            expected_pages = total
            items = result["items"]
            if page < total and len(items) != 100:
                raise ValueError("Incomplete Bitvavo account history")
            for item in items:
                if not isinstance(item, dict) or not item.get("transactionId") or item["transactionId"] in seen:
                    raise ValueError("Invalid or repeated Bitvavo account-history entry")
                seen.add(item["transactionId"])
                rows.append(item)
            if page == total:
                break
        else:
            raise ValueError("Bitvavo account-history page limit reached")
        delta = Decimal(0)
        ledger_deposits = Decimal(0)
        positive_credit = False
        for item in rows:
            stamp = datetime.fromisoformat(item["executedAt"].replace("Z", "+00:00"))
            if stamp.tzinfo is None or not start_ms <= int(stamp.timestamp() * 1000) <= end_ms:
                raise ValueError("Bitvavo account-history entry is outside its requested window")
            received = Decimal(str(item.get("receivedAmount", "0")))
            sent = Decimal(str(item.get("sentAmount", "0")))
            fee = Decimal(str(item.get("feesAmount", "0")))
            if any(not value.is_finite() or value < 0 for value in (received, sent, fee)):
                raise ValueError("Invalid Bitvavo account-history amounts")
            if item.get("receivedCurrency") == currency and received > 0:
                if item.get("type") == "deposit":
                    ledger_deposits += received - (fee if item.get("feesCurrency") == currency else Decimal(0))
                elif item.get("type") != "sell":
                    return False
                positive_credit = True
                delta += received
            if item.get("sentCurrency") == currency:
                delta -= sent
            if item.get("feesCurrency") == currency:
                delta -= fee
        return positive_credit and baseline + delta == current and ledger_deposits == deposit_total

    def btc_withdrawals(self, start_ms=0, end_ms=None):
        # Split saturated time windows so equal timestamps are never skipped.
        windows = [(int(start_ms), int(end_ms) if end_ms is not None else int(time.time() * 1000))]
        result = []
        for _ in range(100):
            if not windows:
                return result
            start, end = windows.pop()
            rows = self.request(
                "GET",
                "/withdrawalHistory",
                params={"symbol": "BTC", "start": start, "end": end, "limit": 1000},
                private=True,
            )
            if not isinstance(rows, list) or any(not isinstance(item, dict) for item in rows):
                raise ValueError("Bitvavo withdrawal history could not be verified.")
            if len(rows) < 1000:
                result.extend(rows)
                continue
            if start >= end:
                raise ValueError("Bitvavo withdrawal history exceeds the limit at one timestamp.")
            middle = (start + end) // 2
            windows.extend([(start, middle), (middle + 1, end)])
        raise WithdrawalHistoryLimit("Bitvavo withdrawal-history page limit reached.")

    def open_orders(self):
        result = self.request("GET", "/ordersOpen", private=True)
        if not isinstance(result, list):
            raise ValueError("Bitvavo open orders could not be verified.")
        return result

    def get_order(self, symbol, client_order_id, exchange_order_id=None):
        return self.request("GET", "/order", params={"market": symbol, "clientOrderId": client_order_id}, private=True)

    def normalize_bot_buy(self, order, quote, event_id, fallback_timestamp_ms):
        filled = Decimal(str(order.get("filledAmount", "0")))
        quote_amount = Decimal(str(order.get("filledAmountQuote", "0")))
        fills = order.get("fills") or []
        if any(fill.get("settled") is False for fill in fills):
            return []
        if quote_amount <= 0 and fills:
            quote_amount = sum(
                (Decimal(str(fill.get("amount", "0"))) * Decimal(str(fill.get("price", "0"))) for fill in fills),
                Decimal(0),
            )
        if filled <= 0 and fills:
            filled = sum((Decimal(str(fill.get("amount", "0"))) for fill in fills), Decimal(0))
        if filled <= 0 or quote_amount <= 0:
            return []
        price = quote_amount / filled
        fee = Decimal(str(order.get("feePaid", "0")))
        fee_currency = str(order.get("feeCurrency", quote)).upper()
        if fee == 0 and fills:
            fill_fees = [fill for fill in fills if fill.get("fee") is not None]
            if fill_fees:
                fee = sum((Decimal(str(fill["fee"])) for fill in fill_fees), Decimal(0))
                fee_currency = str(fill_fees[0].get("feeCurrency", fee_currency)).upper()
        if fee_currency == quote:
            fee_quote = fee
        elif fee_currency == "BTC":
            fee_quote = fee * price
        elif fee == 0:
            fee_quote = Decimal(0)
        else:
            raise ValueError(f"Cannot store Bitvavo trade fee in {fee_currency}; expected {quote} or BTC")
        timestamp_ms = int(order.get("updated") or order.get("created") or fallback_timestamp_ms)
        timestamp = (
            datetime.fromtimestamp(timestamp_ms / 1000, UTC).isoformat(timespec="seconds").replace("+00:00", "Z")
        )
        return [
            {
                "id": f"buy:{event_id}",
                "row": {
                    "datetime": timestamp,
                    "type": "Buy",
                    "identifier": "BTC",
                    "assetType": "Crypto",
                    "price": format(price, "f"),
                    "shares": format(filled, "f"),
                    "amount": format(quote_amount, "f"),
                    "currency": quote,
                    "fee": format(fee_quote, "f"),
                    "tax": "0",
                },
            }
        ]
