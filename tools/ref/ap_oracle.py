"""AP oracle: Python's AP aging (the grouped version and tests/ap_aging_oracle.py's per-supplier one, asserted equal as
Python's own test does) and supplier statements over test/fixtures/ap-oracle-documents.json, written as
test/contract/phase-11/ap-oracle.json for ap-oracle.contract.test.ts to replay against Node.

Usage, through tools/ref/ap-oracle.sh (python -I, so the backend directory arrives as an argument):
  ap_oracle.py <documents.json> <out.json> <jewelry_backend dir>

Isolated (R31): its own in-memory SQLite engine. app.config and app.db.session are blocked before any app import, so
Settings() never runs and jewelry_backend/.env is never read. No database server, no network.
"""
import asyncio
import json
import sys
from datetime import date, datetime, timezone
from decimal import Decimal

BLOCKED = ("app.config", "app.db.session")
for _name in BLOCKED:
    sys.modules[_name] = None  # an import of either now raises ModuleNotFoundError
sys.path.insert(0, sys.argv[3])

from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine  # noqa: E402

from app.core import ap  # noqa: E402
from app.db.base import Base  # noqa: E402
from app.models import (  # noqa: E402
    DebtUnit, Karat, Supplier, SupplierBalance, SupplierPayment, SupplierPurchase, SupplierPurchaseMode,
)
from tests.ap_aging_oracle import compute_ap_aging_per_supplier  # noqa: E402

ACTOR = "u1"  # no users table row is needed: SQLite does not enforce the foreign keys


def instant(s):
    return datetime.fromisoformat(s.replace("Z", "+00:00"))


def canon(aging):
    """Order-insensitive, type-strict, as test_ap_reports._canon_aging."""
    def enc(v):
        if isinstance(v, Decimal):
            return f"Decimal:{v}"
        if isinstance(v, date):
            return v.isoformat()
        raise TypeError(f"unexpected {type(v).__name__} in aging: {v!r}")
    return json.dumps(aging, default=enc, sort_keys=True)


async def main(src, out):
    with open(src) as f:
        fx = json.load(f)
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    async with AsyncSession(engine, expire_on_commit=False) as db:
        db.add_all([Supplier(id=s["id"], name=s["name"]) for s in fx["suppliers"]])  # insertion order is the read order
        await db.flush()
        db.add_all([SupplierPurchase(
            id=p["id"], supplier_id=p["supplier_id"], occurred_at=instant(p["occurred_at"]),
            payment_mode=SupplierPurchaseMode(p["payment_mode"]), total_cash_due=Decimal(p["total_cash_due"]),
            cash_paid_at_creation=Decimal(p["cash_paid_at_creation"]), total_grams_due_by_karat=p["total_grams_due_by_karat"],
            grams_paid_at_creation_by_karat=p["grams_paid_at_creation_by_karat"], created_by_user_id=ACTOR)
            for p in fx["purchases"]])
        db.add_all([SupplierPayment(
            id=y["id"], supplier_id=y["supplier_id"], paid_at=instant(y["paid_at"]), unit=DebtUnit(y["unit"]),
            karat=None if y["karat"] is None else Karat(y["karat"]), amount=Decimal(y["amount"]),
            paid_by_user_id=ACTOR) for y in fx["payments"]])
        db.add_all([SupplierBalance(supplier_id=b["supplier_id"], unit=DebtUnit(b["unit"]), karat=b["karat"],
                                    balance=Decimal(b["balance"])) for b in fx["balances"]])
        await db.flush()
        aging = {}
        for as_of in fx["as_of"]:
            day = date.fromisoformat(as_of)
            grouped = await ap.compute_ap_aging(db, as_of=day)
            per_supplier = await compute_ap_aging_per_supplier(db, as_of=day)
            assert canon(grouped) == canon(per_supplier), as_of
            assert list(grouped["by_supplier"]) == list(per_supplier["by_supplier"]), as_of
            aging[as_of] = grouped
        statements = [{**s, "result": await ap.supplier_statement(
            db, s["supplier_id"], from_date=date.fromisoformat(s["from"]), until=date.fromisoformat(s["until"]))}
            for s in fx["statements"]]
    await engine.dispose()
    assert all(sys.modules.get(m) is None for m in BLOCKED), "app.config or app.db.session was imported"
    recording = {"recordedAt": datetime.now(timezone.utc).isoformat(), "aging": aging, "statements": statements}
    with open(out, "w") as f:
        json.dump(recording, f, indent=2, default=str)
        f.write("\n")


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1], sys.argv[2]))
