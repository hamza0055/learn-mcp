-- 016: the MONTHLY sales threshold for the sales.threshold_reached event (step 15)
--
-- company_settings.sales_threshold (migration 007) is the value from which
-- ONE order counts as large. The event needs a different number: the
-- month's TOTAL sales at which managers want an alert. An admin changes it
-- with update_company_settings; 0 turns the event off.
ALTER TABLE public.company_settings
  ADD COLUMN monthly_sales_threshold numeric(12,2) NOT NULL DEFAULT 500000 CHECK (monthly_sales_threshold >= 0);
