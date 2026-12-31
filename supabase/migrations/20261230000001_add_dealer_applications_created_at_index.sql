-- Add an index on dealer_applications(created_at) so server-side ordering
-- (e.g. .order("created_at", { ascending: false })) no longer triggers a
-- sequential scan that times out on large tables.
CREATE INDEX IF NOT EXISTS idx_dealer_applications_created_at
  ON public.dealer_applications (created_at DESC);
