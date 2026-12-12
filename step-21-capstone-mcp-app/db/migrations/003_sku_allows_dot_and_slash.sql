-- 003: SKUs may also contain "." and "/" (real catalogs use codes like
-- CBL-2.5MM or PIPE-1/2IN). Found by the manual eval (E22) on 12 Dec 2026:
-- the old rule refused "CBL-2.5MM". This only WIDENS what is accepted, so
-- every existing row still passes and older code keeps working.
ALTER TABLE public.products DROP CONSTRAINT IF EXISTS products_sku_check;
ALTER TABLE public.products ADD CONSTRAINT products_sku_check
  CHECK (sku ~ '^[A-Z0-9][A-Z0-9./-]{1,39}$');
