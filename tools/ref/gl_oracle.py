"""GL oracle: Python's posting mappers and its line-by-line trial balance over test/fixtures/gl-oracle-documents.json,
written as test/contract/phase-06/gl-oracle.json for gl-oracle.contract.test.ts to replay against Node.

Usage, through tools/ref/gl-oracle.sh: gl_oracle.py <documents.json> <out.json>

Isolated (R31): its own in-memory SQLite engine, built the way the Python suite's conftest builds it. app.config and
app.db.session are blocked before any app import, so Settings() never runs and jewelry_backend/.env is never read.
Nothing is committed or leaves the process, and the database goes with it.
"""
import asyncio
import json
import sys
from datetime import date, datetime, timezone
from decimal import Decimal
from types import SimpleNamespace as NS

BLOCKED = ("app.config", "app.db.session")
for _name in BLOCKED:
    sys.modules[_name] = None  # an import of either now raises ModuleNotFoundError

from sqlalchemy import select  # noqa: E402
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine  # noqa: E402

from app.core import gl_postings as gp  # noqa: E402
from app.core.audit_chain import GENESIS_HASH  # noqa: E402
from app.core.coa_seed import seed_chart_of_accounts  # noqa: E402
from app.db.base import Base  # noqa: E402
from app.models import (  # noqa: E402
    DebtUnit, GLAccount, GLJournalChainHead, GLJournalEntry, GLJournalLine, InventoryLedgerChainHead,
    Karat, OrderItemKind, PaymentMethod,
)
from tests.gl_replay_oracle import compute_trial_balance_replay  # noqa: E402

ACTOR = "ref_admin_0000000000000000000001"
LINE_COLUMNS = ("money_debit", "money_credit", "currency", "fx_rate", "base_debit", "base_credit",
                "metal_debit_grams", "metal_credit_grams", "karat", "memo")


def dec(x):
    return None if x is None else Decimal(x)


def karat(x):
    return None if x is None else Karat(x)


def instant(s):
    return datetime.fromisoformat(s)


def utc_day(s):
    return instant(s).astimezone(timezone.utc).date()


def text(v):
    return None if v is None else str(v)


def order_ns(d):
    items = [NS(id=i["id"], item_kind=OrderItemKind(i["item_kind"]), product_id=None, karat=Karat(i["karat"]),
                weight_grams=dec(i["weight_grams"]), quantity=i["quantity"], making_charge=dec(i["making_charge"]),
                gold_rate_at_sale=dec(i["gold_rate_at_sale"]), stone_cost_at_sale=dec(i["stone_cost_at_sale"]),
                cost_basis_usd=i["cost_basis_usd"])
             for i in d["items"]]
    return NS(id=d["id"], order_number=d["order_number"], created_at=instant(d["created_at"]),
              payment_method=PaymentMethod(d["payment_method"]), subtotal=dec(d["subtotal"]),
              discount_amount=dec(d["discount_amount"]), vat_amount=dec(d["vat_amount"]),
              total_usd=dec(d["total_usd"]), items=items)


async def post(db, settings, orders, step):
    kind, d = step["kind"], step["doc"]
    if kind == "sale":
        return await gp.post_sale(db, orders[d["id"]], settings, ACTOR)
    if kind == "void":
        return await gp.post_order_refund(db, orders[d["order_id"]], settings, ACTOR,
                                          refunded_item=None, entry_date=utc_day(d["at"]))
    if kind == "item_refund":
        order = orders[d["order_id"]]
        item = next(i for i in order.items if i.id == d["item_id"])
        return await gp.post_order_refund(db, order, settings, ACTOR, refunded_item=item,
                                          refund_value=Decimal(d["python"]["refund_value"]), refund_qty=d["qty"],
                                          refund_seq=d["seq"], entry_date=utc_day(d["at"]))
    if kind == "buyback":
        row = NS(id=d["id"], occurred_at=instant(d["occurred_at"]), karat=karat(d["karat"]),
                 weight_grams=dec(d["weight_grams"]), buy_price_usd=dec(d["buy_price_usd"]))
        return await gp.post_buyback(db, row, settings, ACTOR)
    if kind == "melt":
        row = NS(id=d["id"], occurred_at=instant(d["occurred_at"]), from_karat=Karat(d["from_karat"]),
                 from_grams=dec(d["from_grams"]), to_karat=Karat(d["to_karat"]), to_grams=dec(d["to_grams"]),
                 cost_usd=dec(d["cost_usd"]))
        return await gp.post_melt(db, row, settings, ACTOR)
    if kind == "adjustment":
        row = NS(id=d["id"], occurred_at=instant(d["occurred_at"]), karat=karat(d["karat"]), grams=dec(d["grams"]),
                 cost_usd=dec(d["cost_usd"]))
        return await gp.post_adjustment(db, row, settings, ACTOR)
    if kind == "supplier_payment":
        row = NS(id=d["id"], paid_at=instant(d["paid_at"]), unit=DebtUnit(d["unit"]), karat=karat(d["karat"]),
                 amount=dec(d["amount"]))
        return await gp.post_supplier_payment(db, row, settings, ACTOR)
    raise ValueError(f"unknown kind {kind}")


async def dump(db, entry):
    """The entry as stored: its lines re-read by line_no, each account named by system_key (account ids differ per
    run). The entry's own id is kept only so a reversal's source_id can be checked against it on this side."""
    if entry is None:
        return None
    reverses = None
    if entry.reverses_entry_id is not None:  # R30: a reversal is compared by the source it reverses
        original = await db.get(GLJournalEntry, entry.reverses_entry_id)
        reverses = f"{original.source_type}:{original.source_id}"
    rows = (await db.execute(
        select(GLAccount.system_key, *(getattr(GLJournalLine, c) for c in LINE_COLUMNS))
        .join(GLAccount, GLAccount.id == GLJournalLine.account_id)
        .where(GLJournalLine.entry_id == entry.id)
        .order_by(GLJournalLine.line_no)
    )).all()
    return {"id": entry.id, "entry_no": entry.entry_no, "entry_date": str(entry.entry_date), "memo": entry.memo,
            "source_type": entry.source_type, "source_id": entry.source_id, "reverses_source_id": reverses,
            "lines": [dict(zip(("system_key",) + LINE_COLUMNS, map(text, r))) for r in rows]}


async def main(src, out):
    with open(src) as f:
        fixture = json.load(f)
    settings = NS(accounting_auto_post_enabled=True, vat_percent=Decimal(fixture["settings"]["vat_percent"]))
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    async with AsyncSession(engine, expire_on_commit=False) as db:
        db.add_all([InventoryLedgerChainHead(id=1, latest_entry_hash=GENESIS_HASH, row_count=0),
                    GLJournalChainHead(id=1, latest_entry_hash=GENESIS_HASH, row_count=0)])
        await seed_chart_of_accounts(db)
        orders, costs, steps = {}, {}, []
        for step in fixture["steps"]:
            if step["kind"] == "sale":
                order = orders[step["doc"]["id"]] = order_ns(step["doc"])
                for item in order.items:
                    cost = await gp._cogs_cost_for_item(db, item)
                    assert cost == Decimal(item.cost_basis_usd), (item.id, cost)
                    costs[item.id] = str(cost)
            steps.append({"name": step["name"], "entry": await dump(db, await post(db, settings, orders, step))})
        trial_balances = {}
        for as_of in fixture["as_of"]:
            tb = await compute_trial_balance_replay(db, as_of=date.fromisoformat(as_of))
            for account in tb["accounts"]:
                account["account_id"] = account["system_key"]
            trial_balances[as_of] = tb
    await engine.dispose()
    assert all(sys.modules.get(m) is None for m in BLOCKED), "app.config or app.db.session was imported"
    recording = {"recordedAt": datetime.now(timezone.utc).isoformat(), "costs": costs, "steps": steps,
                 "trial_balances": trial_balances}
    with open(out, "w") as f:
        json.dump(recording, f, indent=2, default=str)
        f.write("\n")


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1], sys.argv[2]))
