-- 009: HNSW vector indexes
--
-- Without an index, a search compares the question with EVERY passage the
-- company can see (an exact "sequential scan"). With a few dozen passages per
-- company that takes well under a millisecond and is always exact, so the
-- planner keeps scanning even with these indexes (see `npm run explain`).
--
-- HNSW is a graph of "near neighbours" that finds close vectors quickly on
-- large tables, at the cost of being approximate (it can miss a true nearest
-- neighbour). It starts to matter around tens of thousands of passages per
-- search; until then it mostly costs storage and slower inserts.
--
-- vector_cosine_ops matches the <=> (cosine) operator the search uses; an
-- index built for another operator would never be used.
--
-- MULTI-TENANT NOTE: row-level security filters AFTER the index returns its
-- nearest candidates. With many companies in one table, the index could hand
-- back 40 candidates that all belong to other companies, leaving ours with
-- fewer than three. pgvector 0.8's iterative scan keeps searching until
-- enough rows pass the filter (SET hnsw.iterative_scan = relaxed_order).
-- Revisit this when the table is large; see NOTES.md.
CREATE INDEX policy_passages_embedding_hnsw
  ON public.policy_passages USING hnsw (embedding vector_cosine_ops);

CREATE INDEX products_description_embedding_hnsw
  ON public.products USING hnsw (description_embedding vector_cosine_ops);
