-- Per-partner friend discount % (11 Dec 2026). 0 = standard Rs 200 / Rs 300 off; 1-50 = % off the full plan price.
ALTER TABLE referrers ADD COLUMN discount_pct INTEGER NOT NULL DEFAULT 0;
