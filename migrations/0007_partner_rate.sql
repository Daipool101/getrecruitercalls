-- Per-partner commission rate (9 Dec 2026). Default 20%; the owner can set e.g. 30% for an influencer on /admin/.
ALTER TABLE referrers ADD COLUMN commission_pct INTEGER NOT NULL DEFAULT 20;
