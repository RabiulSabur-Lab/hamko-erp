-- ============================================================================
-- Migration: 20261223110000_fix_batch4_order_payment_procurement_inventory_rpcs.sql
-- Purpose (Batch-4 Business-Logic Fixes — preserves ORD-03 permissions & Batch-1 locks):
--   1. [ORD-05/06/07/08/09] Hardened `create_order_with_items`, `update_order_with_items`,
--      and `transition_order_status_atomic`:
--      - Aggregate duplicate product_id lines (including free/bonus items) for stock checks.
--      - Support explicit Super Admin `allow_negative_stock` override only.
--      - Collision-safe order_number suffixing & idempotent retry by order id.
--      - Free/bonus items (`is_free` / `unit_price = 0`) deduct physical stock with subtotal 0.
--      - Strict line validation: qty > 0, unit_price >= 0, 0 <= discount <= unit_price,
--        0 <= order_discount <= subtotal.
--      - Enforce `due_amount = ROUND(GREATEST(0, total_amount - paid_amount), 2)`.
--      - Reject inactive (`is_active = false`) products on new orders / newly added lines.
--      - Sync `inventory` + `stock_transactions` cleanly on Delivered edits & reversals.
--   2. [PAY-03/04/05/07/08] Hardened `record_collection`, `update_collection_atomic`,
--      and `delete_collection_atomic`:
--      - Block over-collection against a linked invoice beyond its remaining due unless
--        recorded as unallocated customer advance (`order_id IS NULL`).
--      - Consistent `settlement_discount` reducing both order due and customer due
--        (accessible to financial auditors).
--      - Normalize MFS methods (including bKash, Nagad, Rocket, Upay) to 'Mobile Banking'.
--      - Idempotent retry guard on `record_collection` by `collection_number`.
--      - Return authoritative order payment fields on record/update/delete.
--   3. [PROC-01/02/03] Hardened `create_purchase_invoice_atomic`,
--      `record_supplier_payment_atomic`, and `delete_purchase_invoice_atomic`:
--      - Idempotent create/retry preventing duplicate stock increments & Stock In rows.
--      - Over-payment guard requiring explicit `allow_advance = true` to record supplier advance.
--      - Block deleting a purchase invoice if current stock < invoice received quantity.
--   4. [INV-01/02] Hardened `record_stock_transaction`:
--      - Embed before/after stock quantities, actor name, and reason into audit trail notes.
--   5. [RPT-01] Exclude Rejected/Cancelled/Draft orders consistently in
--      `recalculate_customer_balance_internal`.
-- ============================================================================

-- Helper: Normalize payment method consistently in Postgres (never lets bKash fall into Cash)
CREATE OR REPLACE FUNCTION private.normalize_payment_method_sql(p_raw text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_lower text := lower(trim(COALESCE(p_raw, '')));
BEGIN
  IF v_lower = '' THEN
    RETURN 'Cash';
  ELSIF v_lower LIKE '%cheque%' OR v_lower LIKE '%check%' THEN
    RETURN 'Cheque';
  ELSIF v_lower LIKE '%bank%' THEN
    RETURN 'Bank Transfer';
  ELSIF v_lower LIKE '%mobile%'
     OR v_lower LIKE '%mfs%'
     OR v_lower LIKE '%bkash%'
     OR v_lower LIKE '%b-kash%'
     OR v_lower LIKE '%nagad%'
     OR v_lower LIKE '%rocket%'
     OR v_lower LIKE '%upay%'
     OR v_lower LIKE '%mcash%'
     OR v_lower LIKE '%surecash%'
     OR v_lower LIKE '%tap%' THEN
    RETURN 'Mobile Banking';
  ELSE
    RETURN 'Cash';
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION private.normalize_payment_method_sql(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.normalize_payment_method_sql(text) TO authenticated;

-- ----------------------------------------------------------------------------
-- 0. `recalculate_customer_balance_internal`: exclude Rejected/Cancelled/Draft
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.recalculate_customer_balance_internal(p_customer_id uuid)
RETURNS numeric
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_opening numeric;
  v_orders numeric;
  v_credits numeric;
  v_signed_due numeric;
  v_due_status text;
BEGIN
  SELECT COALESCE(opening_balance, 0) INTO v_opening
  FROM public.customers
  WHERE id = p_customer_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN 0;
  END IF;

  SELECT COALESCE(SUM(COALESCE(total_amount, 0)), 0) INTO v_orders
  FROM public.orders
  WHERE customer_id = p_customer_id
    AND lower(trim(COALESCE(status, 'pending'))) NOT IN ('cancelled', 'canceled', 'draft', 'rejected', 'void', 'voided');

  SELECT COALESCE(SUM(COALESCE(c.amount, 0) + COALESCE(c.settlement_discount, 0)), 0) INTO v_credits
  FROM public.collections c
  LEFT JOIN public.orders o ON o.id = c.order_id
  WHERE c.customer_id = p_customer_id
    AND (c.order_id IS NULL OR lower(trim(COALESCE(o.status, 'pending'))) NOT IN ('draft', 'cancelled', 'canceled', 'rejected', 'void', 'voided'));

  v_signed_due := ROUND(v_opening + v_orders - v_credits, 2);
  v_due_status := CASE
    WHEN v_signed_due > 0.01 THEN 'Due'
    WHEN v_signed_due < -0.01 THEN 'Advance'
    ELSE 'Clear'
  END;

  UPDATE public.customers
  SET current_due = GREATEST(0, v_signed_due),
      due_status = v_due_status,
      updated_at = now()
  WHERE id = p_customer_id;

  RETURN v_signed_due;
END;
$function$;

-- ----------------------------------------------------------------------------
-- 1. `public.create_order_with_items`: ORD-05/06/07/08/09 + INV-04
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.create_order_with_items(
  p_order jsonb,
  p_items jsonb,
  p_collection jsonb DEFAULT NULL::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_actor_id uuid;
  v_order_id uuid;
  v_customer_id uuid;
  v_status text;
  v_allow_negative boolean := false;
  v_order_num text;
  v_base_order_num text;
  v_suffix integer := 2;
  v_dhaka_today date := (now() AT TIME ZONE 'Asia/Dhaka')::date;
  v_order_date date;
  v_delivery_date date;
  v_raw_order_discount numeric := COALESCE((p_order ->> 'discount')::numeric, 0);
  v_order_discount numeric := 0;
  v_computed_subtotal numeric := 0;
  v_computed_total numeric := 0;
  v_paid_amount numeric := ROUND(GREATEST(0, COALESCE((p_order ->> 'paid_amount')::numeric, 0)), 2);
  v_due_amount numeric := 0;
  v_pay_status text;
  v_order_row public.orders%ROWTYPE;
  v_col_row public.collections%ROWTYPE;
  v_item jsonb;
  v_agg record;
  v_prod record;
  v_qty integer;
  v_is_free boolean;
  v_unit_price numeric;
  v_raw_line_disc numeric;
  v_line_disc numeric;
  v_line_sub numeric;
  v_reserved integer;
  v_avail integer;
  v_rem integer;
  v_wh record;
  v_take integer;
  v_total_stock integer;
  v_col_amount numeric := 0;
  v_col_num text;
  v_col_method text;
  v_signed_due numeric;
BEGIN
  IF (SELECT auth.uid()) IS NULL OR NOT public.is_active_staff() THEN
    RAISE EXCEPTION 'Unauthorized: active ERP staff session required' USING ERRCODE = '42501';
  END IF;

  -- Idempotency check if caller retried with the same client-generated UUID
  v_order_id := NULLIF(trim(COALESCE(p_order ->> 'id', '')), '')::uuid;
  IF v_order_id IS NOT NULL THEN
    SELECT * INTO v_order_row FROM public.orders WHERE id = v_order_id;
    IF FOUND THEN
      SELECT * INTO v_col_row FROM public.collections WHERE order_id = v_order_row.id ORDER BY created_at ASC LIMIT 1;
      SELECT COALESCE(current_due, 0) INTO v_signed_due FROM public.customers WHERE id = v_order_row.customer_id;
      RETURN jsonb_build_object(
        'order', to_jsonb(v_order_row),
        'collection', CASE WHEN v_col_row.id IS NOT NULL THEN to_jsonb(v_col_row) ELSE NULL END,
        'customer_signed_due', COALESCE(v_signed_due, 0),
        'customer_current_due', GREATEST(0, COALESCE(v_signed_due, 0)),
        'idempotent_replay', true
      );
    END IF;
  END IF;

  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'Order must contain at least one item' USING ERRCODE = '22023';
  END IF;

  v_customer_id := (p_order ->> 'customer_id')::uuid;
  IF v_customer_id IS NULL THEN
    RAISE EXCEPTION 'Customer is required' USING ERRCODE = '22023';
  END IF;

  v_status := COALESCE(NULLIF(trim(p_order ->> 'status'), ''), 'Pending');
  IF v_status NOT IN ('Draft', 'Pending', 'Approved', 'Delivered', 'Cancelled') THEN
    RAISE EXCEPTION 'Invalid order status: %', v_status USING ERRCODE = '22023';
  END IF;

  IF v_status IN ('Approved', 'Delivered') AND NOT public.is_manager_or_admin() THEN
    RAISE EXCEPTION 'Forbidden: only Managers or Super Admins may create Approved or Delivered orders directly' USING ERRCODE = '42501';
  END IF;

  -- Admin-only explicit negative stock override flag
  v_allow_negative := COALESCE((p_order ->> 'allow_negative_stock')::boolean, false) AND public.is_super_admin();

  v_actor_id := COALESCE(
    CASE WHEN public.is_manager_or_admin() AND NULLIF(trim(COALESCE(p_order ->> 'sales_rep_id', '')), '') IS NOT NULL
      THEN (p_order ->> 'sales_rep_id')::uuid
      ELSE NULL
    END,
    public.current_erp_user_id()
  );

  PERFORM 1 FROM public.customers WHERE id = v_customer_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Customer not found' USING ERRCODE = 'P0002';
  END IF;

  -- Step 1: Validate every line item strictly (qty > 0, unit_price >= 0, 0 <= discount <= unit_price, active product)
  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items) LOOP
    v_qty := COALESCE((v_item ->> 'quantity')::integer, 0);
    v_is_free := COALESCE((v_item ->> 'is_free')::boolean, false)
      OR lower(trim(COALESCE(v_item ->> 'price_tier', ''))) IN ('free', 'bonus', 'free / bonus');
    v_unit_price := CASE WHEN v_is_free THEN 0 ELSE ROUND(COALESCE((v_item ->> 'unit_price')::numeric, 0), 2) END;
    v_raw_line_disc := CASE WHEN v_is_free THEN 0 ELSE COALESCE((v_item ->> 'discount')::numeric, 0) END;

    IF v_qty <= 0 THEN
      RAISE EXCEPTION 'Invalid item quantity: every line item must have quantity > 0' USING ERRCODE = '22023';
    END IF;
    IF v_unit_price < 0 THEN
      RAISE EXCEPTION 'Invalid unit price: unit price cannot be negative' USING ERRCODE = '22023';
    END IF;
    IF v_raw_line_disc < 0 OR v_raw_line_disc > v_unit_price THEN
      RAISE EXCEPTION 'Invalid line discount: discount (%) must be between 0 and unit price (%)', v_raw_line_disc, v_unit_price USING ERRCODE = '22023';
    END IF;

    v_line_disc := ROUND(v_raw_line_disc, 2);
    v_line_sub := CASE WHEN v_is_free THEN 0 ELSE ROUND(GREATEST(0, (v_unit_price - v_line_disc) * v_qty), 2) END;
    v_computed_subtotal := ROUND(v_computed_subtotal + v_line_sub, 2);
  END LOOP;

  IF v_raw_order_discount < 0 OR v_raw_order_discount > v_computed_subtotal + 0.01 THEN
    RAISE EXCEPTION 'Order discount (%) must be between 0 and subtotal (%)', v_raw_order_discount, v_computed_subtotal USING ERRCODE = '22023';
  END IF;
  v_order_discount := ROUND(GREATEST(0, LEAST(v_computed_subtotal, v_raw_order_discount)), 2);

  -- Step 2: Lock & validate aggregated quantities per product_id in deterministic order (includes free/bonus qty!)
  FOR v_agg IN
    SELECT
      (elem ->> 'product_id')::uuid AS product_id,
      SUM(COALESCE((elem ->> 'quantity')::integer, 0))::integer AS total_qty
    FROM jsonb_array_elements(p_items) AS elem
    GROUP BY (elem ->> 'product_id')::uuid
    ORDER BY (elem ->> 'product_id')::uuid ASC
  LOOP
    SELECT id, name, sku_code, stock_quantity, is_active
    INTO v_prod
    FROM public.products
    WHERE id = v_agg.product_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Product % not found', v_agg.product_id USING ERRCODE = 'P0002';
    END IF;
    IF v_prod.is_active IS FALSE OR trim(COALESCE(v_prod.name, '')) = '[Deleted Product]' THEN
      RAISE EXCEPTION 'Product "%" is inactive or archived and cannot be added to new orders', v_prod.name USING ERRCODE = '22023';
    END IF;

    IF v_status IN ('Pending', 'Approved', 'Delivered') AND NOT v_allow_negative THEN
      SELECT COALESCE(SUM(GREATEST(0, COALESCE(oi.quantity, 0))), 0)::integer INTO v_reserved
      FROM public.order_items oi
      JOIN public.orders o ON o.id = oi.order_id
      WHERE oi.product_id = v_prod.id
        AND o.status IN ('Pending', 'Approved');

      v_avail := GREATEST(0, COALESCE(v_prod.stock_quantity, 0) - v_reserved);
      IF v_agg.total_qty > v_avail THEN
        RAISE EXCEPTION 'Insufficient available stock for "%" (available: %, requested: %, reserved by other orders: %)',
          v_prod.name, v_avail, v_agg.total_qty, v_reserved USING ERRCODE = '22023';
      END IF;
    END IF;
  END LOOP;

  v_computed_total := ROUND(GREATEST(0, v_computed_subtotal - v_order_discount), 2);
  IF p_collection IS NOT NULL AND v_status <> 'Cancelled' THEN
    v_col_amount := ROUND(GREATEST(0, COALESCE((p_collection ->> 'amount')::numeric, 0)), 2);
  END IF;

  IF v_status = 'Cancelled' THEN
    v_paid_amount := 0;
    v_due_amount := 0;
    v_pay_status := 'Unpaid';
  ELSE
    v_paid_amount := ROUND(LEAST(v_computed_total, GREATEST(v_paid_amount, v_col_amount)), 2);
    v_due_amount := ROUND(GREATEST(0, v_computed_total - v_paid_amount), 2);
    v_pay_status := CASE
      WHEN v_due_amount <= 0.01 AND v_computed_total > 0 THEN 'Paid'
      WHEN v_paid_amount > 0.01 THEN 'Partial'
      ELSE 'Unpaid'
    END;
  END IF;

  -- Collision-safe order_number assignment
  v_base_order_num := COALESCE(
    NULLIF(trim(COALESCE(p_order ->> 'order_number', '')), ''),
    'ORD-' || to_char(v_dhaka_today, 'YYYYMMDD') || '-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 6))
  );
  v_order_num := v_base_order_num;
  WHILE EXISTS (SELECT 1 FROM public.orders WHERE upper(order_number) = upper(v_order_num)) LOOP
    IF v_suffix <= 20 THEN
      v_order_num := v_base_order_num || '-' || v_suffix::text;
      v_suffix := v_suffix + 1;
    ELSE
      v_order_num := v_base_order_num || '-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 4));
      EXIT WHEN NOT EXISTS (SELECT 1 FROM public.orders WHERE upper(order_number) = upper(v_order_num));
    END IF;
  END LOOP;

  v_order_date := COALESCE(NULLIF(trim(COALESCE(p_order ->> 'order_date', '')), '')::date, v_dhaka_today);
  v_delivery_date := NULLIF(trim(COALESCE(p_order ->> 'delivery_date', '')), '')::date;

  INSERT INTO public.orders (
    id, order_number, customer_id, sales_rep_id, sales_officer_id,
    order_date, delivery_date, status,
    subtotal, discount, discount_amount, total_amount, net_amount,
    paid_amount, due_amount, payment_status, notes
  )
  VALUES (
    COALESCE(v_order_id, gen_random_uuid()),
    v_order_num, v_customer_id, v_actor_id, v_actor_id,
    v_order_date, v_delivery_date, v_status,
    v_computed_subtotal, v_order_discount, v_order_discount, v_computed_total, v_computed_total,
    v_paid_amount, v_due_amount, v_pay_status, NULLIF(trim(COALESCE(p_order ->> 'notes', '')), '')
  )
  RETURNING * INTO v_order_row;

  -- Insert order items
  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items) LOOP
    v_qty := (v_item ->> 'quantity')::integer;
    v_is_free := COALESCE((v_item ->> 'is_free')::boolean, false)
      OR lower(trim(COALESCE(v_item ->> 'price_tier', ''))) IN ('free', 'bonus', 'free / bonus');
    v_unit_price := CASE WHEN v_is_free THEN 0 ELSE ROUND((v_item ->> 'unit_price')::numeric, 2) END;
    v_line_disc := CASE WHEN v_is_free THEN 0 ELSE ROUND(GREATEST(0, COALESCE((v_item ->> 'discount')::numeric, 0)), 2) END;
    v_line_sub := CASE WHEN v_is_free THEN 0 ELSE ROUND(GREATEST(0, (v_unit_price - v_line_disc) * v_qty), 2) END;

    SELECT id, name, sku_code, distributor_price, stock_quantity
    INTO v_prod
    FROM public.products
    WHERE id = (v_item ->> 'product_id')::uuid;

    INSERT INTO public.order_items (
      order_id, product_id, product_name, sku_code,
      purchase_cost, quantity, unit_price, discount, subtotal, total_price, price_tier
    )
    VALUES (
      v_order_row.id, v_prod.id, v_prod.name, v_prod.sku_code,
      COALESCE(v_prod.distributor_price, 0), v_qty, v_unit_price, v_line_disc, v_line_sub, v_line_sub,
      CASE WHEN v_is_free THEN 'Free' ELSE COALESCE(NULLIF(trim(COALESCE(v_item ->> 'price_tier', '')), ''), 'DP') END
    );
  END LOOP;

  -- Deduct aggregated physical warehouse stock when created directly as Delivered (includes free/bonus items!)
  IF v_status = 'Delivered' THEN
    FOR v_agg IN
      SELECT
        (elem ->> 'product_id')::uuid AS product_id,
        SUM(COALESCE((elem ->> 'quantity')::integer, 0))::integer AS total_qty
      FROM jsonb_array_elements(p_items) AS elem
      GROUP BY (elem ->> 'product_id')::uuid
      ORDER BY (elem ->> 'product_id')::uuid ASC
    LOOP
      IF v_agg.total_qty > 0 THEN
        SELECT id, COALESCE(stock_quantity, 0)::integer AS stock_quantity INTO v_prod
        FROM public.products WHERE id = v_agg.product_id;

        IF NOT EXISTS (SELECT 1 FROM public.inventory WHERE product_id = v_agg.product_id) THEN
          INSERT INTO public.inventory (product_id, warehouse, quantity, updated_at)
          VALUES (v_agg.product_id, 'Main', GREATEST(0, v_prod.stock_quantity), now())
          ON CONFLICT (product_id, warehouse) DO NOTHING;
        END IF;

        v_rem := v_agg.total_qty;
        FOR v_wh IN
          SELECT id, warehouse, GREATEST(0, COALESCE(quantity, 0))::integer AS qty
          FROM public.inventory
          WHERE product_id = v_agg.product_id AND COALESCE(quantity, 0) > 0
          ORDER BY CASE WHEN warehouse IN ('Main', 'Main Warehouse') THEN 0 ELSE 1 END, warehouse ASC
          FOR UPDATE
        LOOP
          EXIT WHEN v_rem <= 0;
          v_take := LEAST(v_rem, v_wh.qty);
          UPDATE public.inventory
          SET quantity = GREATEST(0, quantity - v_take), updated_at = now()
          WHERE id = v_wh.id;
          v_rem := v_rem - v_take;
        END LOOP;

        SELECT COALESCE(SUM(GREATEST(0, quantity)), 0)::integer INTO v_total_stock
        FROM public.inventory
        WHERE product_id = v_agg.product_id;

        UPDATE public.products
        SET stock_quantity = v_total_stock, updated_at = now()
        WHERE id = v_agg.product_id;

        INSERT INTO public.stock_transactions (
          product_id, change_quantity, quantity, transaction_type,
          reference_id, reference, reference_type, from_warehouse,
          transaction_date, performed_by, notes
        )
        VALUES (
          v_agg.product_id, -v_agg.total_qty, v_agg.total_qty, 'Stock Out',
          v_order_row.id, v_order_row.order_number, 'order', 'Main',
          v_order_date, v_actor_id,
          'Auto-deducted for Delivered Order ' || v_order_row.order_number
        );
      END IF;
    END LOOP;
  END IF;

  IF p_collection IS NOT NULL AND v_status <> 'Cancelled' AND v_col_amount > 0 THEN
    v_col_num := COALESCE(
      NULLIF(trim(COALESCE(p_collection ->> 'collection_number', '')), ''),
      'COL-' || to_char(v_dhaka_today, 'YYYYMMDD') || '-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 6))
    );
    v_col_method := private.normalize_payment_method_sql(p_collection ->> 'payment_method');
    INSERT INTO public.collections (
      collection_number, customer_id, order_id, amount,
      settlement_discount, payment_method, collection_date,
      collected_by, sales_officer_id, notes
    )
    VALUES (
      v_col_num, v_customer_id, v_order_row.id, LEAST(v_computed_total, v_col_amount),
      0, v_col_method,
      COALESCE(NULLIF(trim(COALESCE(p_collection ->> 'collection_date', '')), '')::date, v_order_date),
      v_actor_id, v_actor_id,
      COALESCE(NULLIF(trim(COALESCE(p_collection ->> 'notes', '')), ''), 'Payment received with Order ' || v_order_row.order_number)
    )
    RETURNING * INTO v_col_row;
  END IF;

  v_signed_due := public.recalculate_customer_balance_internal(v_customer_id);

  RETURN jsonb_build_object(
    'order', to_jsonb(v_order_row),
    'collection', CASE WHEN v_col_row.id IS NOT NULL THEN to_jsonb(v_col_row) ELSE NULL END,
    'customer_signed_due', v_signed_due,
    'customer_current_due', GREATEST(0, v_signed_due)
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.create_order_with_items(jsonb, jsonb, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.create_order_with_items(jsonb, jsonb, jsonb) TO authenticated;

-- ----------------------------------------------------------------------------
-- 2. `public.update_order_with_items`: ORD-05/07/08/09 + INV-02/04 (keeps ORD-03 intact)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.update_order_with_items(
  p_order_id uuid,
  p_order jsonb,
  p_items jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_actor_id uuid;
  v_existing public.orders%ROWTYPE;
  v_updated public.orders%ROWTYPE;
  v_next_customer_id uuid;
  v_next_status text;
  v_allow_negative boolean := false;
  v_dhaka_today date := (now() AT TIME ZONE 'Asia/Dhaka')::date;
  v_raw_order_discount numeric;
  v_order_discount numeric;
  v_computed_subtotal numeric := 0;
  v_computed_total numeric := 0;
  v_paid_amount numeric;
  v_due_amount numeric;
  v_pay_status text;
  v_item jsonb;
  v_old_item record;
  v_agg record;
  v_prod record;
  v_qty integer;
  v_is_free boolean;
  v_unit_price numeric;
  v_raw_line_disc numeric;
  v_line_disc numeric;
  v_line_sub numeric;
  v_reserved integer;
  v_avail integer;
  v_rem integer;
  v_wh record;
  v_take integer;
  v_total_stock integer;
  v_signed_due numeric;
  v_old_signed_due numeric := NULL;
BEGIN
  IF (SELECT auth.uid()) IS NULL OR NOT public.is_active_staff() THEN
    RAISE EXCEPTION 'Unauthorized: active ERP staff session required' USING ERRCODE = '42501';
  END IF;

  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'Order must contain at least one item' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_existing FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Order not found' USING ERRCODE = 'P0002';
  END IF;

  -- Preserve existing ORD-03 role permissions completely unchanged
  v_actor_id := public.current_erp_user_id();
  IF NOT public.is_manager_or_admin()
     AND v_existing.sales_rep_id IS DISTINCT FROM v_actor_id
     AND v_existing.sales_officer_id IS DISTINCT FROM v_actor_id THEN
    RAISE EXCEPTION 'Forbidden: you do not have permission to edit this order' USING ERRCODE = '42501';
  END IF;

  v_next_customer_id := COALESCE(NULLIF(trim(COALESCE(p_order ->> 'customer_id', '')), '')::uuid, v_existing.customer_id);
  v_next_status := COALESCE(NULLIF(trim(COALESCE(p_order ->> 'status', '')), ''), v_existing.status);
  IF v_next_status IN ('Approved', 'Delivered') AND v_existing.status <> v_next_status AND NOT public.is_manager_or_admin() THEN
    RAISE EXCEPTION 'Forbidden: only Managers or Super Admins may approve or deliver orders' USING ERRCODE = '42501';
  END IF;

  IF v_next_status = 'Cancelled' AND private.has_order_locked_collections(p_order_id) THEN
    RAISE EXCEPTION 'Cannot cancel order: one or more linked collections are locked in a submitted or verified cash handover.'
      USING ERRCODE = '42501';
  END IF;

  v_allow_negative := COALESCE((p_order ->> 'allow_negative_stock')::boolean, false) AND public.is_super_admin();

  -- Step 1: Validate every incoming item strictly before touching stock
  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items) LOOP
    v_qty := COALESCE((v_item ->> 'quantity')::integer, 0);
    v_is_free := COALESCE((v_item ->> 'is_free')::boolean, false)
      OR lower(trim(COALESCE(v_item ->> 'price_tier', ''))) IN ('free', 'bonus', 'free / bonus');
    v_unit_price := CASE WHEN v_is_free THEN 0 ELSE ROUND(COALESCE((v_item ->> 'unit_price')::numeric, 0), 2) END;
    v_raw_line_disc := CASE WHEN v_is_free THEN 0 ELSE COALESCE((v_item ->> 'discount')::numeric, 0) END;

    IF v_qty <= 0 THEN
      RAISE EXCEPTION 'Invalid item quantity: every line item must have quantity > 0' USING ERRCODE = '22023';
    END IF;
    IF v_unit_price < 0 THEN
      RAISE EXCEPTION 'Invalid unit price: unit price cannot be negative' USING ERRCODE = '22023';
    END IF;
    IF v_raw_line_disc < 0 OR v_raw_line_disc > v_unit_price THEN
      RAISE EXCEPTION 'Invalid line discount: discount (%) must be between 0 and unit price (%)', v_raw_line_disc, v_unit_price USING ERRCODE = '22023';
    END IF;

    v_line_disc := ROUND(v_raw_line_disc, 2);
    v_line_sub := CASE WHEN v_is_free THEN 0 ELSE ROUND(GREATEST(0, (v_unit_price - v_line_disc) * v_qty), 2) END;
    v_computed_subtotal := ROUND(v_computed_subtotal + v_line_sub, 2);
  END LOOP;

  v_raw_order_discount := COALESCE((p_order ->> 'discount')::numeric, v_existing.discount, 0);
  IF v_raw_order_discount < 0 OR v_raw_order_discount > v_computed_subtotal + 0.01 THEN
    RAISE EXCEPTION 'Order discount (%) must be between 0 and subtotal (%)', v_raw_order_discount, v_computed_subtotal USING ERRCODE = '22023';
  END IF;
  v_order_discount := ROUND(GREATEST(0, LEAST(v_computed_subtotal, v_raw_order_discount)), 2);

  -- Step 2: If previously Delivered, restore previous items' stock cleanly into inventory & sync products.stock_quantity
  IF v_existing.status = 'Delivered' THEN
    FOR v_old_item IN
      SELECT product_id, SUM(GREATEST(0, COALESCE(quantity, 0)))::integer AS total_qty
      FROM public.order_items
      WHERE order_id = p_order_id AND product_id IS NOT NULL
      GROUP BY product_id
      ORDER BY product_id ASC
    LOOP
      IF v_old_item.total_qty > 0 THEN
        PERFORM 1 FROM public.products WHERE id = v_old_item.product_id FOR UPDATE;
        IF NOT FOUND THEN CONTINUE; END IF;

        IF NOT EXISTS (SELECT 1 FROM public.inventory WHERE product_id = v_old_item.product_id) THEN
          INSERT INTO public.inventory (product_id, warehouse, quantity, updated_at)
          SELECT id, 'Main', GREATEST(0, COALESCE(stock_quantity, 0)), now()
          FROM public.products WHERE id = v_old_item.product_id
          ON CONFLICT (product_id, warehouse) DO NOTHING;
        END IF;

        INSERT INTO public.inventory (product_id, warehouse, quantity, updated_at)
        VALUES (v_old_item.product_id, 'Main', v_old_item.total_qty, now())
        ON CONFLICT (product_id, warehouse) DO UPDATE
          SET quantity = GREATEST(0, public.inventory.quantity) + v_old_item.total_qty,
              updated_at = now();

        SELECT COALESCE(SUM(GREATEST(0, quantity)), 0)::integer INTO v_total_stock
        FROM public.inventory
        WHERE product_id = v_old_item.product_id;

        UPDATE public.products
        SET stock_quantity = v_total_stock, updated_at = now()
        WHERE id = v_old_item.product_id;

        IF v_next_status <> 'Delivered' THEN
          INSERT INTO public.stock_transactions (
            product_id, change_quantity, quantity, transaction_type,
            reference_id, reference, reference_type, to_warehouse,
            transaction_date, performed_by, notes
          )
          VALUES (
            v_old_item.product_id, v_old_item.total_qty, v_old_item.total_qty, 'Stock In',
            p_order_id, COALESCE(v_existing.order_number, p_order_id::text), 'order_reversal', 'Main',
            v_dhaka_today, v_actor_id,
            'Stock restored — Order ' || COALESCE(v_existing.order_number, p_order_id::text) || ' edited from Delivered to ' || v_next_status
          );
        END IF;
      END IF;
    END LOOP;
  END IF;

  -- Step 3: Validate aggregated stock & active status per product_id in deterministic order
  FOR v_agg IN
    SELECT
      (elem ->> 'product_id')::uuid AS product_id,
      SUM(COALESCE((elem ->> 'quantity')::integer, 0))::integer AS total_qty
    FROM jsonb_array_elements(p_items) AS elem
    GROUP BY (elem ->> 'product_id')::uuid
    ORDER BY (elem ->> 'product_id')::uuid ASC
  LOOP
    SELECT id, name, stock_quantity, is_active INTO v_prod
    FROM public.products
    WHERE id = v_agg.product_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Product % not found', v_agg.product_id USING ERRCODE = 'P0002';
    END IF;

    -- Block newly added inactive products while preserving historical items already on this order
    IF (v_prod.is_active IS FALSE OR trim(COALESCE(v_prod.name, '')) = '[Deleted Product]')
       AND NOT EXISTS (
         SELECT 1 FROM public.order_items oi
         WHERE oi.order_id = p_order_id AND oi.product_id = v_agg.product_id
       ) THEN
      RAISE EXCEPTION 'Product "%" is inactive or archived and cannot be added to this order', v_prod.name USING ERRCODE = '22023';
    END IF;

    IF v_next_status IN ('Pending', 'Approved', 'Delivered') AND NOT v_allow_negative THEN
      SELECT COALESCE(SUM(GREATEST(0, COALESCE(oi.quantity, 0))), 0)::integer INTO v_reserved
      FROM public.order_items oi
      JOIN public.orders o ON o.id = oi.order_id
      WHERE oi.product_id = v_prod.id
        AND o.id <> p_order_id
        AND o.status IN ('Pending', 'Approved');

      v_avail := GREATEST(0, COALESCE(v_prod.stock_quantity, 0) - v_reserved);
      IF v_agg.total_qty > v_avail THEN
        RAISE EXCEPTION 'Insufficient available stock for "%" (available: %, requested: %, reserved by other orders: %)',
          v_prod.name, v_avail, v_agg.total_qty, v_reserved USING ERRCODE = '22023';
      END IF;
    END IF;
  END LOOP;

  v_computed_total := ROUND(GREATEST(0, v_computed_subtotal - v_order_discount), 2);

  IF v_next_status = 'Cancelled' THEN
    DELETE FROM public.collections WHERE order_id = p_order_id;
    v_paid_amount := 0;
    v_due_amount := 0;
    v_pay_status := 'Unpaid';
  ELSE
    v_paid_amount := ROUND(LEAST(v_computed_total, GREATEST(0, COALESCE((p_order ->> 'paid_amount')::numeric, v_existing.paid_amount, 0))), 2);
    v_due_amount := ROUND(GREATEST(0, v_computed_total - v_paid_amount), 2);
    v_pay_status := CASE
      WHEN v_due_amount <= 0.01 AND v_computed_total > 0 THEN 'Paid'
      WHEN v_paid_amount > 0.01 THEN 'Partial'
      ELSE 'Unpaid'
    END;
  END IF;

  DELETE FROM public.order_items WHERE order_id = p_order_id;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items) LOOP
    v_qty := (v_item ->> 'quantity')::integer;
    v_is_free := COALESCE((v_item ->> 'is_free')::boolean, false)
      OR lower(trim(COALESCE(v_item ->> 'price_tier', ''))) IN ('free', 'bonus', 'free / bonus');
    v_unit_price := CASE WHEN v_is_free THEN 0 ELSE ROUND((v_item ->> 'unit_price')::numeric, 2) END;
    v_line_disc := CASE WHEN v_is_free THEN 0 ELSE ROUND(GREATEST(0, COALESCE((v_item ->> 'discount')::numeric, 0)), 2) END;
    v_line_sub := CASE WHEN v_is_free THEN 0 ELSE ROUND(GREATEST(0, (v_unit_price - v_line_disc) * v_qty), 2) END;

    SELECT id, name, sku_code, distributor_price INTO v_prod
    FROM public.products WHERE id = (v_item ->> 'product_id')::uuid;

    INSERT INTO public.order_items (
      order_id, product_id, product_name, sku_code,
      purchase_cost, quantity, unit_price, discount, subtotal, total_price, price_tier
    )
    VALUES (
      p_order_id, v_prod.id, v_prod.name, v_prod.sku_code,
      COALESCE(v_prod.distributor_price, 0), v_qty, v_unit_price, v_line_disc, v_line_sub, v_line_sub,
      CASE WHEN v_is_free THEN 'Free' ELSE COALESCE(NULLIF(trim(COALESCE(v_item ->> 'price_tier', '')), ''), 'DP') END
    );
  END LOOP;

  -- Deduct new aggregated Delivered quantities cleanly across warehouses & log audit transaction
  IF v_next_status = 'Delivered' THEN
    FOR v_agg IN
      SELECT
        (elem ->> 'product_id')::uuid AS product_id,
        SUM(COALESCE((elem ->> 'quantity')::integer, 0))::integer AS total_qty
      FROM jsonb_array_elements(p_items) AS elem
      GROUP BY (elem ->> 'product_id')::uuid
      ORDER BY (elem ->> 'product_id')::uuid ASC
    LOOP
      IF v_agg.total_qty > 0 THEN
        SELECT id, COALESCE(stock_quantity, 0)::integer AS stock_quantity INTO v_prod
        FROM public.products WHERE id = v_agg.product_id;

        IF NOT EXISTS (SELECT 1 FROM public.inventory WHERE product_id = v_agg.product_id) THEN
          INSERT INTO public.inventory (product_id, warehouse, quantity, updated_at)
          VALUES (v_agg.product_id, 'Main', GREATEST(0, v_prod.stock_quantity), now())
          ON CONFLICT (product_id, warehouse) DO NOTHING;
        END IF;

        v_rem := v_agg.total_qty;
        FOR v_wh IN
          SELECT id, warehouse, GREATEST(0, COALESCE(quantity, 0))::integer AS qty
          FROM public.inventory
          WHERE product_id = v_agg.product_id AND COALESCE(quantity, 0) > 0
          ORDER BY CASE WHEN warehouse IN ('Main', 'Main Warehouse') THEN 0 ELSE 1 END, warehouse ASC
          FOR UPDATE
        LOOP
          EXIT WHEN v_rem <= 0;
          v_take := LEAST(v_rem, v_wh.qty);
          UPDATE public.inventory
          SET quantity = GREATEST(0, quantity - v_take), updated_at = now()
          WHERE id = v_wh.id;
          v_rem := v_rem - v_take;
        END LOOP;

        SELECT COALESCE(SUM(GREATEST(0, quantity)), 0)::integer INTO v_total_stock
        FROM public.inventory
        WHERE product_id = v_agg.product_id;

        UPDATE public.products
        SET stock_quantity = v_total_stock, updated_at = now()
        WHERE id = v_agg.product_id;

        INSERT INTO public.stock_transactions (
          product_id, change_quantity, quantity, transaction_type,
          reference_id, reference, reference_type, from_warehouse,
          transaction_date, performed_by, notes
        )
        VALUES (
          v_agg.product_id, -v_agg.total_qty, v_agg.total_qty, 'Stock Out',
          p_order_id, COALESCE(v_existing.order_number, p_order_id::text), 'order', 'Main',
          v_dhaka_today, v_actor_id,
          CASE WHEN v_existing.status = 'Delivered'
            THEN 'Delivered Order ' || COALESCE(v_existing.order_number, p_order_id::text) || ' edited (stock reconciled)'
            ELSE 'Auto-deducted for Delivered Order ' || COALESCE(v_existing.order_number, p_order_id::text)
          END
        );
      END IF;
    END LOOP;
  END IF;

  UPDATE public.orders
  SET customer_id = v_next_customer_id,
      order_date = COALESCE(NULLIF(trim(COALESCE(p_order ->> 'order_date', '')), '')::date, v_existing.order_date),
      delivery_date = COALESCE(NULLIF(trim(COALESCE(p_order ->> 'delivery_date', '')), '')::date, v_existing.delivery_date),
      status = v_next_status,
      subtotal = v_computed_subtotal,
      discount = v_order_discount,
      discount_amount = v_order_discount,
      total_amount = v_computed_total,
      net_amount = v_computed_total,
      paid_amount = v_paid_amount,
      due_amount = v_due_amount,
      payment_status = v_pay_status,
      notes = CASE WHEN p_order ? 'notes' THEN NULLIF(trim(COALESCE(p_order ->> 'notes', '')), '') ELSE v_existing.notes END,
      updated_at = now()
  WHERE id = p_order_id
  RETURNING * INTO v_updated;

  IF v_existing.customer_id IS DISTINCT FROM v_next_customer_id THEN
    v_old_signed_due := public.recalculate_customer_balance_internal(v_existing.customer_id);
  END IF;
  v_signed_due := public.recalculate_customer_balance_internal(v_next_customer_id);

  RETURN jsonb_build_object(
    'order', to_jsonb(v_updated),
    'customer_signed_due', v_signed_due,
    'customer_current_due', GREATEST(0, v_signed_due),
    'old_customer_signed_due', v_old_signed_due,
    'old_customer_current_due', CASE WHEN v_old_signed_due IS NOT NULL THEN GREATEST(0, v_old_signed_due) ELSE NULL END
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.update_order_with_items(uuid, jsonb, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.update_order_with_items(uuid, jsonb, jsonb) TO authenticated;

-- ----------------------------------------------------------------------------
-- 3. `public.transition_order_status_atomic`: ORD-05 + ORD-07 + INV-02
--    (keeps 2-arg call compatibility & ORD-03 permissions intact)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.transition_order_status_atomic(
  p_order_id uuid,
  p_new_status text,
  p_allow_negative_stock boolean
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_actor_id uuid;
  v_order public.orders%ROWTYPE;
  v_updated public.orders%ROWTYPE;
  v_new_status text := trim(COALESCE(p_new_status, ''));
  v_old_status text;
  v_allow_negative boolean := COALESCE(p_allow_negative_stock, false) AND public.is_super_admin();
  v_dhaka_today date := (now() AT TIME ZONE 'Asia/Dhaka')::date;
  v_item record;
  v_prod record;
  v_reserved_qty integer := 0;
  v_avail_stock integer := 0;
  v_rem integer := 0;
  v_wh record;
  v_take integer := 0;
  v_total_stock integer := 0;
  v_voided_ids uuid[] := ARRAY[]::uuid[];
  v_paid_sum numeric := 0;
  v_due numeric := 0;
  v_pay_status text;
  v_signed_due numeric := 0;
BEGIN
  IF (SELECT auth.uid()) IS NULL OR NOT public.is_active_staff() THEN
    RAISE EXCEPTION 'Unauthorized: active ERP staff session required' USING ERRCODE = '42501';
  END IF;

  IF v_new_status NOT IN ('Draft', 'Pending', 'Approved', 'Delivered', 'Cancelled') THEN
    RAISE EXCEPTION 'Invalid order status: %', v_new_status USING ERRCODE = '22023';
  END IF;

  v_actor_id := public.current_erp_user_id();

  SELECT * INTO v_order
  FROM public.orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Order not found' USING ERRCODE = 'P0002';
  END IF;

  v_old_status := COALESCE(v_order.status, 'Draft');

  IF NOT public.is_manager_or_admin() THEN
    IF (v_order.sales_rep_id IS DISTINCT FROM v_actor_id AND v_order.sales_officer_id IS DISTINCT FROM v_actor_id)
       OR v_old_status NOT IN ('Draft', 'Pending')
       OR v_new_status NOT IN ('Draft', 'Pending') THEN
      RAISE EXCEPTION 'Forbidden: only Managers or Super Admins may transition this order status' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF v_old_status = v_new_status THEN
    RETURN jsonb_build_object(
      'order', to_jsonb(v_order),
      'voided_collection_ids', to_jsonb(v_voided_ids),
      'customer_signed_due', COALESCE((SELECT current_due FROM public.customers WHERE id = v_order.customer_id), 0),
      'customer_current_due', COALESCE((SELECT current_due FROM public.customers WHERE id = v_order.customer_id), 0)
    );
  END IF;

  IF v_new_status = 'Cancelled' AND private.has_order_locked_collections(p_order_id) THEN
    RAISE EXCEPTION 'Cannot cancel order: one or more linked collections are locked in a submitted or verified cash handover.'
      USING ERRCODE = '42501';
  END IF;

  -- Stock check whenever entering Pending, Approved, or Delivered (unless explicit Super Admin override)
  IF NOT v_allow_negative
     AND v_new_status IN ('Pending', 'Approved', 'Delivered')
     AND (v_old_status IN ('Draft', 'Cancelled') OR v_new_status IN ('Approved', 'Delivered')) THEN
    FOR v_item IN
      SELECT product_id, SUM(GREATEST(0, COALESCE(quantity, 0)))::integer AS req_qty
      FROM public.order_items
      WHERE order_id = p_order_id AND product_id IS NOT NULL
      GROUP BY product_id
      ORDER BY product_id ASC
    LOOP
      IF v_item.req_qty <= 0 THEN CONTINUE; END IF;
      SELECT id, name, COALESCE(stock_quantity, 0)::integer AS stock_quantity
      INTO v_prod
      FROM public.products
      WHERE id = v_item.product_id
      FOR UPDATE;

      IF FOUND THEN
        SELECT COALESCE(SUM(GREATEST(0, COALESCE(oi.quantity, 0))), 0)::integer
        INTO v_reserved_qty
        FROM public.order_items oi
        JOIN public.orders o ON o.id = oi.order_id
        WHERE oi.product_id = v_item.product_id
          AND o.id <> p_order_id
          AND o.status IN ('Pending', 'Approved');

        v_avail_stock := GREATEST(0, v_prod.stock_quantity - v_reserved_qty);
        IF v_avail_stock < v_item.req_qty THEN
          RAISE EXCEPTION 'Insufficient available stock for "%": available %, required % (reserved by other pending/approved orders: %)',
            v_prod.name, v_avail_stock, v_item.req_qty, v_reserved_qty
            USING ERRCODE = '22023';
        END IF;
      END IF;
    END LOOP;
  END IF;

  -- Entering Delivered: deduct physical warehouse stock for ALL items (including free/bonus) & log Stock Out
  IF v_old_status <> 'Delivered' AND v_new_status = 'Delivered' THEN
    FOR v_item IN
      SELECT product_id, SUM(GREATEST(0, COALESCE(quantity, 0)))::integer AS req_qty
      FROM public.order_items
      WHERE order_id = p_order_id AND product_id IS NOT NULL
      GROUP BY product_id
      ORDER BY product_id ASC
    LOOP
      IF v_item.req_qty > 0 THEN
        SELECT id, name, COALESCE(stock_quantity, 0)::integer AS stock_quantity
        INTO v_prod
        FROM public.products
        WHERE id = v_item.product_id
        FOR UPDATE;

        IF NOT FOUND THEN CONTINUE; END IF;

        IF NOT v_allow_negative AND v_prod.stock_quantity < v_item.req_qty THEN
          RAISE EXCEPTION 'Insufficient physical stock for "%": in stock %, required %',
            v_prod.name, v_prod.stock_quantity, v_item.req_qty
            USING ERRCODE = '22023';
        END IF;

        IF NOT EXISTS (SELECT 1 FROM public.inventory WHERE product_id = v_item.product_id) THEN
          INSERT INTO public.inventory (product_id, warehouse, quantity, updated_at)
          VALUES (v_item.product_id, 'Main', GREATEST(0, v_prod.stock_quantity), now())
          ON CONFLICT (product_id, warehouse) DO NOTHING;
        END IF;

        v_rem := v_item.req_qty;
        FOR v_wh IN
          SELECT id, warehouse, GREATEST(0, COALESCE(quantity, 0))::integer AS qty
          FROM public.inventory
          WHERE product_id = v_item.product_id AND COALESCE(quantity, 0) > 0
          ORDER BY CASE WHEN warehouse IN ('Main', 'Main Warehouse') THEN 0 ELSE 1 END, warehouse ASC
          FOR UPDATE
        LOOP
          EXIT WHEN v_rem <= 0;
          v_take := LEAST(v_rem, v_wh.qty);
          UPDATE public.inventory
          SET quantity = GREATEST(0, quantity - v_take), updated_at = now()
          WHERE id = v_wh.id;
          v_rem := v_rem - v_take;
        END LOOP;

        SELECT COALESCE(SUM(GREATEST(0, quantity)), 0)::integer INTO v_total_stock
        FROM public.inventory
        WHERE product_id = v_item.product_id;

        UPDATE public.products
        SET stock_quantity = v_total_stock, updated_at = now()
        WHERE id = v_item.product_id;

        INSERT INTO public.stock_transactions (
          product_id, change_quantity, quantity, transaction_type,
          reference_id, reference, reference_type, from_warehouse,
          transaction_date, performed_by, notes
        )
        VALUES (
          v_item.product_id, -v_item.req_qty, v_item.req_qty, 'Stock Out',
          p_order_id, COALESCE(v_order.order_number, p_order_id::text), 'order', 'Main',
          v_dhaka_today, v_actor_id,
          'Auto-deducted for Delivered Order ' || COALESCE(v_order.order_number, p_order_id::text)
        );
      END IF;
    END LOOP;
  END IF;

  -- Leaving Delivered (e.g. Cancelled or Reverted): restore inventory cleanly & log Stock In
  IF v_old_status = 'Delivered' AND v_new_status <> 'Delivered' THEN
    FOR v_item IN
      SELECT product_id, SUM(GREATEST(0, COALESCE(quantity, 0)))::integer AS req_qty
      FROM public.order_items
      WHERE order_id = p_order_id AND product_id IS NOT NULL
      GROUP BY product_id
      ORDER BY product_id ASC
    LOOP
      IF v_item.req_qty > 0 THEN
        PERFORM 1 FROM public.products WHERE id = v_item.product_id FOR UPDATE;
        IF NOT FOUND THEN CONTINUE; END IF;

        IF NOT EXISTS (SELECT 1 FROM public.inventory WHERE product_id = v_item.product_id) THEN
          INSERT INTO public.inventory (product_id, warehouse, quantity, updated_at)
          SELECT id, 'Main', GREATEST(0, COALESCE(stock_quantity, 0)), now()
          FROM public.products WHERE id = v_item.product_id
          ON CONFLICT (product_id, warehouse) DO NOTHING;
        END IF;

        INSERT INTO public.inventory (product_id, warehouse, quantity, updated_at)
        VALUES (v_item.product_id, 'Main', v_item.req_qty, now())
        ON CONFLICT (product_id, warehouse) DO UPDATE
          SET quantity = GREATEST(0, public.inventory.quantity) + v_item.req_qty,
              updated_at = now();

        SELECT COALESCE(SUM(GREATEST(0, quantity)), 0)::integer INTO v_total_stock
        FROM public.inventory
        WHERE product_id = v_item.product_id;

        UPDATE public.products
        SET stock_quantity = v_total_stock, updated_at = now()
        WHERE id = v_item.product_id;

        INSERT INTO public.stock_transactions (
          product_id, change_quantity, quantity, transaction_type,
          reference_id, reference, reference_type, to_warehouse,
          transaction_date, performed_by, notes
        )
        VALUES (
          v_item.product_id, v_item.req_qty, v_item.req_qty, 'Stock In',
          p_order_id, COALESCE(v_order.order_number, p_order_id::text), 'order_reversal', 'Main',
          v_dhaka_today, v_actor_id,
          'Stock restored — Order ' || COALESCE(v_order.order_number, p_order_id::text) || ' changed from Delivered to ' || v_new_status
        );
      END IF;
    END LOOP;
  END IF;

  -- Payment & collection consistency
  IF v_new_status = 'Cancelled' THEN
    WITH deleted_cols AS (
      DELETE FROM public.collections
      WHERE order_id = p_order_id
      RETURNING id
    )
    SELECT COALESCE(array_agg(id), ARRAY[]::uuid[]) INTO v_voided_ids FROM deleted_cols;

    UPDATE public.orders
    SET status = 'Cancelled',
        paid_amount = 0,
        due_amount = 0,
        payment_status = 'Unpaid',
        updated_at = now()
    WHERE id = p_order_id
    RETURNING * INTO v_updated;
  ELSIF v_old_status = 'Cancelled' THEN
    SELECT COALESCE(SUM(COALESCE(amount, 0) + COALESCE(settlement_discount, 0)), 0)
    INTO v_paid_sum
    FROM public.collections
    WHERE order_id = p_order_id;

    v_paid_sum := ROUND(LEAST(COALESCE(v_order.total_amount, 0), GREATEST(0, v_paid_sum)), 2);
    v_due := ROUND(GREATEST(0, COALESCE(v_order.total_amount, 0) - v_paid_sum), 2);
    v_pay_status := CASE
      WHEN v_due <= 0.01 AND COALESCE(v_order.total_amount, 0) > 0 THEN 'Paid'
      WHEN v_paid_sum > 0.01 THEN 'Partial'
      ELSE 'Unpaid'
    END;

    UPDATE public.orders
    SET status = v_new_status,
        paid_amount = v_paid_sum,
        due_amount = v_due,
        payment_status = v_pay_status,
        updated_at = now()
    WHERE id = p_order_id
    RETURNING * INTO v_updated;
  ELSE
    UPDATE public.orders
    SET status = v_new_status,
        due_amount = ROUND(GREATEST(0, COALESCE(total_amount, 0) - COALESCE(paid_amount, 0)), 2),
        updated_at = now()
    WHERE id = p_order_id
    RETURNING * INTO v_updated;
  END IF;

  IF v_order.customer_id IS NOT NULL THEN
    v_signed_due := public.recalculate_customer_balance_internal(v_order.customer_id);
  END IF;

  RETURN jsonb_build_object(
    'order', to_jsonb(v_updated),
    'voided_collection_ids', to_jsonb(v_voided_ids),
    'customer_signed_due', v_signed_due,
    'customer_current_due', GREATEST(0, v_signed_due)
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.transition_order_status_atomic(
  p_order_id uuid,
  p_new_status text
)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
  SELECT public.transition_order_status_atomic(p_order_id, p_new_status, false);
$$;

REVOKE ALL ON FUNCTION public.transition_order_status_atomic(uuid, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.transition_order_status_atomic(uuid, text, boolean) TO authenticated;
REVOKE ALL ON FUNCTION public.transition_order_status_atomic(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.transition_order_status_atomic(uuid, text) TO authenticated;

-- ----------------------------------------------------------------------------
-- 4. `public.record_collection`: PAY-03/04/05/07 + ORD-09
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.record_collection(
  p_customer_id uuid,
  p_order_id uuid,
  p_amount numeric,
  p_payment_method text,
  p_collection_date date,
  p_collected_by uuid,
  p_notes text DEFAULT NULL::text,
  p_collection_number text DEFAULT NULL::text,
  p_settlement_discount numeric DEFAULT 0,
  p_settlement_reason text DEFAULT NULL::text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_actor_id uuid;
  v_col_num text;
  v_method text;
  v_dhaka_today date := (now() AT TIME ZONE 'Asia/Dhaka')::date;
  v_settlement numeric := ROUND(GREATEST(0, COALESCE(p_settlement_discount, 0)), 2);
  v_amount numeric := ROUND(COALESCE(p_amount, 0), 2);
  v_credit numeric;
  v_order_row record;
  v_order_remaining numeric;
  v_new_paid numeric := NULL;
  v_new_due numeric := NULL;
  v_pay_status text := NULL;
  v_col_row public.collections%ROWTYPE;
  v_signed_due numeric;
BEGIN
  IF (SELECT auth.uid()) IS NULL OR NOT public.is_active_staff() THEN
    RAISE EXCEPTION 'Unauthorized: active ERP staff session required' USING ERRCODE = '42501';
  END IF;

  IF v_amount <= 0 THEN
    RAISE EXCEPTION 'Collection amount must be greater than zero' USING ERRCODE = '22023';
  END IF;

  IF COALESCE(p_settlement_discount, 0) < 0 THEN
    RAISE EXCEPTION 'Settlement discount cannot be negative' USING ERRCODE = '22023';
  END IF;

  IF v_settlement > 0 AND NOT public.is_financial_auditor() THEN
    RAISE EXCEPTION 'Forbidden: only Managers, Accountants, or Super Admins may grant settlement discounts' USING ERRCODE = '42501';
  END IF;

  -- [PAY-07] Idempotency guard against duplicate rapid retry with same collection_number
  IF NULLIF(trim(COALESCE(p_collection_number, '')), '') IS NOT NULL THEN
    SELECT * INTO v_col_row
    FROM public.collections
    WHERE upper(trim(collection_number)) = upper(trim(p_collection_number))
      AND customer_id = p_customer_id
      AND amount = v_amount
      AND created_at >= now() - interval '10 minutes'
    LIMIT 1;
    IF FOUND THEN
      SELECT COALESCE(current_due, 0) INTO v_signed_due FROM public.customers WHERE id = p_customer_id;
      RETURN jsonb_build_object(
        'collection', to_jsonb(v_col_row),
        'customer_signed_due', COALESCE(v_signed_due, 0),
        'customer_current_due', GREATEST(0, COALESCE(v_signed_due, 0)),
        'idempotent_replay', true
      );
    END IF;
  END IF;

  v_actor_id := COALESCE(
    CASE WHEN public.is_manager_or_admin() THEN p_collected_by ELSE NULL END,
    public.current_erp_user_id()
  );

  PERFORM 1 FROM public.customers WHERE id = p_customer_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Customer not found' USING ERRCODE = 'P0002';
  END IF;

  v_credit := ROUND(v_amount + v_settlement, 2);

  IF p_order_id IS NOT NULL THEN
    SELECT id, order_number, customer_id, total_amount, paid_amount, due_amount, status
    INTO v_order_row
    FROM public.orders
    WHERE id = p_order_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Linked order not found' USING ERRCODE = 'P0002';
    END IF;
    IF v_order_row.customer_id <> p_customer_id THEN
      RAISE EXCEPTION 'Order does not belong to the specified customer' USING ERRCODE = '22023';
    END IF;
    IF lower(trim(COALESCE(v_order_row.status, ''))) IN ('cancelled', 'canceled', 'draft', 'rejected') THEN
      RAISE EXCEPTION 'Cannot link a collection to a % order', v_order_row.status USING ERRCODE = '22023';
    END IF;

    -- [PAY-03] Prevent over-collection against a specific invoice beyond its remaining due
    v_order_remaining := ROUND(GREATEST(0, COALESCE(v_order_row.total_amount, 0) - COALESCE(v_order_row.paid_amount, 0)), 2);
    IF v_credit > v_order_remaining + 0.01 THEN
      RAISE EXCEPTION 'Collection total (%) exceeds remaining due (%) on order %. Leave Order unselected to record excess as unallocated Customer Advance.',
        v_credit, v_order_remaining, COALESCE(v_order_row.order_number, p_order_id::text)
        USING ERRCODE = '22023';
    END IF;
  END IF;

  v_col_num := COALESCE(
    NULLIF(trim(COALESCE(p_collection_number, '')), ''),
    'COL-' || to_char(v_dhaka_today, 'YYYYMMDD') || '-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 6))
  );
  v_method := private.normalize_payment_method_sql(p_payment_method);

  INSERT INTO public.collections (
    collection_number, customer_id, order_id, amount,
    settlement_discount, settlement_reason, payment_method,
    collection_date, collected_by, sales_officer_id, notes
  )
  VALUES (
    v_col_num, p_customer_id, p_order_id, v_amount,
    v_settlement, NULLIF(trim(COALESCE(p_settlement_reason, '')), ''),
    v_method,
    COALESCE(p_collection_date, v_dhaka_today),
    v_actor_id, v_actor_id, NULLIF(trim(COALESCE(p_notes, '')), '')
  )
  RETURNING * INTO v_col_row;

  IF p_order_id IS NOT NULL THEN
    v_new_paid := ROUND(LEAST(COALESCE(v_order_row.total_amount, 0), COALESCE(v_order_row.paid_amount, 0) + v_credit), 2);
    v_new_due := ROUND(GREATEST(0, COALESCE(v_order_row.total_amount, 0) - v_new_paid), 2);
    v_pay_status := CASE
      WHEN v_new_due <= 0.01 AND COALESCE(v_order_row.total_amount, 0) > 0 THEN 'Paid'
      WHEN v_new_paid > 0.01 THEN 'Partial'
      ELSE 'Unpaid'
    END;

    UPDATE public.orders
    SET paid_amount = v_new_paid,
        due_amount = v_new_due,
        payment_status = v_pay_status,
        updated_at = now()
    WHERE id = p_order_id;
  END IF;

  v_signed_due := public.recalculate_customer_balance_internal(p_customer_id);

  RETURN jsonb_build_object(
    'collection', to_jsonb(v_col_row),
    'order_id', p_order_id,
    'order_paid_amount', v_new_paid,
    'order_due_amount', v_new_due,
    'order_payment_status', v_pay_status,
    'customer_signed_due', v_signed_due,
    'customer_current_due', GREATEST(0, v_signed_due)
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.record_collection(uuid, uuid, numeric, text, date, uuid, text, text, numeric, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.record_collection(uuid, uuid, numeric, text, date, uuid, text, text, numeric, text) TO authenticated;

-- ----------------------------------------------------------------------------
-- 5. `public.update_collection_atomic`: PAY-01 + PAY-03 + PAY-04 + PAY-05
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.update_collection_atomic(
  p_collection_id uuid,
  p_payload jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_actor_id uuid;
  v_old public.collections%ROWTYPE;
  v_new public.collections%ROWTYPE;
  v_next_customer_id uuid;
  v_next_order_id uuid;
  v_next_amount numeric;
  v_next_settlement numeric;
  v_next_settlement_reason text;
  v_next_method text;
  v_dhaka_today date := (now() AT TIME ZONE 'Asia/Dhaka')::date;
  v_next_date date;
  v_next_notes text;
  v_old_credit numeric;
  v_new_credit numeric;
  v_ord public.orders%ROWTYPE;
  v_ord_remaining numeric;
  v_ord_paid numeric := NULL;
  v_ord_due numeric := NULL;
  v_ord_status text := NULL;
  v_signed_due numeric := 0;
  v_old_signed_due numeric := NULL;
BEGIN
  IF (SELECT auth.uid()) IS NULL OR NOT public.is_active_staff() THEN
    RAISE EXCEPTION 'Unauthorized: active ERP staff session required' USING ERRCODE = '42501';
  END IF;

  v_actor_id := public.current_erp_user_id();

  SELECT * INTO v_old
  FROM public.collections
  WHERE id = p_collection_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Collection not found' USING ERRCODE = 'P0002';
  END IF;

  IF NOT public.is_manager_or_admin()
     AND v_old.collected_by IS DISTINCT FROM v_actor_id
     AND v_old.sales_officer_id IS DISTINCT FROM v_actor_id THEN
    RAISE EXCEPTION 'Forbidden: you do not have permission to edit this collection' USING ERRCODE = '42501';
  END IF;

  IF private.is_collection_locked_in_handover(p_collection_id) THEN
    RAISE EXCEPTION 'Cannot edit a collection that is locked in a submitted or verified cash handover.'
      USING ERRCODE = '42501';
  END IF;

  v_next_customer_id := COALESCE(NULLIF(trim(COALESCE(p_payload ->> 'customer_id', '')), '')::uuid, v_old.customer_id);
  v_next_order_id := CASE
    WHEN p_payload ? 'order_id' THEN NULLIF(trim(COALESCE(p_payload ->> 'order_id', '')), '')::uuid
    ELSE v_old.order_id
  END;
  v_next_amount := ROUND(COALESCE((p_payload ->> 'amount')::numeric, v_old.amount), 2);
  v_next_settlement := ROUND(GREATEST(0, COALESCE((p_payload ->> 'settlement_discount')::numeric, COALESCE(v_old.settlement_discount, 0))), 2);
  v_next_settlement_reason := CASE
    WHEN p_payload ? 'settlement_reason' THEN NULLIF(trim(COALESCE(p_payload ->> 'settlement_reason', '')), '')
    ELSE v_old.settlement_reason
  END;
  v_next_method := private.normalize_payment_method_sql(COALESCE(NULLIF(trim(COALESCE(p_payload ->> 'payment_method', '')), ''), v_old.payment_method, 'Cash'));
  v_next_date := COALESCE(NULLIF(trim(COALESCE(p_payload ->> 'collection_date', '')), '')::date, v_old.collection_date, v_dhaka_today);
  v_next_notes := CASE
    WHEN p_payload ? 'notes' THEN NULLIF(trim(COALESCE(p_payload ->> 'notes', '')), '')
    ELSE v_old.notes
  END;

  IF v_next_amount <= 0 THEN
    RAISE EXCEPTION 'Collection amount must be greater than 0' USING ERRCODE = '22023';
  END IF;

  IF v_next_settlement <> COALESCE(v_old.settlement_discount, 0) AND v_next_settlement > 0 AND NOT public.is_financial_auditor() THEN
    RAISE EXCEPTION 'Forbidden: only Managers, Accountants, or Super Admins may set settlement discounts' USING ERRCODE = '42501';
  END IF;

  v_old_credit := ROUND(COALESCE(v_old.amount, 0) + COALESCE(v_old.settlement_discount, 0), 2);
  v_new_credit := ROUND(v_next_amount + v_next_settlement, 2);

  -- Reverse old order credit first
  IF v_old.order_id IS NOT NULL THEN
    SELECT * INTO v_ord FROM public.orders WHERE id = v_old.order_id FOR UPDATE;
    IF FOUND THEN
      v_ord_paid := ROUND(GREATEST(0, COALESCE(v_ord.paid_amount, 0) - v_old_credit), 2);
      v_ord_due := ROUND(GREATEST(0, COALESCE(v_ord.total_amount, 0) - v_ord_paid), 2);
      v_ord_status := CASE
        WHEN v_ord_due <= 0.01 AND COALESCE(v_ord.total_amount, 0) > 0 THEN 'Paid'
        WHEN v_ord_paid > 0.01 THEN 'Partial'
        ELSE 'Unpaid'
      END;
      UPDATE public.orders
      SET paid_amount = v_ord_paid,
          due_amount = v_ord_due,
          payment_status = v_ord_status,
          updated_at = now()
      WHERE id = v_ord.id;
    END IF;
  END IF;

  -- Apply new order credit (enforcing PAY-03 over-collection check!)
  IF v_next_order_id IS NOT NULL THEN
    SELECT * INTO v_ord FROM public.orders WHERE id = v_next_order_id FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Linked order not found' USING ERRCODE = 'P0002';
    END IF;
    IF v_ord.customer_id IS DISTINCT FROM v_next_customer_id THEN
      RAISE EXCEPTION 'Selected order does not belong to the selected customer' USING ERRCODE = '22023';
    END IF;
    IF lower(trim(COALESCE(v_ord.status, ''))) IN ('cancelled', 'canceled', 'draft', 'rejected') THEN
      RAISE EXCEPTION 'Cannot link a collection to a % order', v_ord.status USING ERRCODE = '22023';
    END IF;

    v_ord_remaining := ROUND(GREATEST(0, COALESCE(v_ord.total_amount, 0) - COALESCE(v_ord.paid_amount, 0)), 2);
    IF v_new_credit > v_ord_remaining + 0.01 THEN
      RAISE EXCEPTION 'Collection total (%) exceeds remaining due (%) on order %. Unlink the order to record excess as Customer Advance.',
        v_new_credit, v_ord_remaining, COALESCE(v_ord.order_number, v_next_order_id::text)
        USING ERRCODE = '22023';
    END IF;

    v_ord_paid := ROUND(LEAST(COALESCE(v_ord.total_amount, 0), COALESCE(v_ord.paid_amount, 0) + v_new_credit), 2);
    v_ord_due := ROUND(GREATEST(0, COALESCE(v_ord.total_amount, 0) - v_ord_paid), 2);
    v_ord_status := CASE
      WHEN v_ord_due <= 0.01 AND COALESCE(v_ord.total_amount, 0) > 0 THEN 'Paid'
      WHEN v_ord_paid > 0.01 THEN 'Partial'
      ELSE 'Unpaid'
    END;
    UPDATE public.orders
    SET paid_amount = v_ord_paid,
        due_amount = v_ord_due,
        payment_status = v_ord_status,
        updated_at = now()
    WHERE id = v_ord.id;
  END IF;

  UPDATE public.collections
  SET customer_id = v_next_customer_id,
      order_id = v_next_order_id,
      amount = v_next_amount,
      settlement_discount = v_next_settlement,
      settlement_reason = v_next_settlement_reason,
      payment_method = v_next_method,
      collection_date = v_next_date,
      notes = v_next_notes,
      updated_at = now()
  WHERE id = p_collection_id
  RETURNING * INTO v_new;

  IF v_old.customer_id IS NOT NULL AND v_old.customer_id IS DISTINCT FROM v_next_customer_id THEN
    v_old_signed_due := public.recalculate_customer_balance_internal(v_old.customer_id);
  END IF;
  IF v_next_customer_id IS NOT NULL THEN
    v_signed_due := public.recalculate_customer_balance_internal(v_next_customer_id);
  END IF;

  RETURN jsonb_build_object(
    'collection', to_jsonb(v_new),
    'order_id', v_next_order_id,
    'order_paid_amount', v_ord_paid,
    'order_due_amount', v_ord_due,
    'order_payment_status', v_ord_status,
    'customer_signed_due', v_signed_due,
    'customer_current_due', GREATEST(0, v_signed_due),
    'old_customer_signed_due', COALESCE(v_old_signed_due, 0),
    'old_customer_current_due', CASE WHEN v_old_signed_due IS NOT NULL THEN GREATEST(0, v_old_signed_due) ELSE NULL END
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.update_collection_atomic(uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.update_collection_atomic(uuid, jsonb) TO authenticated;

-- ----------------------------------------------------------------------------
-- 6. `public.create_purchase_invoice_atomic`: PROC-01 idempotency + INV-04 guard
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.create_purchase_invoice_atomic(p_invoice jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_actor_id uuid;
  v_inv_id uuid;
  v_supplier_id uuid;
  v_supplier_name text;
  v_inv_num text;
  v_chalan_num text;
  v_dhaka_today date := (now() AT TIME ZONE 'Asia/Dhaka')::date;
  v_inv_date date;
  v_wh text;
  v_items jsonb;
  v_item record;
  v_prod record;
  v_computed_total numeric := 0;
  v_paid numeric := 0;
  v_due numeric := 0;
  v_pay_status text;
  v_inv_row public.purchase_invoices%ROWTYPE;
  v_pay_row public.supplier_payments%ROWTYPE;
  v_pay_num text;
  v_pay_method text;
  v_total_stock integer := 0;
  v_sup_payable numeric := 0;
BEGIN
  IF (SELECT auth.uid()) IS NULL OR NOT public.is_financial_auditor() THEN
    RAISE EXCEPTION 'Forbidden: only Managers, Accountants, or Super Admins may record purchase invoices' USING ERRCODE = '42501';
  END IF;

  v_actor_id := public.current_erp_user_id();
  v_supplier_id := NULLIF(trim(COALESCE(p_invoice ->> 'supplier_id', '')), '')::uuid;
  IF v_supplier_id IS NULL THEN
    RAISE EXCEPTION 'supplier_id is required' USING ERRCODE = '22023';
  END IF;

  SELECT name INTO v_supplier_name FROM public.suppliers WHERE id = v_supplier_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Supplier not found' USING ERRCODE = 'P0002';
  END IF;

  v_items := p_invoice -> 'items';
  IF v_items IS NULL OR jsonb_typeof(v_items) <> 'array' OR jsonb_array_length(v_items) = 0 THEN
    RAISE EXCEPTION 'Purchase invoice must contain at least one item' USING ERRCODE = '22023';
  END IF;

  v_inv_id := COALESCE(NULLIF(trim(COALESCE(p_invoice ->> 'id', '')), '')::uuid, gen_random_uuid());
  v_inv_num := COALESCE(
    NULLIF(trim(COALESCE(p_invoice ->> 'invoice_number', '')), ''),
    'CH-' || to_char(v_dhaka_today, 'YYYYMMDD') || '-' || upper(substr(replace(v_inv_id::text, '-', ''), 1, 6))
  );
  v_chalan_num := COALESCE(NULLIF(trim(COALESCE(p_invoice ->> 'chalan_number', '')), ''), v_inv_num);

  -- [PROC-01] Idempotency guard: prevent duplicate stock increments & Stock In rows on retry
  SELECT * INTO v_inv_row
  FROM public.purchase_invoices
  WHERE id = v_inv_id
     OR upper(trim(invoice_number)) = upper(trim(v_inv_num))
  FOR UPDATE
  LIMIT 1;

  IF FOUND THEN
    SELECT * INTO v_pay_row
    FROM public.supplier_payments
    WHERE invoice_id = v_inv_row.id OR chalan_id = v_inv_row.id
    ORDER BY created_at ASC
    LIMIT 1;
    SELECT COALESCE(current_payable, 0) INTO v_sup_payable FROM public.suppliers WHERE id = v_inv_row.supplier_id;
    RETURN jsonb_build_object(
      'invoice', to_jsonb(v_inv_row),
      'payment', CASE WHEN v_pay_row.id IS NOT NULL THEN to_jsonb(v_pay_row) ELSE NULL END,
      'supplier_payable', COALESCE(v_sup_payable, 0),
      'idempotent_replay', true
    );
  END IF;

  v_inv_date := COALESCE(NULLIF(trim(COALESCE(p_invoice ->> 'invoice_date', '')), '')::date, v_dhaka_today);
  v_wh := COALESCE(NULLIF(trim(COALESCE(p_invoice ->> 'warehouse', '')), ''), 'Main');
  IF v_wh = 'Main Warehouse' THEN v_wh := 'Main'; END IF;

  -- Validate every line item strictly
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(v_items) AS elem
    WHERE COALESCE((elem ->> 'quantity')::numeric, 0) <= 0
       OR COALESCE((elem ->> 'unit_cost')::numeric, (elem ->> 'purchase_rate')::numeric, (elem ->> 'unit_price')::numeric, 0) < 0
  ) THEN
    RAISE EXCEPTION 'Every purchase line item must have quantity > 0 and non-negative purchase rate' USING ERRCODE = '22023';
  END IF;

  SELECT COALESCE(SUM(
    ROUND(
      GREATEST(0, COALESCE((elem ->> 'quantity')::numeric, 0)) *
      GREATEST(0, COALESCE((elem ->> 'unit_cost')::numeric, (elem ->> 'purchase_rate')::numeric, (elem ->> 'unit_price')::numeric, 0)),
      2
    )
  ), 0)
  INTO v_computed_total
  FROM jsonb_array_elements(v_items) AS elem;

  IF v_computed_total <= 0 THEN
    v_computed_total := ROUND(GREATEST(0, COALESCE((p_invoice ->> 'total_amount')::numeric, 0)), 2);
  END IF;

  v_paid := ROUND(GREATEST(0, LEAST(v_computed_total, COALESCE((p_invoice ->> 'paid_amount')::numeric, 0))), 2);
  v_due := ROUND(GREATEST(0, v_computed_total - v_paid), 2);
  v_pay_status := CASE
    WHEN v_due <= 0.01 AND v_computed_total > 0 THEN 'Paid'
    WHEN v_paid > 0.01 THEN 'Partial'
    ELSE 'Unpaid'
  END;

  -- Lock & validate all products first (blocks inactive products)
  FOR v_item IN
    SELECT
      (elem ->> 'product_id')::uuid AS product_id,
      SUM(GREATEST(0, ROUND(COALESCE((elem ->> 'quantity')::numeric, 0))))::integer AS qty
    FROM jsonb_array_elements(v_items) AS elem
    WHERE NULLIF(trim(COALESCE(elem ->> 'product_id', '')), '') IS NOT NULL
    GROUP BY (elem ->> 'product_id')::uuid
    ORDER BY (elem ->> 'product_id')::uuid ASC
  LOOP
    SELECT id, name, is_active INTO v_prod FROM public.products WHERE id = v_item.product_id FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Product % not found', v_item.product_id USING ERRCODE = 'P0002';
    END IF;
    IF v_prod.is_active IS FALSE OR trim(COALESCE(v_prod.name, '')) = '[Deleted Product]' THEN
      RAISE EXCEPTION 'Product "%" is inactive or archived and cannot be procured', v_prod.name USING ERRCODE = '22023';
    END IF;
  END LOOP;

  INSERT INTO public.purchase_invoices (
    id, invoice_number, chalan_number, supplier_id, supplier_name,
    invoice_date, warehouse, total_amount, paid_amount, due_amount,
    payment_status, status, items, notes, updated_at
  )
  VALUES (
    v_inv_id, v_inv_num, v_chalan_num, v_supplier_id,
    COALESCE(NULLIF(trim(COALESCE(p_invoice ->> 'supplier_name', '')), ''), v_supplier_name),
    v_inv_date, v_wh, v_computed_total, v_paid, v_due,
    v_pay_status, v_pay_status, v_items,
    NULLIF(trim(COALESCE(p_invoice ->> 'notes', '')), ''), now()
  )
  RETURNING * INTO v_inv_row;

  -- Apply Stock In atomically in deterministic product_id order (1 aggregated Stock In per SKU)
  FOR v_item IN
    SELECT
      (elem ->> 'product_id')::uuid AS product_id,
      SUM(GREATEST(0, ROUND(COALESCE((elem ->> 'quantity')::numeric, 0))))::integer AS qty
    FROM jsonb_array_elements(v_items) AS elem
    WHERE NULLIF(trim(COALESCE(elem ->> 'product_id', '')), '') IS NOT NULL
    GROUP BY (elem ->> 'product_id')::uuid
    ORDER BY (elem ->> 'product_id')::uuid ASC
  LOOP
    IF v_item.qty > 0 THEN
      IF NOT EXISTS (SELECT 1 FROM public.inventory WHERE product_id = v_item.product_id) THEN
        INSERT INTO public.inventory (product_id, warehouse, quantity, updated_at)
        SELECT id, 'Main', GREATEST(0, COALESCE(stock_quantity, 0)), now()
        FROM public.products WHERE id = v_item.product_id
        ON CONFLICT (product_id, warehouse) DO NOTHING;
      END IF;

      INSERT INTO public.inventory (product_id, warehouse, quantity, updated_at)
      VALUES (v_item.product_id, v_wh, v_item.qty, now())
      ON CONFLICT (product_id, warehouse) DO UPDATE
        SET quantity = GREATEST(0, public.inventory.quantity) + v_item.qty,
            updated_at = now();

      SELECT COALESCE(SUM(GREATEST(0, quantity)), 0)::integer INTO v_total_stock
      FROM public.inventory
      WHERE product_id = v_item.product_id;

      UPDATE public.products
      SET stock_quantity = v_total_stock, updated_at = now()
      WHERE id = v_item.product_id;

      INSERT INTO public.stock_transactions (
        product_id, change_quantity, quantity, transaction_type,
        reference_id, reference, reference_type, to_warehouse,
        transaction_date, performed_by, notes
      )
      VALUES (
        v_item.product_id, v_item.qty, v_item.qty, 'Stock In',
        v_inv_id, v_inv_num, 'purchase_invoice', v_wh,
        v_inv_date, v_actor_id,
        'Stock received via Purchase Chalan ' || v_inv_num || ' (' || v_supplier_name || ')'
      );
    END IF;
  END LOOP;

  IF v_paid > 0 THEN
    v_pay_num := COALESCE(NULLIF(trim(COALESCE(p_invoice ->> 'payment_number', '')), ''), 'PAY-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 6)));
    v_pay_method := COALESCE(NULLIF(trim(COALESCE(p_invoice ->> 'payment_method', '')), ''), 'cash');

    INSERT INTO public.supplier_payments (
      payment_number, reference_no, supplier_id, supplier_name,
      payment_date, amount, payment_method, payment_type, payment_mode,
      invoice_id, chalan_id, notes
    )
    VALUES (
      v_pay_num, v_pay_num, v_supplier_id, v_supplier_name,
      v_inv_date, v_paid, v_pay_method, 'Payment',
      COALESCE(NULLIF(trim(COALESCE(p_invoice ->> 'payment_mode', '')), ''), 'Cash'),
      v_inv_id, v_inv_id,
      'Immediate payment against Chalan ' || v_inv_num
    )
    RETURNING * INTO v_pay_row;

    INSERT INTO public.expenses (
      category, description, amount, expense_date, recorded_by, user_id, notes
    )
    VALUES (
      'Supplier Payment',
      'Supplier Payment to ' || v_supplier_name || ' (' || v_pay_num || ')',
      v_paid, v_inv_date, v_actor_id, v_actor_id,
      '[SPAY_ID:' || v_pay_row.id::text || '] Immediate payment against Chalan ' || v_inv_num
    );
  END IF;

  v_sup_payable := public.recalculate_supplier_payable_internal(v_supplier_id);

  RETURN jsonb_build_object(
    'invoice', to_jsonb(v_inv_row),
    'payment', CASE WHEN v_pay_row.id IS NOT NULL THEN to_jsonb(v_pay_row) ELSE NULL END,
    'supplier_payable', v_sup_payable
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.create_purchase_invoice_atomic(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_purchase_invoice_atomic(jsonb) TO authenticated;

-- ----------------------------------------------------------------------------
-- 7. `public.record_supplier_payment_atomic`: PROC-02 overpayment guard + idempotency
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.record_supplier_payment_atomic(p_payment jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_actor_id uuid;
  v_pay_id uuid;
  v_supplier_id uuid;
  v_supplier_name text;
  v_amount numeric;
  v_pay_num text;
  v_ref_no text;
  v_dhaka_today date := (now() AT TIME ZONE 'Asia/Dhaka')::date;
  v_pay_date date;
  v_pay_type text;
  v_pay_mode text;
  v_pay_method text;
  v_is_debit_note boolean;
  v_allow_advance boolean;
  v_invoice_id uuid;
  v_inv_rec record;
  v_cur_payable numeric := 0;
  v_notes text;
  v_pay_row public.supplier_payments%ROWTYPE;
  v_exp_row public.expenses%ROWTYPE;
  v_sup_payable numeric := 0;
BEGIN
  IF (SELECT auth.uid()) IS NULL OR NOT public.is_financial_auditor() THEN
    RAISE EXCEPTION 'Forbidden: only Managers, Accountants, or Super Admins may record supplier payments' USING ERRCODE = '42501';
  END IF;

  v_actor_id := public.current_erp_user_id();
  v_supplier_id := NULLIF(trim(COALESCE(p_payment ->> 'supplier_id', '')), '')::uuid;
  IF v_supplier_id IS NULL THEN
    RAISE EXCEPTION 'supplier_id is required' USING ERRCODE = '22023';
  END IF;

  SELECT name INTO v_supplier_name FROM public.suppliers WHERE id = v_supplier_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Supplier not found' USING ERRCODE = 'P0002';
  END IF;

  v_amount := ROUND(COALESCE((p_payment ->> 'amount')::numeric, 0), 2);
  IF v_amount <= 0 THEN
    RAISE EXCEPTION 'Payment amount must be greater than 0' USING ERRCODE = '22023';
  END IF;

  v_pay_id := COALESCE(NULLIF(trim(COALESCE(p_payment ->> 'id', '')), '')::uuid, gen_random_uuid());
  v_pay_type := COALESCE(NULLIF(trim(COALESCE(p_payment ->> 'payment_type', '')), ''), 'Payment');
  v_pay_method := lower(COALESCE(NULLIF(trim(COALESCE(p_payment ->> 'payment_method', '')), ''), 'cash'));
  v_pay_mode := COALESCE(NULLIF(trim(COALESCE(p_payment ->> 'payment_mode', '')), ''), 'Cash');
  v_is_debit_note := (lower(v_pay_type) LIKE '%debit%' OR v_pay_method = 'debit_note' OR lower(v_pay_mode) LIKE '%debit%');
  v_allow_advance := COALESCE((p_payment ->> 'allow_advance')::boolean, false);

  v_pay_num := COALESCE(
    NULLIF(trim(COALESCE(p_payment ->> 'payment_number', '')), ''),
    CASE WHEN v_is_debit_note THEN 'DN-' ELSE 'PAY-' END || upper(substr(replace(v_pay_id::text, '-', ''), 1, 6))
  );

  -- Idempotency check on retry
  SELECT * INTO v_pay_row
  FROM public.supplier_payments
  WHERE id = v_pay_id OR upper(trim(payment_number)) = upper(trim(v_pay_num))
  LIMIT 1;
  IF FOUND THEN
    SELECT * INTO v_exp_row
    FROM public.expenses
    WHERE notes ILIKE '%[SPAY_ID:' || v_pay_row.id::text || ']%'
    LIMIT 1;
    SELECT COALESCE(current_payable, 0) INTO v_sup_payable FROM public.suppliers WHERE id = v_pay_row.supplier_id;
    RETURN jsonb_build_object(
      'payment', to_jsonb(v_pay_row),
      'expense', CASE WHEN v_exp_row.id IS NOT NULL THEN to_jsonb(v_exp_row) ELSE NULL END,
      'supplier_payable', COALESCE(v_sup_payable, 0),
      'idempotent_replay', true
    );
  END IF;

  v_invoice_id := COALESCE(
    NULLIF(trim(COALESCE(p_payment ->> 'invoice_id', '')), '')::uuid,
    NULLIF(trim(COALESCE(p_payment ->> 'chalan_id', '')), '')::uuid
  );

  -- [PROC-02] Over-payment guard unless explicitly confirmed as Supplier Advance
  v_cur_payable := public.recalculate_supplier_payable_internal(v_supplier_id);
  IF NOT v_is_debit_note AND NOT v_allow_advance THEN
    IF v_invoice_id IS NOT NULL THEN
      SELECT id, invoice_number, COALESCE(due_amount, 0) AS due_amount
      INTO v_inv_rec
      FROM public.purchase_invoices
      WHERE id = v_invoice_id AND supplier_id = v_supplier_id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Selected purchase chalan not found for this supplier' USING ERRCODE = 'P0002';
      END IF;
      IF v_amount > COALESCE(v_inv_rec.due_amount, 0) + 0.01 THEN
        RAISE EXCEPTION 'Payment amount (%) exceeds remaining due (%) on chalan %. Enable Supplier Advance confirmation or reduce the amount.',
          v_amount, COALESCE(v_inv_rec.due_amount, 0), v_inv_rec.invoice_number
          USING ERRCODE = '22023';
      END IF;
    ELSIF v_amount > GREATEST(0, v_cur_payable) + 0.01 THEN
      RAISE EXCEPTION 'Payment amount (%) exceeds current supplier payable due (%). Enable Supplier Advance confirmation to record excess as advance credit.',
        v_amount, GREATEST(0, v_cur_payable)
        USING ERRCODE = '22023';
    END IF;
  END IF;

  v_ref_no := COALESCE(NULLIF(trim(COALESCE(p_payment ->> 'reference_no', '')), ''), v_pay_num);
  v_pay_date := COALESCE(NULLIF(trim(COALESCE(p_payment ->> 'payment_date', '')), '')::date, v_dhaka_today);
  v_notes := NULLIF(trim(COALESCE(p_payment ->> 'notes', '')), '');
  IF v_is_debit_note AND (v_notes IS NULL OR v_notes NOT ILIKE '%[DEBIT_NOTE]%') THEN
    v_notes := '[DEBIT_NOTE] ' || COALESCE(v_notes, COALESCE(p_payment ->> 'reason', 'Purchase Return'));
  ELSIF NOT v_is_debit_note AND v_allow_advance AND v_amount > GREATEST(0, v_cur_payable) + 0.01 THEN
    IF v_notes IS NULL OR v_notes NOT ILIKE '%[SUPPLIER_ADVANCE]%' THEN
      v_notes := trim(COALESCE(v_notes, '') || ' [SUPPLIER_ADVANCE]');
    END IF;
  END IF;

  INSERT INTO public.supplier_payments (
    id, payment_number, reference_no, supplier_id, supplier_name,
    payment_date, amount, payment_method, payment_type, payment_mode,
    invoice_id, chalan_id, bank_name, cheque_no, cheque_date,
    transaction_id, reason, notes
  )
  VALUES (
    v_pay_id, v_pay_num, v_ref_no, v_supplier_id,
    COALESCE(NULLIF(trim(COALESCE(p_payment ->> 'supplier_name', '')), ''), v_supplier_name),
    v_pay_date, v_amount,
    CASE WHEN v_is_debit_note THEN 'debit_note' ELSE v_pay_method END,
    CASE WHEN v_is_debit_note THEN 'Debit Note' ELSE 'Payment' END,
    CASE WHEN v_is_debit_note THEN 'Debit Note' ELSE v_pay_mode END,
    v_invoice_id, v_invoice_id,
    NULLIF(trim(COALESCE(p_payment ->> 'bank_name', '')), ''),
    NULLIF(trim(COALESCE(p_payment ->> 'cheque_no', '')), ''),
    NULLIF(trim(COALESCE(p_payment ->> 'cheque_date', '')), '')::date,
    NULLIF(trim(COALESCE(p_payment ->> 'transaction_id', '')), ''),
    NULLIF(trim(COALESCE(p_payment ->> 'reason', '')), ''),
    v_notes
  )
  RETURNING * INTO v_pay_row;

  IF NOT v_is_debit_note THEN
    INSERT INTO public.expenses (
      category, description, amount, expense_date, recorded_by, user_id, notes
    )
    VALUES (
      'Supplier Payment',
      'Supplier Payment to ' || v_supplier_name || ' (' || v_pay_num || ')',
      v_amount, v_pay_date, v_actor_id, v_actor_id,
      '[SPAY_ID:' || v_pay_row.id::text || ']' || CASE WHEN v_notes IS NOT NULL THEN ' ' || v_notes ELSE '' END
    )
    RETURNING * INTO v_exp_row;
  END IF;

  v_sup_payable := public.recalculate_supplier_payable_internal(v_supplier_id);

  RETURN jsonb_build_object(
    'payment', to_jsonb(v_pay_row),
    'expense', CASE WHEN v_exp_row.id IS NOT NULL THEN to_jsonb(v_exp_row) ELSE NULL END,
    'supplier_payable', v_sup_payable
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.record_supplier_payment_atomic(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_supplier_payment_atomic(jsonb) TO authenticated;

-- ----------------------------------------------------------------------------
-- 8. `public.delete_purchase_invoice_atomic`: PROC-03 safe stock reversal guard
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.delete_purchase_invoice_atomic(p_invoice_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_inv public.purchase_invoices%ROWTYPE;
  v_wh text;
  v_item record;
  v_prod record;
  v_rem integer := 0;
  v_wh_row record;
  v_take integer := 0;
  v_total_stock integer := 0;
  v_del_tx_ids uuid[] := ARRAY[]::uuid[];
  v_del_pay_ids uuid[] := ARRAY[]::uuid[];
  v_del_exp_ids uuid[] := ARRAY[]::uuid[];
  v_pay_id uuid;
  v_sup_payable numeric := 0;
BEGIN
  IF (SELECT auth.uid()) IS NULL OR NOT public.is_financial_auditor() THEN
    RAISE EXCEPTION 'Forbidden: only Managers, Accountants, or Super Admins may delete purchase invoices' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_inv
  FROM public.purchase_invoices
  WHERE id = p_invoice_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('deleted', true, 'already_missing', true, 'invoice_id', p_invoice_id);
  END IF;

  v_wh := COALESCE(NULLIF(trim(COALESCE(v_inv.warehouse, '')), ''), 'Main');
  IF v_wh = 'Main Warehouse' THEN v_wh := 'Main'; END IF;

  -- [PROC-03] Step 1: Lock and verify stock was NOT already sold below the chalan quantity
  IF v_inv.items IS NOT NULL AND jsonb_typeof(v_inv.items) = 'array' THEN
    FOR v_item IN
      SELECT
        (elem ->> 'product_id')::uuid AS product_id,
        SUM(GREATEST(0, ROUND(COALESCE((elem ->> 'quantity')::numeric, 0))))::integer AS qty
      FROM jsonb_array_elements(v_inv.items) AS elem
      WHERE NULLIF(trim(COALESCE(elem ->> 'product_id', '')), '') IS NOT NULL
      GROUP BY (elem ->> 'product_id')::uuid
      ORDER BY (elem ->> 'product_id')::uuid ASC
    LOOP
      IF v_item.qty > 0 THEN
        SELECT id, name, COALESCE(stock_quantity, 0)::integer AS stock_quantity
        INTO v_prod
        FROM public.products
        WHERE id = v_item.product_id
        FOR UPDATE;

        IF FOUND AND v_prod.stock_quantity < v_item.qty THEN
          RAISE EXCEPTION 'Cannot delete purchase chalan %: product "%" currently has % in stock, which is less than the % units received on this chalan (some units have already been sold or transferred).',
            COALESCE(v_inv.invoice_number, p_invoice_id::text), v_prod.name, v_prod.stock_quantity, v_item.qty
            USING ERRCODE = '22023';
        END IF;
      END IF;
    END LOOP;

    -- Step 2: Reverse received stock atomically across target warehouse (and fallback warehouses if transferred)
    FOR v_item IN
      SELECT
        (elem ->> 'product_id')::uuid AS product_id,
        SUM(GREATEST(0, ROUND(COALESCE((elem ->> 'quantity')::numeric, 0))))::integer AS qty
      FROM jsonb_array_elements(v_inv.items) AS elem
      WHERE NULLIF(trim(COALESCE(elem ->> 'product_id', '')), '') IS NOT NULL
      GROUP BY (elem ->> 'product_id')::uuid
      ORDER BY (elem ->> 'product_id')::uuid ASC
    LOOP
      IF v_item.qty > 0 THEN
        IF EXISTS (SELECT 1 FROM public.inventory WHERE product_id = v_item.product_id) THEN
          v_rem := v_item.qty;
          FOR v_wh_row IN
            SELECT id, warehouse, GREATEST(0, COALESCE(quantity, 0))::integer AS qty
            FROM public.inventory
            WHERE product_id = v_item.product_id AND COALESCE(quantity, 0) > 0
            ORDER BY CASE WHEN warehouse = v_wh THEN 0 WHEN warehouse IN ('Main', 'Main Warehouse') THEN 1 ELSE 2 END, warehouse ASC
            FOR UPDATE
          LOOP
            EXIT WHEN v_rem <= 0;
            v_take := LEAST(v_rem, v_wh_row.qty);
            UPDATE public.inventory
            SET quantity = GREATEST(0, quantity - v_take), updated_at = now()
            WHERE id = v_wh_row.id;
            v_rem := v_rem - v_take;
          END LOOP;

          SELECT COALESCE(SUM(GREATEST(0, quantity)), 0)::integer INTO v_total_stock
          FROM public.inventory
          WHERE product_id = v_item.product_id;
        ELSE
          SELECT GREATEST(0, COALESCE(stock_quantity, 0) - v_item.qty)::integer INTO v_total_stock
          FROM public.products WHERE id = v_item.product_id;
        END IF;

        UPDATE public.products
        SET stock_quantity = v_total_stock, updated_at = now()
        WHERE id = v_item.product_id;
      END IF;
    END LOOP;
  END IF;

  -- Delete linked stock transactions atomically
  WITH del_tx AS (
    DELETE FROM public.stock_transactions
    WHERE reference_id = p_invoice_id
       OR (v_inv.invoice_number IS NOT NULL AND reference = v_inv.invoice_number)
       OR (v_inv.chalan_number IS NOT NULL AND reference = v_inv.chalan_number)
    RETURNING id
  )
  SELECT COALESCE(array_agg(id), ARRAY[]::uuid[]) INTO v_del_tx_ids FROM del_tx;

  -- Capture & delete linked supplier payments and their expenses
  SELECT COALESCE(array_agg(id), ARRAY[]::uuid[])
  INTO v_del_pay_ids
  FROM public.supplier_payments
  WHERE invoice_id = p_invoice_id OR chalan_id = p_invoice_id;

  IF array_length(v_del_pay_ids, 1) > 0 THEN
    FOREACH v_pay_id IN ARRAY v_del_pay_ids LOOP
      WITH del_e AS (
        DELETE FROM public.expenses
        WHERE notes ILIKE '%[SPAY_ID:' || v_pay_id::text || ']%'
        RETURNING id
      )
      SELECT v_del_exp_ids || COALESCE(array_agg(id), ARRAY[]::uuid[]) INTO v_del_exp_ids FROM del_e;
    END LOOP;

    DELETE FROM public.supplier_payments WHERE id = ANY(v_del_pay_ids);
  END IF;

  WITH del_inv_exp AS (
    DELETE FROM public.expenses
    WHERE category ILIKE '%Supplier%'
      AND (
        (v_inv.invoice_number IS NOT NULL AND (notes ILIKE '%' || v_inv.invoice_number || '%' OR description ILIKE '%' || v_inv.invoice_number || '%'))
        OR (v_inv.chalan_number IS NOT NULL AND (notes ILIKE '%' || v_inv.chalan_number || '%' OR description ILIKE '%' || v_inv.chalan_number || '%'))
      )
    RETURNING id
  )
  SELECT v_del_exp_ids || COALESCE(array_agg(id), ARRAY[]::uuid[]) INTO v_del_exp_ids FROM del_inv_exp;

  DELETE FROM public.purchase_invoices WHERE id = p_invoice_id;

  IF v_inv.supplier_id IS NOT NULL THEN
    v_sup_payable := public.recalculate_supplier_payable_internal(v_inv.supplier_id);
  END IF;

  RETURN jsonb_build_object(
    'deleted', true,
    'already_missing', false,
    'invoice_id', p_invoice_id,
    'invoice_number', v_inv.invoice_number,
    'supplier_id', v_inv.supplier_id,
    'deleted_stock_tx_ids', to_jsonb(v_del_tx_ids),
    'deleted_payment_ids', to_jsonb(v_del_pay_ids),
    'deleted_expense_ids', to_jsonb(v_del_exp_ids),
    'supplier_payable', v_sup_payable
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.delete_purchase_invoice_atomic(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_purchase_invoice_atomic(uuid) TO authenticated;

-- ----------------------------------------------------------------------------
-- 9. `public.record_stock_transaction`: INV-01 audit trail with before/after/actor/reason
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.record_stock_transaction(p_tx jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_actor_id uuid;
  v_actor_name text;
  v_product_id uuid;
  v_tx_type text;
  v_qty integer;
  v_from_wh text;
  v_to_wh text;
  v_prod record;
  v_before_stock integer := 0;
  v_wh_qty numeric;
  v_total_stock integer;
  v_change_qty integer;
  v_dhaka_today date := (now() AT TIME ZONE 'Asia/Dhaka')::date;
  v_raw_notes text;
  v_audit_notes text;
  v_tx_row public.stock_transactions%ROWTYPE;
BEGIN
  IF (SELECT auth.uid()) IS NULL OR NOT public.is_manager_or_admin() THEN
    RAISE EXCEPTION 'Forbidden: only Managers or Super Admins may record stock adjustments' USING ERRCODE = '42501';
  END IF;

  v_product_id := (p_tx ->> 'product_id')::uuid;
  v_tx_type := COALESCE(NULLIF(trim(p_tx ->> 'transaction_type'), ''), 'Stock In');
  v_qty := COALESCE((p_tx ->> 'quantity')::integer, 0);
  v_from_wh := COALESCE(NULLIF(trim(p_tx ->> 'from_warehouse'), ''), 'Main');
  v_to_wh := COALESCE(NULLIF(trim(p_tx ->> 'to_warehouse'), ''), 'Main');
  v_actor_id := public.current_erp_user_id();

  IF v_product_id IS NULL THEN
    RAISE EXCEPTION 'Product is required' USING ERRCODE = '22023';
  END IF;
  IF v_tx_type NOT IN ('Stock In', 'Stock Out', 'Transfer', 'Adjustment', 'Damage') THEN
    RAISE EXCEPTION 'Invalid transaction type: %', v_tx_type USING ERRCODE = '22023';
  END IF;
  IF v_tx_type <> 'Adjustment' AND v_qty <= 0 THEN
    RAISE EXCEPTION 'Quantity must be greater than zero' USING ERRCODE = '22023';
  END IF;
  IF v_tx_type = 'Adjustment' AND v_qty < 0 THEN
    RAISE EXCEPTION 'Adjusted stock quantity cannot be negative' USING ERRCODE = '22023';
  END IF;

  SELECT id, name, COALESCE(stock_quantity, 0)::integer AS stock_quantity
  INTO v_prod
  FROM public.products
  WHERE id = v_product_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Product not found' USING ERRCODE = 'P0002';
  END IF;

  v_before_stock := GREATEST(0, v_prod.stock_quantity);

  SELECT COALESCE(NULLIF(trim(full_name), ''), NULLIF(trim(email), ''), v_actor_id::text)
  INTO v_actor_name
  FROM public.users
  WHERE id = v_actor_id;
  v_actor_name := COALESCE(v_actor_name, 'Admin');

  IF NOT EXISTS (SELECT 1 FROM public.inventory WHERE product_id = v_product_id) THEN
    INSERT INTO public.inventory (product_id, warehouse, quantity, updated_at)
    VALUES (v_product_id, 'Main', v_before_stock, now())
    ON CONFLICT (product_id, warehouse) DO NOTHING;
  END IF;

  IF v_tx_type = 'Stock In' THEN
    INSERT INTO public.inventory (product_id, warehouse, quantity, updated_at)
    VALUES (v_product_id, v_to_wh, v_qty, now())
    ON CONFLICT (product_id, warehouse) DO UPDATE
      SET quantity = GREATEST(0, public.inventory.quantity) + v_qty, updated_at = now();
    v_change_qty := v_qty;
  ELSIF v_tx_type IN ('Stock Out', 'Damage') THEN
    SELECT COALESCE(quantity, 0) INTO v_wh_qty
    FROM public.inventory WHERE product_id = v_product_id AND warehouse = v_from_wh FOR UPDATE;
    IF COALESCE(v_wh_qty, 0) < v_qty THEN
      RAISE EXCEPTION 'Insufficient stock in warehouse % (available: %, requested: %)', v_from_wh, COALESCE(v_wh_qty, 0), v_qty USING ERRCODE = '22023';
    END IF;
    UPDATE public.inventory
    SET quantity = GREATEST(0, quantity - v_qty), updated_at = now()
    WHERE product_id = v_product_id AND warehouse = v_from_wh;
    v_change_qty := -v_qty;
  ELSIF v_tx_type = 'Transfer' THEN
    IF v_from_wh = v_to_wh THEN
      RAISE EXCEPTION 'Source and destination warehouses must differ' USING ERRCODE = '22023';
    END IF;
    SELECT COALESCE(quantity, 0) INTO v_wh_qty
    FROM public.inventory WHERE product_id = v_product_id AND warehouse = v_from_wh FOR UPDATE;
    IF COALESCE(v_wh_qty, 0) < v_qty THEN
      RAISE EXCEPTION 'Insufficient stock in warehouse % for transfer (available: %, requested: %)', v_from_wh, COALESCE(v_wh_qty, 0), v_qty USING ERRCODE = '22023';
    END IF;
    UPDATE public.inventory
    SET quantity = GREATEST(0, quantity - v_qty), updated_at = now()
    WHERE product_id = v_product_id AND warehouse = v_from_wh;
    INSERT INTO public.inventory (product_id, warehouse, quantity, updated_at)
    VALUES (v_product_id, v_to_wh, v_qty, now())
    ON CONFLICT (product_id, warehouse) DO UPDATE
      SET quantity = GREATEST(0, public.inventory.quantity) + v_qty, updated_at = now();
    v_change_qty := 0;
  ELSE
    SELECT COALESCE(quantity, 0) INTO v_wh_qty
    FROM public.inventory WHERE product_id = v_product_id AND warehouse = v_to_wh;
    INSERT INTO public.inventory (product_id, warehouse, quantity, updated_at)
    VALUES (v_product_id, v_to_wh, v_qty, now())
    ON CONFLICT (product_id, warehouse) DO UPDATE
      SET quantity = v_qty, updated_at = now();
    v_change_qty := v_qty - COALESCE(v_wh_qty, 0)::integer;
  END IF;

  SELECT COALESCE(SUM(GREATEST(0, quantity)), 0)::integer INTO v_total_stock
  FROM public.inventory
  WHERE product_id = v_product_id;

  UPDATE public.products
  SET stock_quantity = v_total_stock, updated_at = now()
  WHERE id = v_product_id;

  v_raw_notes := NULLIF(trim(COALESCE(p_tx ->> 'notes', '')), '');
  IF v_raw_notes IS NOT NULL AND v_raw_notes ILIKE '%[Before:%' THEN
    v_audit_notes := v_raw_notes;
  ELSE
    v_audit_notes := COALESCE(v_raw_notes, v_tx_type || ' manual adjustment')
      || ' [Before: ' || v_before_stock::text || ' -> After: ' || v_total_stock::text
      || ' | By: ' || v_actor_name || ']';
  END IF;

  INSERT INTO public.stock_transactions (
    product_id, change_quantity, quantity, transaction_type,
    from_warehouse, to_warehouse, reference, reference_type,
    transaction_date, performed_by, notes
  )
  VALUES (
    v_product_id, v_change_qty, v_qty, v_tx_type,
    CASE WHEN v_tx_type IN ('Stock Out', 'Damage', 'Transfer') THEN v_from_wh ELSE NULL END,
    CASE WHEN v_tx_type IN ('Stock In', 'Transfer', 'Adjustment') THEN v_to_wh ELSE NULL END,
    NULLIF(trim(COALESCE(p_tx ->> 'reference', '')), ''),
    COALESCE(NULLIF(trim(COALESCE(p_tx ->> 'reference_type', '')), ''), 'manual'),
    COALESCE(NULLIF(trim(COALESCE(p_tx ->> 'transaction_date', '')), '')::date, v_dhaka_today),
    v_actor_id,
    v_audit_notes
  )
  RETURNING * INTO v_tx_row;

  RETURN jsonb_build_object(
    'transaction', to_jsonb(v_tx_row),
    'before_quantity', v_before_stock,
    'after_quantity', v_total_stock,
    'stock_quantity', v_total_stock
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.record_stock_transaction(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.record_stock_transaction(jsonb) TO authenticated;

NOTIFY pgrst, 'reload schema';
