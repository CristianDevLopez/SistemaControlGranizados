-- Requested by Diego Gallo: start loss tracking on 28 November, Colombia time.
-- This changes reporting only. Requests, counts, cash and stock stay intact.
update public.settings
set data=jsonb_set(data,'{v4}',coalesce(data->'v4','{}'::jsonb)||
  jsonb_build_object('lossTrackingFrom','2026-11-28'))
where branch_id='1a7ad53e-b81a-4fa9-b02f-44eb103f2bcd'
  and not coalesce(data->'v4','{}'::jsonb) ? 'lossTrackingFrom';
update private.branch_runtime set revision=revision+1
where branch_id='1a7ad53e-b81a-4fa9-b02f-44eb103f2bcd';
