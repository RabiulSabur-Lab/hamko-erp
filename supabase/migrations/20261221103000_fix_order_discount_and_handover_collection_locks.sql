-- ============================================================================
-- Migration: 20261221103000_fix_order_discount_and_handover_collection_locks.sql
-- Purpose:
--   1. [ORD-01] Align line-item discount formula in `create_order_with_items`
--      and `update_order_with_items` to match the frontend per-unit discount:
--      ROUND(GREATEST(0, (v_unit_price - v_line_disc) * v_qty), 2).
--   2. [PAY-01] Prevent editing, deleting, or voiding collections that are
--      referenced in `public.handovers.collection_ids` with status
--      `PENDING_VERIFICATION` or `VERIFIED`, enforced across:
--      - `private.is_collection_locked_in_handover(uuid)`
--      - `private.has_order_locked_collections(uuid)`
--      - `collections_update_policy` & `collections_delete_policy`
--      - `delete_collection_atomic`, `update_collection_atomic`,
--        `transition_order_status_atomic`, and `update_order_with_items`.
--   3. [PAY-02] Return `old_customer_signed_due` / `old_customer_current_due`
--      from `update_order_with_items` and `customer_current_due` from
--      `update_collection_atomic` so clients hydrate authoritative balances
--      directly from RPC responses.
--   Note: Preserves all existing order edit/status role permissions intact.
-- ============================================================================

CREATE SCHEMA IF NOT EXISTS private;
GRANT USAGE ON SCHEMA private TO authenticated;

CREATE INDEX IF NOT EXISTS idx_handovers_collection_ids_gin
  ON public.handovers USING gin (collection_ids);

-- ----------------------------------------------------------------------------
-- 1. Non-exposed SECURITY DEFINER helpers for handover lock checks
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.is_collection_locked_in_handover(p_collection_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
  SELECT p_collection_id IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM public.handovers h
      WHERE upper(trim(COALESCE(h.status, ''))) IN ('PENDING_VERIFICATION', 'VERIFIED')
        AND h.collection_ids IS NOT NULL
        AND jsonb_typeof(h.collection_ids) = 'array'
        AND (
          h.collection_ids ? p_collection_id::text
          OR EXISTS (
            SELECT 1
            FROM jsonb_array_elements_text(h.collection_ids) AS elem(val)
            WHERE lower(trim(elem.val)) = lower(p_collection_id::text)
          )
        )
    );
$$;

REVOKE ALL ON FUNCTION private.is_collection_locked_in_handover(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.is_collection_locked_in_handover(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION private.has_order_locked_collections(p_order_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
SET row_security = off
AS $$
  SELECT p_order_id IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM public.collections c
      WHERE c.order_id = p_order_id
        AND private.is_collection_locked_in_handover(c.id)
    );
$$;

REVOKE ALL ON FUNCTION private.has_order_locked_collections(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.has_order_locked_collections(uuid) TO authenticated;

-- ----------------------------------------------------------------------------
-- 2. Harden RLS policies on `public.collections` against handover-locked edits/deletes
-- ----------------------------------------------------------------------------
DROP POLICY IF EXISTS collections_update_policy ON public.collections;
CREATE POLICY collections_update_policy ON public.collections
  FOR UPDATE TO authenticated
  USING (
    NOT private.is_collection_locked_in_handover(id)
    AND (
      public.is_financial_auditor()
      OR (
        public.is_active_staff()
        AND (
          collected_by = ANY (ARRAY[public.current_erp_user_id(), (SELECT auth.uid())])
          OR sales_officer_id = ANY (ARRAY[public.current_erp_user_id(), (SELECT auth.uid())])
        )
      )
    )
  )
  WITH CHECK (
    NOT private.is_collection_locked_in_handover(id)
    AND (
      public.is_financial_auditor()
      OR (
        public.is_active_staff()
        AND COALESCE(settlement_discount, 0::numeric) = 0::numeric
        AND settlement_reason IS NULL
        AND (
          collected_by = ANY (ARRAY[public.current_erp_user_id(), (SELECT auth.uid())])
          OR sales_officer_id = ANY (ARRAY[public.current_erp_user_id(), (SELECT auth.uid())])
        )
      )
    )
  );

DROP POLICY IF EXISTS collections_delete_policy ON public.collections;
CREATE POLICY collections_delete_policy ON public.collections
  FOR DELETE TO authenticated
  USING (
    public.is_financial_auditor()
    AND NOT private.is_collection_locked_in_handover(id)
  );

-- ----------------------------------------------------------------------------
-- 3. `public.create_order_with_items`: align per-unit line discount formula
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
  v_customer_id uuid;
  v_status text;
  v_order_num text;
  v_order_date date;
  v_delivery_date date;
  v_order_discount numeric := ROUND(GREATEST(0, COALESCE((p_order ->> 'discount')::numeric, 0)), 2);
  v_computed_subtotal numeric := 0;
  v_computed_total numeric := 0;
  v_paid_amount numeric := ROUND(GREATEST(0, COALESCE((p_order ->> 'paid_amount')::numeric, 0)), 2);
  v_due_amount numeric := 0;
  v_pay_status text;
  v_order_row public.orders%ROWTYPE;
  v_col_row public.collections%ROWTYPE;
  v_item jsonb;
  v_prod record;
  v_qty integer;
  v_unit_price numeric;
  v_line_disc numeric;
  v_line_sub numeric;
  v_reserved numeric;
  v_avail numeric;
  v_col_amount numeric := 0;
  v_col_num text;
  v_signed_due numeric;
BEGIN
  IF (SELECT auth.uid()) IS NULL OR NOT public.is_active_staff() THEN
    RAISE EXCEPTION 'Unauthorized: active ERP staff session required' USING ERRCODE = '42501';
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

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items) LOOP
    v_qty := COALESCE((v_item ->> 'quantity')::integer, 0);
    v_unit_price := ROUND(COALESCE((v_item ->> 'unit_price')::numeric, 0), 2);
    v_line_disc := ROUND(GREATEST(0, COALESCE((v_item ->> 'discount')::numeric, 0)), 2);

    IF v_qty <= 0 OR v_unit_price < 0 THEN
      RAISE EXCEPTION 'Invalid item quantity or unit price' USING ERRCODE = '22023';
    END IF;

    SELECT id, name, sku_code, stock_quantity, distributor_price, unit_price, dealer_price
    INTO v_prod
    FROM public.products
    WHERE id = (v_item ->> 'product_id')::uuid
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Product % not found', v_item ->> 'product_id' USING ERRCODE = 'P0002';
    END IF;

    IF v_status IN ('Pending', 'Approved', 'Delivered') THEN
      SELECT COALESCE(SUM(oi.quantity), 0) INTO v_reserved
      FROM public.order_items oi
      JOIN public.orders o ON o.id = oi.order_id
      WHERE oi.product_id = v_prod.id
        AND o.status IN ('Pending', 'Approved');

      v_avail := GREATEST(0, COALESCE(v_prod.stock_quantity, 0) - v_reserved);
      IF v_qty > v_avail THEN
        RAISE EXCEPTION 'Insufficient available stock for % (available: %, requested: %)', v_prod.name, v_avail, v_qty USING ERRCODE = '22023';
      END IF;
    END IF;

    -- Per-unit discount formula unified with frontend: max(0, round((unit_price - discount) * qty, 2))
    v_line_sub := ROUND(GREATEST(0, (v_unit_price - v_line_disc) * v_qty), 2);
    v_computed_subtotal := ROUND(v_computed_subtotal + v_line_sub, 2);
  END LOOP;

  v_computed_total := ROUND(GREATEST(0, v_computed_subtotal - v_order_discount), 2);
  IF v_status = 'Cancelled' THEN
    v_paid_amount := 0;
    v_due_amount := 0;
    v_pay_status := 'Unpaid';
  ELSE
    v_paid_amount := ROUND(LEAST(v_computed_total, v_paid_amount), 2);
    v_due_amount := ROUND(GREATEST(0, v_computed_total - v_paid_amount), 2);
    v_pay_status := CASE
      WHEN v_due_amount <= 0.01 AND v_computed_total > 0 THEN 'Paid'
      WHEN v_paid_amount > 0.01 THEN 'Partial'
      ELSE 'Unpaid'
    END;
  END IF;

  v_order_num := COALESCE(NULLIF(trim(COALESCE(p_order ->> 'order_number', '')), ''), 'ORD-' || to_char(now(), 'YYYYMMDD') || '-' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 6));
  v_order_date := COALESCE(NULLIF(trim(COALESCE(p_order ->> 'order_date', '')), '')::date, current_date);
  v_delivery_date := NULLIF(trim(COALESCE(p_order ->> 'delivery_date', '')), '')::date;

  INSERT INTO public.orders (
    order_number, customer_id, sales_rep_id, sales_officer_id,
    order_date, delivery_date, status,
    subtotal, discount, discount_amount, total_amount, net_amount,
    paid_amount, due_amount, payment_status, notes
  )
  VALUES (
    v_order_num, v_customer_id, v_actor_id, v_actor_id,
    v_order_date, v_delivery_date, v_status,
    v_computed_subtotal, v_order_discount, v_order_discount, v_computed_total, v_computed_total,
    v_paid_amount, v_due_amount, v_pay_status, NULLIF(trim(COALESCE(p_order ->> 'notes', '')), '')
  )
  RETURNING * INTO v_order_row;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items) LOOP
    v_qty := (v_item ->> 'quantity')::integer;
    v_unit_price := ROUND((v_item ->> 'unit_price')::numeric, 2);
    v_line_disc := ROUND(GREATEST(0, COALESCE((v_item ->> 'discount')::numeric, 0)), 2);
    v_line_sub := ROUND(GREATEST(0, (v_unit_price - v_line_disc) * v_qty), 2);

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
      COALESCE(NULLIF(trim(COALESCE(v_item ->> 'price_tier', '')), ''), 'DP')
    );

    IF v_status = 'Delivered' THEN
      UPDATE public.products
      SET stock_quantity = GREATEST(0, COALESCE(stock_quantity, 0) - v_qty),
          updated_at = now()
      WHERE id = v_prod.id;

      INSERT INTO public.inventory (product_id, warehouse, quantity, updated_at)
      VALUES (v_prod.id, 'Main', GREATEST(0, COALESCE(v_prod.stock_quantity, 0) - v_qty), now())
      ON CONFLICT (product_id, warehouse) DO UPDATE
        SET quantity = GREATEST(0, public.inventory.quantity - v_qty),
            updated_at = now();

      INSERT INTO public.stock_transactions (
        product_id, change_quantity, quantity, transaction_type,
        reference_id, reference, reference_type, from_warehouse,
        transaction_date, performed_by, notes
      )
      VALUES (
        v_prod.id, -v_qty, v_qty, 'Stock Out',
        v_order_row.id, v_order_row.order_number, 'order', 'Main',
        v_order_date, v_actor_id, 'Auto-deducted for Delivered Order ' || v_order_row.order_number
      );
    END IF;
  END LOOP;

  IF p_collection IS NOT NULL AND v_status <> 'Cancelled' THEN
    v_col_amount := ROUND(GREATEST(0, COALESCE((p_collection ->> 'amount')::numeric, 0)), 2);
    IF v_col_amount > 0 THEN
      v_col_num := COALESCE(NULLIF(trim(COALESCE(p_collection ->> 'collection_number', '')), ''), 'COL-' || to_char(now(), 'YYYYMMDD') || '-' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 6));
      INSERT INTO public.collections (
        collection_number, customer_id, order_id, amount,
        settlement_discount, payment_method, collection_date,
        collected_by, sales_officer_id, notes
      )
      VALUES (
        v_col_num, v_customer_id, v_order_row.id, v_col_amount,
        0, COALESCE(NULLIF(trim(COALESCE(p_collection ->> 'payment_method', '')), ''), 'Cash'),
        COALESCE(NULLIF(trim(COALESCE(p_collection ->> 'collection_date', '')), '')::date, v_order_date),
        v_actor_id, v_actor_id,
        COALESCE(NULLIF(trim(COALESCE(p_collection ->> 'notes', '')), ''), 'Payment received with Order ' || v_order_row.order_number)
      )
      RETURNING * INTO v_col_row;
    END IF;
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
-- 4. `public.update_order_with_items`: align per-unit discount + handover lock guard
--    (keeps all existing order edit/status permissions completely unchanged)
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
  v_order_discount numeric;
  v_computed_subtotal numeric := 0;
  v_computed_total numeric := 0;
  v_paid_amount numeric;
  v_due_amount numeric;
  v_pay_status text;
  v_item jsonb;
  v_old_item record;
  v_prod record;
  v_qty integer;
  v_unit_price numeric;
  v_line_disc numeric;
  v_line_sub numeric;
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

  IF v_existing.status = 'Delivered' THEN
    FOR v_old_item IN
      SELECT product_id, quantity FROM public.order_items WHERE order_id = p_order_id
    LOOP
      UPDATE public.products
      SET stock_quantity = COALESCE(stock_quantity, 0) + v_old_item.quantity,
          updated_at = now()
      WHERE id = v_old_item.product_id;

      INSERT INTO public.inventory (product_id, warehouse, quantity, updated_at)
      VALUES (v_old_item.product_id, 'Main', v_old_item.quantity, now())
      ON CONFLICT (product_id, warehouse) DO UPDATE
        SET quantity = public.inventory.quantity + v_old_item.quantity,
            updated_at = now();
    END LOOP;
  END IF;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items) LOOP
    v_qty := COALESCE((v_item ->> 'quantity')::integer, 0);
    v_unit_price := ROUND(COALESCE((v_item ->> 'unit_price')::numeric, 0), 2);
    v_line_disc := ROUND(GREATEST(0, COALESCE((v_item ->> 'discount')::numeric, 0)), 2);
    IF v_qty <= 0 OR v_unit_price < 0 THEN
      RAISE EXCEPTION 'Invalid item quantity or unit price' USING ERRCODE = '22023';
    END IF;
    SELECT id, name, stock_quantity INTO v_prod FROM public.products WHERE id = (v_item ->> 'product_id')::uuid FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Product % not found', v_item ->> 'product_id' USING ERRCODE = 'P0002';
    END IF;
    IF v_next_status = 'Delivered' AND v_qty > COALESCE(v_prod.stock_quantity, 0) THEN
      RAISE EXCEPTION 'Insufficient stock for % (available: %, requested: %)', v_prod.name, COALESCE(v_prod.stock_quantity, 0), v_qty USING ERRCODE = '22023';
    END IF;
    -- Per-unit discount formula unified with frontend: max(0, round((unit_price - discount) * qty, 2))
    v_line_sub := ROUND(GREATEST(0, (v_unit_price - v_line_disc) * v_qty), 2);
    v_computed_subtotal := ROUND(v_computed_subtotal + v_line_sub, 2);
  END LOOP;

  v_order_discount := ROUND(GREATEST(0, COALESCE((p_order ->> 'discount')::numeric, v_existing.discount, 0)), 2);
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
    v_unit_price := ROUND((v_item ->> 'unit_price')::numeric, 2);
    v_line_disc := ROUND(GREATEST(0, COALESCE((v_item ->> 'discount')::numeric, 0)), 2);
    v_line_sub := ROUND(GREATEST(0, (v_unit_price - v_line_disc) * v_qty), 2);

    SELECT id, name, sku_code, distributor_price, stock_quantity INTO v_prod
    FROM public.products WHERE id = (v_item ->> 'product_id')::uuid;

    INSERT INTO public.order_items (
      order_id, product_id, product_name, sku_code,
      purchase_cost, quantity, unit_price, discount, subtotal, total_price, price_tier
    )
    VALUES (
      p_order_id, v_prod.id, v_prod.name, v_prod.sku_code,
      COALESCE(v_prod.distributor_price, 0), v_qty, v_unit_price, v_line_disc, v_line_sub, v_line_sub,
      COALESCE(NULLIF(trim(COALESCE(v_item ->> 'price_tier', '')), ''), 'DP')
    );

    IF v_next_status = 'Delivered' THEN
      UPDATE public.products
      SET stock_quantity = GREATEST(0, COALESCE(stock_quantity, 0) - v_qty),
          updated_at = now()
      WHERE id = v_prod.id;

      INSERT INTO public.inventory (product_id, warehouse, quantity, updated_at)
      VALUES (v_prod.id, 'Main', GREATEST(0, COALESCE(v_prod.stock_quantity, 0) - v_qty), now())
      ON CONFLICT (product_id, warehouse) DO UPDATE
        SET quantity = GREATEST(0, public.inventory.quantity - v_qty),
            updated_at = now();
    END IF;
  END LOOP;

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
-- 5. `public.transition_order_status_atomic`: block cancellation if linked
--    collections are locked in a handover
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.transition_order_status_atomic(
  p_order_id uuid,
  p_new_status text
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

  -- Stock check when promoting from Draft/Cancelled into Pending/Approved/Delivered
  IF v_old_status IN ('Draft', 'Cancelled') AND v_new_status IN ('Pending', 'Approved', 'Delivered') THEN
    FOR v_item IN
      SELECT product_id, SUM(GREATEST(0, COALESCE(quantity, 0)))::integer AS req_qty
      FROM public.order_items
      WHERE order_id = p_order_id AND product_id IS NOT NULL
      GROUP BY product_id
      ORDER BY product_id ASC
    LOOP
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

  -- Entering Delivered: deduct inventory & log Stock Out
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

        IF NOT FOUND THEN
          CONTINUE;
        END IF;

        IF v_prod.stock_quantity < v_item.req_qty THEN
          RAISE EXCEPTION 'Insufficient physical stock for "%": in stock %, required %',
            v_prod.name, v_prod.stock_quantity, v_item.req_qty
            USING ERRCODE = '22023';
        END IF;

        IF NOT EXISTS (SELECT 1 FROM public.inventory WHERE product_id = v_item.product_id) THEN
          INSERT INTO public.inventory (product_id, warehouse, quantity, updated_at)
          VALUES (v_item.product_id, 'Main', v_prod.stock_quantity, now())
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
          current_date, v_actor_id,
          'Auto-deducted for Delivered Order ' || COALESCE(v_order.order_number, p_order_id::text)
        );
      END IF;
    END LOOP;
  END IF;

  -- Leaving Delivered: restore inventory & log Stock In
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

        IF NOT EXISTS (SELECT 1 FROM public.inventory WHERE product_id = v_item.product_id) THEN
          INSERT INTO public.inventory (product_id, warehouse, quantity, updated_at)
          SELECT id, 'Main', COALESCE(stock_quantity, 0), now()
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
          current_date, v_actor_id,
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

    v_paid_sum := ROUND(LEAST(COALESCE(v_order.total_amount, 0), v_paid_sum), 2);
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

REVOKE ALL ON FUNCTION public.transition_order_status_atomic(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.transition_order_status_atomic(uuid, text) TO authenticated;

-- ----------------------------------------------------------------------------
-- 6. `public.delete_collection_atomic`: block deletion if locked in handover
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.delete_collection_atomic(p_collection_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_actor_id uuid;
  v_col public.collections%ROWTYPE;
  v_order public.orders%ROWTYPE;
  v_credit numeric := 0;
  v_new_paid numeric := 0;
  v_new_due numeric := 0;
  v_new_pay_status text := 'Unpaid';
  v_signed_due numeric := 0;
BEGIN
  IF (SELECT auth.uid()) IS NULL OR NOT public.is_active_staff() THEN
    RAISE EXCEPTION 'Unauthorized: active ERP staff session required' USING ERRCODE = '42501';
  END IF;

  v_actor_id := public.current_erp_user_id();

  SELECT * INTO v_col
  FROM public.collections
  WHERE id = p_collection_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('deleted', true, 'already_missing', true, 'collection_id', p_collection_id);
  END IF;

  IF NOT public.is_manager_or_admin()
     AND v_col.collected_by IS DISTINCT FROM v_actor_id
     AND v_col.sales_officer_id IS DISTINCT FROM v_actor_id THEN
    RAISE EXCEPTION 'Forbidden: you can only delete collections recorded by yourself' USING ERRCODE = '42501';
  END IF;

  IF private.is_collection_locked_in_handover(p_collection_id) THEN
    RAISE EXCEPTION 'Cannot delete a collection that is locked in a submitted or verified cash handover.'
      USING ERRCODE = '42501';
  END IF;

  v_credit := ROUND(COALESCE(v_col.amount, 0) + COALESCE(v_col.settlement_discount, 0), 2);

  DELETE FROM public.collections WHERE id = p_collection_id;

  IF v_col.order_id IS NOT NULL THEN
    SELECT * INTO v_order
    FROM public.orders
    WHERE id = v_col.order_id
    FOR UPDATE;

    IF FOUND THEN
      v_new_paid := ROUND(GREATEST(0, COALESCE(v_order.paid_amount, 0) - v_credit), 2);
      v_new_due := ROUND(GREATEST(0, COALESCE(v_order.total_amount, 0) - v_new_paid), 2);
      v_new_pay_status := CASE
        WHEN v_new_due <= 0.01 AND COALESCE(v_order.total_amount, 0) > 0 THEN 'Paid'
        WHEN v_new_paid > 0.01 THEN 'Partial'
        ELSE 'Unpaid'
      END;

      -- Update ONLY payment fields (never touch delivery_date!)
      UPDATE public.orders
      SET paid_amount = v_new_paid,
          due_amount = v_new_due,
          payment_status = v_new_pay_status,
          updated_at = now()
      WHERE id = v_order.id;
    END IF;
  END IF;

  IF v_col.customer_id IS NOT NULL THEN
    v_signed_due := public.recalculate_customer_balance_internal(v_col.customer_id);
  END IF;

  RETURN jsonb_build_object(
    'deleted', true,
    'already_missing', false,
    'collection_id', p_collection_id,
    'order_id', v_col.order_id,
    'order_paid_amount', v_new_paid,
    'order_due_amount', v_new_due,
    'order_payment_status', v_new_pay_status,
    'customer_id', v_col.customer_id,
    'customer_signed_due', v_signed_due,
    'customer_current_due', GREATEST(0, v_signed_due)
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.delete_collection_atomic(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.delete_collection_atomic(uuid) TO authenticated;

-- ----------------------------------------------------------------------------
-- 7. `public.update_collection_atomic`: block editing if locked in handover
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
  v_next_date date;
  v_next_notes text;
  v_old_credit numeric;
  v_new_credit numeric;
  v_ord public.orders%ROWTYPE;
  v_ord_paid numeric;
  v_ord_due numeric;
  v_ord_status text;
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
  v_next_method := COALESCE(NULLIF(trim(COALESCE(p_payload ->> 'payment_method', '')), ''), v_old.payment_method, 'Cash');
  v_next_date := COALESCE(NULLIF(trim(COALESCE(p_payload ->> 'collection_date', '')), '')::date, v_old.collection_date, current_date);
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

  -- Apply new order credit
  IF v_next_order_id IS NOT NULL THEN
    SELECT * INTO v_ord FROM public.orders WHERE id = v_next_order_id FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Linked order not found' USING ERRCODE = 'P0002';
    END IF;
    IF v_ord.customer_id IS DISTINCT FROM v_next_customer_id THEN
      RAISE EXCEPTION 'Selected order does not belong to the selected customer' USING ERRCODE = '22023';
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
    'customer_signed_due', v_signed_due,
    'customer_current_due', GREATEST(0, v_signed_due),
    'old_customer_signed_due', COALESCE(v_old_signed_due, 0),
    'old_customer_current_due', CASE WHEN v_old_signed_due IS NOT NULL THEN GREATEST(0, v_old_signed_due) ELSE NULL END
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.update_collection_atomic(uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.update_collection_atomic(uuid, jsonb) TO authenticated;

NOTIFY pgrst, 'reload schema';
