-- ============================================================
-- 1stCars — FIX: Admin dashboard read errors on 18 tables
-- File: supabase/migrations/20261230000000_fix_admin_read_rls_policies.sql
--
-- ROOT CAUSE
--   The Admin CMS reads 28 tables (loadCMSData in AdminCMS.tsx).
--   10 succeed; 18 fail because those tables either lack RLS SELECT
--   policies for the authenticated role, or RLS is enabled with no
--   policy at all (Postgres default-deny). The 10 succeeding tables
--   have pre-existing policies from an earlier schema setup not
--   captured in the current migrations folder.
--
--   The 18 failing tables:
--     pages, testimonials, dealers, cities, finance_partners,
--     expenses, offers, sell_requests, inspection_reports,
--     dealer_bids, park_sell, car_images, test_drives, purchases,
--     crm_activities, auction_bids, career_applications,
--     dealer_applications
--
-- WHAT THIS DOES (idempotent — safe to re-run)
--   For each existing table:
--     1. ENABLE ROW LEVEL SECURITY (no-op if already enabled).
--     2. GRANT SELECT to authenticated (table-level privilege).
--     3. CREATE (or REPLACE) a SELECT policy so Admin-role users can
--        read all rows; other roles get scoped access where the
--        table schema supports it (owner-based or role-based).
--   Tables that don't exist yet are skipped gracefully — this
--   migration never fails on a missing table.
--
-- SECURITY PRINCIPLES (preserved)
--   - Admin: full read on all tables.
--   - Public (anon): read only on pages, testimonials, cities
--     (public-facing content). No anon access to sensitive tables.
--   - Seller: read own sell_requests, inspection_reports, dealer_applications.
--   - Dealer: read own dealer record, dealer_bids, offers they made.
--   - Inspector: read inspection_reports assigned to them.
--   - Buyer: read own career_applications.
--   - No service_role key is ever exposed.
--   - RLS is never disabled globally.
-- ============================================================

-- 0. Ensure the role helper exists (defined in sell_car_lead_hardening.sql;
--    re-declared here defensively so this file stands alone).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE p.proname = 'get_auth_user_role' AND n.nspname = 'public'
  ) THEN
    EXECUTE $fn$
      CREATE FUNCTION public.get_auth_user_role()
      RETURNS text
      LANGUAGE sql
      SECURITY DEFINER
      AS $$
        SELECT role::text FROM public.profiles WHERE id = auth.uid();
      $$;
    $fn$;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Helper: grant SELECT + enable RLS + create Admin SELECT policy for a table.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_table text;
  v_pol text;
BEGIN
  FOREACH v_table IN ARRAY [
    'pages', 'testimonials', 'dealers', 'cities', 'finance_partners',
    'expenses', 'offers', 'sell_requests', 'inspection_reports',
    'dealer_bids', 'park_sell', 'car_images', 'test_drives', 'purchases',
    'crm_activities', 'auction_bids', 'career_applications', 'dealer_applications'
  ] LOOP
    -- Skip tables that do not exist (never fail on a missing table).
    IF to_regclass('public.' || v_table) IS NULL THEN
      CONTINUE;
    END IF;

    -- Table-level grant (RLS does not replace GRANT).
    EXECUTE format('GRANT SELECT ON public.%I TO authenticated', v_table);

    -- Enable RLS (idempotent).
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', v_table);

    -- Admin SELECT policy: staff with Admin role read everything.
    v_pol := 'admin_select_' || v_table;
    EXECUTE format(
      $f$
        DROP POLICY IF EXISTS %I ON public.%I;
        CREATE POLICY %I ON public.%I
          FOR SELECT
          TO authenticated
          USING (public.get_auth_user_role() = 'Admin');
      $f$,
      v_pol, v_table, v_pol, v_table
    );
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- Role-scoped SELECT policies (owner-based / role-based), layered on top
-- of the Admin policy above. Non-Admin roles can only read what they own.
-- ---------------------------------------------------------------------------

-- pages — public website content: anon + authenticated can read.
DO $$
BEGIN
  IF to_regclass('public.pages') IS NOT NULL THEN
    EXECUTE $f$
      DROP POLICY IF EXISTS public_select_pages ON public.pages;
      CREATE POLICY public_select_pages ON public.pages
        FOR SELECT
        USING (true);
    $f$;
  END IF;
END $$;

-- testimonials — public reviews: anon + authenticated can read.
DO $$
BEGIN
  IF to_regclass('public.testimonials') IS NOT NULL THEN
    EXECUTE $f$
      DROP POLICY IF EXISTS public_select_testimonials ON public.testimonials;
      CREATE POLICY public_select_testimonials ON public.testimonials
        FOR SELECT
        USING (true);
    $f$;
  END IF;
END $$;

-- cities — public city listings: anon + authenticated can read.
DO $$
BEGIN
  IF to_regclass('public.cities') IS NOT NULL THEN
    EXECUTE $f$
      DROP POLICY IF EXISTS public_select_cities ON public.cities;
      CREATE POLICY public_select_cities ON public.cities
        FOR SELECT
        USING (true);
    $f$;
  END IF;
END $$;

-- dealers — dealer owns their record; Admin sees all.
DO $$
BEGIN
  IF to_regclass('public.dealers') IS NOT NULL THEN
    EXECUTE $f$
      DROP POLICY IF EXISTS dealer_select_own ON public.dealers;
      CREATE POLICY dealer_select_own ON public.dealers
        FOR SELECT
        TO authenticated
        USING (
          public.get_auth_user_role() = 'Admin'
          OR id = auth.uid()
          OR user_id = auth.uid()
        );
    $f$;
  END IF;
END $$;

-- dealer_applications — applicant owns their application; Admin sees all.
DO $$
BEGIN
  IF to_regclass('public.dealer_applications') IS NOT NULL THEN
    EXECUTE $f$
      DROP POLICY IF EXISTS dealer_app_select_own ON public.dealer_applications;
      CREATE POLICY dealer_app_select_own ON public.dealer_applications
        FOR SELECT
        TO authenticated
        USING (
          public.get_auth_user_role() = 'Admin'
          OR user_id = auth.uid()
          OR id = auth.uid()
        );
    $f$;
  END IF;
END $$;

-- career_applications — applicant owns their application; Admin sees all.
DO $$
BEGIN
  IF to_regclass('public.career_applications') IS NOT NULL THEN
    EXECUTE $f$
      DROP POLICY IF EXISTS career_app_select_own ON public.career_applications;
      CREATE POLICY career_app_select_own ON public.career_applications
        FOR SELECT
        TO authenticated
        USING (
          public.get_auth_user_role() = 'Admin'
          OR user_id = auth.uid()
          OR id = auth.uid()
        );
    $f$;
  END IF;
END $$;

-- sell_requests — seller owns their request; Admin sees all.
DO $$
BEGIN
  IF to_regclass('public.sell_requests') IS NOT NULL THEN
    EXECUTE $f$
      DROP POLICY IF EXISTS sell_request_select_own ON public.sell_requests;
      CREATE POLICY sell_request_select_own ON public.sell_requests
        FOR SELECT
        TO authenticated
        USING (
          public.get_auth_user_role() = 'Admin'
          OR seller_id = auth.uid()
          OR user_id = auth.uid()
        );
    $f$;
  END IF;
END $$;

-- inspection_reports — inspector/seller/Admin read; seller sees own.
DO $$
BEGIN
  IF to_regclass('public.inspection_reports') IS NOT NULL THEN
    EXECUTE $f$
      DROP POLICY IF EXISTS inspection_report_select_scoped ON public.inspection_reports;
      CREATE POLICY inspection_report_select_scoped ON public.inspection_reports
        FOR SELECT
        TO authenticated
        USING (
          public.get_auth_user_role() = 'Admin'
          OR public.get_auth_user_role() = 'Inspector'
          OR seller_id = auth.uid()
          OR user_id = auth.uid()
          OR inspector_id = auth.uid()
        );
    $f$;
  END IF;
END $$;

-- offers — dealer sees offers they made; Admin sees all.
DO $$
BEGIN
  IF to_regclass('public.offers') IS NOT NULL THEN
    EXECUTE $f$
      DROP POLICY IF EXISTS offer_select_scoped ON public.offers;
      CREATE POLICY offer_select_scoped ON public.offers
        FOR SELECT
        TO authenticated
        USING (
          public.get_auth_user_role() = 'Admin'
          OR dealer_id = auth.uid()
          OR user_id = auth.uid()
        );
    $f$;
  END IF;
END $$;

-- dealer_bids — dealer sees own bids; Admin sees all.
DO $$
BEGIN
  IF to_regclass('public.dealer_bids') IS NOT NULL THEN
    EXECUTE $f$
      DROP POLICY IF EXISTS dealer_bid_select_own ON public.dealer_bids;
      CREATE POLICY dealer_bid_select_own ON public.dealer_bids
        FOR SELECT
        TO authenticated
        USING (
          public.get_auth_user_role() = 'Admin'
          OR dealer_id = auth.uid()
          OR user_id = auth.uid()
        );
    $f$;
  END IF;
END $$;

-- test_drives — buyer/Admin/Inspector read; buyer sees own.
DO $$
BEGIN
  IF to_regclass('public.test_drives') IS NOT NULL THEN
    EXECUTE $f$
      DROP POLICY IF EXISTS test_drive_select_scoped ON public.test_drives;
      CREATE POLICY test_drive_select_scoped ON public.test_drives
        FOR SELECT
        TO authenticated
        USING (
          public.get_auth_user_role() = 'Admin'
          OR public.get_auth_user_role() = 'Inspector'
          OR buyer_id = auth.uid()
          OR sales_associate_id = auth.uid()
          OR user_id = auth.uid()
        );
    $f$;
  END IF;
END $$;

-- purchases — buyer/Admin read; buyer sees own.
DO $$
BEGIN
  IF to_regclass('public.purchases') IS NOT NULL THEN
    EXECUTE $f$
      DROP POLICY IF EXISTS purchase_select_scoped ON public.purchases;
      CREATE POLICY purchase_select_scoped ON public.purchases
        FOR SELECT
        TO authenticated
        USING (
          public.get_auth_user_role() = 'Admin'
          OR buyer_id = auth.uid()
          OR user_id = auth.uid()
        );
    $f$;
  END IF;
END $$;

-- crm_activities — staff/Admin read; staff sees own activities.
DO $$
BEGIN
  IF to_regclass('public.crm_activities') IS NOT NULL THEN
    EXECUTE $f$
      DROP POLICY IF EXISTS crm_activity_select_scoped ON public.crm_activities;
      CREATE POLICY crm_activity_select_scoped ON public.crm_activities
        FOR SELECT
        TO authenticated
        USING (
          public.get_auth_user_role() = 'Admin'
          OR public.get_auth_user_role() = 'Sales Associate'
          OR staff_id = auth.uid()
          OR customer_id = auth.uid()
          OR user_id = auth.uid()
        );
    $f$;
  END IF;
END $$;

-- auction_bids — dealer/Admin read; dealer sees own bids.
DO $$
BEGIN
  IF to_regclass('public.auction_bids') IS NOT NULL THEN
    EXECUTE $f$
      DROP POLICY IF EXISTS auction_bid_select_scoped ON public.auction_bids;
      CREATE POLICY auction_bid_select_scoped ON public.auction_bids
        FOR SELECT
        TO authenticated
        USING (
          public.get_auth_user_role() = 'Admin'
          OR dealer_id = auth.uid()
          OR user_id = auth.uid()
        );
    $f$;
  END IF;
END $$;

-- park_sell — Admin only (internal operations table).
DO $$
BEGIN
  IF to_regclass('public.park_sell') IS NOT NULL THEN
    EXECUTE $f$
      DROP POLICY IF EXISTS park_sell_select_admin ON public.park_sell;
      CREATE POLICY park_sell_select_admin ON public.park_sell
        FOR SELECT
        TO authenticated
        USING (public.get_auth_user_role() = 'Admin');
    $f$;
  END IF;
END $$;

-- car_images — public image listings: anon + authenticated can read.
DO $$
BEGIN
  IF to_regclass('public.car_images') IS NOT NULL THEN
    EXECUTE $f$
      DROP POLICY IF EXISTS public_select_car_images ON public.car_images;
      CREATE POLICY public_select_car_images ON public.car_images
        FOR SELECT
        USING (true);
    $f$;
  END IF;
END $$;

-- finance_partners — Admin only (sensitive commercial terms).
DO $$
BEGIN
  IF to_regclass('public.finance_partners') IS NOT NULL THEN
    EXECUTE $f$
      DROP POLICY IF EXISTS finance_partner_select_admin ON public.finance_partners;
      CREATE POLICY finance_partner_select_admin ON public.finance_partners
        FOR SELECT
        TO authenticated
        USING (public.get_auth_user_role() = 'Admin');
    $f$;
  END IF;
END $$;

-- expenses — Admin only (sensitive financial data).
DO $$
BEGIN
  IF to_regclass('public.expenses') IS NOT NULL THEN
    EXECUTE $f$
      DROP POLICY IF EXISTS expense_select_admin ON public.expenses;
      CREATE POLICY expense_select_admin ON public.expenses
        FOR SELECT
        TO authenticated
        USING (public.get_auth_user_role() = 'Admin');
    $f$;
  END IF;
END $$;

-- Reload PostgREST schema cache so new policies take effect immediately.
NOTIFY pgrst, 'reload schema';

-- ---------------------------------------------------------------------------
-- VERIFY (run each in a fresh SQL query after applying):
--   SELECT tablename, policyname, roles, cmd
--     FROM pg_policies WHERE schemaname = 'public'
--     ORDER BY tablename, policyname;
--
--   -- Expect 42501 if a non-Admin role tries to read a protected table:
--   SET ROLE authenticated; -- (only works inside a session with auth.uid())
--   SELECT count(*) FROM public.expenses;  -- Admin only
--   SELECT count(*) FROM public.pages;     -- public, OK
-- ============================================================
