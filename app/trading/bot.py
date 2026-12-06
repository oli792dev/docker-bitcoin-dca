"""Bitcoin DCA bot for Bitvavo and Kraken. Starts in Simulation mode unless explicitly enabled."""

import json
import logging
import os
import threading
import time
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from decimal import ROUND_DOWN, Decimal
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

import requests

from app.core.contracts import AccountCycleData, ForecastPlan
from app.core.deposit_calendar import deposit_at
from app.core.logging_utils import clear_transition, log_transition
from app.core.planning import OrderPlan, plan_order, purchase_interval
from app.core.purchase_status import PURCHASE_LABELS, PurchaseStatus
from app.data.activity import (
    append_activity_records,
    get_activity_record,
    latest_real_buy,
    ledger_balance,
    read_dashboard_snapshot,
    withdrawal_records,
    write_dashboard_snapshot,
    write_json_atomic,
)
from app.data.storage import STATE_PATH, prepare_storage
from app.exchanges.contracts import AccountReadExchange
from app.exchanges.exchange_errors import DefinitiveRejection, UncertainWithdrawalError, WithdrawalNotReady
from app.trading.account import serialized
from app.trading.deposits import sync_deposits
from app.trading.funding import observe_deposit
from app.trading.withdrawals import (
    KRAKEN_WITHDRAWAL_WINDOW_MS,
    match_kraken_withdrawal,
    reconcile_withdrawals,
    withdrawal_status,
)

LOG = logging.getLogger("bitcoin-dca")
WITHDRAWAL_FAILED = "Automatic withdrawal failed; check exchange status and settings."
WITHDRAWAL_UNCERTAIN = "Withdrawal outcome is uncertain; check exchange status before taking further action."


def cycle_dates(now, deposit_day, deposit_time="00:00"):
    """Return this deposit cycle's key and next deposit instant in configured local time."""

    def deposit_date(year, month):
        return deposit_at(year, month, deposit_day, deposit_time, now.tzinfo)

    this_month = deposit_date(now.year, now.month)
    reached = now.astimezone(UTC) >= this_month.astimezone(UTC) if now.tzinfo else now >= this_month
    if reached:
        start = this_month
        if now.month == 12:
            next_deposit = deposit_date(now.year + 1, 1)
        else:
            next_deposit = deposit_date(now.year, now.month + 1)
    else:
        if now.month == 1:
            start = deposit_date(now.year - 1, 12)
        else:
            start = deposit_date(now.year, now.month - 1)
        next_deposit = this_month
    return start.strftime("%Y-%m-%d"), start, next_deposit


def local_now(timezone_name):
    return datetime.now(ZoneInfo(timezone_name))


def latest_recorded_buy_time(exchange=None, account_identity=None):
    """Return the newest real Bitcoin buy from persistent UI activity."""
    return (
        latest_real_buy(exchange, account_identity=account_identity)
        if account_identity
        else (latest_real_buy(exchange) if exchange else latest_real_buy())
    )


def read_state(path, cycle_key):
    if not path.exists():
        return {"cycle": cycle_key, "spent": "0"}
    state = json.loads(path.read_text())
    if state.get("cycle") != cycle_key:
        # Reset simulation spending, retaining the prior unfunded budget boundary.
        fresh = {"cycle": cycle_key, "spent": "0"}
        if state.get("configuration_account"):
            fresh["configuration_account"] = state["configuration_account"]
        if "configuration_live" in state:
            fresh["configuration_live"] = state["configuration_live"]
        if state.get("pending_order"):
            fresh["pending_order"] = state["pending_order"]
        if state.get("pending_withdrawal"):
            fresh["pending_withdrawal"] = state["pending_withdrawal"]
        if state.get("pending_withdrawal_context"):
            fresh["pending_withdrawal_context"] = state["pending_withdrawal_context"]
        if state.get("last_withdrawal"):
            fresh["last_withdrawal"] = state["last_withdrawal"]
        if state.get("last_order_at"):
            fresh["last_order_at"] = state["last_order_at"]
        for key in ("deposit_tracking", "fiat_observation", "schedule", "last_order_quote"):
            if key in state:
                fresh[key] = state[key]
        if "withdrawal_armed" in state:
            fresh["withdrawal_armed"] = state["withdrawal_armed"]
        return fresh
    return state


def save_state(path, state):
    write_json_atomic(path, state)


def utc_iso_from_ms(timestamp_ms):
    return datetime.fromtimestamp(timestamp_ms / 1000, UTC).isoformat(timespec="seconds").replace("+00:00", "Z")


def normalized_event_time(value, fallback_ms):
    if value is None:
        return utc_iso_from_ms(fallback_ms)
    if isinstance(value, (int, float)) or str(value).isdigit():
        numeric = int(value)
        return utc_iso_from_ms(numeric if numeric > 10**11 else numeric * 1000)
    parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=UTC)
    return parsed.astimezone(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")


def persist_bot_withdrawal(api, withdrawal, result, settings, context):
    quote = context.get("quote", settings["quote"])
    amount = Decimal(str(withdrawal.get("amount", "0")))
    fee_btc = Decimal(str(withdrawal.get("fee", result.get("fee", "0"))))
    # Kraken's request amount is already net of its fee; Bitvavo's request amount
    # is the gross debit and its fee is deducted from that amount before sending.
    if settings["exchange"] == "BITVAVO":
        net_amount = max(amount - fee_btc, Decimal(0))
        gross_amount = amount
    else:
        net_amount = amount
        gross_amount = amount + fee_btc
    price = Decimal(str(context.get("price", "0")))
    if price <= 0:
        price = api.price(f"BTC-{quote}")
    timestamp_ms = int(context.get("timestamp_ms", int(time.time() * 1000)))
    timestamp = normalized_event_time(result.get("createdAt"), timestamp_ms)
    event_id = result.get("id") or result.get("refid") or withdrawal.get("idempotencyKey") or f"{timestamp_ms}-{amount}"
    row = {
        "datetime": timestamp,
        "type": "TransferOut",
        "identifier": "BTC",
        "assetType": "Crypto",
        "price": format(price, "f"),
        "shares": format(net_amount, "f"),
        "amount": format(net_amount * price, "f"),
        "currency": quote,
        "fee": format(fee_btc * price, "f"),
        "tax": "0",
    }
    record = {
        "id": f"withdrawal:{event_id}",
        "row": row,
        "netWithdrawalAmount": True,
        "networkFeeBtc": format(fee_btc, "f"),
        "grossWithdrawalAmountBtc": format(gross_amount, "f"),
        "manual": bool(context.get("manual")),
        "exchange": settings["exchange"],
        "withdrawalStatus": "submitted",
        "withdrawalId": result.get("id") or result.get("refid"),
        "withdrawalAddress": withdrawal.get("address"),
        "withdrawalNetwork": withdrawal.get("network"),
        "firstSubmittedAt": timestamp_ms,
        "lastSubmittedAt": int(context.get("last_submission_at", timestamp_ms)),
    }
    if result.get("exchangeStatus"):
        record["withdrawalStatus"] = withdrawal_status(result["exchangeStatus"])
        record["exchangeStatus"] = result["exchangeStatus"]
        record["txId"] = result.get("txId", "")
        record["lastVerifiedAt"] = datetime.now(UTC).isoformat()
    if settings.get("account_identity"):
        record["accountIdentity"] = settings["account_identity"]
    context["record_id"] = record["id"]
    return append_activity_records([record])


def update_dashboard_snapshot(settings, quote_balance, price, btc_balance=None):
    tracked_btc = ledger_balance()
    previous = read_dashboard_snapshot()
    write_dashboard_snapshot(
        {
            "exchange": settings["exchange"],
            "quote": settings["quote"],
            "trackedBtc": format(tracked_btc, "f"),
            "btcBalance": str(btc_balance) if btc_balance is not None else None,
            "price": format(price, "f"),
            "marketPrices": {settings["quote"]: format(price, "f")},
            "value": format(tracked_btc * price, "f"),
            "quoteBalance": format(quote_balance, "f"),
            "withdrawThreshold": format(settings["withdraw_threshold"], "f"),
            "nextPurchaseAt": previous.get("nextPurchaseAt"),
            "nextPurchaseStatus": previous.get("nextPurchaseStatus", "Schedule pending"),
            "nextPurchaseStatusCode": previous.get("nextPurchaseStatusCode", PurchaseStatus.UNKNOWN),
            "withdrawalForecastPlan": previous.get("withdrawalForecastPlan"),
            "withdrawalError": previous.get("withdrawalError"),
            "withdrawalBalancePending": previous.get("withdrawalBalancePending"),
            "updatedAt": datetime.now(UTC).isoformat(timespec="seconds").replace("+00:00", "Z"),
        }
    )


def update_dashboard_schedule(next_purchase_at, status: PurchaseStatus, forecast_plan=None, *, detail=""):
    snapshot = read_dashboard_snapshot()
    schedule = {
        "nextPurchaseAt": next_purchase_at.astimezone(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")
        if next_purchase_at is not None
        else None,
        "nextPurchaseStatusCode": status.value,
        "nextPurchaseStatus": PURCHASE_LABELS[status].format(detail=detail),
        "withdrawalForecastPlan": forecast_plan,
    }
    if any(key not in snapshot or snapshot[key] != value for key, value in schedule.items()):
        snapshot.update(schedule)
        write_dashboard_snapshot(snapshot)


def persist_bot_buy(api, order, settings, event_id, fallback_timestamp_ms):
    records = api.normalize_bot_buy(order, settings["quote"], event_id, fallback_timestamp_ms)
    for record in records:
        record["exchange"] = settings["exchange"]
        record["purchaseStatus"] = "confirmed"
        identity = settings.get("account_identity")
        if identity:
            record["accountIdentity"] = identity
            record["id"] = "account:" + identity + ":" + record["id"]
    return records, append_activity_records(records)


def persist_simulated_buy(api, settings, amount, price, quote_amount, estimated_fee=None):
    timestamp_ms = int(time.time() * 1000)
    event_id = f"dry-run:{uuid.uuid4()}"
    row = {
        "datetime": utc_iso_from_ms(timestamp_ms),
        "type": "Buy",
        "identifier": "BTC",
        "assetType": "Crypto",
        "price": format(price, "f"),
        "shares": format(amount, "f"),
        "amount": format(quote_amount, "f"),
        "currency": settings["quote"],
        "fee": format(
            estimated_fee
            if estimated_fee is not None
            else api.estimate_taker_fee(f"BTC-{settings['quote']}", quote_amount),
            "f",
        ),
        "tax": "0",
    }
    record = {"id": event_id, "simulated": True, "exchange": settings["exchange"], "row": row}
    return append_activity_records([record])


def transactions_paused(settings):
    return bool(settings.get("transaction_gate", lambda: False)())


def _finish_pending_withdrawal(api, state, settings, pending, context, result, state_path):
    persist_bot_withdrawal(api, pending, result, settings, context)
    state["last_withdrawal"] = {
        "id": result.get("id"),
        "amount": pending["amount"],
        "activityId": context.get("record_id"),
        "balanceBefore": context.get("balanceBefore", pending["amount"]),
        "createdAt": result.get("createdAt"),
    }
    state["withdrawal_armed"] = False
    state.pop("pending_withdrawal", None)
    state.pop("pending_withdrawal_context", None)
    save_state(state_path, state)


def recover_pending_kraken_withdrawal(api, state, settings, *, state_path: Path | None = None) -> bool:
    """Resolve a saved Kraken attempt using only verified withdrawal history."""
    if settings["exchange"] != "KRAKEN" or not settings["live"]:
        return False
    pending = state.get("pending_withdrawal") or {}
    context = state.get("pending_withdrawal_context") or {}
    if pending.get("asset") != "XBT" or context.get("exchange") != "KRAKEN":
        return False
    account = settings.get("account_identity")
    configuration = state.get("configuration_account")
    if account and configuration is not None and configuration != ["KRAKEN", settings["quote"], account]:
        return False
    state_path = STATE_PATH if state_path is None else state_path
    result = context.get("result")
    if result is not None:
        if not result.get("exchangeStatus"):
            return False
    else:
        try:
            match = match_kraken_withdrawal(api, pending, context)
        except requests.RequestException:
            LOG.warning("Kraken withdrawal history could not be verified; the saved request remains blocked.")
            return False
        if match is None or get_activity_record(f"withdrawal:{match['id']}") is not None:
            return False
        result = {
            "id": match["id"],
            "createdAt": match["timestamp"],
            "exchangeStatus": match["status"],
            "txId": match.get("txId", ""),
        }
        context["result"] = result
        save_state(state_path, state)
    _finish_pending_withdrawal(api, state, settings, pending, context, result, state_path)
    LOG.info("Recovered Kraken BTC withdrawal %s using exchange history.", result["id"])
    return True


def maybe_withdraw_btc(api, state, settings, manual_request=None, *, reconcile_only=False):
    completed_withdrawal = False
    if manual_request is None and settings["live"]:
        if recover_pending_kraken_withdrawal(api, state, settings):
            return
        reconcile_withdrawals(api, settings)
        if reconcile_only:
            return
        last_withdrawal = state.get("last_withdrawal", {})
        last_record = get_activity_record(last_withdrawal.get("activityId", ""))
        status = withdrawal_status(str(last_record.get("withdrawalStatus", ""))) if last_record else ""
        if status in ("completed", "failed") and not state.get("withdrawal_armed", True):
            completed_withdrawal = status == "completed"
            if not completed_withdrawal:
                state["withdrawal_armed"] = True
                save_state(STATE_PATH, state)
                return
        if not state.get("pending_withdrawal") and any(
            r.get("exchange") == settings["exchange"] and r.get("withdrawalStatus") == "submitted"
            for r in withdrawal_records(unresolved=True)
        ):
            return
    if reconcile_only:
        return
    if not settings["withdrawals_enabled"] and manual_request is None and not state.get("pending_withdrawal"):
        return
    if not settings["live"]:
        log_transition(
            LOG,
            api,
            "withdrawal-wait",
            "dry-run",
            logging.WARNING,
            "Automatic withdrawal is enabled but LIVE_TRADING is false; no withdrawal will be sent.",
        )
        return

    pending = state.get("pending_withdrawal")
    if transactions_paused(settings) and (
        not pending or state.get("pending_withdrawal_context", {}).get("result") is None
    ):
        return
    if pending:
        bitcoin_request = (
            pending.get("symbol") == "BTC" if settings["exchange"] == "BITVAVO" else pending.get("asset") == "XBT"
        )
        if not bitcoin_request:
            raise ValueError(
                "Saved withdrawal is not a Bitcoin request for the selected exchange; check its status before continuing"
            )
        context = state.get("pending_withdrawal_context", {})
        if context.get("exchange", settings["exchange"]) != settings["exchange"]:
            raise ValueError("Saved withdrawal belongs to another exchange; resolve it before switching exchanges")
        result = context.get("result")
        if result is None:
            if transactions_paused(settings):
                return
            if settings["exchange"] == "KRAKEN" or getattr(api, "supports_withdrawal_idempotency", False) is not True:
                log_transition(
                    LOG,
                    api,
                    "withdrawal-unknown",
                    "blocked",
                    logging.ERROR,
                    "A previous withdrawal request has an unknown outcome. Verify its status with the exchange; it will not be resent.",
                )
                return
            try:
                context["last_submission_at"] = int(time.time() * 1000)
                state["pending_withdrawal_context"] = context
                save_state(STATE_PATH, state)
                result = api.withdraw_btc(pending)
            except DefinitiveRejection:
                state.pop("pending_withdrawal", None)
                state.pop("pending_withdrawal_context", None)
                save_state(STATE_PATH, state)
                raise
            except requests.RequestException:
                LOG.warning("Withdrawal outcome is uncertain; the same idempotent request will be retried next check.")
                LOG.debug("Idempotent withdrawal retry failure", exc_info=True)
                return
            context["result"] = result
            state["pending_withdrawal_context"] = context
            save_state(STATE_PATH, state)
        _finish_pending_withdrawal(api, state, settings, pending, context, result, STATE_PATH)
        LOG.info("BTC withdrawal submitted: amount=%s BTC, withdrawalId=%s", pending["amount"], result.get("id"))
        return

    available = api.balance("BTC")
    if completed_withdrawal:
        if available >= Decimal(last_withdrawal.get("balanceBefore", last_withdrawal["amount"])):
            return True
        state["withdrawal_armed"] = True
        save_state(STATE_PATH, state)
    if manual_request is not None:
        expected = Decimal(manual_request["amount"])
        if settings["exchange"] == "KRAKEN":
            expected += Decimal(manual_request.get("fee", "0"))
        if available.quantize(Decimal("0.00000001"), rounding=ROUND_DOWN) != expected:
            raise ValueError("The balance changed. Review a new withdrawal preview.")
    if available <= 0:
        if not state.get("withdrawal_armed", True):
            state["withdrawal_armed"] = True
            save_state(STATE_PATH, state)
            LOG.info("BTC balance is below the withdrawal threshold again; automatic withdrawal is re-armed.")
        return
    price = api.price(f"BTC-{settings['quote']}")
    value = available * price
    if manual_request is None and not state.get("withdrawal_armed", True):
        if value < settings["withdraw_threshold"]:
            state["withdrawal_armed"] = True
            save_state(STATE_PATH, state)
            LOG.info("BTC balance is below the withdrawal threshold again; automatic withdrawal is re-armed.")
        else:
            log_transition(
                LOG,
                api,
                "withdrawal-wait",
                "balance-not-updated",
                logging.INFO,
                "Waiting for %s to reflect the previous withdrawal before another automatic withdrawal.",
                settings["exchange"],
            )
        return
    if manual_request is None and value < settings["withdraw_threshold"]:
        LOG.debug(
            "BTC withdrawal threshold not reached: available value %s %s, threshold %s %s.",
            value,
            settings["quote"],
            settings["withdraw_threshold"],
            settings["quote"],
        )
        return

    amount = available.quantize(Decimal("0.00000001"), rounding=ROUND_DOWN)
    if amount <= 0:
        log_transition(
            LOG,
            api,
            "withdrawal-wait",
            "empty",
            logging.INFO,
            "No withdrawable BTC remains after applying Bitcoin precision.",
        )
        return
    idempotency_key = str(uuid.uuid4())
    try:
        withdrawal = manual_request or api.withdrawal_request(amount, idempotency_key, settings)
    except WithdrawalNotReady as exc:
        log_transition(LOG, api, "withdrawal-wait", "fee-exceeds-balance", logging.INFO, "%s", exc)
        return
    submitted = int(time.time() * 1000)
    state["pending_withdrawal"] = withdrawal
    state["pending_withdrawal_context"] = {
        "exchange": settings["exchange"],
        "quote": settings["quote"],
        "price": format(price, "f"),
        "timestamp_ms": submitted,
        "manual": manual_request is not None,
        "balanceBefore": format(available, "f"),
    }
    if settings["exchange"] == "KRAKEN":
        state["pending_withdrawal_context"]["kraken_recovery_until_ms"] = submitted + KRAKEN_WITHDRAWAL_WINDOW_MS
    save_state(STATE_PATH, state)
    try:
        result = api.withdraw_btc(withdrawal)
    except DefinitiveRejection:
        state.pop("pending_withdrawal", None)
        state.pop("pending_withdrawal_context", None)
        save_state(STATE_PATH, state)
        raise
    except requests.RequestException:
        LOG.exception("Withdrawal outcome is uncertain; check the exchange before taking further action.")
        if not getattr(api, "supports_withdrawal_idempotency", False):
            LOG.error(
                "This exchange does not support idempotent withdrawal retries; the saved request will not be resent automatically."
            )
        return
    state["pending_withdrawal_context"]["result"] = result
    save_state(STATE_PATH, state)
    persist_bot_withdrawal(api, withdrawal, result, settings, state.get("pending_withdrawal_context", {}))
    state["last_withdrawal"] = {
        "id": result.get("id"),
        "amount": withdrawal["amount"],
        "activityId": state.get("pending_withdrawal_context", {}).get("record_id"),
        "createdAt": result.get("createdAt"),
        "balanceBefore": format(available, "f"),
    }
    state.pop("pending_withdrawal", None)
    state.pop("pending_withdrawal_context", None)
    state["withdrawal_armed"] = False
    save_state(STATE_PATH, state)
    LOG.info(
        "BTC withdrawal submitted: amount=%s BTC (fee deducted from amount), value at submission=%s %s, withdrawalId=%s",
        withdrawal["amount"],
        value,
        settings["quote"],
        result.get("id"),
    )


def _reconciliation_io():
    from app.trading.orders import ReconciliationIO

    return ReconciliationIO(save_state, update_dashboard_schedule, persist_bot_buy, requests.RequestException)


def defer_order_check(state, state_path, settings):
    from app.trading.orders import defer_order_check as defer

    return defer(state, state_path, settings, _reconciliation_io())


def reconcile_pending_order(api, state, state_path, settings, check_interval):
    from app.trading.orders import reconcile_pending_order as reconcile

    return reconcile(api, state, state_path, settings, check_interval, _reconciliation_io())


@serialized
def run_once(api, settings, check_interval, schedule_only=False):
    # Optional adapter scope: share balance reads within this cycle only.
    # The adapter invalidates it whenever an order or withdrawal is submitted.
    snapshot_scope = getattr(type(api), "balance_snapshot", None)
    if snapshot_scope is None:
        return _run_once(api, settings, check_interval, schedule_only)
    with snapshot_scope(api):
        return _run_once(api, settings, check_interval, schedule_only)


@dataclass(frozen=True)
class AccountCycle:
    """Funding observations and exchange reads for one trading pass."""

    data: AccountCycleData
    spendable: Decimal
    next_deposit: datetime
    deposit_overdue: bool
    deposit_received: bool


def _read_account_cycle(
    api: AccountReadExchange,
    settings: dict[str, Any],
    state: dict[str, Any],
    state_path: Path,
    now: datetime,
    cycle_start: datetime,
    next_deposit: datetime,
    spent: Decimal,
    cycle_data: AccountCycleData | None,
) -> AccountCycle:
    """Observe funding and read exchange inputs in the original transaction order."""
    quote = settings["quote"]
    symbol = f"BTC-{quote}"
    # Use the current available quote balance as the DCA budget. This includes
    # funds already on the exchange, even if they were deposited before this cycle.
    try:
        exchange_btc = cycle_data["btc_balance"] if cycle_data else api.balance("BTC")
    except requests.RequestException as exc:
        LOG.warning("Could not refresh the dashboard BTC balance: %s", exc)
        LOG.debug("Dashboard balance refresh failure", exc_info=True)
        exchange_btc = None
    balance = cycle_data["balance"] if cycle_data else api.balance(quote)
    try:
        deposits, inserted_deposits = sync_deposits(api, settings, state, now, balance)
    except Exception:
        # Preserve the detection window even if the exchange response is delayed or fails.
        save_state(state_path, state)
        raise
    save_state(state_path, state)
    if inserted_deposits:
        LOG.info(
            "Confirmed fiat deposits recorded: count=%s; currency=%s; exchange=%s",
            inserted_deposits,
            quote,
            settings["exchange"],
        )
    balance_after_simulated_spend = max(Decimal(0), balance - spent) if not settings["live"] else balance
    next_deposit, deposit_overdue, deposit_received = observe_deposit(
        state, settings, now, cycle_start, next_deposit, balance, deposits
    )
    if deposit_received:
        LOG.info("Available %s funding received for the deposit cycle; resuming purchases.", quote)
    # Fee lookup precedes the fresh market-rule check; it is cached by the adapter.
    fee_rate = cycle_data["fee_rate"] if cycle_data else api.estimate_taker_fee(symbol, Decimal(1))
    price = cycle_data["price"] if cycle_data else api.price(symbol)
    market = cycle_data["market"] if cycle_data else api.market(symbol, refresh=True)
    cycle_data = {
        "balance": balance,
        "price": price,
        "market": market,
        "fee_rate": fee_rate,
        "btc_balance": exchange_btc,
    }
    return AccountCycle(cycle_data, balance_after_simulated_spend, next_deposit, deposit_overdue, deposit_received)


def _plan_purchase(
    market: dict[str, Any],
    configured: Decimal,
    price: Decimal,
    fee_rate: Decimal,
    affordable_budget: Decimal,
    check_interval: int,
    next_deposit: datetime,
) -> tuple[OrderPlan, ForecastPlan]:
    """Create the executable order and its serializable reporting reference."""
    plan = plan_order(market, configured, price, fee_rate, affordable_budget)
    forecast_plan: ForecastPlan = {
        "orderAmount": str(plan.quantity),
        "plannedCost": str(plan.cost),
        "baseOrderAmount": str(plan.base_quantity),
        "basePlannedCost": str(plan.base_cost),
        "useRemainingBudget": plan.remaining_budget,
        "budget": str(affordable_budget),
        "marketRules": {
            key: market[key]
            for key in ("minOrderInBaseAsset", "minOrderInQuoteAsset", "quantityDecimals", "notionalDecimals")
        },
        "feeRate": str(fee_rate),
        "intervalSeconds": check_interval,
        "nextDepositAt": next_deposit.isoformat(),
    }
    return plan, forecast_plan


def _run_once(
    api: Any,
    settings: dict[str, Any],
    check_interval: int,
    schedule_only: bool = False,
    cycle_data: AccountCycleData | None = None,
) -> int:
    quote = settings["quote"]
    symbol = f"BTC-{quote}"
    state_path = STATE_PATH
    now = local_now(settings["timezone"])
    cycle_key, cycle_start, next_deposit = cycle_dates(
        now, settings["deposit_day"], settings.get("deposit_time", "00:00")
    )
    state = read_state(state_path, cycle_key)
    state["cycle"] = cycle_key
    spent = Decimal(state.get("spent", "0"))
    pending = state.get("pending_order")
    if settings["live"] and pending:
        wait = reconcile_pending_order(api, state, state_path, settings, check_interval)
        if wait is not None:
            return wait
        return run_once(api, settings, check_interval, schedule_only=True)
    account_cycle = _read_account_cycle(
        api,
        settings,
        state,
        state_path,
        now,
        cycle_start,
        next_deposit,
        spent,
        cycle_data,
    )
    cycle_data = account_cycle.data
    balance, price, market = cycle_data["balance"], cycle_data["price"], cycle_data["market"]
    next_deposit = account_cycle.next_deposit
    deposit_overdue, deposit_received = account_cycle.deposit_overdue, account_cycle.deposit_received
    update_dashboard_snapshot(settings, balance, price, cycle_data["btc_balance"])
    if state.get("fiat_observation", {}).get("pending"):
        recover_pending_kraken_withdrawal(api, state, settings)
        update_dashboard_schedule(None, PurchaseStatus.VERIFYING_DEPOSIT)
        log_transition(
            LOG,
            api,
            "deposit-verification",
            "pending",
            logging.INFO,
            "Fiat balance increased; waiting for exchange deposit confirmation before new automatic transactions.",
        )
        return check_interval
    clear_transition(api, "deposit-verification")
    withdrawal_error = None
    withdrawal_balance_pending = False
    try:
        withdrawal_balance_pending = bool(maybe_withdraw_btc(api, state, settings, reconcile_only=schedule_only))
    except requests.RequestException as exc:
        LOG.warning("Automatic BTC withdrawal check failed; will retry: %s", exc)
        withdrawal_error = WITHDRAWAL_FAILED
    if state.get("pending_withdrawal") and state.get("pending_withdrawal_context", {}).get("result") is None:
        withdrawal_error = WITHDRAWAL_UNCERTAIN
    snapshot = read_dashboard_snapshot()
    if not schedule_only and (
        snapshot.get("withdrawalError") != withdrawal_error
        or bool(snapshot.get("withdrawalBalancePending")) != withdrawal_balance_pending
    ):
        snapshot["withdrawalError"] = withdrawal_error
        snapshot["withdrawalBalancePending"] = withdrawal_balance_pending
        write_dashboard_snapshot(snapshot)
    if market.get("status") != "trading":
        update_dashboard_schedule(None, PurchaseStatus.MARKET_UNAVAILABLE, detail=str(market.get("status")))
        log_transition(
            LOG,
            api,
            "purchase-wait",
            "market-" + str(market.get("status")),
            logging.INFO,
            "Market %s is %s; waiting.",
            symbol,
            market.get("status"),
        )
        save_state(state_path, state)
        return check_interval
    affordable_budget = account_cycle.spendable
    available = affordable_budget
    plan, forecast_plan = _plan_purchase(
        market,
        settings["buy_amount"],
        price,
        cycle_data["fee_rate"],
        affordable_budget,
        check_interval,
        next_deposit,
    )
    order_amount, order_quote, estimated_fee, planned_cost = plan.quantity, plan.quote, plan.fee, plan.cost
    possible_buys = plan.affordable
    if possible_buys < 1:
        update_dashboard_schedule(None, PurchaseStatus.WAITING_DEPOSIT, forecast_plan)
        if settings["live"]:
            state["deposit_tracking"]["waiting"] = True
        save_state(state_path, state)
        log_transition(
            LOG,
            api,
            "purchase-wait",
            "insufficient-funds",
            logging.INFO,
            "Waiting: available balance %s %s; minimum order %s %s.",
            affordable_budget,
            quote,
            order_quote,
            quote,
        )
        return check_interval

    if deposit_overdue and state.get("deposit_tracking", {}).get("unverifiedBoundary"):
        tracking = state["deposit_tracking"]
        tracking["unverifiedBoundary"] = False
        if possible_buys > 1:
            # On upgrades or lost observations, a large initial balance may already
            # include this month's deposit. Do not rapidly liquidate an unknown budget.
            next_deposit = cycle_dates(now, settings["deposit_day"], settings.get("deposit_time", "00:00"))[2]
            tracking["dueAt"] = next_deposit.isoformat()
            tracking["firstPurchaseDue"] = True
            deposit_overdue = False
            LOG.info(
                "No prior fiat observation at the deposit boundary; treating available funds as the current-cycle budget."
            )
    if settings["live"]:
        state["deposit_tracking"]["waiting"] = False
    last_buy = settings.get("startup_last_buy_at")
    if last_buy is None and state.get("last_order_at"):
        last_buy = datetime.fromisoformat(state["last_order_at"])
    if last_buy is not None:
        last_buy = last_buy.replace(tzinfo=last_buy.tzinfo or UTC).astimezone(UTC)
    clear_transition(api, "purchase-wait")
    interval_anchor = last_buy if last_buy is not None else now.astimezone(UTC)
    interval_seconds = purchase_interval(interval_anchor, next_deposit, possible_buys)
    LOG.info(
        "Recalculated DCA schedule: balance=%s %s; spendable=%s %s; "
        "price=%s %s/%s; estimated order=%s %s (%s %s); "
        "next deposit day=%s; amount of possible buys until next deposit=%s; "
        "purchase interval=%s minutes.",
        balance,
        quote,
        affordable_budget,
        quote,
        price,
        quote,
        "BTC",
        order_amount,
        "BTC",
        order_quote,
        quote,
        next_deposit.isoformat(),
        possible_buys,
        int(interval_seconds / 60),
    )
    fingerprint = [
        "before-deposit-interval-v3",
        str(affordable_budget),
        str(planned_cost),
        next_deposit.isoformat(),
        last_buy.isoformat() if last_buy else None,
    ]
    previous_plan = state.get("schedule", {})
    if deposit_received or state.get("deposit_tracking", {}).get("firstPurchaseDue"):
        due = now
    elif previous_plan.get("fingerprint") == fingerprint:
        due = datetime.fromisoformat(previous_plan["dueAt"])
    else:
        due = interval_anchor + timedelta(seconds=interval_seconds) if last_buy else now
    if deposit_overdue:
        # Spend usable remnants of the old budget instead of moving them a month away.
        due = min(due, now)
    state["schedule"] = {"fingerprint": fingerprint, "dueAt": due.isoformat()}
    save_state(state_path, state)
    remaining = max(0, int((due.astimezone(UTC) - now.astimezone(UTC)).total_seconds()))
    forecast_plan.update(
        intervalSeconds=interval_seconds,
        nextDepositAt=next_deposit.isoformat(),
        availableBalance=str(balance),
        spendableBalance=str(affordable_budget),
        price=str(price),
        feeRate=str(cycle_data["fee_rate"]),
        plannedCost=str(planned_cost),
        plannedQuantity=str(order_amount),
        possibleBuys=possible_buys,
        lastPurchaseAt=last_buy.isoformat() if last_buy else None,
        dueAt=due.isoformat(),
    )
    update_dashboard_schedule(due, PurchaseStatus.SCHEDULED if remaining else PurchaseStatus.DUE, forecast_plan)
    startup_alignment = settings.pop("startup_schedule_log_pending", False)
    log_label = "Restart alignment" if startup_alignment else "Purchase schedule"
    local_zone = ZoneInfo(settings["timezone"])
    if last_buy:
        anchor = last_buy.replace(tzinfo=last_buy.tzinfo or UTC)
        elapsed = max(0, int((now.astimezone(UTC) - anchor.astimezone(UTC)).total_seconds()))
        LOG.info(
            "%s: last purchase=%s; elapsed since purchase=%.1f minutes%s; "
            "calculated purchase interval=%.1f minutes; next purchase=%s; remaining wait=%.1f minutes; %s.",
            log_label,
            anchor.astimezone(local_zone).isoformat(timespec="seconds"),
            elapsed / 60,
            " (including startup delay)" if startup_alignment else "",
            interval_seconds / 60,
            due.astimezone(local_zone).isoformat(timespec="seconds"),
            remaining / 60,
            "saved due time retained for unchanged inputs"
            if previous_plan.get("fingerprint") == fingerprint
            else "due time calculated from last purchase",
        )
    else:
        LOG.info(
            "%s: no previous purchase time available; next purchase=%s; remaining wait=%.1f minutes; first purchase due now.",
            log_label,
            due.astimezone(local_zone).isoformat(timespec="seconds"),
            remaining / 60,
        )
    if remaining:
        return remaining

    if transactions_paused(settings):
        update_dashboard_schedule(due, PurchaseStatus.PAUSED, forecast_plan)
        return check_interval

    if schedule_only:
        # If the computed time has already arrived while recording the last order,
        # wake the normal loop immediately instead of submitting from this pass.
        return 1

    if settings["live"]:
        if available < planned_cost:
            update_dashboard_schedule(None, PurchaseStatus.WAITING_DEPOSIT)
            log_transition(
                LOG,
                api,
                "purchase-wait",
                "insufficient-funds",
                logging.INFO,
                "Waiting for sufficient available balance: %s %s; minimum order %s %s.",
                available,
                quote,
                order_quote,
                quote,
            )
            return check_interval
        pending = {
            "clientOrderId": str(uuid.uuid4()),
            "exchange": settings["exchange"],
            "symbol": symbol,
            "amountQuote": str(order_quote),
            "amountBase": str(order_amount),
            "submittedAt": int(time.time() * 1000),
        }
        state["pending_order"] = pending
        save_state(state_path, state)
        update_dashboard_schedule(None, PurchaseStatus.SUBMITTING)
        try:
            result = api.buy_btc(quote, order_amount, pending["clientOrderId"])
        except DefinitiveRejection as exc:
            state.pop("pending_order", None)
            state["last_rejection"] = {
                "action": "buy",
                "reason": str(exc),
                "at": utc_iso_from_ms(int(time.time() * 1000)),
            }
            save_state(state_path, state)
            update_dashboard_schedule(None, PurchaseStatus.REJECTED)
            LOG.warning("Order rejected by %s: %s; no pending order remains.", settings["exchange"], exc)
            return check_interval
        except requests.RequestException as exc:
            LOG.warning(
                "%s order submission has an uncertain outcome: %s. It will not be resent; checking the saved reference in %ss.",
                settings["exchange"],
                exc,
                settings["order_status_check_seconds"],
            )
            return defer_order_check(state, state_path, settings)
        pending["exchangeOrderId"] = result.get("orderId")
        wait = defer_order_check(state, state_path, settings)
        LOG.info(
            "Order submitted: %s %s (estimated %s %s); orderId=%s. Checking its status in %ss; no new purchase until it has ended.",
            order_amount,
            "BTC",
            order_quote,
            quote,
            pending.get("exchangeOrderId"),
            wait,
        )
        return wait
    else:
        LOG.info(
            "SIMULATION: would market-buy %s %s (estimated %s %s at %s %s/%s); saved as simulated activity.",
            order_amount,
            "BTC",
            order_quote,
            quote,
            price,
            quote,
            "BTC",
        )
        added = persist_simulated_buy(api, settings, order_amount, price, order_quote, estimated_fee)
        LOG.info("Saved %s simulated purchase record(s) for the web UI; excluded from the Parqet CSV export.", added)

    settings["startup_last_buy_at"] = None
    # Debit budget for Simulation too, to make its monthly schedule representative.
    state["spent"] = str(spent + order_quote + estimated_fee)
    state["last_order_at"] = datetime.now(UTC).isoformat()
    state["last_order_quote"] = str(order_quote)
    state.pop("pending_order", None)
    save_state(state_path, state)
    # Reuse this cycle's data for pure schedule recomputation after a simulation.
    return _run_once(api, settings, check_interval, schedule_only=True, cycle_data=cycle_data)


def manual_withdrawal_service(api, settings):
    previews = {}

    @serialized
    def handle(action, session, token=None):
        if transactions_paused(settings):
            raise ValueError("Transactions are paused. Resume in Settings first.")
        if action not in ("preview", "confirm"):
            raise ValueError("Unknown withdrawal action.")
        if not settings["live"]:
            raise ValueError("Manual Bitcoin withdrawals require LIVE_TRADING=true.")
        api.validate_withdrawal_settings(settings)
        cycle, _, _ = cycle_dates(
            local_now(settings["timezone"]), settings["deposit_day"], settings.get("deposit_time", "00:00")
        )
        state = read_state(STATE_PATH, cycle)
        if (
            state.get("pending_order")
            or state.get("pending_withdrawal")
            or any(
                r.get("exchange") == settings["exchange"] and r.get("withdrawalStatus") == "submitted"
                for r in withdrawal_records(unresolved=True)
            )
        ):
            raise ValueError("An order or withdrawal is unresolved. Check the exchange before continuing.")
        available = api.balance("BTC").quantize(Decimal("0.00000001"), rounding=ROUND_DOWN)
        if available <= 0:
            raise ValueError("No BTC is available to withdraw.")
        last = state.get("last_withdrawal", {})
        last_record = get_activity_record(last.get("activityId", ""))
        failed = last_record and withdrawal_status(str(last_record.get("withdrawalStatus", ""))) == "failed"
        if (
            not failed
            and not state.get("withdrawal_armed", True)
            and available >= Decimal(last.get("balanceBefore", last.get("amount", "0")))
        ):
            raise ValueError("Waiting for the exchange balance to reflect the previous withdrawal.")
        fingerprint = json.dumps(last, sort_keys=True)
        now = time.monotonic()
        for key in list(previews):
            if previews[key]["expires"] <= now:
                previews.pop(key)
        if action == "preview":
            request = api.withdrawal_request(available, str(uuid.uuid4()), settings)
            key = str(uuid.uuid4())
            previews[key] = {
                "session": session,
                "expires": time.monotonic() + 120,
                "request": request,
                "available": available,
                "fingerprint": fingerprint,
            }
            return {
                "token": key,
                "availableBtc": format(available, "f"),
                "netBtc": request["amount"] if settings["exchange"] == "KRAKEN" else None,
                "feeBtc": request.get("fee"),
                "destination": withdrawal_destination(settings),
            }
        preview = previews.get(token)
        if not preview or preview["session"] != session:
            raise ValueError("Confirmation expired or already used. Start a new withdrawal preview.")
        previews.pop(token)
        if preview["available"] != available or preview["fingerprint"] != fingerprint:
            raise ValueError("The balance or withdrawal state changed. Review a new preview.")
        maybe_withdraw_btc(api, state, settings, manual_request=preview["request"])
        if state.get("pending_withdrawal"):
            raise UncertainWithdrawalError("Withdrawal outcome is uncertain. Check the exchange; do not submit again.")
        return {
            "submitted": True,
            "message": "Withdrawal submitted and recorded in Activity. It will be included in Parqet exports after exchange confirmation.",
        }

    return handle


def withdrawal_destination(settings):
    if settings["exchange"] == "KRAKEN":
        return "Kraken saved withdrawal method: " + (settings.get("kraken_withdraw_key") or "not configured")
    return (
        "Bitvavo address: "
        + (settings.get("withdraw_address") or "not configured")
        + "; network: "
        + settings.get("withdraw_network", "BTC")
    )


def main():
    os.umask(0o077)
    logging.basicConfig(level=os.getenv("LOG_LEVEL", "INFO").upper(), format="%(asctime)s %(levelname)s %(message)s")
    from app.data.backup import recover_restore

    recover_restore(STATE_PATH.parent)
    prepare_storage()
    from app.trading.runtime import Runtime
    from app.trading.worker import supervise
    from app.webpage.web_ui import serve

    runtime = Runtime()
    port = int(os.getenv("WEB_UI_PORT", "6890"))
    if not 1 <= port <= 65535:
        raise ValueError("WEB_UI_PORT must be between 1 and 65535")
    from app.core.lifecycle import shutdown_signals
    from app.exchanges.market_prices import DisplayPrices

    display_prices = DisplayPrices()

    def current_currencies():
        if runtime.api is not None:
            return runtime.settings["quote"], runtime.settings["display_currency"]
        return None

    with shutdown_signals(runtime.worker) as stop:
        runtime.worker.start()
        threading.Thread(target=supervise, args=(runtime.worker,), daemon=True).start()
        threading.Thread(
            target=display_prices.run, args=(current_currencies, stop), name="display-prices", daemon=True
        ).start()
        try:
            serve(
                runtime.settings,
                port,
                runtime.worker.submit,
                worker=runtime.worker,
                runtime=runtime,
                stop=stop,
                display_prices=display_prices,
            )
        finally:
            stop.set()
            runtime.shutdown()
            LOG.info("Container shutdown complete; pending transactions remain saved for restart verification")
