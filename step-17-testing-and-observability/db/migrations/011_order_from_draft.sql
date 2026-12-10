-- 011: remember which draft an order came from (step 11)
--
-- submit_draft turns a user's draft (kept in their UserState Durable Object)
-- into an order here, THEN clears the draft. If the network fails between
-- those two steps, the draft is still there and the user retries. Without
-- this column the retry would create a SECOND order.
--
-- So every order made from a draft carries the draft's id, and the unique
-- index below lets each draft become at most one order per company. On a
-- retry, create_order finds the order that already exists for that draft and
-- returns it instead of making a new one (an "idempotent" submit).
--
-- Orders made directly with create_order leave it NULL; a unique index allows
-- any number of NULLs. Row-level security on orders already covers the new
-- column, and the connector already has SELECT, INSERT, UPDATE on orders.

ALTER TABLE public.orders
  ADD COLUMN source_draft_id text CHECK (source_draft_id IS NULL OR length(source_draft_id) BETWEEN 1 AND 64);

CREATE UNIQUE INDEX orders_source_draft_unique ON public.orders (org_id, source_draft_id);
