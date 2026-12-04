-- 008: search by meaning with pgvector
--
-- WHAT THIS ADDS
--   * the pgvector extension, which gives Postgres a `vector` column type and
--     the distance operator <=> (cosine distance: smaller = closer in meaning)
--   * policy_documents: one row per policy document of a company
--     (discounts, returns, credit terms ...)
--   * policy_passages: one row per RULE of a document, with the line it sits
--     on (so every answer can cite "discounts, line 4") and its embedding
--   * products.description (one plain sentence), products.sku (a short code)
--     and products.description_embedding, for find_products
--
-- WHY vector(1024)? The column must have exactly as many numbers as the model
-- makes. bge-m3 (Workers AI) makes 1,024. A vector of another length is
-- refused on INSERT, which is what we want: a wrong model fails loudly.
--
-- TENANCY: exactly like step 6. The company (org_id) is in every key and every
-- foreign key, row-level security is FORCED, and USING + WITH CHECK both
-- compare org_id with the company set for the transaction. A search can only
-- ever see the signed-in company's passages, because Postgres itself filters
-- them before the distance is even computed.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE public.policy_documents (
  org_id      text        NOT NULL CHECK (org_id <> ''),
  document_id text        NOT NULL CHECK (document_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),  -- e.g. 'discounts'
  title       text        NOT NULL CHECK (length(trim(title)) > 0),
  version     integer     NOT NULL DEFAULT 1 CHECK (version > 0),          -- +1 each time it is replaced
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  text        NOT NULL,                                         -- user id, or 'npm run embed'
  PRIMARY KEY (org_id, document_id)
);

CREATE TABLE public.policy_passages (
  org_id      text         NOT NULL CHECK (org_id <> ''),
  document_id text         NOT NULL,
  line        integer      NOT NULL CHECK (line > 0),   -- line number in the document, for the citation
  content     text         NOT NULL CHECK (length(trim(content)) > 0),
  model       text         NOT NULL,                    -- which embedder made the vector
  embedding   vector(1024) NOT NULL,
  PRIMARY KEY (org_id, document_id, line),
  -- A passage belongs to a document of the SAME company. Deleting (replacing)
  -- a document removes its passages with it.
  FOREIGN KEY (org_id, document_id) REFERENCES public.policy_documents (org_id, document_id) ON DELETE CASCADE
);

-- Products: a plain sentence about each product, a short code, and the
-- embedding of the sentence.
ALTER TABLE public.products ADD COLUMN description text;
ALTER TABLE public.products ADD COLUMN sku text CHECK (sku ~ '^[A-Z0-9-]{3,24}$');
ALTER TABLE public.products ADD COLUMN description_embedding vector(1024);
ALTER TABLE public.products ADD CONSTRAINT products_sku_unique UNIQUE (org_id, sku);

-- A product for "something to keep vaccines cold": the sample shop sells one
-- insulated cool box. Only the demo company gets it here; npm run seed copies
-- the demo catalogue into real companies.
INSERT INTO public.products (org_id, product_id, name, category_id, price)
SELECT 'demo', 15, 'Insulated Cool Box 25L', c.category_id, 3200
FROM public.categories c WHERE c.org_id = 'demo' AND c.name = 'Household'
ON CONFLICT DO NOTHING;

-- One sentence and one code per sample product, for every company that has
-- that product (the demo company and every company seeded from it).
UPDATE public.products p
SET description = d.description, sku = d.sku
FROM (VALUES
  ('Banaspati Ghee 1kg',      'SR-GHEE-1KG',  'Solid vegetable ghee in a one kilogram tin, used for frying and for making sweets and parathas.'),
  ('Basmati Rice 5kg',        'SR-RICE-5KG',  'Long grain aged basmati rice in a five kilogram bag, for biryani, pulao and everyday cooking.'),
  ('Black Tea 950g',          'SR-TEA-950',   'Strong loose black tea leaves in a 950 gram pack, brewed with milk for doodh patti chai.'),
  ('Cooking Oil 1L',          'SR-OIL-1L',    'Refined liquid cooking oil in a one litre bottle, for frying and everyday cooking.'),
  ('Daal Chana 1kg',          'SR-CHANA-1KG', 'Split chickpea lentils in a one kilogram bag, cooked as daal or ground into besan.'),
  ('Daal Masoor 1kg',         'SR-MASR-1KG',  'Red lentils in a one kilogram bag that cook quickly into a soft daal.'),
  ('Dishwash Bar',            'SR-DISH-BAR',  'A soap bar for washing dishes, pots and pans by hand that cuts through grease.'),
  ('Green Tea 100 bags',      'SR-GTEA-100',  'One hundred green tea bags, a light tea drunk without milk, often after meals.'),
  ('Iodized Salt 800g',       'SR-SALT-800',  'Fine table salt with added iodine in an 800 gram pouch.'),
  ('Laundry Powder 1kg',      'SR-WASH-1KG',  'Washing powder for clothes in a one kilogram pack, for machine and hand washing.'),
  ('Red Chilli Powder 200g',  'SR-CHIL-200',  'Ground hot red chilli in a 200 gram pack that adds heat and colour to curries.'),
  ('Sugar 1kg',               'SR-SUGR-1KG',  'White refined sugar in a one kilogram bag, for tea, desserts and baking.'),
  ('Turmeric 200g',           'SR-HALD-200',  'Ground turmeric (haldi) in a 200 gram pack that gives curries a yellow colour.'),
  ('Wheat Flour 10kg',        'SR-ATTA-10KG', 'Whole wheat flour (atta) in a ten kilogram bag, for roti and chapati.'),
  ('Insulated Cool Box 25L',  'SR-COOL-25L',  'A 25 litre insulated cool box with ice packs that keeps medicines, vaccines, milk or drinks cold for up to two days without electricity.')
) AS d(name, sku, description)
WHERE p.name = d.name;

-- ---------------------------------------------------------------------------
-- Row-level security, FORCED, on both new tables (same rule as 006).
-- products already has it (006), so its new columns are covered too.
-- ---------------------------------------------------------------------------
ALTER TABLE public.policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_documents FORCE  ROW LEVEL SECURITY;
ALTER TABLE public.policy_passages  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_passages  FORCE  ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON public.policy_documents FOR ALL TO mcp_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
CREATE POLICY tenant_isolation ON public.policy_passages FOR ALL TO mcp_connector
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The connector reads passages for search, and (add_policy_document, admins
-- only) replaces a document: DELETE the old passages, INSERT the new ones.
GRANT SELECT, INSERT, UPDATE, DELETE ON public.policy_documents, public.policy_passages TO mcp_connector;

REVOKE TRUNCATE ON public.policy_documents, public.policy_passages FROM CURRENT_USER;
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON public.policy_documents
  FOR EACH STATEMENT EXECUTE FUNCTION public.refuse_truncate();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON public.policy_passages
  FOR EACH STATEMENT EXECUTE FUNCTION public.refuse_truncate();

-- No vector index yet: at a few dozen passages per company an exact scan is
-- fast and exact. Migration 009 adds HNSW and NOTES.md shows the EXPLAIN.
