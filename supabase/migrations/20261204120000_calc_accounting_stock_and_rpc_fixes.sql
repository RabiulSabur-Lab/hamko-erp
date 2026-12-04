-- ============================================================================
-- Migration: 20261204120000_calc_accounting_stock_and_rpc_fixes.sql
-- Purpose: Step 3 Financial, Pricing, Inventory & Concurrency Hardening
--   1. CALC-07: Persist `settlement_discount` & `settlement_reason` directly on
--      `public.collections` (never as fake cash expenses).
--   2. CALC-17: Add immutable `purchase_cost` snapshot to `public.order_items`,
--      backfill existing rows, and extend `snapshot_order_item_product_details`
--      trigger to snapshot `product_name`, `sku_code`, and `purchase_cost`.
--   3. CALC-05: Repair legacy inverted `d10_price` / `b12_price` rows where
--      earlier migration `20260801044941` applied `+10%`/`+12%` markup instead
--      of discounts.
--   4. CALC-01 & CALC-08: Upgrade `create_order_with_items` RPC with `FOR UPDATE`
--      product row locks, reserved stock (`Pending`/`Approved`) subtraction,
--      duplicate-line aggregation, and atomic `Delivered` stock deduction + log.
--   5. CALC-02: Upgrade `record_stock_transaction` RPC with `FOR UPDATE` locking,
--      strict oversell protection (no silent floor to 0), real multi-warehouse
--      `Transfer` handling, and atomic `products` + `inventory` sync.
--   6. CALC-07 & CALC-08: Upgrade `record_collection` RPC to support optional
--      settlement discount, credit `amount + settlement_discount` toward linked
--      orders, and preserve customer advance deposits accurately.
-- ============================================================================

-- 1. CALC-07: Dedicated settlement discount columns on collections
ALTER TABLE public.collections
  ADD COLUMN IF NOT EXISTS settlement_discount numeric(14,2) DEFAULT 0,
  ADD COLUMN IF NOT EXISTS settlement_reason text;

-- 2. CALC-17: Immutable purchase_cost snapshot on order_items for accurate historical COGS
ALTER TABLE public.order_items
  ADD COLUMN IF NOT EXISTS purchase_cost numeric(14,2);

UPDATE public.order_items oi
SET purchase_cost = COALESCE(NULLIF(p.distributor_price, 0), 0)
FROM public.products p
WHERE oi.product_id = p.id
  AND (oi.purchase_cost IS NULL OR oi.purchase_cost = 0)
  AND COALESCE(p.distributor_price, 0) > 0;

CREATE OR REPLACE FUNCTION public.snapshot_order_item_product_details()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_prod_name text;
  v_prod_sku  text;
  v_prod_cost numeric(14,2);
BEGIN
  IF NEW.product_id IS NOT NULL THEN
    SELECT p.name, p.sku_code, COALESCE(NULLIF(p.distributor_price, 0), 0)
      INTO v_prod_name, v_prod_sku, v_prod_cost
      FROM public.products p
     WHERE p.id = NEW.product_id
     LIMIT 1;

    IF (NEW.product_name IS NULL OR TRIM(NEW.product_name) = '')
       AND v_prod_name IS NOT NULL
       AND TRIM(v_prod_name) <> ''
       AND TRIM(v_prod_name) <> '[Deleted Product]' THEN
      NEW.product_name := TRIM(v_prod_name);
    END IF;

    IF (NEW.sku_code IS NULL OR TRIM(NEW.sku_code) = '')
       AND v_prod_sku IS NOT NULL
       AND TRIM(v_prod_sku) <> '' THEN
      NEW.sku_code := TRIM(v_prod_sku);
    END IF;

    IF (NEW.purchase_cost IS NULL OR NEW.purchase_cost <= 0)
       AND v_prod_cost IS NOT NULL
       AND v_prod_cost > 0 THEN
      NEW.purchase_cost := v_prod_cost;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_order_items_snapshot_product ON public.order_items;
CREATE TRIGGER trg_order_items_snapshot_product
  BEFORE INSERT ON public.order_items
  FOR EACH ROW
  EXECUTE FUNCTION public.snapshot_order_item_product_details();

-- 3. CALC-05: Repair legacy inverted d10_price / b12_price markups (where tier price > base DP)
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'products' AND column_name = 'd10_price'
  ) THEN
    UPDATE public.products
    SET d10_price = ROUND(COALESCE(NULLIF(unit_price, 0), dealer_price) * 0.90, 2)
    WHERE COALESCE(NULLIF(unit_price, 0), dealer_price, 0) > 0
      AND d10_price IS NOT NULL
      AND d10_price > COALESCE(NULLIF(unit_price, 0), dealer_price);
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'products' AND column_name = 'b12_price'
  ) THEN
    UPDATE public.products
    SET b12_price = ROUND(COALESCE(NULLIF(unit_price, 0), dealer_price) * 0.90 * 0.98, 2)
    WHERE COALESCE(NULLIF(unit_price, 0), dealer_price, 0) > 0
      AND b12_price IS NOT NULL
      AND b12_price > COALESCE(NULLIF(unit_price, 0), dealer_price);
  END IF;
END;
$$;

-- 4. CALC-07 & CALC-08: Upgrade record_collection RPC (backwards-compatible default parameters)
CREATE OR REPLACE FUNCTION public.record_collection(
  p_collection_number    text,
  p_customer_id          text,
  p_order_id             text,
  p_amount               numeric,
  p_payment_method       text,
  p_collection_date      text,
  p_collected_by         text,
  p_notes                text,
  p_settlement_discount  numeric DEFAULT 0,
  p_settlement_reason    text DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_inserted         JSONB;
  v_order_total      NUMERIC;
  v_order_due        NUMERIC;
  v_order_paid       NUMERIC;
  v_order_status     TEXT;
  v_date_tz          TIMESTAMPTZ;
  v_collector_uuid   uuid;
  v_settlement_disc  NUMERIC := GREATEST(0, COALESCE(p_settlement_discount, 0));
  v_total_credit     NUMERIC;
  v_opening_bal      NUMERIC := 0;
  v_total_orders     NUMERIC := 0;
  v_total_collected  NUMERIC := 0;
  v_signed_due       NUMERIC := 0;
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_active_staff() THEN
    RAISE EXCEPTION 'Unauthorized: active authenticated staff session required' USING ERRCODE = '42501';
  END IF;

  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'Collection amount must be positive' USING ERRCODE = '22023';
  END IF;

  IF v_settlement_disc > 0 AND NOT public.is_manager_or_admin() THEN
    RAISE EXCEPTION 'Forbidden: only Administrators or Sales Managers can authorize settlement discounts' USING ERRCODE = '42501';
  END IF;

  IF p_collection_date IS NULL OR trim(p_collection_date) = '' THEN
    v_date_tz := now();
  ELSE
    v_date_tz := p_collection_date::timestamptz;
  END IF;

  IF public.is_financial_auditor() AND p_collected_by IS NOT NULL AND trim(p_collected_by) <> '' THEN
    v_collector_uuid := p_collected_by::uuid;
  ELSE
    v_collector_uuid := auth.uid();
  END IF;

  v_total_credit := p_amount + v_settlement_disc;

  INSERT INTO public.collections (
    collection_number, customer_id, order_id, amount,
    settlement_discount, settlement_reason,
    payment_method, collection_date, collected_by, notes
  )
  VALUES (
    p_collection_number,
    p_customer_id::uuid,
    CASE WHEN p_order_id IS NULL OR p_order_id = '' THEN NULL ELSE p_order_id::uuid END,
    p_amount,
    v_settlement_disc,
    NULLIF(trim(COALESCE(p_settlement_reason, '')), ''),
    p_payment_method,
    v_date_tz,
    v_collector_uuid,
    p_notes
  )
  RETURNING to_jsonb(collections) INTO v_inserted;

  -- Recompute exact customer due from signed master ledger (Opening + Confirmed Orders - All Collections & Waivers)
  SELECT COALESCE(opening_balance, 0) INTO v_opening_bal
  FROM public.customers
  WHERE id = p_customer_id::uuid
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Customer not found: %', p_customer_id;
  END IF;

  SELECT COALESCE(SUM(total_amount), 0) INTO v_total_orders
  FROM public.orders
  WHERE customer_id = p_customer_id::uuid
    AND status NOT IN ('Draft', 'Cancelled');

  SELECT COALESCE(SUM(COALESCE(c.amount, 0) + COALESCE(c.settlement_discount, 0)), 0) INTO v_total_collected
  FROM public.collections c
  LEFT JOIN public.orders o ON o.id = c.order_id
  WHERE c.customer_id = p_customer_id::uuid
    AND (c.order_id IS NULL OR COALESCE(o.status, '') <> 'Draft');

  v_signed_due := ROUND((v_opening_bal + v_total_orders - v_total_collected)::numeric, 2);

  UPDATE public.customers
  SET current_due = GREATEST(0, v_signed_due),
      due_status = CASE
        WHEN v_signed_due <= 0 THEN 'Clear'
        WHEN v_signed_due >= 100000 THEN 'Overdue'
        ELSE 'Partial'
      END,
      updated_at = now()
  WHERE id = p_customer_id::uuid;

  IF p_order_id IS NOT NULL AND p_order_id <> '' THEN
    SELECT total_amount, due_amount, paid_amount
    INTO v_order_total, v_order_due, v_order_paid
    FROM public.orders
    WHERE id = p_order_id::uuid
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Order not found: %', p_order_id;
    END IF;

    v_order_paid := LEAST(
      COALESCE(v_order_total, COALESCE(v_order_paid, 0) + v_total_credit),
      COALESCE(v_order_paid, 0) + v_total_credit
    );
    v_order_due := GREATEST(0, COALESCE(v_order_total, 0) - v_order_paid);
    v_order_status := CASE WHEN v_order_due <= 0 AND COALESCE(v_order_total, 0) > 0 THEN 'Paid' WHEN v_order_paid > 0 THEN 'Partial' ELSE 'Unpaid' END;

    UPDATE public.orders
    SET paid_amount = v_order_paid,
        due_amount = v_order_due,
        payment_status = v_order_status,
        updated_at = now()
    WHERE id = p_order_id::uuid;
  END IF;

  RETURN v_inserted;
END;
$$;

-- Drop old 8-arg overload if present to avoid ambiguous RPC calls
DROP FUNCTION IF EXISTS public.record_collection(text, text, text, numeric, text, text, text, text);
REVOKE ALL ON FUNCTION public.record_collection(text, text, text, numeric, text, text, text, text, numeric, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_collection(text, text, text, numeric, text, text, text, text, numeric, text) TO authenticated;

-- 5. CALC-01 & CALC-08: Upgrade create_order_with_items RPC with FOR UPDATE locking,
--    existing Pending/Approved reserved stock deduction, and Delivered stock sync
CREATE OR REPLACE FUNCTION public.create_order_with_items(
  p_order_data JSONB,
  p_items      JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order           JSONB;
  v_order_id        uuid;
  v_due_amount      NUMERIC;
  v_paid_amount     NUMERIC;
  v_customer_id     uuid;
  v_item            JSONB;
  v_agg             RECORD;
  v_status          TEXT;
  v_delivery_date   DATE;
  v_order_date      TIMESTAMPTZ;
  v_sales_rep_uuid  uuid;
  v_prod_stock      NUMERIC;
  v_reserved_qty    NUMERIC;
  v_available_stock NUMERIC;
  v_prod_name       TEXT;
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_active_staff() THEN
    RAISE EXCEPTION 'Unauthorized: active authenticated staff session required' USING ERRCODE = '42501';
  END IF;

  v_status := COALESCE(NULLIF(trim(p_order_data->>'status'), ''), 'Pending');
  v_paid_amount := GREATEST(0, COALESCE((p_order_data->>'paid_amount')::numeric, 0));
  v_due_amount  := GREATEST(0, COALESCE((p_order_data->>'due_amount')::numeric, 0));

  -- Auto-promote Draft with payment to Pending BEFORE validating stock (CALC-01)
  IF v_status = 'Draft' AND v_paid_amount > 0 THEN
    v_status := 'Pending';
  END IF;

  -- 1. Lock product rows in deterministic UUID order (deadlock-free) and validate net available stock
  --    subtracting existing Pending/Approved reserved quantities (CALC-01)
  IF v_status IN ('Pending', 'Approved', 'Delivered') THEN
    FOR v_agg IN
      SELECT
        (elem->>'product_id')::uuid AS product_id,
        SUM(GREATEST(0, COALESCE((elem->>'quantity')::numeric, 0))) AS total_qty
      FROM jsonb_array_elements(p_items) elem
      GROUP BY (elem->>'product_id')::uuid
      ORDER BY (elem->>'product_id')::uuid
    LOOP
      SELECT stock_quantity, name INTO v_prod_stock, v_prod_name
      FROM public.products
      WHERE id = v_agg.product_id
      FOR UPDATE;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'Product not found: %', v_agg.product_id;
      END IF;

      IF v_agg.total_qty <= 0 THEN
        RAISE EXCEPTION 'Invalid quantity for %', v_prod_name;
      END IF;

      SELECT COALESCE(SUM(oi.quantity), 0) INTO v_reserved_qty
      FROM public.order_items oi
      JOIN public.orders o ON o.id = oi.order_id
      WHERE oi.product_id = v_agg.product_id
        AND o.status IN ('Pending', 'Approved');

      v_available_stock := GREATEST(0, COALESCE(v_prod_stock, 0) - COALESCE(v_reserved_qty, 0));

      IF v_available_stock <= 0 OR v_agg.total_qty > v_available_stock THEN
        RAISE EXCEPTION 'Insufficient available stock for % (need %, available %, reserved %)',
          v_prod_name, v_agg.total_qty, v_available_stock, COALESCE(v_reserved_qty, 0);
      END IF;
    END LOOP;
  END IF;

  v_delivery_date := CASE
    WHEN NULLIF(trim(COALESCE(p_order_data->>'delivery_date', '')), '') IS NULL THEN NULL
    ELSE (p_order_data->>'delivery_date')::date
  END;

  v_order_date := CASE
    WHEN NULLIF(trim(COALESCE(p_order_data->>'order_date', '')), '') IS NULL THEN now()
    ELSE (p_order_data->>'order_date')::timestamptz
  END;

  IF public.is_manager_or_admin() AND NULLIF(trim(COALESCE(p_order_data->>'sales_rep_id', '')), '') IS NOT NULL THEN
    v_sales_rep_uuid := (p_order_data->>'sales_rep_id')::uuid;
  ELSE
    v_sales_rep_uuid := auth.uid();
  END IF;

  v_customer_id := (p_order_data->>'customer_id')::uuid;

  INSERT INTO public.orders (
    id, order_number, customer_id, sales_rep_id, status, order_date,
    subtotal, discount, total_amount, paid_amount, due_amount,
    payment_status, notes, delivery_date
  )
  VALUES (
    COALESCE(NULLIF(trim(COALESCE(p_order_data->>'id', '')), '')::uuid, gen_random_uuid()),
    p_order_data->>'order_number',
    v_customer_id,
    v_sales_rep_uuid,
    v_status,
    v_order_date,
    COALESCE((p_order_data->>'subtotal')::numeric, 0),
    COALESCE((p_order_data->>'discount')::numeric, 0),
    COALESCE((p_order_data->>'total_amount')::numeric, 0),
    v_paid_amount,
    v_due_amount,
    COALESCE(p_order_data->>'payment_status', 'Unpaid'),
    p_order_data->>'notes',
    v_delivery_date
  )
  RETURNING id, to_jsonb(orders) INTO v_order_id, v_order;

  FOR v_item IN SELECT jsonb_array_elements(p_items)
  LOOP
    INSERT INTO public.order_items (
      order_id, product_id, product_name, sku_code, purchase_cost,
      quantity, unit_price, discount, subtotal, price_tier
    )
    VALUES (
      v_order_id,
      (v_item->>'product_id')::uuid,
      NULLIF(trim(COALESCE(v_item->>'product_name', '')), ''),
      NULLIF(trim(COALESCE(v_item->>'sku_code', '')), ''),
      NULLIF(COALESCE((v_item->>'purchase_cost')::numeric, 0), 0),
      GREATEST(1, ROUND(COALESCE((v_item->>'quantity')::numeric, 1))),
      GREATEST(0, COALESCE((v_item->>'unit_price')::numeric, 0)),
      GREATEST(0, COALESCE((v_item->>'discount')::numeric, 0)),
      GREATEST(0, COALESCE((v_item->>'subtotal')::numeric, 0)),
      COALESCE(v_item->>'price_tier', 'DP')
    );
  END LOOP;

  -- If created directly as Delivered, atomically deduct stock, sync inventory, and log Stock Out
  IF v_status = 'Delivered' THEN
    FOR v_agg IN
      SELECT
        (elem->>'product_id')::uuid AS product_id,
        SUM(GREATEST(1, ROUND(COALESCE((elem->>'quantity')::numeric, 1)))) AS total_qty
      FROM jsonb_array_elements(p_items) elem
      GROUP BY (elem->>'product_id')::uuid
      ORDER BY (elem->>'product_id')::uuid
    LOOP
      UPDATE public.products
      SET stock_quantity = GREATEST(0, COALESCE(stock_quantity, 0) - v_agg.total_qty),
          updated_at = now()
      WHERE id = v_agg.product_id
      RETURNING stock_quantity INTO v_prod_stock;

      INSERT INTO public.inventory (product_id, warehouse, quantity, updated_at)
      VALUES (v_agg.product_id, 'Main', v_prod_stock, now())
      ON CONFLICT (product_id, warehouse)
      DO UPDATE SET quantity = GREATEST(0, COALESCE(public.inventory.quantity, 0) - v_agg.total_qty), updated_at = now();

      INSERT INTO public.stock_transactions (
        product_id, transaction_type, quantity, from_warehouse, to_warehouse,
        reference, notes, performed_by, transaction_date
      )
      VALUES (
        v_agg.product_id, 'Stock Out', v_agg.total_qty, 'Main', 'Main',
        p_order_data->>'order_number',
        'Order ' || COALESCE(p_order_data->>'order_number', '') || ' created as Delivered',
        auth.uid(), v_order_date
      );
    END LOOP;
  END IF;

  IF v_due_amount > 0 AND v_status NOT IN ('Draft', 'Cancelled') THEN
    UPDATE public.customers
    SET current_due = GREATEST(0, COALESCE(current_due, 0) + v_due_amount),
        due_status = CASE
          WHEN COALESCE(current_due, 0) + v_due_amount <= 0 THEN 'Clear'
          WHEN COALESCE(current_due, 0) + v_due_amount >= 100000 THEN 'Overdue'
          ELSE 'Partial'
        END,
        updated_at = now()
    WHERE id = v_customer_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Customer not found: %', v_customer_id;
    END IF;
  END IF;

  RETURN v_order;
END;
$$;

REVOKE ALL ON FUNCTION public.create_order_with_items(JSONB, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_order_with_items(JSONB, JSONB) TO authenticated;

-- 6. CALC-02: Upgrade record_stock_transaction RPC with FOR UPDATE locking,
--    strict non-negative validation (no silent floor to 0), multi-warehouse Transfer,
--    and atomic products + inventory warehouse synchronization
CREATE OR REPLACE FUNCTION public.record_stock_transaction(p_tx JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_inserted       JSONB;
  v_tx_id          uuid;
  v_product_id     uuid;
  v_qty            NUMERIC;
  v_type           TEXT;
  v_from_wh        TEXT;
  v_to_wh          TEXT;
  v_current        NUMERIC;
  v_new_qty        NUMERIC;
  v_from_wh_qty    NUMERIC;
  v_prod_name      TEXT;
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_manager_or_admin() THEN
    RAISE EXCEPTION 'Forbidden: only Administrators or Sales Managers can record stock adjustments' USING ERRCODE = '42501';
  END IF;

  v_tx_id      := COALESCE(NULLIF(trim(COALESCE(p_tx->>'id', '')), '')::uuid, gen_random_uuid());
  v_product_id := (p_tx->>'product_id')::uuid;
  v_qty        := COALESCE((p_tx->>'quantity')::numeric, 0);
  v_type       := p_tx->>'transaction_type';
  v_from_wh    := COALESCE(NULLIF(trim(COALESCE(p_tx->>'from_warehouse', '')), ''), 'Main');
  v_to_wh      := COALESCE(NULLIF(trim(COALESCE(p_tx->>'to_warehouse', '')), ''), 'Main');

  IF v_from_wh = 'Main Warehouse' THEN v_from_wh := 'Main'; END IF;
  IF v_to_wh = 'Main Warehouse' THEN v_to_wh := 'Main'; END IF;

  IF v_product_id IS NULL THEN
    RAISE EXCEPTION 'product_id is required';
  END IF;

  IF v_type NOT IN ('Stock In', 'Stock Out', 'Damage', 'Adjustment', 'Transfer') THEN
    RAISE EXCEPTION 'Invalid transaction_type: %', v_type;
  END IF;

  IF (v_type = 'Adjustment' AND v_qty < 0) OR (v_type <> 'Adjustment' AND v_qty <= 0) THEN
    RAISE EXCEPTION 'Invalid stock quantity: %', v_qty USING ERRCODE = '22023';
  END IF;

  SELECT stock_quantity, name INTO v_current, v_prod_name
  FROM public.products
  WHERE id = v_product_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Product not found: %', v_product_id;
  END IF;

  v_current := COALESCE(v_current, 0);
  v_new_qty := v_current;

  IF v_type = 'Stock In' THEN
    v_new_qty := v_current + v_qty;
    INSERT INTO public.inventory (product_id, warehouse, quantity, updated_at)
    VALUES (v_product_id, v_to_wh, v_qty, now())
    ON CONFLICT (product_id, warehouse)
    DO UPDATE SET quantity = COALESCE(public.inventory.quantity, 0) + v_qty, updated_at = now();

  ELSIF v_type IN ('Stock Out', 'Damage') THEN
    IF v_qty > v_current THEN
      RAISE EXCEPTION 'Insufficient stock available for % (current %, requested %)', v_prod_name, v_current, v_qty USING ERRCODE = '22023';
    END IF;
    v_new_qty := v_current - v_qty;
    INSERT INTO public.inventory (product_id, warehouse, quantity, updated_at)
    VALUES (v_product_id, v_from_wh, v_new_qty, now())
    ON CONFLICT (product_id, warehouse)
    DO UPDATE SET quantity = GREATEST(0, COALESCE(public.inventory.quantity, 0) - v_qty), updated_at = now();

  ELSIF v_type = 'Adjustment' THEN
    v_new_qty := v_qty;
    INSERT INTO public.inventory (product_id, warehouse, quantity, updated_at)
    VALUES (v_product_id, v_to_wh, v_new_qty, now())
    ON CONFLICT (product_id, warehouse)
    DO UPDATE SET quantity = v_new_qty, updated_at = now();

  ELSIF v_type = 'Transfer' THEN
    IF v_from_wh = v_to_wh THEN
      RAISE EXCEPTION 'Transfer requires distinct source and destination warehouses' USING ERRCODE = '22023';
    END IF;
    SELECT quantity INTO v_from_wh_qty
    FROM public.inventory
    WHERE product_id = v_product_id AND warehouse = v_from_wh
    FOR UPDATE;

    IF COALESCE(v_from_wh_qty, v_current) < v_qty THEN
      RAISE EXCEPTION 'Insufficient stock in warehouse % for % (available %, requested %)',
        v_from_wh, v_prod_name, COALESCE(v_from_wh_qty, v_current), v_qty USING ERRCODE = '22023';
    END IF;

    INSERT INTO public.inventory (product_id, warehouse, quantity, updated_at)
    VALUES (v_product_id, v_from_wh, GREATEST(0, COALESCE(v_from_wh_qty, v_current) - v_qty), now())
    ON CONFLICT (product_id, warehouse)
    DO UPDATE SET quantity = GREATEST(0, COALESCE(public.inventory.quantity, 0) - v_qty), updated_at = now();

    INSERT INTO public.inventory (product_id, warehouse, quantity, updated_at)
    VALUES (v_product_id, v_to_wh, v_qty, now())
    ON CONFLICT (product_id, warehouse)
    DO UPDATE SET quantity = COALESCE(public.inventory.quantity, 0) + v_qty, updated_at = now();

    -- Total stock across warehouses stays unchanged on internal transfer
    v_new_qty := v_current;
  END IF;

  UPDATE public.products
  SET stock_quantity = v_new_qty,
      updated_at = now()
  WHERE id = v_product_id;

  INSERT INTO public.stock_transactions (
    id, product_id, transaction_type, quantity,
    from_warehouse, to_warehouse, reference, notes,
    performed_by, transaction_date
  )
  VALUES (
    v_tx_id,
    v_product_id,
    v_type,
    v_qty,
    v_from_wh,
    v_to_wh,
    NULLIF(trim(COALESCE(p_tx->>'reference', '')), ''),
    NULLIF(trim(COALESCE(p_tx->>'notes', '')), ''),
    auth.uid(),
    COALESCE(NULLIF(trim(COALESCE(p_tx->>'transaction_date', '')), '')::timestamptz, now())
  )
  RETURNING to_jsonb(stock_transactions) INTO v_inserted;

  RETURN jsonb_build_object(
    'transaction', v_inserted,
    'stock_quantity', v_new_qty
  );
END;
$$;

REVOKE ALL ON FUNCTION public.record_stock_transaction(JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_stock_transaction(JSONB) TO authenticated;

NOTIFY pgrst, 'reload schema';
