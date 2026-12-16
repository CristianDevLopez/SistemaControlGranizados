-- A branch can have multiple requests. Authorizing one rejects the others.
-- Keep the database constraint on the one shift that can be in operation.
create unique index one_operating_shift on public.shifts(branch_id)
  where data->>'status' in ('open', 'provisional');

drop index public.one_active_shift;
