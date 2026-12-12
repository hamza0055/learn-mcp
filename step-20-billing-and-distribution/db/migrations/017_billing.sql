-- 017: BILLING (step 20): each company's plan, its Stripe Checkout sessions,
-- and the Stripe events already applied.
--
-- WHERE IT LIVES. Billing is Stockroom's own record about a customer, not the
-- customer's business data, so it is kept in the SHARED database for every
-- company, also for a dedicated-tier company (whose orders live in its own
-- database). That way the Stripe webhook, which has no signed-in user, looks
-- in ONE place. migrate:all still creates the tables in every tenant
-- database (same migrations everywhere); only the shared copy is used.
--
-- Same rules as every business table: org_id on every row, row-level
-- security FORCED, the company set per transaction by forTenant().
--
--   company_plans       one row per company: plan, Stripe ids, status, and
--                       the time of the Stripe event that last changed it
--                       (plan_event_at), so an OLDER event can't undo a newer one
--   checkout_sessions   every Checkout session the SERVER created: which
--                       company, which plan, who asked. The webhook finds the
--                       company ONLY from here, never from Stripe metadata
--   stripe_events       every Stripe event id already processed, so a repeat
--                       delivery does nothing (idempotency)
--   usage_limit_override  (column) a lower or higher monthly limit for one
--                       company, set by the owner script for demos and reviewers

CREATE TABLE public.company_plans (
  org_id                  text PRIMARY KEY CHECK (org_id <> ''),
  plan                    text NOT NULL DEFAULT 'free' CHECK (plan IN ('free', 'pro', 'team')),
  status                  text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'past_due', 'canceled')),
  stripe_customer_id      text UNIQUE,
  stripe_subscription_id  text UNIQUE,
  plan_event_at           timestamptz,          -- Stripe's event.created of the change applied last
  usage_limit_override    integer CHECK (usage_limit_override IS NULL OR usage_limit_override >= 0),
  updated_at              timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.checkout_sessions (
  session_id   text PRIMARY KEY CHECK (session_id LIKE 'cs_%'),
  org_id       text NOT NULL CHECK (org_id <> ''),
  plan         text NOT NULL CHECK (plan IN ('pro', 'team')),
  created_by   text NOT NULL,
  status       text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'completed', 'expired')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
CREATE INDEX checkout_sessions_org ON public.checkout_sessions (org_id, created_at DESC);

CREATE TABLE public.stripe_events (
  event_id     text PRIMARY KEY CHECK (event_id LIKE 'evt_%'),
  org_id       text NOT NULL CHECK (org_id <> ''),
  type         text NOT NULL,
  outcome      text NOT NULL,                   -- applied | ignored_older | ignored_type
  processed_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.company_plans     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_plans     FORCE  ROW LEVEL SECURITY;
ALTER TABLE public.checkout_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.checkout_sessions FORCE  ROW LEVEL SECURITY;
ALTER TABLE public.stripe_events     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stripe_events     FORCE  ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON public.company_plans FOR ALL TO mcp_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
CREATE POLICY tenant_isolation ON public.checkout_sessions FOR ALL TO mcp_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
CREATE POLICY tenant_isolation ON public.stripe_events FOR ALL TO mcp_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON public.company_plans, public.checkout_sessions, public.stripe_events TO mcp_connector;

-- THE NARROW LOOKUPS for the webhook. A Stripe webhook arrives with no
-- signed-in user, so forced row-level security shows it NOTHING. These two
-- functions run as their owner (SECURITY DEFINER, which bypasses RLS) but
-- each returns exactly ONE value, the company id, for ONE id the caller
-- already holds (a Checkout session id or a subscription id from a
-- signature-verified Stripe event). No plan, no other column, no list. The
-- webhook then sets that company with forTenant() before it changes anything.
CREATE FUNCTION public.billing_company_for_session(p_session_id text) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
AS $$ SELECT org_id FROM public.checkout_sessions WHERE session_id = p_session_id $$;

CREATE FUNCTION public.billing_company_for_subscription(p_subscription_id text) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp
AS $$ SELECT org_id FROM public.company_plans WHERE stripe_subscription_id = p_subscription_id $$;

REVOKE ALL ON FUNCTION public.billing_company_for_session(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.billing_company_for_subscription(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.billing_company_for_session(text) TO mcp_connector;
GRANT EXECUTE ON FUNCTION public.billing_company_for_subscription(text) TO mcp_connector;
