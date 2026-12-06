-- =============================================================================
-- Hamko ERP: Evening Handover Schema Alignment (mfs_amount + slip/PIN columns)
-- Date: 2026-12-06
-- Replaces legacy bkash_amount usage with mfs_amount and aligns RLS policies
-- =============================================================================

ALTER TABLE public.handovers
  ADD COLUMN IF NOT EXISTS handover_number text,
  ADD COLUMN IF NOT EXISTS officer_id uuid,
  ADD COLUMN IF NOT EXISTS officer_name text,
  ADD COLUMN IF NOT EXISTS session_date timestamptz DEFAULT now(),
  ADD COLUMN IF NOT EXISTS total_amount numeric(14,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS cash_amount numeric(14,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS mfs_amount numeric(14,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS cheque_amount numeric(14,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS verification_pin text,
  ADD COLUMN IF NOT EXISTS collection_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS verified_at timestamptz,
  ADD COLUMN IF NOT EXISTS verified_by text,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz DEFAULT now();

-- Ensure RLS policies allow Sales Officers to insert & view their own handovers via officer_id OR sales_rep_id
DROP POLICY IF EXISTS "handovers_select_policy" ON public.handovers;
CREATE POLICY "handovers_select_policy"
  ON public.handovers
  FOR SELECT
  TO authenticated
  USING (
    public.is_financial_auditor()
    OR (
      public.is_active_staff()
      AND (
        sales_rep_id = ANY (ARRAY[public.current_erp_user_id(), (SELECT auth.uid())])
        OR officer_id = ANY (ARRAY[public.current_erp_user_id(), (SELECT auth.uid())])
      )
    )
  );

DROP POLICY IF EXISTS "handovers_insert_policy" ON public.handovers;
CREATE POLICY "handovers_insert_policy"
  ON public.handovers
  FOR INSERT
  TO authenticated
  WITH CHECK (
    public.is_financial_auditor()
    OR (
      public.is_active_staff()
      AND (
        sales_rep_id = ANY (ARRAY[public.current_erp_user_id(), (SELECT auth.uid())])
        OR officer_id = ANY (ARRAY[public.current_erp_user_id(), (SELECT auth.uid())])
      )
    )
  );

CREATE INDEX IF NOT EXISTS idx_handovers_officer_id
  ON public.handovers (officer_id);

CREATE INDEX IF NOT EXISTS idx_handovers_status_created
  ON public.handovers (status, created_at DESC);

NOTIFY pgrst, 'reload schema';
