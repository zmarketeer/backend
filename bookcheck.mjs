import pg from 'pg';
const c=new pg.Client({connectionString:'postgres://zmarketeer:zmarketeer@localhost:5432/zmarketeer'});
await c.connect();
const r=await c.query(`select i.status, to_char(i.visit_at at time zone 'Africa/Cairo','YYYY-MM-DD HH24:MI') cairo, i.qr_token is not null qr, b.name branch, w.starts_at::text w_start, w.ends_at::text w_end, w.max_visitors cap
 from invitations i join branches b on b.id=i.branch_id left join visit_windows w on w.branch_id=i.branch_id and w.day_of_week=extract(dow from (i.visit_at at time zone 'Africa/Cairo'))::int
 where i.status='VISIT_BOOKED' and (i.visit_at at time zone 'Africa/Cairo') > now()::date order by i.visit_at limit 3`);
console.table(r.rows);
const occ=await c.query(`select count(*)::int n from invitations i where i.branch_id=(select branch_id from invitations where status='VISIT_BOOKED' order by visit_at limit 1) and i.visit_at is not null and i.status in ('VISIT_BOOKED','CHECKED_IN','CONTENT_SUBMITTED','PUBLISHED','COMPLETED')`);
console.log('held on that branch', occ.rows[0].n);
await c.end();
