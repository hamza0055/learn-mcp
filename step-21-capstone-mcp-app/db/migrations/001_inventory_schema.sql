-- 001: Stockroom Inventory's business schema, in third normal form (3NF).
--
-- One fact, one place:
--   suppliers               who we buy from, their lead time and terms
--   products                what we stock, its reorder rule and preferred supplier
--   stock_movements         EVERY change to stock (opening, received, sold, ...);
--                           stock on hand is NOT stored, it is the sum of the
--                           movements (view stock_levels), so it can't drift
--   purchase_orders         one order to one supplier, with its approval status
--   purchase_order_lines    what the order asks for, at what unit cost
--   company_settings        per-company currency and approval threshold
--
-- Every business row carries org_id (the company, from the verified token).
-- Foreign keys include org_id, so a row can only ever point at a row of
-- the SAME company: (org_id, supplier_id) -> suppliers (org_id, id).
-- Row-level security is added in 002.

CREATE TABLE public.suppliers (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id          text NOT NULL CHECK (org_id <> ''),
  name            text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  email           text CHECK (email IS NULL OR length(email) <= 254),
  phone           text CHECK (phone IS NULL OR length(phone) <= 40),
  lead_time_days  integer NOT NULL DEFAULT 7 CHECK (lead_time_days BETWEEN 0 AND 180),
  -- Payment and return terms as the supplier wrote them (served as a resource).
  terms           text NOT NULL DEFAULT '' CHECK (length(terms) <= 4000),
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, name),
  UNIQUE (org_id, id)
);

CREATE TABLE public.products (
  id                    bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id                text NOT NULL CHECK (org_id <> ''),
  sku                   text NOT NULL CHECK (sku ~ '^[A-Z0-9][A-Z0-9-]{1,39}$'),
  name                  text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  unit                  text NOT NULL DEFAULT 'each' CHECK (length(unit) BETWEEN 1 AND 20),
  unit_cost             numeric(12,2) NOT NULL CHECK (unit_cost >= 0),
  -- Reorder rule: when stock on hand falls to reorder_point or below,
  -- suggest ordering reorder_qty from the preferred supplier.
  reorder_point         integer NOT NULL DEFAULT 0 CHECK (reorder_point >= 0),
  reorder_qty           integer NOT NULL DEFAULT 1 CHECK (reorder_qty > 0),
  preferred_supplier_id bigint,
  active                boolean NOT NULL DEFAULT true,
  created_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, sku),
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, preferred_supplier_id) REFERENCES public.suppliers (org_id, id)
);

CREATE TABLE public.purchase_orders (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id           text NOT NULL CHECK (org_id <> ''),
  -- The number people say ("PO 1004"), unique within the company.
  po_number        integer NOT NULL CHECK (po_number > 0),
  supplier_id      bigint NOT NULL,
  status           text NOT NULL CHECK (status IN ('pending_approval', 'approved', 'sent', 'received', 'rejected', 'cancelled', 'expired')),
  needs_approval   boolean NOT NULL,
  notes            text NOT NULL DEFAULT '' CHECK (length(notes) <= 1000),
  created_by       text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  decided_by       text,
  decided_at       timestamptz,
  decision_note    text CHECK (decision_note IS NULL OR length(decision_note) <= 500),
  sent_at          timestamptz,
  expected_by      date,
  received_at      timestamptz,
  received_by      text,
  reminders_sent   integer NOT NULL DEFAULT 0 CHECK (reminders_sent >= 0),
  last_reminder_at timestamptz,
  -- The Workflow run that follows this order (approval, sending, delivery).
  workflow_id      text,
  UNIQUE (org_id, po_number),
  UNIQUE (org_id, id),
  FOREIGN KEY (org_id, supplier_id) REFERENCES public.suppliers (org_id, id)
);

CREATE TABLE public.purchase_order_lines (
  org_id      text NOT NULL CHECK (org_id <> ''),
  po_id       bigint NOT NULL,
  line_no     integer NOT NULL CHECK (line_no BETWEEN 1 AND 50),
  product_id  bigint NOT NULL,
  quantity    integer NOT NULL CHECK (quantity BETWEEN 1 AND 100000),
  -- The price agreed for THIS order (the product's cost may change later).
  unit_cost   numeric(12,2) NOT NULL CHECK (unit_cost >= 0),
  PRIMARY KEY (org_id, po_id, line_no),
  UNIQUE (org_id, po_id, product_id),
  FOREIGN KEY (org_id, po_id) REFERENCES public.purchase_orders (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id) REFERENCES public.products (org_id, id)
);

CREATE TABLE public.stock_movements (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  org_id      text NOT NULL CHECK (org_id <> ''),
  product_id  bigint NOT NULL,
  -- + in, - out. Never zero.
  quantity    integer NOT NULL CHECK (quantity <> 0 AND quantity BETWEEN -100000 AND 100000),
  reason      text NOT NULL CHECK (reason IN ('opening', 'received', 'sold', 'returned', 'damaged', 'adjustment', 'count')),
  note        text NOT NULL DEFAULT '' CHECK (length(note) <= 500),
  -- Set for 'received' movements: which purchase order the goods came on.
  po_id       bigint,
  created_by  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, product_id) REFERENCES public.products (org_id, id),
  FOREIGN KEY (org_id, po_id) REFERENCES public.purchase_orders (org_id, id)
);
CREATE INDEX stock_movements_product ON public.stock_movements (org_id, product_id, created_at DESC);

CREATE TABLE public.company_settings (
  org_id              text PRIMARY KEY CHECK (org_id <> ''),
  currency            text NOT NULL DEFAULT 'PKR' CHECK (currency ~ '^[A-Z]{3}$'),
  -- Purchase orders whose total is ABOVE this need a manager's approval.
  approval_threshold  numeric(14,2) NOT NULL DEFAULT 50000 CHECK (approval_threshold >= 0),
  updated_by          text,
  updated_at          timestamptz NOT NULL DEFAULT now()
);

-- Stock on hand, derived (never stored): the sum of every movement.
-- security_invoker: the view runs with the CALLER's rights, so the callers'
-- row-level security applies to it (a view normally runs as its owner).
CREATE VIEW public.stock_levels WITH (security_invoker = true) AS
  SELECT p.org_id, p.id AS product_id, COALESCE(SUM(m.quantity), 0)::integer AS on_hand
  FROM public.products p
  LEFT JOIN public.stock_movements m ON m.org_id = p.org_id AND m.product_id = p.id
  GROUP BY p.org_id, p.id;
