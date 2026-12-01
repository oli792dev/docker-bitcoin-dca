"""Import booked fiat deposits without changing Bitcoin accounting or CSV exports."""

from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from decimal import Decimal

from app.data.activity import activity_records_by_id, append_activity_records
from app.trading.deposit_types import (
    DepositActivity,
    DepositHistoryExchange,
    DepositSettings,
    FiatObservation,
    FundingState,
)

_persist_deposits: Callable[[list[DepositActivity]], int] = append_activity_records


def sync_deposits(
    api: DepositHistoryExchange,
    settings: DepositSettings,
    state: FundingState,
    now: datetime,
    balance: Decimal,
) -> tuple[list[DepositActivity], int]:
    """Import observed deposits independently of net balance; verify unexplained credits."""
    identity = [settings["exchange"], settings["quote"]]
    if settings.get("account_identity"):
        identity.append(settings["account_identity"])
    previous = state.get("fiat_observation")
    observation: FiatObservation = {
        "identity": identity,
        "checkedAt": now.isoformat(),
        "balance": str(balance),
        "historyStartAt": now.isoformat(),
    }
    # Adapter methods read the same scoped snapshot as the available balance.
    # Unknown adapters retain the conservative available-balance behavior.
    booked_reader = getattr(type(api), "booked_balance", None)
    booked = booked_reader(api, settings["quote"]) if callable(booked_reader) else None
    if booked is not None:
        if not isinstance(booked, Decimal) or not booked.is_finite():
            raise ValueError("Booked fiat balance could not be verified")
        observation["booked"] = str(booked)
        observation["readUntil"] = max(now, datetime.now(UTC)).isoformat()
    if previous is None or previous.get("identity") != identity:
        state["fiat_observation"] = observation
        return [], 0
    pending = previous.get("pending")
    rise = balance - Decimal(previous["balance"])
    if booked is not None and "booked" in previous:
        rise = booked - Decimal(previous["booked"])
    if rise >= Decimal(".01"):
        pending = pending or {"start": previous["checkedAt"], "balanceBaseline": previous["balance"]}
        if booked is not None and "booked" in previous and "bookedBaseline" not in pending:
            pending["bookedBaseline"] = previous["booked"]
            if previous.get("readUntil"):
                pending["baselineReadUntil"] = previous["readUntil"]
    confirmed = previous.get("confirmed", [])
    observation["confirmed"] = confirmed
    observation["historyStartAt"] = previous["historyStartAt"]
    if pending:
        observation["pending"] = pending
    state["fiat_observation"] = observation
    # The adapter may round request timestamps; filter returned rows to this exact window.
    start = max(0, int(datetime.fromisoformat(observation["historyStartAt"]).timestamp() * 1000))
    verification_start = max(0, int(datetime.fromisoformat(pending["start"]).timestamp() * 1000)) if pending else start
    start = min(start, verification_start)
    end = int(now.timestamp() * 1000)
    rows = api.fiat_deposits(settings["quote"], start, end)
    if not isinstance(rows, list):
        raise ValueError("Fiat deposit history could not be verified")
    records: list[DepositActivity] = []
    new_records: list[DepositActivity] = []
    deposit_total = Decimal(0)
    account_scope = f"{settings['account_identity']}:" if settings.get("account_identity") else ""
    candidates = []
    for item in rows:
        if item.get("status") != "completed" or item.get("symbol") != settings["quote"]:
            continue
        amount = Decimal(item["amount"])
        fee = Decimal(item.get("fee", "0"))
        if not amount.is_finite() or not fee.is_finite() or amount <= 0 or fee < 0 or fee > amount:
            raise ValueError("Invalid fiat deposit amount or fee")
        timestamp = int(item["timestamp"])
        if not item.get("id") or timestamp < 0:
            raise ValueError("Invalid fiat deposit reference or timestamp")
        if not start <= timestamp <= end:
            continue
        record_id = f"fiat-deposit:{settings['exchange']}:{settings['quote']}:{account_scope}{item['id']}"
        candidates.append((record_id, timestamp, amount, fee))

    stored: dict[str, DepositActivity] = activity_records_by_id([row[0] for row in candidates])
    for record_id, timestamp, amount, fee in candidates:
        if pending and timestamp >= verification_start:
            deposit_total += amount - fee
        occurred_at = datetime.fromtimestamp(timestamp / 1000, UTC).isoformat()
        amount_text, fee_text = str(amount), str(fee)
        existing = stored.get(record_id)
        # Restored ledger data may differ from current exchange funding evidence.
        if existing and (
            existing["row"].get("datetime") == occurred_at
            and existing["row"].get("amount") == amount_text
            and existing["row"].get("fee") == fee_text
            and existing["row"].get("type") == "Deposit"
            and existing.get("depositStatus") == "confirmed"
        ):
            records.append(existing)
            continue
        record: DepositActivity = {
            "id": record_id,
            "exchange": settings["exchange"],
            "depositStatus": "confirmed",
            "row": {
                "datetime": occurred_at,
                "type": "Deposit",
                "identifier": settings["quote"],
                "assetType": "Cash",
                "currency": settings["quote"],
                "amount": amount_text,
                "fee": fee_text,
                "shares": "0",
                "price": "0",
                "tax": "0",
            },
        }
        if settings.get("account_identity"):
            record["accountIdentity"] = settings["account_identity"]
        records.append(record)
        if existing is None:
            new_records.append(record)
            stored[record_id] = record
    # Insert before advancing the checkpoint; retrying the same exchange IDs is harmless.
    inserted = _persist_deposits(new_records) if new_records else 0
    # shortcut: routine checks revisit seven days for delayed records; older
    # entries need a history import unless an unresolved credit still covers them.
    history_start = datetime.fromisoformat(observation["historyStartAt"])
    observation["historyStartAt"] = max(history_start, now - timedelta(days=7)).isoformat()

    if not pending:
        return _remember_deposit(observation, records), inserted
    verified = False
    if booked is not None and "bookedBaseline" in pending:
        classifier = getattr(type(api), "non_deposit_balance_change", None)
        checkpoint = {}
        if settings["exchange"] == "KRAKEN" and pending.get("baselineReadUntil"):
            checkpoint["baseline_end_ms"] = int(datetime.fromisoformat(pending["baselineReadUntil"]).timestamp() * 1000)
        if (
            callable(classifier)
            and classifier(
                api,
                settings["quote"],
                verification_start,
                end,
                Decimal(pending["bookedBaseline"]) if "bookedBaseline" in pending else None,
                booked,
                deposit_total,
                **checkpoint,
            )
            is True
        ):
            verified = True
    elif booked is None and records and "balanceBaseline" in pending:
        verified = Decimal(pending["balanceBaseline"]) + deposit_total == balance
    if verified:
        observation.pop("pending", None)
        return _remember_deposit(observation, records), inserted
    return observation["confirmed"], inserted


def _remember_deposit(observation: FiatObservation, records: list[DepositActivity]) -> list[DepositActivity]:
    # The scheduler only needs the latest positive deposit to recognize funding
    # after it ages out of the retrieval window. SQLite stores the full ledger.
    latest = max(
        (
            record
            for record in [*observation["confirmed"], *records]
            if Decimal(record["row"]["amount"]) > Decimal(record["row"].get("fee", "0"))
        ),
        key=lambda record: datetime.fromisoformat(record["row"]["datetime"]),
        default=None,
    )
    observation["confirmed"] = [latest] if latest is not None else []
    return [*records, latest] if latest is not None and latest not in records else records
