-- Limited-time influencer offer (12 Dec 2026): after this time (ISO, UTC) friends get no discount. NULL = no end.
ALTER TABLE referrers ADD COLUMN offer_ends TEXT;
