-- =============================================================================
-- Hamko ERP: Atomic Lifecycle & Deletion RPCs (Eliminates Non-Atomic Multi-Step
-- Client Writes/Deletes, Race Conditions & Deleted Data Resurrection)
-- Date: 2026-12-06
-- =============================================================================

BEGIN;

-- -----------------------------------------------------------------------------
-- 0. Internal Helper: Recalculate Supplier Payable & Purchase Invoice Balances
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.recalculate_supplier_payable_internal(p_supplier_id uuid)
RETURNS numeric
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_opening numeric := 0;
  v_total_invoiced numeric := 0;
  v_total_paid numeric := 0;
  v_general_pool numeric := 0;
  v_inv record;
  v_direct_paid numeric;
  v_fifo_apply numeric;
  v_inv_paid numeric;
  v_inv_due numeric;
  v_inv_status text;
  v_net_payable numeric := 0;
BEGIN
  IF p_supplier_id IS NULL THEN
    RETURN 0;
  END IF;

  SELECT COALESCE(opening_balance, 0)
  INTO v_opening
  FROM public.suppliers
  WHERE id = p_supplier_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN 0;
  END IF;

  -- General (non-invoice-linked) payments pool applied FIFO across unpaid invoice balances
  SELECT COALESCE(SUM(COALESCE(amount, 0)), 0)
  INTO v_general_pool
  FROM public.supplier_payments
  WHERE supplier_id = p_supplier_id
    AND invoice_id IS NULL
    AND chalan_id IS NULL;

  FOR v_inv IN
    SELECT id, COALESCE(total_amount, 0) AS total_amount
    FROM public.purchase_invoices
    WHERE supplier_id = p_supplier_id
    ORDER BY invoice_date ASC NULLS LAST, created_at ASC NULLS LAST, id ASC
    FOR UPDATE
  LOOP
    SELECT COALESCE(SUM(COALESCE(amount, 0)), 0)
    INTO v_direct_paid
    FROM public.supplier_payments
    WHERE supplier_id = p_supplier_id
      AND (invoice_id = v_inv.id OR chalan_id = v_inv.id);

    v_inv_paid := LEAST(v_inv.total_amount, ROUND(v_direct_paid, 2));
    IF v_general_pool > 0 AND v_inv_paid < v_inv.total_amount THEN
      v_fifo_apply := LEAST(v_general_pool, ROUND(v_inv.total_amount - v_inv_paid, 2));
      v_inv_paid := ROUND(v_inv_paid + v_fifo_apply, 2);
      v_general_pool := ROUND(GREATEST(0, v_general_pool - v_fifo_apply), 2);
    END IF;

    v_inv_due := ROUND(GREATEST(0, v_inv.total_amount - v_inv_paid), 2);
    v_inv_status := CASE
      WHEN v_inv_due <= 0.01 AND v_inv.total_amount > 0 THEN 'Paid'
      WHEN v_inv_paid > 0.01 THEN 'Partial'
      ELSE 'Unpaid'
    END;

    UPDATE public.purchase_invoices
    SET paid_amount = v_inv_paid,
        due_amount = v_inv_due,
        payment_status = v_inv_status,
        status = v_inv_status,
        updated_at = now()
    WHERE id = v_inv.id;

    v_total_invoiced := v_total_invoiced + v_inv.total_amount;
  END LOOP;

  SELECT COALESCE(SUM(COALESCE(amount, 0)), 0)
  INTO v_total_paid
  FROM public.supplier_payments
  WHERE supplier_id = p_supplier_id;

  -- Preserve signed advance balance (negative = advance paid to supplier)
  v_net_payable := ROUND(v_opening + v_total_invoiced - v_total_paid, 2);

  UPDATE public.suppliers
  SET current_payable = v_net_payable,
      updated_at = now()
  WHERE id = p_supplier_id;

  RETURN v_net_payable;
END;
$$;

REVOKE ALL ON FUNCTION public.recalculate_supplier_payable_internal(uuid) FROM PUBLIC, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 1. delete_order_atomic (Order + Items + Stock Restore + Collection Unlink + Ledger)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.delete_order_atomic(p_order_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor_id uuid;
  v_order public.orders%ROWTYPE;
  v_col_count integer := 0;
  v_item record;
  v_total_stock integer;
  v_signed_due numeric := 0;
  v_restored_stock boolean := false;
BEGIN
  IF (SELECT auth.uid()) IS NULL OR NOT public.is_active_staff() THEN
    RAISE EXCEPTION 'Unauthorized: active ERP staff session required' USING ERRCODE = '42501';
  END IF;

  v_actor_id := public.current_erp_user_id();

  SELECT * INTO v_order
  FROM public.orders
  WHERE id = p_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('deleted', true, 'already_missing', true, 'order_id', p_order_id);
  END IF;

  -- RBAC: Managers/Admins can delete any order; Sales Officers only their own Draft/Pending orders
  IF NOT public.is_manager_or_admin() THEN
    IF (v_order.sales_rep_id IS DISTINCT FROM v_actor_id AND v_order.sales_officer_id IS DISTINCT FROM v_actor_id)
       OR COALESCE(v_order.status, 'Draft') NOT IN ('Draft', 'Pending') THEN
      RAISE EXCEPTION 'Forbidden: you do not have permission to delete this order' USING ERRCODE = '42501';
    END IF;
  END IF;

  SELECT COUNT(*)::integer INTO v_col_count
  FROM public.collections
  WHERE order_id = p_order_id;

  IF COALESCE(v_order.status, '') <> 'Cancelled' THEN
    IF COALESCE(v_order.paid_amount, 0) > 0.01 OR v_col_count > 0 THEN
      RAISE EXCEPTION 'Cannot delete order % because it has recorded payment(s). Void the payment or change status to Cancelled first.', COALESCE(v_order.order_number, p_order_id::text)
        USING ERRCODE = '22023';
    END IF;
  ELSE
    -- Cancelled order: unlink any remaining collections cleanly into Customer Advance Credit
    UPDATE public.collections
    SET order_id = NULL,
        notes = CASE
          WHEN COALESCE(notes, '') ILIKE '%Advance Credit%' THEN notes
          WHEN NULLIF(trim(COALESCE(notes, '')), '') IS NOT NULL
            THEN notes || ' · Advance Credit from cancelled order ' || COALESCE(v_order.order_number, p_order_id::text)
          ELSE 'Advance Credit from cancelled order ' || COALESCE(v_order.order_number, p_order_id::text)
        END,
        updated_at = now()
    WHERE order_id = p_order_id;
  END IF;

  -- If Delivered, restore stock atomically in deterministic product_id order
  IF v_order.status = 'Delivered' THEN
    FOR v_item IN
      SELECT product_id, SUM(GREATEST(0, COALESCE(quantity, 0)))::integer AS total_qty
      FROM public.order_items
      WHERE order_id = p_order_id AND product_id IS NOT NULL
      GROUP BY product_id
      ORDER BY product_id ASC
    LOOP
      IF v_item.total_qty > 0 THEN
        v_restored_stock := true;
        PERFORM 1 FROM public.products WHERE id = v_item.product_id FOR UPDATE;

        -- Seed Main inventory row if missing so stock_quantity stays consistent
        IF NOT EXISTS (SELECT 1 FROM public.inventory WHERE product_id = v_item.product_id) THEN
          INSERT INTO public.inventory (product_id, warehouse, quantity, updated_at)
          SELECT id, 'Main', COALESCE(stock_quantity, 0), now()
          FROM public.products WHERE id = v_item.product_id
          ON CONFLICT (product_id, warehouse) DO NOTHING;
        END IF;

        INSERT INTO public.inventory (product_id, warehouse, quantity, updated_at)
        VALUES (v_item.product_id, 'Main', v_item.total_qty, now())
        ON CONFLICT (product_id, warehouse) DO UPDATE
          SET quantity = GREATEST(0, public.inventory.quantity) + v_item.total_qty,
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
          v_item.product_id, v_item.total_qty, v_item.total_qty, 'Stock In',
          p_order_id, COALESCE(v_order.order_number, p_order_id::text), 'order_delete', 'Main',
          current_date, v_actor_id,
          'Order ' || COALESCE(v_order.order_number, p_order_id::text) || ' deleted (stock restored)'
        );
      END IF;
    END LOOP;
  END IF;

  DELETE FROM public.order_items WHERE order_id = p_order_id;
  DELETE FROM public.orders WHERE id = p_order_id;

  IF v_order.customer_id IS NOT NULL THEN
    v_signed_due := public.recalculate_customer_balance_internal(v_order.customer_id);
  END IF;

  RETURN jsonb_build_object(
    'deleted', true,
    'already_missing', false,
    'order_id', p_order_id,
    'order_number', v_order.order_number,
    'customer_id', v_order.customer_id,
    'customer_signed_due', v_signed_due,
    'restored_stock', v_restored_stock
  );
END;
$$;

REVOKE ALL ON FUNCTION public.delete_order_atomic(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_order_atomic(uuid) TO authenticated;

-- -----------------------------------------------------------------------------
-- 2. transition_order_status_atomic (Deliver / Cancel / Revert Status + Stock + Collections + Ledger)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.transition_order_status_atomic(
  p_order_id uuid,
  p_new_status text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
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
      'customer_signed_due', COALESCE((SELECT current_due FROM public.customers WHERE id = v_order.customer_id), 0)
    );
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

        -- Ensure inventory row exists
        IF NOT EXISTS (SELECT 1 FROM public.inventory WHERE product_id = v_item.product_id) THEN
          INSERT INTO public.inventory (product_id, warehouse, quantity, updated_at)
          VALUES (v_item.product_id, 'Main', v_prod.stock_quantity, now())
          ON CONFLICT (product_id, warehouse) DO NOTHING;
        END IF;

        -- Deduct from Main first, then other warehouses in deterministic order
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
$$;

REVOKE ALL ON FUNCTION public.transition_order_status_atomic(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.transition_order_status_atomic(uuid, text) TO authenticated;

-- -----------------------------------------------------------------------------
-- 3. delete_collection_atomic (Collection Delete + Parent Order Reversal + Customer Ledger)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.delete_collection_atomic(p_collection_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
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
$$;

REVOKE ALL ON FUNCTION public.delete_collection_atomic(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_collection_atomic(uuid) TO authenticated;

-- -----------------------------------------------------------------------------
-- 4. update_collection_atomic (Atomic Edit + Old/New Order Rebalance + Old/New Customer Ledger)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.update_collection_atomic(
  p_collection_id uuid,
  p_payload jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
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
  v_old_signed_due numeric := 0;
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
    'old_customer_signed_due', v_old_signed_due
  );
END;
$$;

REVOKE ALL ON FUNCTION public.update_collection_atomic(uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_collection_atomic(uuid, jsonb) TO authenticated;

-- -----------------------------------------------------------------------------
-- 5. create_purchase_invoice_atomic (Invoice + Multi-WH Stock In + Immediate Payment + Expense + Supplier Payable)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.create_purchase_invoice_atomic(p_invoice jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor_id uuid;
  v_inv_id uuid;
  v_supplier_id uuid;
  v_supplier_name text;
  v_inv_num text;
  v_chalan_num text;
  v_inv_date date;
  v_wh text;
  v_items jsonb;
  v_item record;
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
  v_inv_num := COALESCE(NULLIF(trim(COALESCE(p_invoice ->> 'invoice_number', '')), ''), 'CH-' || to_char(now(), 'YYYYMMDD') || '-' || substr(replace(v_inv_id::text, '-', ''), 1, 6));
  v_chalan_num := COALESCE(NULLIF(trim(COALESCE(p_invoice ->> 'chalan_number', '')), ''), v_inv_num);
  v_inv_date := COALESCE(NULLIF(trim(COALESCE(p_invoice ->> 'invoice_date', '')), '')::date, current_date);
  v_wh := COALESCE(NULLIF(trim(COALESCE(p_invoice ->> 'warehouse', '')), ''), 'Main');
  IF v_wh = 'Main Warehouse' THEN v_wh := 'Main'; END IF;

  -- Compute authoritative total from items
  SELECT COALESCE(SUM(
    ROUND(
      GREATEST(0, COALESCE((elem ->> 'quantity')::numeric, 0)) *
      GREATEST(0, COALESCE((elem ->> 'unit_cost')::numeric, (elem ->> 'unit_price')::numeric, 0)),
      2
    )
  ), 0)
  INTO v_computed_total
  FROM jsonb_array_elements(v_items) AS elem;

  IF v_computed_total <= 0 THEN
    v_computed_total := ROUND(GREATEST(0, COALESCE((p_invoice ->> 'total_amount')::numeric, 0)), 2);
  END IF;

  v_paid := ROUND(GREATEST(0, COALESCE((p_invoice ->> 'paid_amount')::numeric, 0)), 2);
  v_due := ROUND(GREATEST(0, v_computed_total - v_paid), 2);
  v_pay_status := CASE
    WHEN v_due <= 0.01 AND v_computed_total > 0 THEN 'Paid'
    WHEN v_paid > 0.01 THEN 'Partial'
    ELSE 'Unpaid'
  END;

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

  -- Apply Stock In atomically in deterministic product_id order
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
      PERFORM 1 FROM public.products WHERE id = v_item.product_id FOR UPDATE;
      IF FOUND THEN
        IF NOT EXISTS (SELECT 1 FROM public.inventory WHERE product_id = v_item.product_id) THEN
          INSERT INTO public.inventory (product_id, warehouse, quantity, updated_at)
          SELECT id, 'Main', COALESCE(stock_quantity, 0), now()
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
    END IF;
  END LOOP;

  -- Optional immediate supplier payment + linked cash-flow expense
  IF v_paid > 0 THEN
    v_pay_num := COALESCE(NULLIF(trim(COALESCE(p_invoice ->> 'payment_number', '')), ''), 'PAY-' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 6));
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
$$;

REVOKE ALL ON FUNCTION public.create_purchase_invoice_atomic(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_purchase_invoice_atomic(jsonb) TO authenticated;

-- -----------------------------------------------------------------------------
-- 6. record_supplier_payment_atomic (Payment or Debit Note + Linked Expense + Supplier Payable)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.record_supplier_payment_atomic(p_payment jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor_id uuid;
  v_pay_id uuid;
  v_supplier_id uuid;
  v_supplier_name text;
  v_amount numeric;
  v_pay_num text;
  v_ref_no text;
  v_pay_date date;
  v_pay_type text;
  v_pay_mode text;
  v_pay_method text;
  v_is_debit_note boolean;
  v_invoice_id uuid;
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

  v_pay_num := COALESCE(
    NULLIF(trim(COALESCE(p_payment ->> 'payment_number', '')), ''),
    CASE WHEN v_is_debit_note THEN 'DN-' ELSE 'PAY-' END || substr(replace(v_pay_id::text, '-', ''), 1, 6)
  );
  v_ref_no := COALESCE(NULLIF(trim(COALESCE(p_payment ->> 'reference_no', '')), ''), v_pay_num);
  v_pay_date := COALESCE(NULLIF(trim(COALESCE(p_payment ->> 'payment_date', '')), '')::date, current_date);
  v_invoice_id := COALESCE(
    NULLIF(trim(COALESCE(p_payment ->> 'invoice_id', '')), '')::uuid,
    NULLIF(trim(COALESCE(p_payment ->> 'chalan_id', '')), '')::uuid
  );
  v_notes := NULLIF(trim(COALESCE(p_payment ->> 'notes', '')), '');
  IF v_is_debit_note AND (v_notes IS NULL OR v_notes NOT ILIKE '%[DEBIT_NOTE]%') THEN
    v_notes := '[DEBIT_NOTE] ' || COALESCE(v_notes, COALESCE(p_payment ->> 'reason', 'Purchase Return'));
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

  -- Regular payments create a linked cash-flow expense atomically (Debit Notes do NOT)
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
$$;

REVOKE ALL ON FUNCTION public.record_supplier_payment_atomic(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_supplier_payment_atomic(jsonb) TO authenticated;

-- -----------------------------------------------------------------------------
-- 7. delete_purchase_invoice_atomic (Invoice + Reverse Stock + Linked Stock Tx + Payments + Expenses + Supplier Payable)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.delete_purchase_invoice_atomic(p_invoice_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_inv public.purchase_invoices%ROWTYPE;
  v_wh text;
  v_item record;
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

  -- Reverse received stock atomically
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
        PERFORM 1 FROM public.products WHERE id = v_item.product_id FOR UPDATE;
        IF FOUND THEN
          UPDATE public.inventory
          SET quantity = GREATEST(0, quantity - v_item.qty), updated_at = now()
          WHERE product_id = v_item.product_id AND warehouse = v_wh;

          IF EXISTS (SELECT 1 FROM public.inventory WHERE product_id = v_item.product_id) THEN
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
      END IF;
    END LOOP;
  END IF;

  -- Delete linked stock transactions atomically (prevents reconstructProcurementFromCloudData resurrection!)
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

  -- Delete any expenses referencing the invoice/chalan directly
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
$$;

REVOKE ALL ON FUNCTION public.delete_purchase_invoice_atomic(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_purchase_invoice_atomic(uuid) TO authenticated;

-- -----------------------------------------------------------------------------
-- 8. delete_supplier_payment_atomic (Payment/Debit Note + Linked Stock Tx + Linked Expenses + Supplier Payable)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.delete_supplier_payment_atomic(p_payment_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_pay public.supplier_payments%ROWTYPE;
  v_del_tx_ids uuid[] := ARRAY[]::uuid[];
  v_del_exp_ids uuid[] := ARRAY[]::uuid[];
  v_sup_payable numeric := 0;
BEGIN
  IF (SELECT auth.uid()) IS NULL OR NOT public.is_financial_auditor() THEN
    RAISE EXCEPTION 'Forbidden: only Managers, Accountants, or Super Admins may delete supplier payments' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_pay
  FROM public.supplier_payments
  WHERE id = p_payment_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('deleted', true, 'already_missing', true, 'payment_id', p_payment_id);
  END IF;

  -- Delete linked stock transactions (for Debit Notes) so reconstructProcurementFromCloudData cannot resurrect
  WITH del_tx AS (
    DELETE FROM public.stock_transactions
    WHERE reference_id = p_payment_id
       OR (v_pay.reference_no IS NOT NULL AND reference = v_pay.reference_no)
       OR (v_pay.payment_number IS NOT NULL AND reference = v_pay.payment_number)
    RETURNING id
  )
  SELECT COALESCE(array_agg(id), ARRAY[]::uuid[]) INTO v_del_tx_ids FROM del_tx;

  -- Delete linked supplier payment expenses atomically
  WITH del_exp AS (
    DELETE FROM public.expenses
    WHERE notes ILIKE '%[SPAY_ID:' || p_payment_id::text || ']%'
       OR (
         category ILIKE '%Supplier%'
         AND (
           (v_pay.payment_number IS NOT NULL AND (notes ILIKE '%' || v_pay.payment_number || '%' OR description ILIKE '%' || v_pay.payment_number || '%'))
           OR (v_pay.reference_no IS NOT NULL AND (notes ILIKE '%' || v_pay.reference_no || '%' OR description ILIKE '%' || v_pay.reference_no || '%'))
         )
       )
    RETURNING id
  )
  SELECT COALESCE(array_agg(id), ARRAY[]::uuid[]) INTO v_del_exp_ids FROM del_exp;

  DELETE FROM public.supplier_payments WHERE id = p_payment_id;

  IF v_pay.supplier_id IS NOT NULL THEN
    v_sup_payable := public.recalculate_supplier_payable_internal(v_pay.supplier_id);
  END IF;

  RETURN jsonb_build_object(
    'deleted', true,
    'already_missing', false,
    'payment_id', p_payment_id,
    'payment_number', v_pay.payment_number,
    'supplier_id', v_pay.supplier_id,
    'deleted_stock_tx_ids', to_jsonb(v_del_tx_ids),
    'deleted_expense_ids', to_jsonb(v_del_exp_ids),
    'supplier_payable', v_sup_payable
  );
END;
$$;

REVOKE ALL ON FUNCTION public.delete_supplier_payment_atomic(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_supplier_payment_atomic(uuid) TO authenticated;

-- -----------------------------------------------------------------------------
-- 9. delete_product_atomic (Inventory Cleanup + Hard Delete or Atomic Soft-Archive on FK Reference)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.delete_product_atomic(p_product_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_mode text := 'deleted';
BEGIN
  IF (SELECT auth.uid()) IS NULL OR NOT public.is_manager_or_admin() THEN
    RAISE EXCEPTION 'Forbidden: only Managers or Super Admins may delete products' USING ERRCODE = '42501';
  END IF;

  PERFORM 1 FROM public.products WHERE id = p_product_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('deleted', true, 'mode', 'already_missing', 'id', p_product_id);
  END IF;

  DELETE FROM public.inventory WHERE product_id = p_product_id;

  BEGIN
    DELETE FROM public.products WHERE id = p_product_id;
    v_mode := 'deleted';
  EXCEPTION WHEN foreign_key_violation THEN
    UPDATE public.products
    SET is_active = false,
        stock_quantity = 0,
        updated_at = now()
    WHERE id = p_product_id;
    v_mode := 'archived';
  END;

  RETURN jsonb_build_object('deleted', true, 'mode', v_mode, 'id', p_product_id);
END;
$$;

REVOKE ALL ON FUNCTION public.delete_product_atomic(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_product_atomic(uuid) TO authenticated;

-- -----------------------------------------------------------------------------
-- 10. delete_category_atomic (Active-Product Guard + Unlink Archived Products + Category Delete)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.delete_category_atomic(p_category_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_active_count integer := 0;
BEGIN
  IF (SELECT auth.uid()) IS NULL OR NOT public.is_manager_or_admin() THEN
    RAISE EXCEPTION 'Forbidden: only Managers or Super Admins may delete categories' USING ERRCODE = '42501';
  END IF;

  PERFORM 1 FROM public.categories WHERE id = p_category_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('deleted', true, 'already_missing', true, 'id', p_category_id);
  END IF;

  SELECT COUNT(*)::integer INTO v_active_count
  FROM public.products
  WHERE category_id = p_category_id AND is_active IS NOT FALSE;

  IF v_active_count > 0 THEN
    RAISE EXCEPTION 'Cannot delete category: % active product(s) are linked to it. Reassign those products first.', v_active_count
      USING ERRCODE = '22023';
  END IF;

  UPDATE public.products
  SET category_id = NULL, updated_at = now()
  WHERE category_id = p_category_id AND is_active = false;

  DELETE FROM public.categories WHERE id = p_category_id;

  RETURN jsonb_build_object('deleted', true, 'already_missing', false, 'id', p_category_id);
END;
$$;

REVOKE ALL ON FUNCTION public.delete_category_atomic(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_category_atomic(uuid) TO authenticated;

-- -----------------------------------------------------------------------------
-- 11. delete_customer_atomic (Atomic Relational Pre-Check + Route/Visit Cleanup + Delete)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.delete_customer_atomic(p_customer_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order_count integer := 0;
  v_col_count integer := 0;
BEGIN
  IF (SELECT auth.uid()) IS NULL OR NOT public.is_manager_or_admin() THEN
    RAISE EXCEPTION 'Forbidden: only Managers or Super Admins may delete customers' USING ERRCODE = '42501';
  END IF;

  PERFORM 1 FROM public.customers WHERE id = p_customer_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('deleted', true, 'already_missing', true, 'id', p_customer_id);
  END IF;

  SELECT COUNT(*)::integer INTO v_order_count FROM public.orders WHERE customer_id = p_customer_id;
  SELECT COUNT(*)::integer INTO v_col_count FROM public.collections WHERE customer_id = p_customer_id;

  IF v_order_count > 0 OR v_col_count > 0 THEN
    RAISE EXCEPTION 'Cannot delete customer with % order(s) and % collection(s). Mark the outlet Inactive instead.', v_order_count, v_col_count
      USING ERRCODE = '22023';
  END IF;

  DELETE FROM public.visits WHERE customer_id = p_customer_id;
  DELETE FROM public.route_plan WHERE customer_id = p_customer_id;
  DELETE FROM public.customers WHERE id = p_customer_id;

  RETURN jsonb_build_object('deleted', true, 'already_missing', false, 'id', p_customer_id);
END;
$$;

REVOKE ALL ON FUNCTION public.delete_customer_atomic(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_customer_atomic(uuid) TO authenticated;

NOTIFY pgrst, 'reload schema';

COMMIT;
