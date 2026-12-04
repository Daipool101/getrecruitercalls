-- Friend's referral discount (₹200 Profile Makeover / ₹300 Done-For-You) on verified referrals. 6 Dec 2026.
-- The Worker also adds this column by itself (ensureSchema), so running this is optional.
ALTER TABLE leads ADD COLUMN discount_inr INTEGER DEFAULT 0;
