--
-- PostgreSQL database dump
--


-- Dumped from database version 17.12 (Homebrew)
-- Dumped by pg_dump version 17.12 (Homebrew)

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET transaction_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: adjustmentreason_enum; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.adjustmentreason_enum AS ENUM (
    'LOSS',
    'THEFT',
    'GIFT',
    'SAMPLE',
    'CORRECTION'
);


--
-- Name: adjustmenttarget_enum; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.adjustmenttarget_enum AS ENUM (
    'LOT',
    'PRODUCT',
    'COIN_STOCK',
    'OUNCE_STOCK'
);


--
-- Name: ar_invoice_status_enum; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.ar_invoice_status_enum AS ENUM (
    'OPEN',
    'PARTIAL',
    'PAID',
    'VOID'
);


--
-- Name: bank_account_type_enum; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.bank_account_type_enum AS ENUM (
    'CASH',
    'BANK',
    'PETTY_CASH'
);


--
-- Name: bank_stmt_line_status_enum; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.bank_stmt_line_status_enum AS ENUM (
    'UNMATCHED',
    'MATCHED'
);


--
-- Name: buybackkind_enum; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.buybackkind_enum AS ENUM (
    'PURE_GOLD',
    'COIN',
    'OUNCE',
    'USED_PRODUCT'
);


--
-- Name: buybackmarginmode_enum; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.buybackmarginmode_enum AS ENUM (
    'USD_PER_GRAM',
    'PERCENT'
);


--
-- Name: buybackpricemode_enum; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.buybackpricemode_enum AS ENUM (
    'FORMULA',
    'MANUAL'
);


--
-- Name: debtunit_enum; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.debtunit_enum AS ENUM (
    'CASH',
    'GOLD'
);


--
-- Name: gl_account_type_enum; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.gl_account_type_enum AS ENUM (
    'ASSET',
    'LIABILITY',
    'EQUITY',
    'INCOME',
    'EXPENSE'
);


--
-- Name: gl_denomination_enum; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.gl_denomination_enum AS ENUM (
    'MONEY',
    'METAL',
    'DUAL'
);


--
-- Name: gl_normal_balance_enum; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.gl_normal_balance_enum AS ENUM (
    'DEBIT',
    'CREDIT'
);


--
-- Name: gl_period_status_enum; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.gl_period_status_enum AS ENUM (
    'OPEN',
    'CLOSED'
);


--
-- Name: karat_enum; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.karat_enum AS ENUM (
    'K18',
    'K21',
    'K22',
    'K24'
);


--
-- Name: lotsource_enum; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.lotsource_enum AS ENUM (
    'BUYBACK',
    'MELT',
    'SUPPLIER',
    'SEED',
    'ADJUSTMENT'
);


--
-- Name: marginmode_enum; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.marginmode_enum AS ENUM (
    'USD',
    'PERCENT'
);


--
-- Name: orderitemkind_enum; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.orderitemkind_enum AS ENUM (
    'PRODUCT',
    'COIN',
    'OUNCE'
);


--
-- Name: orderstatus_enum; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.orderstatus_enum AS ENUM (
    'COMPLETED',
    'REFUNDED',
    'PARTIALLY_REFUNDED',
    'VOIDED'
);


--
-- Name: paymentmethod_enum; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.paymentmethod_enum AS ENUM (
    'CASH',
    'CARD',
    'MIXED',
    'CREDIT'
);


--
-- Name: productstatus_enum; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.productstatus_enum AS ENUM (
    'AVAILABLE',
    'SOLD',
    'MELTED',
    'RESERVED',
    'INACTIVE'
);


--
-- Name: reconciliation_status_enum; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.reconciliation_status_enum AS ENUM (
    'OPEN',
    'COMPLETED'
);


--
-- Name: role_enum; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.role_enum AS ENUM (
    'ADMIN',
    'CASHIER',
    'ACCOUNTANT',
    'MANAGER'
);


--
-- Name: stocktakelineresolution_enum; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.stocktakelineresolution_enum AS ENUM (
    'PENDING',
    'APPROVED',
    'REJECTED',
    'NO_VARIANCE'
);


--
-- Name: stocktakereftype_enum; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.stocktakereftype_enum AS ENUM (
    'COIN_STOCK',
    'OUNCE_STOCK'
);


--
-- Name: stocktakestatus_enum; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.stocktakestatus_enum AS ENUM (
    'DRAFT',
    'SUBMITTED',
    'CLOSED'
);


--
-- Name: supplieritemkind_enum; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.supplieritemkind_enum AS ENUM (
    'PRODUCT',
    'COIN',
    'OUNCE',
    'PURE_GOLD'
);


--
-- Name: supplierpurchasemode_enum; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.supplierpurchasemode_enum AS ENUM (
    'CASH',
    'GOLD',
    'MIXED'
);


--
-- Name: vendor_bill_status_enum; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.vendor_bill_status_enum AS ENUM (
    'OPEN',
    'PARTIAL',
    'PAID',
    'VOID'
);


--
-- Name: audit_block_mutation(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.audit_block_mutation() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
        
DECLARE
    flag text := current_setting('app.ledger_maintenance', true);
BEGIN
    IF flag = 'on' THEN
        RETURN COALESCE(NEW, OLD);
    END IF;
    RAISE EXCEPTION
      'append-only: % on % is not permitted (audit phase A2). '
      'Set app.ledger_maintenance = ''on'' inside a migration if this '
      'is a legitimate schema/data fix.',
      TG_OP, TG_TABLE_NAME
      USING ERRCODE = 'P0001';
END;

        $$;


SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: ar_invoice_lines; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ar_invoice_lines (
    id character varying NOT NULL,
    invoice_id character varying NOT NULL,
    description character varying NOT NULL,
    quantity integer NOT NULL,
    unit_price numeric(18,2) NOT NULL,
    line_total numeric(18,2) NOT NULL
);


--
-- Name: ar_invoices; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ar_invoices (
    id character varying NOT NULL,
    invoice_no character varying NOT NULL,
    customer_id character varying NOT NULL,
    order_id character varying,
    invoice_date date NOT NULL,
    due_date date,
    currency character varying NOT NULL,
    subtotal numeric(18,2) NOT NULL,
    vat_amount numeric(18,2) NOT NULL,
    total numeric(18,2) NOT NULL,
    amount_paid numeric(18,2) NOT NULL,
    status public.ar_invoice_status_enum NOT NULL,
    gl_entry_id character varying,
    memo character varying,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    fx_rate numeric(18,6) DEFAULT '1'::numeric NOT NULL
);


--
-- Name: ar_receipt_allocations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ar_receipt_allocations (
    id character varying NOT NULL,
    receipt_id character varying NOT NULL,
    invoice_id character varying NOT NULL,
    amount numeric(18,2) NOT NULL
);


--
-- Name: ar_receipts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ar_receipts (
    id character varying NOT NULL,
    receipt_no character varying NOT NULL,
    customer_id character varying NOT NULL,
    receipt_date date NOT NULL,
    currency character varying NOT NULL,
    amount numeric(18,2) NOT NULL,
    payment_system_key character varying NOT NULL,
    unapplied_amount numeric(18,2) NOT NULL,
    gl_entry_id character varying,
    memo character varying,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    fx_rate numeric(18,6) DEFAULT '1'::numeric NOT NULL
);


--
-- Name: auth_audit_chain_head; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.auth_audit_chain_head (
    id integer NOT NULL,
    latest_entry_hash character varying NOT NULL,
    row_count integer NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: auth_audit_chain_head_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.auth_audit_chain_head_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: auth_audit_chain_head_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.auth_audit_chain_head_id_seq OWNED BY public.auth_audit_chain_head.id;


--
-- Name: auth_audit_log; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.auth_audit_log (
    id character varying NOT NULL,
    event_type character varying NOT NULL,
    occurred_at timestamp with time zone NOT NULL,
    user_id character varying,
    claimed_email character varying,
    client_ip character varying,
    user_agent character varying,
    detail character varying,
    retention_until_at timestamp with time zone NOT NULL,
    prev_hash character varying NOT NULL,
    entry_hash character varying NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: bank_accounts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.bank_accounts (
    id character varying NOT NULL,
    name character varying NOT NULL,
    gl_account_id character varying NOT NULL,
    account_type public.bank_account_type_enum NOT NULL,
    currency character varying NOT NULL,
    bank_name character varying,
    account_number character varying,
    opening_balance numeric(18,2),
    last_reconciled_at timestamp with time zone,
    is_active boolean NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: bank_statement_lines; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.bank_statement_lines (
    id character varying NOT NULL,
    bank_account_id character varying NOT NULL,
    stmt_date date NOT NULL,
    description character varying NOT NULL,
    amount numeric(18,2) NOT NULL,
    reference character varying,
    matched_gl_line_id character varying,
    reconciliation_id character varying,
    status public.bank_stmt_line_status_enum NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: categories; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.categories (
    id character varying NOT NULL,
    name_en character varying NOT NULL,
    name_ar character varying DEFAULT ''::character varying NOT NULL,
    slug character varying NOT NULL,
    is_active boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now()
);


--
-- Name: coin_types; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.coin_types (
    id character varying NOT NULL,
    code character varying NOT NULL,
    name_en character varying NOT NULL,
    name_ar character varying DEFAULT ''::character varying NOT NULL,
    karat public.karat_enum NOT NULL,
    weight_grams numeric(10,3) NOT NULL,
    markup_per_gram numeric(10,4) DEFAULT '0'::numeric NOT NULL,
    margin_mode public.marginmode_enum NOT NULL,
    margin_value numeric(12,2) DEFAULT '0'::numeric NOT NULL,
    on_hand_qty integer DEFAULT 0 NOT NULL,
    min_stock_qty integer,
    photo_url character varying,
    is_active boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now()
);


--
-- Name: customers; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.customers (
    id character varying NOT NULL,
    name character varying NOT NULL,
    phone character varying,
    email character varying,
    currency character varying NOT NULL,
    credit_limit numeric(18,2),
    notes character varying,
    is_active boolean NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: gl_accounts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.gl_accounts (
    id character varying NOT NULL,
    code character varying NOT NULL,
    name character varying NOT NULL,
    type public.gl_account_type_enum NOT NULL,
    parent_id character varying,
    denomination public.gl_denomination_enum NOT NULL,
    currency character varying,
    karat character varying,
    system_key character varying,
    normal_balance public.gl_normal_balance_enum NOT NULL,
    is_active boolean NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: gl_entry_sequence; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.gl_entry_sequence (
    day_key character varying NOT NULL,
    last_seq integer NOT NULL
);


--
-- Name: gl_journal_chain_head; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.gl_journal_chain_head (
    id integer NOT NULL,
    latest_entry_hash character varying NOT NULL,
    row_count integer NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: gl_journal_chain_head_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.gl_journal_chain_head_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: gl_journal_chain_head_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.gl_journal_chain_head_id_seq OWNED BY public.gl_journal_chain_head.id;


--
-- Name: gl_journal_entries; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.gl_journal_entries (
    id character varying NOT NULL,
    entry_no character varying NOT NULL,
    entry_date date NOT NULL,
    period_id character varying NOT NULL,
    memo character varying NOT NULL,
    source_type character varying NOT NULL,
    source_id character varying,
    reverses_entry_id character varying,
    actor_user_id character varying NOT NULL,
    occurred_at timestamp with time zone NOT NULL,
    prev_hash character varying NOT NULL,
    entry_hash character varying NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: gl_journal_lines; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.gl_journal_lines (
    id character varying NOT NULL,
    entry_id character varying NOT NULL,
    line_no integer NOT NULL,
    account_id character varying NOT NULL,
    money_debit numeric(18,2) NOT NULL,
    money_credit numeric(18,2) NOT NULL,
    currency character varying NOT NULL,
    fx_rate numeric(18,6) NOT NULL,
    base_debit numeric(18,2) NOT NULL,
    base_credit numeric(18,2) NOT NULL,
    metal_debit_grams numeric(14,3) NOT NULL,
    metal_credit_grams numeric(14,3) NOT NULL,
    karat character varying,
    memo character varying NOT NULL
);


--
-- Name: gl_periods; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.gl_periods (
    id character varying NOT NULL,
    year integer NOT NULL,
    period_no integer NOT NULL,
    status public.gl_period_status_enum NOT NULL,
    closed_by_user_id character varying,
    closed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: gold_lot_consumptions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.gold_lot_consumptions (
    id character varying NOT NULL,
    lot_id character varying NOT NULL,
    grams numeric(10,3) NOT NULL,
    cost_basis_consumed_usd numeric(12,2) DEFAULT '0'::numeric NOT NULL,
    ref_type character varying NOT NULL,
    ref_id character varying NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    created_by_user_id character varying NOT NULL
);


--
-- Name: gold_lots; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.gold_lots (
    id character varying NOT NULL,
    karat public.karat_enum NOT NULL,
    weight_grams numeric(10,3) NOT NULL,
    weight_remaining_grams numeric(10,3) NOT NULL,
    source public.lotsource_enum NOT NULL,
    source_ref_type character varying,
    source_ref_id character varying,
    cost_basis_usd numeric(12,2) DEFAULT '0'::numeric NOT NULL,
    acquired_at timestamp with time zone DEFAULT now(),
    notes character varying,
    is_depleted boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now()
);


--
-- Name: gold_rate_history; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.gold_rate_history (
    id character varying NOT NULL,
    rate_24k numeric(10,2) NOT NULL,
    source character varying NOT NULL,
    fetched_at timestamp with time zone DEFAULT now() NOT NULL,
    rate_22k numeric(10,2),
    rate_21k numeric(10,2),
    rate_18k numeric(10,2),
    per_karat_backfilled boolean DEFAULT false NOT NULL
);


--
-- Name: gold_rate_overrides; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.gold_rate_overrides (
    id character varying NOT NULL,
    rate_24k numeric(10,2) NOT NULL,
    set_by character varying NOT NULL,
    set_at timestamp with time zone DEFAULT now() NOT NULL,
    cleared_at timestamp with time zone,
    is_active boolean NOT NULL
);


--
-- Name: inventory_ledger; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.inventory_ledger (
    id character varying NOT NULL,
    event_type character varying NOT NULL,
    actor_user_id character varying NOT NULL,
    occurred_at timestamp with time zone DEFAULT now(),
    ref_type character varying NOT NULL,
    ref_id character varying NOT NULL,
    payload json DEFAULT '{}'::json NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    prev_hash character varying NOT NULL,
    entry_hash character varying NOT NULL
);


--
-- Name: inventory_ledger_chain_head; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.inventory_ledger_chain_head (
    id integer NOT NULL,
    latest_entry_hash character varying NOT NULL,
    row_count integer NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: inventory_ledger_chain_head_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.inventory_ledger_chain_head_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: inventory_ledger_chain_head_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.inventory_ledger_chain_head_id_seq OWNED BY public.inventory_ledger_chain_head.id;


--
-- Name: manual_adjustments; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.manual_adjustments (
    id character varying NOT NULL,
    target_type public.adjustmenttarget_enum NOT NULL,
    target_id character varying NOT NULL,
    delta numeric(12,3) NOT NULL,
    reason public.adjustmentreason_enum NOT NULL,
    notes character varying NOT NULL,
    occurred_at timestamp with time zone DEFAULT now(),
    actor_user_id character varying NOT NULL,
    created_at timestamp with time zone DEFAULT now()
);


--
-- Name: order_items; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.order_items (
    id character varying NOT NULL,
    order_id character varying NOT NULL,
    product_id character varying,
    product_code character varying NOT NULL,
    product_name character varying NOT NULL,
    karat public.karat_enum NOT NULL,
    weight_grams numeric(10,3) NOT NULL,
    gold_rate_at_sale numeric(10,2) NOT NULL,
    margin_percent numeric(5,2) NOT NULL,
    making_charge numeric(10,2) NOT NULL,
    final_price numeric(12,2) NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    item_kind public.orderitemkind_enum DEFAULT 'PRODUCT'::public.orderitemkind_enum NOT NULL,
    coin_type_id character varying,
    ounce_type_id character varying,
    quantity integer DEFAULT 1 NOT NULL,
    refunded_qty integer DEFAULT 0 NOT NULL,
    refunded_amount numeric(12,2) DEFAULT '0'::numeric NOT NULL,
    refunded_at timestamp with time zone,
    cost_basis_usd numeric(12,2),
    stone_value_at_sale numeric(12,2),
    stone_cost_at_sale numeric(12,2)
);


--
-- Name: orders; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.orders (
    id character varying NOT NULL,
    order_number character varying NOT NULL,
    status public.orderstatus_enum NOT NULL,
    payment_method public.paymentmethod_enum NOT NULL,
    customer_name character varying,
    cashier_id character varying NOT NULL,
    subtotal numeric(12,2) NOT NULL,
    vat_percent numeric(5,2) NOT NULL,
    vat_amount numeric(12,2) NOT NULL,
    total_usd numeric(12,2) NOT NULL,
    total_lbp numeric(18,2) NOT NULL,
    lbp_exchange_rate numeric(18,2) NOT NULL,
    voided_at timestamp with time zone,
    voided_by character varying,
    void_reason character varying,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    discount_percent numeric(5,2) DEFAULT '0'::numeric NOT NULL,
    discount_amount numeric(12,2) DEFAULT '0'::numeric NOT NULL,
    customer_id character varying
);


--
-- Name: ounce_types; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ounce_types (
    id character varying NOT NULL,
    code character varying NOT NULL,
    name_en character varying NOT NULL,
    name_ar character varying DEFAULT ''::character varying NOT NULL,
    karat public.karat_enum NOT NULL,
    weight_grams numeric(10,3) NOT NULL,
    markup_per_gram numeric(10,4) DEFAULT '0'::numeric NOT NULL,
    margin_mode public.marginmode_enum NOT NULL,
    margin_value numeric(12,2) DEFAULT '0'::numeric NOT NULL,
    on_hand_qty integer DEFAULT 0 NOT NULL,
    min_stock_qty integer,
    photo_url character varying,
    is_active boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now()
);


--
-- Name: products; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.products (
    id character varying NOT NULL,
    code character varying NOT NULL,
    name_en character varying NOT NULL,
    name_ar character varying NOT NULL,
    category character varying NOT NULL,
    karat public.karat_enum NOT NULL,
    weight_grams numeric(10,3) NOT NULL,
    margin_percent numeric(5,2) NOT NULL,
    making_charge numeric(10,2) NOT NULL,
    photos json NOT NULL,
    is_active boolean NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    category_id character varying,
    is_used boolean DEFAULT false NOT NULL,
    cost_basis_usd numeric(12,2),
    status public.productstatus_enum DEFAULT 'AVAILABLE'::public.productstatus_enum NOT NULL,
    source_ref_type character varying,
    source_ref_id character varying,
    on_hand_qty integer DEFAULT 1 NOT NULL,
    min_stock_qty integer,
    stone_value_usd numeric(12,2),
    stone_cost_usd numeric(12,2),
    stone_carats numeric(8,3),
    stone_count integer,
    stone_cert character varying,
    stone_note character varying
);


--
-- Name: reconciliations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.reconciliations (
    id character varying NOT NULL,
    bank_account_id character varying NOT NULL,
    statement_date date NOT NULL,
    statement_balance numeric(18,2) NOT NULL,
    gl_balance numeric(18,2) NOT NULL,
    cleared_amount numeric(18,2) NOT NULL,
    difference numeric(18,2) NOT NULL,
    status public.reconciliation_status_enum NOT NULL,
    started_by_user_id character varying NOT NULL,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    completed_at timestamp with time zone
);


--
-- Name: settings; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.settings (
    id character varying NOT NULL,
    store_name character varying NOT NULL,
    store_name_ar character varying,
    logo_url character varying,
    address character varying NOT NULL,
    phone character varying NOT NULL,
    vat_number character varying,
    default_margin_pct numeric(5,2) NOT NULL,
    default_making_charge numeric(10,2) NOT NULL,
    vat_percent numeric(5,2) NOT NULL,
    lbp_exchange_rate numeric(18,2) NOT NULL,
    receipt_footer character varying,
    gold_refresh_minutes integer NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    markup_k18 numeric(10,2) DEFAULT '0'::numeric NOT NULL,
    markup_k21 numeric(10,2) DEFAULT '0'::numeric NOT NULL,
    markup_k24 numeric(10,2) DEFAULT '0'::numeric NOT NULL,
    default_buyback_margin_mode public.buybackmarginmode_enum DEFAULT 'USD_PER_GRAM'::public.buybackmarginmode_enum NOT NULL,
    default_buyback_margin_value numeric(12,4) DEFAULT '2'::numeric NOT NULL,
    buyback_rate_drift_pct_max numeric(5,2) DEFAULT '2'::numeric NOT NULL,
    nisab_grams numeric(10,3) DEFAULT 85.000 NOT NULL,
    max_discount_percent numeric(5,2) DEFAULT '0'::numeric NOT NULL,
    accounting_auto_post_enabled boolean DEFAULT false NOT NULL
);


--
-- Name: stock_take_lines; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.stock_take_lines (
    id character varying NOT NULL,
    stock_take_id character varying NOT NULL,
    ref_type public.stocktakereftype_enum NOT NULL,
    ref_id character varying NOT NULL,
    counted_qty integer NOT NULL,
    expected_qty_at_submit integer,
    variance integer,
    resolution public.stocktakelineresolution_enum DEFAULT 'PENDING'::public.stocktakelineresolution_enum NOT NULL,
    rejection_reason character varying,
    adjustment_id character varying,
    resolved_at timestamp with time zone,
    resolved_by_user_id character varying,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: stock_takes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.stock_takes (
    id character varying NOT NULL,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    started_by_user_id character varying NOT NULL,
    submitted_at timestamp with time zone,
    closed_at timestamp with time zone,
    status public.stocktakestatus_enum DEFAULT 'DRAFT'::public.stocktakestatus_enum NOT NULL,
    notes character varying
);


--
-- Name: supplier_balances; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.supplier_balances (
    supplier_id character varying NOT NULL,
    unit public.debtunit_enum NOT NULL,
    karat character varying DEFAULT ''::character varying NOT NULL,
    balance numeric(12,3) DEFAULT '0'::numeric NOT NULL,
    updated_at timestamp with time zone DEFAULT now()
);


--
-- Name: supplier_payments; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.supplier_payments (
    id character varying NOT NULL,
    supplier_id character varying NOT NULL,
    paid_at timestamp with time zone DEFAULT now(),
    unit public.debtunit_enum NOT NULL,
    karat public.karat_enum,
    amount numeric(12,3) NOT NULL,
    source_lot_ids json,
    paid_by_user_id character varying NOT NULL,
    notes character varying
);


--
-- Name: supplier_purchase_items; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.supplier_purchase_items (
    id character varying NOT NULL,
    purchase_id character varying NOT NULL,
    item_kind public.supplieritemkind_enum NOT NULL,
    product_id character varying,
    coin_type_id character varying,
    ounce_type_id character varying,
    lot_id character varying,
    quantity integer,
    weight_grams numeric(10,3),
    karat public.karat_enum,
    unit_cost_usd numeric(12,2) DEFAULT '0'::numeric NOT NULL,
    notes character varying
);


--
-- Name: supplier_purchases; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.supplier_purchases (
    id character varying NOT NULL,
    supplier_id character varying NOT NULL,
    occurred_at timestamp with time zone DEFAULT now(),
    payment_mode public.supplierpurchasemode_enum NOT NULL,
    trade_markup_per_gram numeric(10,4),
    total_cash_due numeric(12,2) DEFAULT '0'::numeric NOT NULL,
    total_grams_due_by_karat json DEFAULT '{}'::json NOT NULL,
    cash_paid_at_creation numeric(12,2) DEFAULT '0'::numeric NOT NULL,
    grams_paid_at_creation_by_karat json DEFAULT '{}'::json NOT NULL,
    notes character varying,
    created_by_user_id character varying NOT NULL,
    created_at timestamp with time zone DEFAULT now()
);


--
-- Name: suppliers; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.suppliers (
    id character varying NOT NULL,
    name character varying NOT NULL,
    contact_name character varying,
    phone character varying,
    email character varying,
    address character varying,
    default_currency character varying DEFAULT 'USD'::character varying NOT NULL,
    payment_terms character varying,
    notes character varying,
    is_active boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now()
);


--
-- Name: tax_codes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tax_codes (
    id character varying NOT NULL,
    code character varying NOT NULL,
    name character varying NOT NULL,
    rate numeric(5,2) NOT NULL,
    is_active boolean NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: users; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.users (
    id character varying NOT NULL,
    email character varying NOT NULL,
    name character varying NOT NULL,
    password_hash character varying NOT NULL,
    role public.role_enum NOT NULL,
    is_active boolean NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    token_version integer DEFAULT 0 NOT NULL
);


--
-- Name: vendor_bill_lines; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.vendor_bill_lines (
    id character varying NOT NULL,
    bill_id character varying NOT NULL,
    description character varying NOT NULL,
    expense_account_id character varying NOT NULL,
    amount numeric(18,2) NOT NULL
);


--
-- Name: vendor_bills; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.vendor_bills (
    id character varying NOT NULL,
    bill_no character varying NOT NULL,
    vendor_name character varying NOT NULL,
    supplier_id character varying,
    bill_date date NOT NULL,
    due_date date,
    currency character varying NOT NULL,
    total numeric(18,2) NOT NULL,
    amount_paid numeric(18,2) NOT NULL,
    status public.vendor_bill_status_enum NOT NULL,
    payment_system_key character varying,
    gl_entry_id character varying,
    memo character varying,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    subtotal numeric(18,2) DEFAULT 0 NOT NULL,
    vat_amount numeric(18,2) DEFAULT 0 NOT NULL,
    tax_code_id character varying,
    fx_rate numeric(18,6) DEFAULT '1'::numeric NOT NULL
);


--
-- Name: vendor_payment_allocations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.vendor_payment_allocations (
    id character varying NOT NULL,
    payment_id character varying NOT NULL,
    bill_id character varying NOT NULL,
    amount numeric(18,2) NOT NULL
);


--
-- Name: vendor_payments; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.vendor_payments (
    id character varying NOT NULL,
    payment_no character varying NOT NULL,
    vendor_name character varying NOT NULL,
    payment_date date NOT NULL,
    amount numeric(18,2) NOT NULL,
    payment_system_key character varying NOT NULL,
    unapplied_amount numeric(18,2) NOT NULL,
    gl_entry_id character varying,
    memo character varying,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    currency character varying DEFAULT 'USD'::character varying NOT NULL,
    fx_rate numeric(18,6) DEFAULT '1'::numeric NOT NULL
);


--
-- Name: walkin_buybacks; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.walkin_buybacks (
    id character varying NOT NULL,
    occurred_at timestamp with time zone DEFAULT now(),
    seller_name character varying NOT NULL,
    seller_phone character varying NOT NULL,
    cashier_id character varying NOT NULL,
    kind public.buybackkind_enum NOT NULL,
    result_lot_id character varying,
    coin_type_id character varying,
    ounce_type_id character varying,
    product_id character varying,
    quantity integer,
    weight_grams numeric(10,3),
    karat public.karat_enum,
    buy_price_usd numeric(12,2) NOT NULL,
    gold_rate_at_buy numeric(10,2) NOT NULL,
    buyback_margin_mode public.buybackmarginmode_enum,
    buyback_margin_value numeric(12,4),
    price_mode public.buybackpricemode_enum NOT NULL,
    notes character varying,
    created_at timestamp with time zone DEFAULT now()
);


--
-- Name: zakat_snapshots; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.zakat_snapshots (
    id character varying NOT NULL,
    taken_at timestamp with time zone DEFAULT now() NOT NULL,
    assessment_date date NOT NULL,
    taken_by_user_id character varying NOT NULL,
    notes character varying,
    gold_rate_24k_usd_per_gram numeric(10,2) NOT NULL,
    gold_rate_source character varying NOT NULL,
    nisab_grams_used numeric(10,3) NOT NULL,
    total_au_grams numeric(14,3) NOT NULL,
    total_au_value_usd numeric(14,2) NOT NULL,
    zakat_au_grams numeric(14,3) NOT NULL,
    zakat_value_usd numeric(14,2) NOT NULL,
    meets_nisab boolean NOT NULL,
    breakdown_by_karat json NOT NULL,
    integrity_hash character varying NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: auth_audit_chain_head id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_audit_chain_head ALTER COLUMN id SET DEFAULT nextval('public.auth_audit_chain_head_id_seq'::regclass);


--
-- Name: gl_journal_chain_head id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gl_journal_chain_head ALTER COLUMN id SET DEFAULT nextval('public.gl_journal_chain_head_id_seq'::regclass);


--
-- Name: inventory_ledger_chain_head id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.inventory_ledger_chain_head ALTER COLUMN id SET DEFAULT nextval('public.inventory_ledger_chain_head_id_seq'::regclass);


--
-- Name: ar_invoice_lines ar_invoice_lines_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ar_invoice_lines
    ADD CONSTRAINT ar_invoice_lines_pkey PRIMARY KEY (id);


--
-- Name: ar_invoices ar_invoices_invoice_no_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ar_invoices
    ADD CONSTRAINT ar_invoices_invoice_no_key UNIQUE (invoice_no);


--
-- Name: ar_invoices ar_invoices_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ar_invoices
    ADD CONSTRAINT ar_invoices_pkey PRIMARY KEY (id);


--
-- Name: ar_receipt_allocations ar_receipt_allocations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ar_receipt_allocations
    ADD CONSTRAINT ar_receipt_allocations_pkey PRIMARY KEY (id);


--
-- Name: ar_receipts ar_receipts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ar_receipts
    ADD CONSTRAINT ar_receipts_pkey PRIMARY KEY (id);


--
-- Name: ar_receipts ar_receipts_receipt_no_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ar_receipts
    ADD CONSTRAINT ar_receipts_receipt_no_key UNIQUE (receipt_no);


--
-- Name: auth_audit_chain_head auth_audit_chain_head_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_audit_chain_head
    ADD CONSTRAINT auth_audit_chain_head_pkey PRIMARY KEY (id);


--
-- Name: auth_audit_log auth_audit_log_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_audit_log
    ADD CONSTRAINT auth_audit_log_pkey PRIMARY KEY (id);


--
-- Name: bank_accounts bank_accounts_gl_account_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bank_accounts
    ADD CONSTRAINT bank_accounts_gl_account_id_key UNIQUE (gl_account_id);


--
-- Name: bank_accounts bank_accounts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bank_accounts
    ADD CONSTRAINT bank_accounts_pkey PRIMARY KEY (id);


--
-- Name: bank_statement_lines bank_statement_lines_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bank_statement_lines
    ADD CONSTRAINT bank_statement_lines_pkey PRIMARY KEY (id);


--
-- Name: categories categories_name_en_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.categories
    ADD CONSTRAINT categories_name_en_key UNIQUE (name_en);


--
-- Name: categories categories_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.categories
    ADD CONSTRAINT categories_pkey PRIMARY KEY (id);


--
-- Name: categories categories_slug_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.categories
    ADD CONSTRAINT categories_slug_key UNIQUE (slug);


--
-- Name: coin_types coin_types_code_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.coin_types
    ADD CONSTRAINT coin_types_code_key UNIQUE (code);


--
-- Name: coin_types coin_types_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.coin_types
    ADD CONSTRAINT coin_types_pkey PRIMARY KEY (id);


--
-- Name: customers customers_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.customers
    ADD CONSTRAINT customers_pkey PRIMARY KEY (id);


--
-- Name: gl_accounts gl_accounts_code_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gl_accounts
    ADD CONSTRAINT gl_accounts_code_key UNIQUE (code);


--
-- Name: gl_accounts gl_accounts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gl_accounts
    ADD CONSTRAINT gl_accounts_pkey PRIMARY KEY (id);


--
-- Name: gl_accounts gl_accounts_system_key_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gl_accounts
    ADD CONSTRAINT gl_accounts_system_key_key UNIQUE (system_key);


--
-- Name: gl_entry_sequence gl_entry_sequence_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gl_entry_sequence
    ADD CONSTRAINT gl_entry_sequence_pkey PRIMARY KEY (day_key);


--
-- Name: gl_journal_chain_head gl_journal_chain_head_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gl_journal_chain_head
    ADD CONSTRAINT gl_journal_chain_head_pkey PRIMARY KEY (id);


--
-- Name: gl_journal_entries gl_journal_entries_entry_hash_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gl_journal_entries
    ADD CONSTRAINT gl_journal_entries_entry_hash_key UNIQUE (entry_hash);


--
-- Name: gl_journal_entries gl_journal_entries_entry_no_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gl_journal_entries
    ADD CONSTRAINT gl_journal_entries_entry_no_key UNIQUE (entry_no);


--
-- Name: gl_journal_entries gl_journal_entries_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gl_journal_entries
    ADD CONSTRAINT gl_journal_entries_pkey PRIMARY KEY (id);


--
-- Name: gl_journal_lines gl_journal_lines_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gl_journal_lines
    ADD CONSTRAINT gl_journal_lines_pkey PRIMARY KEY (id);


--
-- Name: gl_periods gl_periods_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gl_periods
    ADD CONSTRAINT gl_periods_pkey PRIMARY KEY (id);


--
-- Name: gold_lot_consumptions gold_lot_consumptions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gold_lot_consumptions
    ADD CONSTRAINT gold_lot_consumptions_pkey PRIMARY KEY (id);


--
-- Name: gold_lots gold_lots_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gold_lots
    ADD CONSTRAINT gold_lots_pkey PRIMARY KEY (id);


--
-- Name: gold_rate_history gold_rate_history_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gold_rate_history
    ADD CONSTRAINT gold_rate_history_pkey PRIMARY KEY (id);


--
-- Name: gold_rate_overrides gold_rate_overrides_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gold_rate_overrides
    ADD CONSTRAINT gold_rate_overrides_pkey PRIMARY KEY (id);


--
-- Name: inventory_ledger_chain_head inventory_ledger_chain_head_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.inventory_ledger_chain_head
    ADD CONSTRAINT inventory_ledger_chain_head_pkey PRIMARY KEY (id);


--
-- Name: inventory_ledger inventory_ledger_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.inventory_ledger
    ADD CONSTRAINT inventory_ledger_pkey PRIMARY KEY (id);


--
-- Name: manual_adjustments manual_adjustments_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.manual_adjustments
    ADD CONSTRAINT manual_adjustments_pkey PRIMARY KEY (id);


--
-- Name: order_items order_items_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.order_items
    ADD CONSTRAINT order_items_pkey PRIMARY KEY (id);


--
-- Name: orders orders_order_number_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.orders
    ADD CONSTRAINT orders_order_number_key UNIQUE (order_number);


--
-- Name: orders orders_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.orders
    ADD CONSTRAINT orders_pkey PRIMARY KEY (id);


--
-- Name: ounce_types ounce_types_code_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ounce_types
    ADD CONSTRAINT ounce_types_code_key UNIQUE (code);


--
-- Name: ounce_types ounce_types_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ounce_types
    ADD CONSTRAINT ounce_types_pkey PRIMARY KEY (id);


--
-- Name: products products_code_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.products
    ADD CONSTRAINT products_code_key UNIQUE (code);


--
-- Name: products products_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.products
    ADD CONSTRAINT products_pkey PRIMARY KEY (id);


--
-- Name: reconciliations reconciliations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.reconciliations
    ADD CONSTRAINT reconciliations_pkey PRIMARY KEY (id);


--
-- Name: settings settings_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.settings
    ADD CONSTRAINT settings_pkey PRIMARY KEY (id);


--
-- Name: stock_take_lines stock_take_lines_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.stock_take_lines
    ADD CONSTRAINT stock_take_lines_pkey PRIMARY KEY (id);


--
-- Name: stock_takes stock_takes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.stock_takes
    ADD CONSTRAINT stock_takes_pkey PRIMARY KEY (id);


--
-- Name: supplier_balances supplier_balances_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.supplier_balances
    ADD CONSTRAINT supplier_balances_pkey PRIMARY KEY (supplier_id, unit, karat);


--
-- Name: supplier_payments supplier_payments_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.supplier_payments
    ADD CONSTRAINT supplier_payments_pkey PRIMARY KEY (id);


--
-- Name: supplier_purchase_items supplier_purchase_items_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.supplier_purchase_items
    ADD CONSTRAINT supplier_purchase_items_pkey PRIMARY KEY (id);


--
-- Name: supplier_purchases supplier_purchases_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.supplier_purchases
    ADD CONSTRAINT supplier_purchases_pkey PRIMARY KEY (id);


--
-- Name: suppliers suppliers_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.suppliers
    ADD CONSTRAINT suppliers_pkey PRIMARY KEY (id);


--
-- Name: tax_codes tax_codes_code_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tax_codes
    ADD CONSTRAINT tax_codes_code_key UNIQUE (code);


--
-- Name: tax_codes tax_codes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tax_codes
    ADD CONSTRAINT tax_codes_pkey PRIMARY KEY (id);


--
-- Name: auth_audit_log uq_auth_audit_log_entry_hash; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_audit_log
    ADD CONSTRAINT uq_auth_audit_log_entry_hash UNIQUE (entry_hash);


--
-- Name: inventory_ledger uq_inventory_ledger_entry_hash; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.inventory_ledger
    ADD CONSTRAINT uq_inventory_ledger_entry_hash UNIQUE (entry_hash);


--
-- Name: users users_email_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_email_key UNIQUE (email);


--
-- Name: users users_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_pkey PRIMARY KEY (id);


--
-- Name: vendor_bill_lines vendor_bill_lines_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.vendor_bill_lines
    ADD CONSTRAINT vendor_bill_lines_pkey PRIMARY KEY (id);


--
-- Name: vendor_bills vendor_bills_bill_no_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.vendor_bills
    ADD CONSTRAINT vendor_bills_bill_no_key UNIQUE (bill_no);


--
-- Name: vendor_bills vendor_bills_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.vendor_bills
    ADD CONSTRAINT vendor_bills_pkey PRIMARY KEY (id);


--
-- Name: vendor_payment_allocations vendor_payment_allocations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.vendor_payment_allocations
    ADD CONSTRAINT vendor_payment_allocations_pkey PRIMARY KEY (id);


--
-- Name: vendor_payments vendor_payments_payment_no_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.vendor_payments
    ADD CONSTRAINT vendor_payments_payment_no_key UNIQUE (payment_no);


--
-- Name: vendor_payments vendor_payments_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.vendor_payments
    ADD CONSTRAINT vendor_payments_pkey PRIMARY KEY (id);


--
-- Name: walkin_buybacks walkin_buybacks_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.walkin_buybacks
    ADD CONSTRAINT walkin_buybacks_pkey PRIMARY KEY (id);


--
-- Name: zakat_snapshots zakat_snapshots_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.zakat_snapshots
    ADD CONSTRAINT zakat_snapshots_pkey PRIMARY KEY (id);


--
-- Name: ix_ar_invoices_customer_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_ar_invoices_customer_status ON public.ar_invoices USING btree (customer_id, status);


--
-- Name: ix_auth_audit_log_claimed_email; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_auth_audit_log_claimed_email ON public.auth_audit_log USING btree (claimed_email);


--
-- Name: ix_auth_audit_log_event_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_auth_audit_log_event_type ON public.auth_audit_log USING btree (event_type);


--
-- Name: ix_auth_audit_log_occurred_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_auth_audit_log_occurred_at ON public.auth_audit_log USING btree (occurred_at);


--
-- Name: ix_auth_audit_log_retention_until_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_auth_audit_log_retention_until_at ON public.auth_audit_log USING btree (retention_until_at);


--
-- Name: ix_auth_audit_log_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_auth_audit_log_user_id ON public.auth_audit_log USING btree (user_id);


--
-- Name: ix_bank_stmt_lines_acct_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_bank_stmt_lines_acct_status ON public.bank_statement_lines USING btree (bank_account_id, status);


--
-- Name: ix_coin_types_code; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_coin_types_code ON public.coin_types USING btree (code);


--
-- Name: ix_coin_types_is_active; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_coin_types_is_active ON public.coin_types USING btree (is_active);


--
-- Name: ix_gl_accounts_parent; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_gl_accounts_parent ON public.gl_accounts USING btree (parent_id);


--
-- Name: ix_gl_accounts_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_gl_accounts_type ON public.gl_accounts USING btree (type);


--
-- Name: ix_gl_entries_entry_date; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_gl_entries_entry_date ON public.gl_journal_entries USING btree (entry_date);


--
-- Name: ix_gl_entries_period; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_gl_entries_period ON public.gl_journal_entries USING btree (period_id);


--
-- Name: ix_gl_entries_source; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_gl_entries_source ON public.gl_journal_entries USING btree (source_type, source_id);


--
-- Name: ix_gl_lines_account; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_gl_lines_account ON public.gl_journal_lines USING btree (account_id);


--
-- Name: ix_gl_lines_entry; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_gl_lines_entry ON public.gl_journal_lines USING btree (entry_id);


--
-- Name: ix_gold_history_fetched_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_gold_history_fetched_at ON public.gold_rate_history USING btree (fetched_at);


--
-- Name: ix_gold_lots_is_depleted; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_gold_lots_is_depleted ON public.gold_lots USING btree (is_depleted);


--
-- Name: ix_gold_lots_karat; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_gold_lots_karat ON public.gold_lots USING btree (karat);


--
-- Name: ix_gold_override_active; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_gold_override_active ON public.gold_rate_overrides USING btree (is_active);


--
-- Name: ix_inventory_ledger_event_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_inventory_ledger_event_type ON public.inventory_ledger USING btree (event_type);


--
-- Name: ix_inventory_ledger_occurred_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_inventory_ledger_occurred_at ON public.inventory_ledger USING btree (occurred_at);


--
-- Name: ix_inventory_ledger_ref; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_inventory_ledger_ref ON public.inventory_ledger USING btree (ref_type, ref_id);


--
-- Name: ix_lot_consumptions_lot; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_lot_consumptions_lot ON public.gold_lot_consumptions USING btree (lot_id);


--
-- Name: ix_lot_consumptions_ref; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_lot_consumptions_ref ON public.gold_lot_consumptions USING btree (ref_type, ref_id);


--
-- Name: ix_manual_adjustments_target; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_manual_adjustments_target ON public.manual_adjustments USING btree (target_type, target_id);


--
-- Name: ix_orders_cashier; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_orders_cashier ON public.orders USING btree (cashier_id);


--
-- Name: ix_orders_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_orders_created_at ON public.orders USING btree (created_at);


--
-- Name: ix_orders_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_orders_status ON public.orders USING btree (status);


--
-- Name: ix_ounce_types_code; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_ounce_types_code ON public.ounce_types USING btree (code);


--
-- Name: ix_ounce_types_is_active; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_ounce_types_is_active ON public.ounce_types USING btree (is_active);


--
-- Name: ix_products_category_karat; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_products_category_karat ON public.products USING btree (category, karat);


--
-- Name: ix_products_code; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_products_code ON public.products USING btree (code);


--
-- Name: ix_stock_take_lines_parent; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_stock_take_lines_parent ON public.stock_take_lines USING btree (stock_take_id);


--
-- Name: ix_stock_take_lines_resolution; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_stock_take_lines_resolution ON public.stock_take_lines USING btree (resolution);


--
-- Name: ix_stock_takes_started_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_stock_takes_started_at ON public.stock_takes USING btree (started_at);


--
-- Name: ix_stock_takes_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_stock_takes_status ON public.stock_takes USING btree (status);


--
-- Name: ix_supplier_payments_paid_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_supplier_payments_paid_at ON public.supplier_payments USING btree (paid_at);


--
-- Name: ix_supplier_payments_supplier; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_supplier_payments_supplier ON public.supplier_payments USING btree (supplier_id);


--
-- Name: ix_supplier_purchases_occurred_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_supplier_purchases_occurred_at ON public.supplier_purchases USING btree (occurred_at);


--
-- Name: ix_supplier_purchases_supplier; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_supplier_purchases_supplier ON public.supplier_purchases USING btree (supplier_id);


--
-- Name: ix_suppliers_is_active; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_suppliers_is_active ON public.suppliers USING btree (is_active);


--
-- Name: ix_vendor_bills_vendor_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_vendor_bills_vendor_status ON public.vendor_bills USING btree (vendor_name, status);


--
-- Name: ix_walkin_buybacks_cashier; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_walkin_buybacks_cashier ON public.walkin_buybacks USING btree (cashier_id);


--
-- Name: ix_walkin_buybacks_kind; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_walkin_buybacks_kind ON public.walkin_buybacks USING btree (kind);


--
-- Name: ix_walkin_buybacks_occurred_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_walkin_buybacks_occurred_at ON public.walkin_buybacks USING btree (occurred_at);


--
-- Name: ix_zakat_snapshots_assessment_date; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_zakat_snapshots_assessment_date ON public.zakat_snapshots USING btree (assessment_date);


--
-- Name: ix_zakat_snapshots_taken_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ix_zakat_snapshots_taken_at ON public.zakat_snapshots USING btree (taken_at);


--
-- Name: uq_gl_entries_live_source; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX uq_gl_entries_live_source ON public.gl_journal_entries USING btree (source_type, source_id) WHERE ((reverses_entry_id IS NULL) AND ((source_type)::text = ANY ((ARRAY['ORDER'::character varying, 'ORDER_REFUND'::character varying, 'SUPPLIER_PURCHASE'::character varying, 'SUPPLIER_PAYMENT'::character varying, 'BUYBACK'::character varying, 'MELT'::character varying, 'ADJUSTMENT'::character varying])::text[])));


--
-- Name: uq_gl_entries_reverses_entry_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX uq_gl_entries_reverses_entry_id ON public.gl_journal_entries USING btree (reverses_entry_id) WHERE (reverses_entry_id IS NOT NULL);


--
-- Name: uq_gl_periods_year_period; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX uq_gl_periods_year_period ON public.gl_periods USING btree (year, period_no);


--
-- Name: uq_stock_take_lines_unique_per_take; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX uq_stock_take_lines_unique_per_take ON public.stock_take_lines USING btree (stock_take_id, ref_type, ref_id);


--
-- Name: auth_audit_chain_head trg_auth_audit_chain_head_block_delete; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_auth_audit_chain_head_block_delete BEFORE DELETE ON public.auth_audit_chain_head FOR EACH ROW EXECUTE FUNCTION public.audit_block_mutation();


--
-- Name: auth_audit_log trg_auth_audit_log_block_delete; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_auth_audit_log_block_delete BEFORE DELETE ON public.auth_audit_log FOR EACH ROW EXECUTE FUNCTION public.audit_block_mutation();


--
-- Name: auth_audit_log trg_auth_audit_log_block_update; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_auth_audit_log_block_update BEFORE UPDATE ON public.auth_audit_log FOR EACH ROW EXECUTE FUNCTION public.audit_block_mutation();


--
-- Name: gl_journal_chain_head trg_gl_chain_head_block_delete; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_gl_chain_head_block_delete BEFORE DELETE ON public.gl_journal_chain_head FOR EACH ROW EXECUTE FUNCTION public.audit_block_mutation();


--
-- Name: gl_journal_entries trg_gl_journal_entries_block_delete; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_gl_journal_entries_block_delete BEFORE DELETE ON public.gl_journal_entries FOR EACH ROW EXECUTE FUNCTION public.audit_block_mutation();


--
-- Name: gl_journal_entries trg_gl_journal_entries_block_update; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_gl_journal_entries_block_update BEFORE UPDATE ON public.gl_journal_entries FOR EACH ROW EXECUTE FUNCTION public.audit_block_mutation();


--
-- Name: gl_journal_lines trg_gl_journal_lines_block_delete; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_gl_journal_lines_block_delete BEFORE DELETE ON public.gl_journal_lines FOR EACH ROW EXECUTE FUNCTION public.audit_block_mutation();


--
-- Name: gl_journal_lines trg_gl_journal_lines_block_update; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_gl_journal_lines_block_update BEFORE UPDATE ON public.gl_journal_lines FOR EACH ROW EXECUTE FUNCTION public.audit_block_mutation();


--
-- Name: inventory_ledger trg_inventory_ledger_block_delete; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_inventory_ledger_block_delete BEFORE DELETE ON public.inventory_ledger FOR EACH ROW EXECUTE FUNCTION public.audit_block_mutation();


--
-- Name: inventory_ledger trg_inventory_ledger_block_update; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_inventory_ledger_block_update BEFORE UPDATE ON public.inventory_ledger FOR EACH ROW EXECUTE FUNCTION public.audit_block_mutation();


--
-- Name: inventory_ledger_chain_head trg_inventory_ledger_chain_head_block_delete; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_inventory_ledger_chain_head_block_delete BEFORE DELETE ON public.inventory_ledger_chain_head FOR EACH ROW EXECUTE FUNCTION public.audit_block_mutation();


--
-- Name: zakat_snapshots trg_zakat_snapshots_block_delete; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_zakat_snapshots_block_delete BEFORE DELETE ON public.zakat_snapshots FOR EACH ROW EXECUTE FUNCTION public.audit_block_mutation();


--
-- Name: zakat_snapshots trg_zakat_snapshots_block_update; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_zakat_snapshots_block_update BEFORE UPDATE ON public.zakat_snapshots FOR EACH ROW EXECUTE FUNCTION public.audit_block_mutation();


--
-- Name: ar_invoice_lines ar_invoice_lines_invoice_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ar_invoice_lines
    ADD CONSTRAINT ar_invoice_lines_invoice_id_fkey FOREIGN KEY (invoice_id) REFERENCES public.ar_invoices(id) ON DELETE CASCADE;


--
-- Name: ar_invoices ar_invoices_customer_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ar_invoices
    ADD CONSTRAINT ar_invoices_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES public.customers(id);


--
-- Name: ar_invoices ar_invoices_gl_entry_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ar_invoices
    ADD CONSTRAINT ar_invoices_gl_entry_id_fkey FOREIGN KEY (gl_entry_id) REFERENCES public.gl_journal_entries(id);


--
-- Name: ar_invoices ar_invoices_order_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ar_invoices
    ADD CONSTRAINT ar_invoices_order_id_fkey FOREIGN KEY (order_id) REFERENCES public.orders(id);


--
-- Name: ar_receipt_allocations ar_receipt_allocations_invoice_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ar_receipt_allocations
    ADD CONSTRAINT ar_receipt_allocations_invoice_id_fkey FOREIGN KEY (invoice_id) REFERENCES public.ar_invoices(id);


--
-- Name: ar_receipt_allocations ar_receipt_allocations_receipt_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ar_receipt_allocations
    ADD CONSTRAINT ar_receipt_allocations_receipt_id_fkey FOREIGN KEY (receipt_id) REFERENCES public.ar_receipts(id) ON DELETE CASCADE;


--
-- Name: ar_receipts ar_receipts_customer_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ar_receipts
    ADD CONSTRAINT ar_receipts_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES public.customers(id);


--
-- Name: ar_receipts ar_receipts_gl_entry_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ar_receipts
    ADD CONSTRAINT ar_receipts_gl_entry_id_fkey FOREIGN KEY (gl_entry_id) REFERENCES public.gl_journal_entries(id);


--
-- Name: bank_accounts bank_accounts_gl_account_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bank_accounts
    ADD CONSTRAINT bank_accounts_gl_account_id_fkey FOREIGN KEY (gl_account_id) REFERENCES public.gl_accounts(id);


--
-- Name: bank_statement_lines bank_statement_lines_bank_account_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bank_statement_lines
    ADD CONSTRAINT bank_statement_lines_bank_account_id_fkey FOREIGN KEY (bank_account_id) REFERENCES public.bank_accounts(id);


--
-- Name: bank_statement_lines bank_statement_lines_matched_gl_line_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bank_statement_lines
    ADD CONSTRAINT bank_statement_lines_matched_gl_line_id_fkey FOREIGN KEY (matched_gl_line_id) REFERENCES public.gl_journal_lines(id);


--
-- Name: bank_statement_lines bank_statement_lines_reconciliation_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bank_statement_lines
    ADD CONSTRAINT bank_statement_lines_reconciliation_id_fkey FOREIGN KEY (reconciliation_id) REFERENCES public.reconciliations(id);


--
-- Name: order_items fk_order_items_coin_type_id; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.order_items
    ADD CONSTRAINT fk_order_items_coin_type_id FOREIGN KEY (coin_type_id) REFERENCES public.coin_types(id);


--
-- Name: order_items fk_order_items_ounce_type_id; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.order_items
    ADD CONSTRAINT fk_order_items_ounce_type_id FOREIGN KEY (ounce_type_id) REFERENCES public.ounce_types(id);


--
-- Name: orders fk_orders_customer; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.orders
    ADD CONSTRAINT fk_orders_customer FOREIGN KEY (customer_id) REFERENCES public.customers(id);


--
-- Name: products fk_products_category_id; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.products
    ADD CONSTRAINT fk_products_category_id FOREIGN KEY (category_id) REFERENCES public.categories(id);


--
-- Name: vendor_bills fk_vendor_bills_tax_code; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.vendor_bills
    ADD CONSTRAINT fk_vendor_bills_tax_code FOREIGN KEY (tax_code_id) REFERENCES public.tax_codes(id);


--
-- Name: gl_accounts gl_accounts_parent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gl_accounts
    ADD CONSTRAINT gl_accounts_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES public.gl_accounts(id);


--
-- Name: gl_journal_entries gl_journal_entries_actor_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gl_journal_entries
    ADD CONSTRAINT gl_journal_entries_actor_user_id_fkey FOREIGN KEY (actor_user_id) REFERENCES public.users(id);


--
-- Name: gl_journal_entries gl_journal_entries_period_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gl_journal_entries
    ADD CONSTRAINT gl_journal_entries_period_id_fkey FOREIGN KEY (period_id) REFERENCES public.gl_periods(id);


--
-- Name: gl_journal_entries gl_journal_entries_reverses_entry_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gl_journal_entries
    ADD CONSTRAINT gl_journal_entries_reverses_entry_id_fkey FOREIGN KEY (reverses_entry_id) REFERENCES public.gl_journal_entries(id);


--
-- Name: gl_journal_lines gl_journal_lines_account_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gl_journal_lines
    ADD CONSTRAINT gl_journal_lines_account_id_fkey FOREIGN KEY (account_id) REFERENCES public.gl_accounts(id);


--
-- Name: gl_journal_lines gl_journal_lines_entry_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gl_journal_lines
    ADD CONSTRAINT gl_journal_lines_entry_id_fkey FOREIGN KEY (entry_id) REFERENCES public.gl_journal_entries(id) ON DELETE CASCADE;


--
-- Name: gl_periods gl_periods_closed_by_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gl_periods
    ADD CONSTRAINT gl_periods_closed_by_user_id_fkey FOREIGN KEY (closed_by_user_id) REFERENCES public.users(id);


--
-- Name: gold_lot_consumptions gold_lot_consumptions_created_by_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gold_lot_consumptions
    ADD CONSTRAINT gold_lot_consumptions_created_by_user_id_fkey FOREIGN KEY (created_by_user_id) REFERENCES public.users(id);


--
-- Name: gold_lot_consumptions gold_lot_consumptions_lot_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gold_lot_consumptions
    ADD CONSTRAINT gold_lot_consumptions_lot_id_fkey FOREIGN KEY (lot_id) REFERENCES public.gold_lots(id);


--
-- Name: inventory_ledger inventory_ledger_actor_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.inventory_ledger
    ADD CONSTRAINT inventory_ledger_actor_user_id_fkey FOREIGN KEY (actor_user_id) REFERENCES public.users(id);


--
-- Name: manual_adjustments manual_adjustments_actor_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.manual_adjustments
    ADD CONSTRAINT manual_adjustments_actor_user_id_fkey FOREIGN KEY (actor_user_id) REFERENCES public.users(id);


--
-- Name: order_items order_items_order_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.order_items
    ADD CONSTRAINT order_items_order_id_fkey FOREIGN KEY (order_id) REFERENCES public.orders(id) ON DELETE CASCADE;


--
-- Name: order_items order_items_product_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.order_items
    ADD CONSTRAINT order_items_product_id_fkey FOREIGN KEY (product_id) REFERENCES public.products(id);


--
-- Name: orders orders_cashier_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.orders
    ADD CONSTRAINT orders_cashier_id_fkey FOREIGN KEY (cashier_id) REFERENCES public.users(id);


--
-- Name: reconciliations reconciliations_bank_account_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.reconciliations
    ADD CONSTRAINT reconciliations_bank_account_id_fkey FOREIGN KEY (bank_account_id) REFERENCES public.bank_accounts(id);


--
-- Name: reconciliations reconciliations_started_by_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.reconciliations
    ADD CONSTRAINT reconciliations_started_by_user_id_fkey FOREIGN KEY (started_by_user_id) REFERENCES public.users(id);


--
-- Name: stock_take_lines stock_take_lines_adjustment_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.stock_take_lines
    ADD CONSTRAINT stock_take_lines_adjustment_id_fkey FOREIGN KEY (adjustment_id) REFERENCES public.manual_adjustments(id);


--
-- Name: stock_take_lines stock_take_lines_resolved_by_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.stock_take_lines
    ADD CONSTRAINT stock_take_lines_resolved_by_user_id_fkey FOREIGN KEY (resolved_by_user_id) REFERENCES public.users(id);


--
-- Name: stock_take_lines stock_take_lines_stock_take_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.stock_take_lines
    ADD CONSTRAINT stock_take_lines_stock_take_id_fkey FOREIGN KEY (stock_take_id) REFERENCES public.stock_takes(id) ON DELETE CASCADE;


--
-- Name: stock_takes stock_takes_started_by_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.stock_takes
    ADD CONSTRAINT stock_takes_started_by_user_id_fkey FOREIGN KEY (started_by_user_id) REFERENCES public.users(id);


--
-- Name: supplier_balances supplier_balances_supplier_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.supplier_balances
    ADD CONSTRAINT supplier_balances_supplier_id_fkey FOREIGN KEY (supplier_id) REFERENCES public.suppliers(id);


--
-- Name: supplier_payments supplier_payments_paid_by_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.supplier_payments
    ADD CONSTRAINT supplier_payments_paid_by_user_id_fkey FOREIGN KEY (paid_by_user_id) REFERENCES public.users(id);


--
-- Name: supplier_payments supplier_payments_supplier_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.supplier_payments
    ADD CONSTRAINT supplier_payments_supplier_id_fkey FOREIGN KEY (supplier_id) REFERENCES public.suppliers(id);


--
-- Name: supplier_purchase_items supplier_purchase_items_coin_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.supplier_purchase_items
    ADD CONSTRAINT supplier_purchase_items_coin_type_id_fkey FOREIGN KEY (coin_type_id) REFERENCES public.coin_types(id);


--
-- Name: supplier_purchase_items supplier_purchase_items_lot_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.supplier_purchase_items
    ADD CONSTRAINT supplier_purchase_items_lot_id_fkey FOREIGN KEY (lot_id) REFERENCES public.gold_lots(id);


--
-- Name: supplier_purchase_items supplier_purchase_items_ounce_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.supplier_purchase_items
    ADD CONSTRAINT supplier_purchase_items_ounce_type_id_fkey FOREIGN KEY (ounce_type_id) REFERENCES public.ounce_types(id);


--
-- Name: supplier_purchase_items supplier_purchase_items_product_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.supplier_purchase_items
    ADD CONSTRAINT supplier_purchase_items_product_id_fkey FOREIGN KEY (product_id) REFERENCES public.products(id);


--
-- Name: supplier_purchase_items supplier_purchase_items_purchase_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.supplier_purchase_items
    ADD CONSTRAINT supplier_purchase_items_purchase_id_fkey FOREIGN KEY (purchase_id) REFERENCES public.supplier_purchases(id) ON DELETE CASCADE;


--
-- Name: supplier_purchases supplier_purchases_created_by_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.supplier_purchases
    ADD CONSTRAINT supplier_purchases_created_by_user_id_fkey FOREIGN KEY (created_by_user_id) REFERENCES public.users(id);


--
-- Name: supplier_purchases supplier_purchases_supplier_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.supplier_purchases
    ADD CONSTRAINT supplier_purchases_supplier_id_fkey FOREIGN KEY (supplier_id) REFERENCES public.suppliers(id);


--
-- Name: vendor_bill_lines vendor_bill_lines_bill_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.vendor_bill_lines
    ADD CONSTRAINT vendor_bill_lines_bill_id_fkey FOREIGN KEY (bill_id) REFERENCES public.vendor_bills(id) ON DELETE CASCADE;


--
-- Name: vendor_bill_lines vendor_bill_lines_expense_account_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.vendor_bill_lines
    ADD CONSTRAINT vendor_bill_lines_expense_account_id_fkey FOREIGN KEY (expense_account_id) REFERENCES public.gl_accounts(id);


--
-- Name: vendor_bills vendor_bills_gl_entry_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.vendor_bills
    ADD CONSTRAINT vendor_bills_gl_entry_id_fkey FOREIGN KEY (gl_entry_id) REFERENCES public.gl_journal_entries(id);


--
-- Name: vendor_bills vendor_bills_supplier_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.vendor_bills
    ADD CONSTRAINT vendor_bills_supplier_id_fkey FOREIGN KEY (supplier_id) REFERENCES public.suppliers(id);


--
-- Name: vendor_payment_allocations vendor_payment_allocations_bill_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.vendor_payment_allocations
    ADD CONSTRAINT vendor_payment_allocations_bill_id_fkey FOREIGN KEY (bill_id) REFERENCES public.vendor_bills(id);


--
-- Name: vendor_payment_allocations vendor_payment_allocations_payment_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.vendor_payment_allocations
    ADD CONSTRAINT vendor_payment_allocations_payment_id_fkey FOREIGN KEY (payment_id) REFERENCES public.vendor_payments(id) ON DELETE CASCADE;


--
-- Name: vendor_payments vendor_payments_gl_entry_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.vendor_payments
    ADD CONSTRAINT vendor_payments_gl_entry_id_fkey FOREIGN KEY (gl_entry_id) REFERENCES public.gl_journal_entries(id);


--
-- Name: walkin_buybacks walkin_buybacks_cashier_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.walkin_buybacks
    ADD CONSTRAINT walkin_buybacks_cashier_id_fkey FOREIGN KEY (cashier_id) REFERENCES public.users(id);


--
-- Name: walkin_buybacks walkin_buybacks_coin_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.walkin_buybacks
    ADD CONSTRAINT walkin_buybacks_coin_type_id_fkey FOREIGN KEY (coin_type_id) REFERENCES public.coin_types(id);


--
-- Name: walkin_buybacks walkin_buybacks_ounce_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.walkin_buybacks
    ADD CONSTRAINT walkin_buybacks_ounce_type_id_fkey FOREIGN KEY (ounce_type_id) REFERENCES public.ounce_types(id);


--
-- Name: walkin_buybacks walkin_buybacks_product_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.walkin_buybacks
    ADD CONSTRAINT walkin_buybacks_product_id_fkey FOREIGN KEY (product_id) REFERENCES public.products(id);


--
-- Name: walkin_buybacks walkin_buybacks_result_lot_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.walkin_buybacks
    ADD CONSTRAINT walkin_buybacks_result_lot_id_fkey FOREIGN KEY (result_lot_id) REFERENCES public.gold_lots(id);


--
-- Name: zakat_snapshots zakat_snapshots_taken_by_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.zakat_snapshots
    ADD CONSTRAINT zakat_snapshots_taken_by_user_id_fkey FOREIGN KEY (taken_by_user_id) REFERENCES public.users(id);


--
-- PostgreSQL database dump complete
--


