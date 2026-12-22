"""Dashboard comparison oracle (design §10): Python's frozen legacy_dashboard (tests/dashboard_oracle.py) and
updated_dashboard, its body copied with five planned edits, each marked EDIT n with its finding:
  1. P8, units: top sellers sum the kept quantity, revenue net of refunds, a stable tie-break.
  2. P8, voids: one void per voided order (the umbrella ORDER_VOID row, ref_type 'order').
  3. P9, profit: revenue less refunds and the order discount; cost with stone; kept units only.
  4. Open point 1 (a): PARTIALLY_REFUNDED sales count, by what was kept (R5: only lines with a kept unit form rows).
  5. Output only: SQLite's naive UTC instants print with +00:00, as Python prints them on Postgres (on_postgres,
     applied to both answers so the comparison shows behaviour only).
Both run over Python's own test shop (tests/test_dashboard_concurrent.py, copied unchanged below: that module imports
app.api.reports, which needs app.db.session) and an audit case, one in-memory SQLite database per case. Writes
test/contract/phase-13/dashboard-oracle.json for dashboard-oracle.contract.test.ts to replay against Node.

Usage, through tools/ref/dash-oracle.sh (python -I, so the backend directory arrives as an argument):
  dash_oracle.py <out.json> <jewelry_backend dir>

Isolated (R31): app.config is a stub holding only the two settings the oracle's path reads (gold_api.py:122,124),
installed before any app import, and app.db.session is blocked, so Settings() never runs and jewelry_backend/.env is
never read. No database server, no network.
"""
import asyncio
import enum
import json
import sys
import types
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from decimal import Decimal as D

CONFIG = types.ModuleType("app.config")
CONFIG.settings = types.SimpleNamespace(gold_refresh_minutes=15, gold_alert_failure_threshold=3)  # Node's defaults
sys.modules["app.config"] = CONFIG
sys.modules["app.db.session"] = None  # an import of it now raises ModuleNotFoundError
sys.path.insert(0, sys.argv[2])

from sqlalchemy import func, literal_column, select  # noqa: E402
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine  # noqa: E402
from sqlalchemy.orm import selectinload  # noqa: E402
from sqlalchemy.pool import StaticPool  # noqa: E402

import app.models  # noqa: E402,F401  (registers every table on Base.metadata)
from app.core import dashboard as dash  # noqa: E402
from app.core import gl, gold_api, ledger  # noqa: E402
from app.core.audit_chain import GENESIS_HASH  # noqa: E402
from app.core.bank import adopt_seeded_accounts  # noqa: E402
from app.core.coa_seed import seed_chart_of_accounts  # noqa: E402
from app.core.dashboard import _Q_GRAMS, _Q_MONEY, ZERO  # noqa: E402
from app.core.daterange import BEIRUT_TZ, day_range  # noqa: E402
from app.core.gold_api import get_current_gold_rate  # noqa: E402
from app.core.money import money  # noqa: E402
from app.db.base import Base  # noqa: E402
from app.models import (  # noqa: E402
    ARInvoice, ARInvoiceStatus, AuthAuditChainHead, BankAccount, CoinType, Customer, DebtUnit,
    GLAccount, GLJournalChainHead, GLPeriod, GoldLot, GoldRateHistory, GoldRateOverride,
    InventoryLedger, InventoryLedgerChainHead, Karat, LotSource, MarginMode, Order, OrderItem,
    OrderItemKind, OrderStatus, OunceType, PaymentMethod, PeriodStatus, Product, ProductStatus,
    Role, Settings, Supplier, SupplierBalance, SupplierItemKind, SupplierPayment,
    SupplierPurchase, SupplierPurchaseItem, SupplierPurchaseMode, User,
)
from tests.dashboard_oracle import _inv_value_money, legacy_dashboard  # noqa: E402


class PinnedClock(datetime):
    """gold_api's clock (its only wall-clock read is the staleness age), pinned to the case's instant."""
    at: datetime

    @classmethod
    def now(cls, tz=None):
        return cls.at.astimezone(tz)


gold_api.datetime = PinnedClock


# ── Python's test shop: tests/test_dashboard_concurrent.py, copied unchanged ─────────────────────────────────────

UTC = timezone.utc
# 22:30 UTC on the 15th is 01:30 on the 16th in Beirut (UTC+3 in June): the UTC
# and Beirut calendar days differ, so a window computed on the wrong clock
# shifts every "today" figure.
NOW = datetime(2026, 6, 15, 22, 30, tzinfo=UTC)
TODAY = date(2026, 6, 16)

def _ago(**delta) -> datetime:
    return NOW - timedelta(**delta)

# ── fixture data ──────────────────────────────────────────────────────────────

def _order(number, when, total, *, cashier="u1", status=OrderStatus.COMPLETED,
           discount=D("0"), items=()):
    o = Order(order_number=number, cashier_id=cashier, status=status,
              payment_method=PaymentMethod.CASH, subtotal=total, vat_percent=D("0"),
              vat_amount=D("0"), discount_percent=discount, total_usd=total,
              total_lbp=total * D("89500"), lbp_exchange_rate=D("89500"), created_at=when)
    o.items = [
        OrderItem(item_kind=OrderItemKind.PRODUCT, quantity=qty, product_code=code,
                  product_name=code.title(), karat=karat, weight_grams=grams,
                  gold_rate_at_sale=D("78.43"), margin_percent=D("15"), making_charge=making,
                  final_price=final, cost_basis_usd=cost)
        for (code, karat, qty, grams, making, final, cost) in items
    ]
    return o


def _product(code, karat, grams, *, qty, age_days, min_qty=None, cost=None,
             status=ProductStatus.AVAILABLE, active=True):
    return Product(code=code, name_en=code, category="rings", karat=karat, weight_grams=grams,
                   margin_percent=D("15"), making_charge=D("25"), on_hand_qty=qty,
                   min_stock_qty=min_qty, cost_basis_usd=cost, status=status, is_active=active,
                   created_at=_ago(days=age_days))


def _purchase(supplier, when, due, *, paid=D("0"), n_items=1):
    p = SupplierPurchase(supplier_id=supplier.id, occurred_at=when,
                         payment_mode=SupplierPurchaseMode.CASH, total_cash_due=due,
                         total_grams_due_by_karat={}, cash_paid_at_creation=paid,
                         grams_paid_at_creation_by_karat={}, created_by_user_id="u1")
    p.items = [SupplierPurchaseItem(item_kind=SupplierItemKind.PRODUCT, unit_cost_usd=due)
               for _ in range(n_items)]
    return p


def _ledger_event(n, event_type, when):
    return InventoryLedger(event_type=event_type, actor_user_id="u1", ref_type="order",
                           ref_id=f"ref-{n}", payload={}, occurred_at=when,
                           prev_hash=f"seed-prev-{n}", entry_hash=f"seed-hash-{n}")


async def _acct(db, key: str) -> GLAccount:
    return (await db.execute(select(GLAccount).where(GLAccount.system_key == key))).scalar_one()


def _dr(acct, amount, **kw):
    return gl.GLLine(account_id=acct.id, denomination="MONEY", base_debit=amount,
                     money_debit=kw.pop("money", amount), **kw)


def _cr(acct, amount, **kw):
    return gl.GLLine(account_id=acct.id, denomination="MONEY", base_credit=amount,
                     money_credit=kw.pop("money", amount), **kw)


async def _seed_gold_rate(db):
    db.add_all([
        GoldRateHistory(rate_24k=D("77.00"), rate_22k=D("70.61"), rate_21k=D("67.38"),
                        rate_18k=D("57.75"), source="goldapi", fetched_at=_ago(days=1)),
        GoldRateHistory(rate_24k=D("78.43"), rate_22k=D("71.92"), rate_21k=D("68.63"),
                        rate_18k=D("58.82"), source="goldapi", fetched_at=_ago(minutes=10)),
    ])


async def _seed_shop(db):
    """A shop with a live GL: sales on both sides of every window boundary,
    stock of every kind and age, suppliers and customers owing in every bucket."""
    db.add_all([
        User(id="u1", name="Rima", email="rima@x.co", password_hash="x", role=Role.ADMIN),
        User(id="u2", name="Karim", email="karim@x.co", password_hash="x", role=Role.CASHIER),
        Settings(id="singleton", max_discount_percent=D("10")),
    ])
    await db.flush()
    await _seed_gold_rate(db)

    # ── sales ────────────────────────────────────────────────────────────────
    ring = ("RNG-21", Karat.K21)
    chain = ("CHN-18", Karat.K18)
    coin = ("COIN-24", Karat.K24)
    bracelet = ("BRC-22", Karat.K22)
    db.add_all([
        _order("ORD-0001", datetime(2026, 5, 1, 9, 0, tzinfo=UTC), D("50.00")),
        # previous Beirut week is 3–9 June: 21:00 UTC on the 2nd is its first instant
        _order("ORD-0002", datetime(2026, 6, 2, 20, 59, 59, tzinfo=UTC), D("70.07")),
        _order("ORD-0003", datetime(2026, 6, 2, 21, 0, 0, tzinfo=UTC), D("800.30"),
               items=[("OLD-21", Karat.K21, 1, D("9.000"), D("30.00"), D("800.30"), D("600.00"))]),
        _order("ORD-0004", datetime(2026, 6, 7, 10, 0, tzinfo=UTC), D("199.70"), cashier="u2",
               discount=D("20")),
        _order("ORD-0005", datetime(2026, 6, 9, 20, 59, 59, tzinfo=UTC), D("10.01")),
        # this Beirut week is 10–16 June: 21:00 UTC on the 9th is its first instant
        _order("ORD-0006", datetime(2026, 6, 9, 21, 0, 0, tzinfo=UTC), D("310.07"), cashier="u2",
               items=[(*coin, 3, D("8.000"), D("1.10"), D("310.07"), None)]),
        _order("ORD-0007", datetime(2026, 6, 12, 10, 15, tzinfo=UTC), D("420.42"),
               items=[(*ring, 1, D("5.250"), D("25.00"), D("320.32"), D("260.10")),
                      (*chain, 1, D("3.125"), D("15.50"), D("100.10"), D("71.03"))]),
        _order("ORD-0008", datetime(2026, 6, 13, 8, 0, tzinfo=UTC), D("150.00"),
               status=OrderStatus.REFUNDED,
               items=[(*ring, 1, D("5.250"), D("25.00"), D("150.00"), D("120.00"))]),
        # 23:59:59 on the 15th in Beirut — the same UTC date as NOW, but yesterday
        _order("ORD-0009", datetime(2026, 6, 15, 20, 59, 59, tzinfo=UTC), D("99.99"), cashier="u2",
               discount=D("12.5"),
               items=[(*ring, 1, D("5.250"), D("25.00"), D("66.66"), D("60.01")),
                      (*chain, 1, D("3.125"), D("15.50"), D("33.33"), None)]),
        # 00:00:00 on the 16th in Beirut — the first instant of today
        _order("ORD-0010", datetime(2026, 6, 15, 21, 0, 0, tzinfo=UTC), D("0.10"),
               items=[(*coin, 1, D("8.000"), D("0.01"), D("0.10"), D("0.07"))]),
        _order("ORD-0011", datetime(2026, 6, 15, 21, 30, tzinfo=UTC), D("1234.56"),
               items=[(*ring, 1, D("5.250"), D("25.00"), D("700.10"), D("520.40")),
                      (*chain, 2, D("3.125"), D("15.50"), D("534.46"), D("401.11"))]),
        _order("ORD-0012", datetime(2026, 6, 15, 22, 10, tzinfo=UTC), D("500.00"),
               status=OrderStatus.VOIDED, discount=D("50"),
               items=[(*ring, 1, D("5.250"), D("25.00"), D("500.00"), D("400.00"))]),
        _order("ORD-0013", datetime(2026, 6, 15, 22, 20, tzinfo=UTC), D("0.20"), cashier="u2",
               discount=D("15"),
               items=[(*bracelet, 1, D("1.111"), D("0.05"), D("0.13"), D("0.11")),
                      (*ring, 1, D("0.333"), D("0.02"), D("0.07"), D("0.04"))]),
    ])
    db.add_all([
        _ledger_event(1, ledger.EVENT_ORDER_VOID, datetime(2026, 6, 1, 9, 0, tzinfo=UTC)),
        _ledger_event(2, ledger.EVENT_ORDER_VOID, datetime(2026, 6, 9, 21, 0, 0, tzinfo=UTC)),
        _ledger_event(3, ledger.EVENT_ORDER_VOID, datetime(2026, 6, 11, 9, 0, tzinfo=UTC)),
        _ledger_event(4, ledger.EVENT_ORDER_VOID, datetime(2026, 6, 15, 22, 11, tzinfo=UTC)),
        _ledger_event(5, ledger.EVENT_GOLD_RATE_OVERRIDE_SET, datetime(2026, 6, 14, 7, 0, tzinfo=UTC)),
    ])

    # ── stock ────────────────────────────────────────────────────────────────
    def lot(karat, remaining, age_days, depleted=False):
        return GoldLot(karat=karat, weight_grams=remaining + D("10"), weight_remaining_grams=remaining,
                       source=LotSource.SEED, cost_basis_usd=D("700"), is_depleted=depleted,
                       acquired_at=_ago(days=age_days))

    def unit(model, code, karat, grams, qty, min_qty=None, active=True):
        return model(code=code, name_en=code, karat=karat, weight_grams=grams,
                     margin_mode=MarginMode.USD, on_hand_qty=qty, min_stock_qty=min_qty,
                     is_active=active)

    db.add_all([
        lot(Karat.K24, D("100.123"), 400), lot(Karat.K21, D("55.555"), 100),
        lot(Karat.K21, D("10.001"), 10), lot(Karat.K22, D("7.777"), 200),
        lot(Karat.K18, D("0.000"), 50, depleted=True),
        unit(CoinType, "LIRA-8", Karat.K21, D("8.000"), 12, min_qty=5),
        unit(CoinType, "LIRA-4", Karat.K21, D("4.000"), 2, min_qty=3),
        unit(CoinType, "LIRA-OLD", Karat.K22, D("7.988"), 9, min_qty=20, active=False),
        unit(OunceType, "OZ-1", Karat.K24, D("31.104"), 4, min_qty=5),
        unit(OunceType, "OZ-10G", Karat.K24, D("10.000"), 20),
        _product("RNG-21", Karat.K21, D("5.250"), qty=3, age_days=30, min_qty=1, cost=D("520.40")),
        _product("CHN-18", Karat.K18, D("3.125"), qty=1, age_days=95, min_qty=2),
        _product("BRC-22", Karat.K22, D("12.340"), qty=2, age_days=400, cost=D("900.00")),
        _product("PND-21", Karat.K21, D("2.220"), qty=1, age_days=200),
        _product("EDGE-365", Karat.K21, D("1.000"), qty=1, age_days=365),
        _product("EDGE-366", Karat.K21, D("1.000"), qty=1, age_days=366),
        _product("SOLD-OUT", Karat.K18, D("4.000"), qty=0, age_days=500, min_qty=1,
                 status=ProductStatus.SOLD),
        _product("MELTED", Karat.K21, D("6.000"), qty=1, age_days=500, min_qty=5,
                 status=ProductStatus.MELTED),
        _product("RETIRED", Karat.K21, D("6.000"), qty=1, age_days=500,
                 status=ProductStatus.INACTIVE),
        _product("HIDDEN", Karat.K21, D("6.000"), qty=1, age_days=500, min_qty=5, active=False),
    ])

    # ── suppliers / AP ───────────────────────────────────────────────────────
    bullion, sidon, idle, settled = (Supplier(name=n) for n in
                                     ("Beirut Bullion", "Sidon Gold", "Idle Supplier", "Settled Co"))
    db.add_all([bullion, sidon, idle, settled])
    await db.flush()
    db.add_all([
        _purchase(bullion, _ago(days=120), D("1000.00"), paid=D("200.00"), n_items=2),
        _purchase(bullion, _ago(days=70), D("500.50")),
        _purchase(bullion, _ago(days=40), D("300.25"), paid=D("0.25"), n_items=3),
        _purchase(bullion, _ago(days=5), D("150.00")),
        _purchase(sidon, _ago(days=95), D("2000.00")),
        _purchase(sidon, _ago(days=1), D("75.75"), n_items=4),
        _purchase(settled, _ago(days=20), D("60.00"), paid=D("60.00")),
        # FIFO: 900 clears the 800 left on the 120-day purchase, then 100 of the 70-day one.
        SupplierPayment(supplier_id=bullion.id, unit=DebtUnit.CASH, amount=D("900.00"),
                        paid_by_user_id="u1", paid_at=_ago(days=30)),
        SupplierPayment(supplier_id=bullion.id, unit=DebtUnit.GOLD, karat=Karat.K21,
                        amount=D("5.000"), paid_by_user_id="u1", paid_at=_ago(days=3)),
        SupplierBalance(supplier_id=bullion.id, unit=DebtUnit.CASH, karat="", balance=D("850.50")),
        SupplierBalance(supplier_id=bullion.id, unit=DebtUnit.GOLD, karat="K21", balance=D("30.500")),
        SupplierBalance(supplier_id=bullion.id, unit=DebtUnit.GOLD, karat="K18", balance=D("0.000")),
        SupplierBalance(supplier_id=sidon.id, unit=DebtUnit.GOLD, karat="K21", balance=D("12.345")),
        SupplierBalance(supplier_id=sidon.id, unit=DebtUnit.GOLD, karat="K24", balance=D("1.001")),
    ])

    # ── customers / AR ───────────────────────────────────────────────────────
    walid, nour = Customer(name="Walid"), Customer(name="Nour")
    db.add_all([walid, nour])
    await db.flush()

    def invoice(no, customer, age_days, total, paid, status):
        return ARInvoice(invoice_no=no, customer_id=customer.id,
                         invoice_date=TODAY - timedelta(days=age_days), total=total,
                         subtotal=total, amount_paid=paid, status=status)

    db.add_all([
        invoice("AR-1", walid, 10, D("1500.00"), D("0"), ARInvoiceStatus.OPEN),
        invoice("AR-2", walid, 45, D("800.80"), D("300.30"), ARInvoiceStatus.PARTIAL),
        invoice("AR-3", nour, 75, D("250.25"), D("0"), ARInvoiceStatus.OPEN),
        invoice("AR-4", nour, 120, D("999.99"), D("0.01"), ARInvoiceStatus.PARTIAL),
        invoice("AR-5", nour, 5, D("100.00"), D("100.00"), ARInvoiceStatus.PAID),
        invoice("AR-6", walid, 30, D("10.10"), D("0"), ARInvoiceStatus.OPEN),
        invoice("AR-7", walid, 15, D("444.44"), D("0"), ARInvoiceStatus.VOID),
    ])

    # ── general ledger ───────────────────────────────────────────────────────
    await seed_chart_of_accounts(db)
    await adopt_seeded_accounts(db)
    (await db.execute(select(BankAccount).join(GLAccount, BankAccount.gl_account_id == GLAccount.id)
                      .where(GLAccount.system_key == "CASH_PETTY"))).scalar_one().is_active = False
    for month in (3, 5, 6):
        db.add(GLPeriod(year=2026, period_no=month, status=PeriodStatus.OPEN))
    await db.flush()
    cash, cash_lbp, bank, petty = [await _acct(db, k) for k in ("CASH", "CASH_LBP", "BANK", "CASH_PETTY")]
    equity, sales, rent = [await _acct(db, k) for k in ("OPENING_BALANCE_EQUITY", "SALES_REVENUE", "RENT_EXPENSE")]
    vat_out, vat_in = await _acct(db, "VAT_PAYABLE"), await _acct(db, "VAT_RECEIVABLE")

    async def post(entry_date, lines):
        return await gl.post_entry(db, entry_date=entry_date, memo="seed", source_type=gl.SOURCE_MANUAL,
                                   source_id=None, actor_user_id="u1", lines=lines)

    # Q1 sale: its VAT belongs to the previous quarter's return.
    await post(date(2026, 3, 10), [_dr(cash, D("111.00")), _cr(sales, D("100.00")), _cr(vat_out, D("11.00"))])
    await post(date(2026, 5, 2), [
        _dr(cash, D("5000.00")), _dr(bank, D("12000.50")), _dr(petty, D("40.40")),
        _dr(cash_lbp, D("100.00"), money=D("8950000.00"), currency="LBP", fx_rate=D("89500")),
        _cr(equity, D("17140.90")),
    ])
    await post(date(2026, 6, 10), [_dr(cash, D("1234.56")), _cr(sales, D("1112.22")), _cr(vat_out, D("122.34"))])
    await post(date(2026, 6, 12), [_dr(rent, D("500.00")), _dr(vat_in, D("55.00")), _cr(bank, D("555.00"))])
    wrong = await post(date(2026, 6, 13), [_dr(cash, D("110.99")), _cr(sales, D("99.99")), _cr(vat_out, D("11.00"))])
    await gl.reverse_entry(db, original_entry_id=wrong.id, actor_user_id="u1", entry_date=date(2026, 6, 14))
    await post(date(2026, 6, 14), [_dr(bank, D("300.00")), _cr(cash, D("300.00"))])


# ── the updated oracle: legacy_dashboard's body with the five planned edits ──────────────────────────────────────

SOLD = (OrderStatus.COMPLETED, OrderStatus.PARTIALLY_REFUNDED)  # EDIT 4 (open point 1 (a), decision 6)
KEPT = OrderItem.quantity - OrderItem.refunded_qty  # EDIT 4: a line's kept units
HAS_KEPT = OrderItem.quantity > OrderItem.refunded_qty  # EDIT 4 / R5: a fully refunded line forms no row


async def _gold_weight_sold_by_karat(db: AsyncSession, start: datetime, end: datetime) -> list[dict]:
    """dash.gold_weight_sold_by_karat with EDIT 4: partly refunded sales count, by kept units."""
    rows = (await db.execute(
        select(OrderItem.karat, func.coalesce(func.sum(OrderItem.weight_grams * KEPT), 0))
        .join(Order, OrderItem.order_id == Order.id)
        .where(Order.status.in_(SOLD), HAS_KEPT, Order.created_at >= start, Order.created_at < end)
        .group_by(OrderItem.karat)
    )).all()
    return [{"karat": (k.value if hasattr(k, "value") else str(k)),
             "grams": Decimal(g).quantize(_Q_GRAMS)} for k, g in rows]


async def _making_charges(db: AsyncSession, start: datetime, end: datetime) -> Decimal:
    """dash.making_charges with EDIT 4: partly refunded sales count, by kept units."""
    total = (await db.execute(
        select(func.coalesce(func.sum(OrderItem.making_charge * KEPT), 0))
        .join(Order, OrderItem.order_id == Order.id)
        .where(Order.status.in_(SOLD), HAS_KEPT, Order.created_at >= start, Order.created_at < end)
    )).scalar_one()
    return Decimal(total).quantize(_Q_MONEY)


async def _loss_prevention(db: AsyncSession, start: datetime, end: datetime) -> dict:
    """dash.loss_prevention with EDIT 2 (voids) and EDIT 4 (excess-discount orders)."""
    def _count_event(ev):
        return select(func.count(InventoryLedger.id)).where(
            InventoryLedger.event_type == ev,
            InventoryLedger.occurred_at >= start, InventoryLedger.occurred_at < end)
    # EDIT 2 (P8, voids): the umbrella row only; Python also counted each line's reversal row (3 lines → 4).
    voids = (await db.execute(
        _count_event(ledger.EVENT_ORDER_VOID).where(InventoryLedger.ref_type == "order"))).scalar_one()
    overrides = (await db.execute(_count_event(ledger.EVENT_GOLD_RATE_OVERRIDE_SET))).scalar_one()
    s = (await db.execute(select(Settings).limit(1))).scalar_one_or_none()
    threshold = s.max_discount_percent if s else ZERO
    excess = (await db.execute(select(func.count(Order.id)).where(
        Order.status.in_(SOLD),  # EDIT 4
        Order.created_at >= start, Order.created_at < end,
        Order.discount_percent > threshold))).scalar_one()
    return {"order_voids": int(voids), "rate_overrides": int(overrides),
            "excess_discount_orders": int(excess)}


async def _profitability(db: AsyncSession, start: datetime, end: datetime) -> dict | None:
    """dash.profitability with EDIT 3 (P9) and EDIT 4: lines with a cost basis and a kept unit, summed in Decimal."""
    rows = (await db.execute(
        select(OrderItem.final_price, OrderItem.refunded_amount, OrderItem.cost_basis_usd,
               OrderItem.stone_cost_at_sale, OrderItem.weight_grams, OrderItem.quantity,
               OrderItem.refunded_qty, Order.discount_percent, Order.created_at)
        .join(Order, OrderItem.order_id == Order.id)
        .where(Order.status.in_(SOLD), HAS_KEPT, Order.created_at >= start, Order.created_at < end,
               OrderItem.cost_basis_usd.is_not(None))
    )).all()
    if not rows:
        return None
    # EDIT 3 (P9): the price kept, less its share of the order discount; Python used final_price as it stood.
    revenue = sum(((r.final_price - r.refunded_amount) * (100 - r.discount_percent) / 100 for r in rows), ZERO)
    # EDIT 3 (P9): the cost basis of the kept units plus their stone cost; Python left the stone out.
    cost = sum((r.cost_basis_usd * (r.quantity - r.refunded_qty) / r.quantity
                + (r.stone_cost_at_sale or ZERO) * (r.quantity - r.refunded_qty) for r in rows), ZERO)
    grams = sum((r.weight_grams * (r.quantity - r.refunded_qty) for r in rows), ZERO)
    gross = revenue - cost
    since = min(r.created_at for r in rows)
    return {
        "gross_profit": gross.quantize(_Q_MONEY),
        "gross_margin_pct": (gross / revenue * 100).quantize(_Q_MONEY) if revenue else None,
        "profit_per_gram": (gross / grams).quantize(_Q_MONEY) if grams else None,
        "since": since.date().isoformat(),
    }


async def updated_dashboard(db: AsyncSession, *, now: datetime) -> dict:
    today = now.astimezone(BEIRUT_TZ).date()
    today_start, today_end = day_range(today)
    week_start, week_end = dash.week_window(today)
    prev_week_start = day_range(today - timedelta(days=13))[0]
    prev_week_end = week_start

    # Today stats (Beirut-local calendar day, half-open window)
    today_orders = (await db.execute(
        select(func.count(Order.id)).where(
            Order.created_at >= today_start, Order.created_at < today_end,
            Order.status.in_(SOLD)  # EDIT 4
        )
    )).scalar_one()

    today_revenue = (await db.execute(
        select(func.coalesce(func.sum(Order.total_usd), 0)).where(
            Order.created_at >= today_start, Order.created_at < today_end,
            Order.status.in_(SOLD)  # EDIT 4
        )
    )).scalar_one()

    # This week revenue (7 Beirut days)
    week_revenue = (await db.execute(
        select(func.coalesce(func.sum(Order.total_usd), 0)).where(
            Order.created_at >= week_start, Order.created_at < week_end,
            Order.status.in_(SOLD)  # EDIT 4
        )
    )).scalar_one()

    # Previous week revenue for delta
    prev_week_revenue = (await db.execute(
        select(func.coalesce(func.sum(Order.total_usd), 0)).where(
            Order.created_at >= prev_week_start, Order.created_at < prev_week_end,
            Order.status.in_(SOLD),  # EDIT 4
        )
    )).scalar_one()

    # Gold rate (+ staleness from the same source the live-rate endpoint uses)
    latest_rate = (await db.execute(
        select(GoldRateHistory.rate_24k).order_by(GoldRateHistory.fetched_at.desc()).limit(1)
    )).scalar_one_or_none()
    rate_info = await get_current_gold_rate(db)

    # 7-day chart (daily revenue, Beirut-local calendar days)
    chart_data = []
    for i in range(6, -1, -1):
        d = today - timedelta(days=i)
        day_start, day_end = day_range(d)
        rev = (await db.execute(
            select(func.coalesce(func.sum(Order.total_usd), 0)).where(
                Order.created_at >= day_start, Order.created_at < day_end,
                Order.status.in_(SOLD),  # EDIT 4
            )
        )).scalar_one()
        chart_data.append({"date": d.isoformat(), "revenue": money(rev), "is_today": i == 0})

    # Top sellers this week
    # EDIT 1 (P8, units): units = the kept quantity, not the line count; revenue net of refunds; ties broken by
    # revenue desc, code, name, karat. EDIT 4: partly refunded sales count, lines with a kept unit only.
    units = func.sum(KEPT)
    revenue = func.sum(OrderItem.final_price - OrderItem.refunded_amount)
    top_sellers_rows = (await db.execute(
        select(
            OrderItem.product_code,
            OrderItem.product_name,
            OrderItem.karat,
            units.label("units"),
            revenue.label("revenue"),
        )
        .join(Order)
        .where(Order.created_at >= week_start, Order.status.in_(SOLD), HAS_KEPT)
        .group_by(OrderItem.product_code, OrderItem.product_name, OrderItem.karat)
        .order_by(units.desc(), revenue.desc(), OrderItem.product_code, OrderItem.product_name, OrderItem.karat)
        .limit(5)
    )).all()

    top_sellers = [
        {"code": r.product_code, "name": r.product_name, "karat": r.karat, "units": r.units, "revenue": money(r.revenue)}
        for r in top_sellers_rows
    ]

    # Recent 5 orders
    recent_orders = (await db.execute(
        select(Order)
        .options(selectinload(Order.cashier))
        .order_by(Order.created_at.desc())
        .limit(5)
    )).scalars().all()

    # ── Inventory rollups (Phase 7) ─────────────────────────────────────────
    # Pure-gold per-karat totals (active lots only)
    lot_rows = (await db.execute(
        select(
            GoldLot.karat,
            func.coalesce(func.sum(GoldLot.weight_remaining_grams), 0).label("grams"),
            func.count(GoldLot.id).label("lots"),
        )
        .where(GoldLot.is_depleted.is_(False))
        .group_by(GoldLot.karat)
    )).all()
    pure_gold_totals = [
        {
            "karat": (r.karat.value if hasattr(r.karat, "value") else str(r.karat)),
            "grams_remaining": float(r.grams),
            "lot_count": int(r.lots),
        }
        for r in lot_rows
    ]

    # Coin / ounce stock totals (active types only)
    coin_total = (await db.execute(
        select(func.coalesce(func.sum(CoinType.on_hand_qty), 0))
        .where(CoinType.is_active.is_(True))
    )).scalar_one()
    coin_distinct = (await db.execute(
        select(func.count(CoinType.id)).where(CoinType.is_active.is_(True))
    )).scalar_one()
    ounce_total = (await db.execute(
        select(func.coalesce(func.sum(OunceType.on_hand_qty), 0))
        .where(OunceType.is_active.is_(True))
    )).scalar_one()
    ounce_distinct = (await db.execute(
        select(func.count(OunceType.id)).where(OunceType.is_active.is_(True))
    )).scalar_one()

    # Low-stock alert count
    low_coin = (await db.execute(
        select(func.count(CoinType.id)).where(
            CoinType.is_active.is_(True),
            CoinType.min_stock_qty.is_not(None),
            CoinType.on_hand_qty <= CoinType.min_stock_qty,
        )
    )).scalar_one()
    low_ounce = (await db.execute(
        select(func.count(OunceType.id)).where(
            OunceType.is_active.is_(True),
            OunceType.min_stock_qty.is_not(None),
            OunceType.on_hand_qty <= OunceType.min_stock_qty,
        )
    )).scalar_one()
    # Phase 3: products participate in low-stock alerts too.
    low_product = (await db.execute(
        select(func.count(Product.id)).where(
            Product.is_active.is_(True),
            Product.min_stock_qty.is_not(None),
            Product.on_hand_qty <= Product.min_stock_qty,
            Product.status.notin_((ProductStatus.MELTED, ProductStatus.INACTIVE)),
        )
    )).scalar_one()

    # Phase 4: recent supplier purchases (for dashboard receipt links).
    recent_purchases = (await db.execute(
        select(SupplierPurchase)
        .options(selectinload(SupplierPurchase.items))
        .order_by(SupplierPurchase.occurred_at.desc())
        .limit(5)
    )).scalars().all()
    purchase_supplier_ids = {p.supplier_id for p in recent_purchases}
    supplier_names: dict[str, str] = {}
    if purchase_supplier_ids:
        for s in (
            await db.execute(select(Supplier).where(Supplier.id.in_(purchase_supplier_ids)))
        ).scalars():
            supplier_names[s.id] = s.name

    # Phase B — money pulse. AR/AP aging come from the subledgers (dormant-safe);
    # cash & VAT read GL balances, so they appear only once the GL is active.
    receivables = await dash.receivables(db, as_of=today)
    payables_aging = await dash.payables_aging(db, as_of=today)
    gl_live = await dash.gl_has_entries(db)
    cash_bank_balance = money(await dash.cash_bank_balance(db)) if gl_live else None
    vat_position = (await dash.vat_position(db, today)) if gl_live else None

    # Phase C — profitability (None until cost-captured orders exist; go-forward)
    _prof = await _profitability(db, week_start, week_end)  # EDIT 3, EDIT 4
    profitability = None if _prof is None else {
        "gross_profit": money(_prof["gross_profit"]),
        "gross_margin_pct": float(_prof["gross_margin_pct"]) if _prof["gross_margin_pct"] is not None else None,
        "profit_per_gram": money(_prof["profit_per_gram"]) if _prof["profit_per_gram"] is not None else None,
        "since": _prof["since"],
    }

    return {
        "today_orders": today_orders,
        "today_revenue": money(today_revenue),
        "week_revenue": money(week_revenue),
        "prev_week_revenue": money(prev_week_revenue),
        "gold_rate_24k": money(latest_rate) if latest_rate else None,
        "gold_rate_is_stale": bool(rate_info["is_stale"]),
        "gold_rate_fetched_at": rate_info["fetched_at"].isoformat() if rate_info.get("fetched_at") else None,
        "chart_data": chart_data,
        "top_sellers": top_sellers,
        # Phase A — jeweler headline KPIs
        "gold_weight_sold_today_by_karat": [
            {"karat": r["karat"], "grams": float(r["grams"])}
            for r in await _gold_weight_sold_by_karat(db, today_start, today_end)  # EDIT 4
        ],
        "gold_weight_sold_week_by_karat": [
            {"karat": r["karat"], "grams": float(r["grams"])}
            for r in await _gold_weight_sold_by_karat(db, week_start, week_end)  # EDIT 4
        ],
        "avg_invoice_value_today": money(dash.avg_invoice(today_revenue, today_orders)),
        "making_charges_today": money(await _making_charges(db, today_start, today_end)),  # EDIT 4
        "making_charges_week": money(await _making_charges(db, week_start, week_end)),  # EDIT 4
        "recent_orders": [
            {
                "id": o.id,
                "order_number": o.order_number,
                "status": o.status.value,
                "total_usd": money(o.total_usd),
                "cashier": o.cashier.name,
                "created_at": o.created_at.isoformat(),
            }
            for o in recent_orders
        ],
        # Phase 7 — inventory pulse + AP
        "inventory": {
            "pure_gold_by_karat": pure_gold_totals,
            "coins": {"on_hand_total": int(coin_total), "distinct_types": int(coin_distinct)},
            "ounces": {"on_hand_total": int(ounce_total), "distinct_types": int(ounce_distinct)},
            "low_stock_alerts": await dash.low_stock_count(db),
        },
        # Phase D — inventory health (market valuation, aging, dead-stock)
        "inventory_value": _inv_value_money(
            await dash.inventory_valuation(db, rate_24k=rate_info.get("rate"))),
        "inventory_aging": await dash.inventory_aging(db, asof=now),
        "dead_stock_count": await dash.dead_stock_count(db, asof=now),
        "recent_purchases": [
            {
                "id": p.id,
                "supplier": supplier_names.get(p.supplier_id, "—"),
                "occurred_at": p.occurred_at.isoformat(),
                "total_cash_due": money(p.total_cash_due),
                "item_count": len(p.items),
            }
            for p in recent_purchases
        ],
        # Phase B — money pulse (AP aging replaces the old accounts_payable block)
        "receivables": receivables,
        "payables_aging": payables_aging,
        "cash_bank_balance": cash_bank_balance,
        "vat_position": vat_position,
        # Phase E — loss-prevention (last 7 Beirut days)
        "loss_prevention": await _loss_prevention(db, week_start, week_end),  # EDIT 2, EDIT 4
        # Phase C — profitability (null until cost-captured sales exist)
        "profitability": profitability,
    }


def _utc(s: str | None) -> str | None:
    if s is None:
        return None
    d = datetime.fromisoformat(s)
    assert d.tzinfo is None, f"expected SQLite's naive UTC, got {s}"
    return d.replace(tzinfo=timezone.utc).isoformat()


def on_postgres(p: dict) -> dict:
    """EDIT 5 (output only): the payload's three instants as Python prints them on Postgres."""
    p["gold_rate_fetched_at"] = _utc(p["gold_rate_fetched_at"])
    for o in p["recent_orders"]:
        o["created_at"] = _utc(o["created_at"])
    for x in p["recent_purchases"]:
        x["occurred_at"] = _utc(x["occurred_at"])
    return p


# ── the cases ───────────────────────────────────────────────────────────────────────────────────────────────────

async def _seed_override(db):
    """The live shop plus Python's 81.17 override (test_active_rate_override_payload_is_byte_identical)."""
    await _seed_shop(db)
    db.add(GoldRateOverride(rate_24k=D("81.17"), set_by="u1", set_at=_ago(hours=2), is_active=True))


async def _seed_audit(db):
    """One sale per planned difference: the audit ring (P9), a voided 3-line order and two chains on one line (P8),
    three coins with one refunded at 20% off (open point 1)."""
    db.add_all([
        User(id="u1", name="Rima", email="rima@x.co", password_hash="x", role=Role.ADMIN),
        User(id="u2", name="Karim", email="karim@x.co", password_hash="x", role=Role.CASHIER),
        Settings(id="singleton", max_discount_percent=D("10")),
    ])
    await db.flush()
    await _seed_gold_rate(db)
    # P9: 855.00 with a 300.00 stone costing 180.00, cost basis 450.00, 5.000 g, 10% off (subtotal 855.00).
    ring = _order("AUD-RING", datetime(2026, 6, 12, 10, 0, tzinfo=UTC), D("769.50"), discount=D("10"),
                  items=[("RNG-AUD", Karat.K21, 1, D("5.000"), D("50.00"), D("855.00"), D("450.00"))])
    ring.subtotal, ring.discount_amount = D("855.00"), D("85.50")
    ring.items[0].stone_value_at_sale, ring.items[0].stone_cost_at_sale = D("300.00"), D("180.00")
    # P8: two chains on one line, today.
    chains = _order("AUD-CHAIN", datetime(2026, 6, 15, 21, 10, tzinfo=UTC), D("200.20"),
                    items=[("CHN-AUD", Karat.K18, 2, D("3.125"), D("15.50"), D("200.20"), None)])
    # Open point 1: three coins at 100.00 (line cost 240.00), 20% off, one refunded; the totals are Python's
    # _recompute_order_totals after the refund (subtotal 200.00, discount 40.00, total 160.00), today.
    coins = _order("AUD-COINS", datetime(2026, 6, 15, 21, 20, tzinfo=UTC), D("160.00"), cashier="u2",
                   status=OrderStatus.PARTIALLY_REFUNDED, discount=D("20"),
                   items=[("COIN-AUD", Karat.K24, 3, D("8.000"), D("10.00"), D("300.00"), D("240.00"))])
    coins.subtotal, coins.discount_amount = D("200.00"), D("40.00")
    coin = coins.items[0]
    coin.item_kind, coin.refunded_qty, coin.refunded_amount = OrderItemKind.COIN, 1, D("100.00")
    coin.refunded_at = datetime(2026, 6, 15, 21, 40, tzinfo=UTC)
    # P8: a 3-line order, voided.
    voided_at = datetime(2026, 6, 14, 9, 30, tzinfo=UTC)
    void = _order("AUD-VOID", datetime(2026, 6, 14, 9, 0, tzinfo=UTC), D("1020.00"), status=OrderStatus.VOIDED,
                  items=[("RNG-AUD", Karat.K21, 1, D("5.000"), D("50.00"), D("300.00"), D("200.00")),
                         ("CHN-AUD", Karat.K18, 1, D("3.125"), D("15.50"), D("120.00"), None),
                         ("BRC-AUD", Karat.K22, 1, D("12.340"), D("40.00"), D("600.00"), D("450.00"))])
    void.voided_at, void.voided_by, void.void_reason = voided_at, "u1", "audit"
    db.add_all([ring, chains, coins, void])
    await db.flush()
    # Python's void writes the umbrella row (ref_type 'order') and one reversal row per line (orders.py:620-643).
    rows = [_ledger_event(n, ledger.EVENT_ORDER_VOID, voided_at) for n in range(1, 5)]
    rows[0].ref_id = void.id
    for n, row in enumerate(rows[1:], 1):
        row.ref_type, row.ref_id = "product", f"aud-product-{n}"
    db.add_all(rows)


CASES = (("live", _seed_shop), ("override", _seed_override), ("dormant", _seed_gold_rate), ("audit", _seed_audit))
CHAIN_HEADS = {t.__table__.name for t in (InventoryLedgerChainHead, AuthAuditChainHead, GLJournalChainHead)}


def _cell(v):
    if isinstance(v, Decimal):
        return str(v)
    if isinstance(v, datetime):
        return (v if v.tzinfo else v.replace(tzinfo=timezone.utc)).astimezone(timezone.utc).isoformat()
    if isinstance(v, date):
        return v.isoformat()
    if isinstance(v, enum.Enum):
        return v.value
    return v


async def _tables(db) -> dict:
    """Every non-empty table but the chain heads, in Base.metadata.sorted_tables order, rows in insertion order (so
    order_items keep their position within an order)."""
    out = {}
    for t in Base.metadata.sorted_tables:
        if t.name in CHAIN_HEADS:
            continue
        rows = (await db.execute(select(t).order_by(literal_column("rowid")))).all()
        if rows:
            out[t.name] = [{c.name: _cell(v) for c, v in zip(t.columns, r)} for r in rows]
    return out


async def record(name, seed) -> dict:
    engine = create_async_engine("sqlite+aiosqlite:///:memory:", poolclass=StaticPool)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    sessions = async_sessionmaker(engine, expire_on_commit=False)
    async with sessions() as db:
        db.add_all([  # _make_shop's three chain heads
            InventoryLedgerChainHead(id=1, latest_entry_hash=GENESIS_HASH, row_count=0),
            AuthAuditChainHead(id=1, latest_entry_hash=GENESIS_HASH, row_count=0),
            GLJournalChainHead(id=1, latest_entry_hash=GENESIS_HASH, row_count=0),
        ])
        await seed(db)
        await db.commit()
    PinnedClock.at = NOW
    case = {"name": name, "now": NOW.isoformat()}
    async with sessions() as db:  # a fresh session each, so every read comes from the database
        case["tables"] = await _tables(db)
    async with sessions() as db:
        case["legacy"] = on_postgres(await legacy_dashboard(db, now=NOW))
    async with sessions() as db:
        case["updated"] = on_postgres(await updated_dashboard(db, now=NOW))
    await engine.dispose()
    return case


def check_python_figures(cases: dict) -> None:
    """The copied shop still gives Python's own asserted figures (test_dashboard_concurrent.py:411-505)."""
    live, override, dormant = cases["live"]["legacy"], cases["override"]["legacy"], cases["dormant"]["legacy"]
    assert (live["today_orders"], live["today_revenue"], live["avg_invoice_value_today"]) == (3, "1234.86", "411.62")
    assert (live["week_revenue"], live["prev_week_revenue"], live["making_charges_today"]) == (
        "2065.34", "1010.01", "56.08")
    assert [c["revenue"] for c in live["chart_data"]] == [
        "310.07", "0.00", "420.42", "0.00", "0.00", "99.99", "1234.86"]
    assert {r["karat"]: r["grams"] for r in live["gold_weight_sold_today_by_karat"]} == {
        "K18": 6.25, "K21": 5.583, "K22": 1.111, "K24": 8.0}
    assert live["loss_prevention"] == {"order_voids": 3, "rate_overrides": 1, "excess_discount_orders": 2}
    assert live["inventory_aging"] == {"d0_90": 2, "d90_180": 2, "d180_365": 3, "d365_plus": 3}
    assert live["dead_stock_count"] == 2 and live["cash_bank_balance"] == "17891.06"
    assert live["vat_position"] == {"net_payable": "67.34", "direction": "PAYABLE", "period_label": "Q2 2026"}
    assert (override["gold_rate_is_stale"], override["inventory_value"]["rate_24k"], override["gold_rate_24k"]) == (
        False, "81.17", "78.43")
    assert dormant["cash_bank_balance"] is None and dormant["vat_position"] is None
    assert dormant["profitability"] is None and dormant["today_orders"] == 0


async def main(out):
    cases = [await record(name, seed) for name, seed in CASES]
    check_python_figures({c["name"]: c for c in cases})
    assert sys.modules["app.config"] is CONFIG and sys.modules["app.db.session"] is None, "a real app module loaded"
    with open(out, "w") as f:
        json.dump({"cases": cases}, f, indent=2, ensure_ascii=False)
        f.write("\n")


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1]))
