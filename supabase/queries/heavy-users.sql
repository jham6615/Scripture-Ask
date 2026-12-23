-- Premium readers who asked a lot, or reached the fair-use limit, in the last 60 days. Read-only.
-- Run in the Supabase dashboard (SQL Editor), or: supabase db query --linked -f supabase/queries/heavy-users.sql
--
-- reason: 'reached the limit' = a question was turned away that day (how_many = tries turned away)
--         'busy day'          = 50 or more questions in a day (the limit is 300)
--         'busy month'        = 500 or more in a month (only while a monthly limit is set; it is off for now)
-- To see whose account it is, search the user_id in Authentication -> Users.

select
  case split_part(bucket, ':', 1)
    when 'hit' then 'reached the limit'
    when 'chat' then 'busy day'
    else 'busy month'
  end as reason,
  split_part(bucket, ':', 2) as day_or_month,
  count as how_many,
  replace(subject, 'user:', '') as user_id
from public.ai_usage
where updated_at > now() - interval '60 days'
  and (
    bucket like 'hit:%'
    or (bucket like 'chat:%' and count >= 50)
    or (bucket like 'chat\_month:%' and count >= 500)
  )
order by day_or_month desc, how_many desc;
