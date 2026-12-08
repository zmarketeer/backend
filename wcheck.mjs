import pg from 'pg';
const c=new pg.Client({connectionString:'postgres://zmarketeer:zmarketeer@localhost:5432/zmarketeer'});
await c.connect();
const a=await c.query(`select count(*)::int windows, count(distinct branch_id)::int branches from visit_windows`);
console.log('windows', JSON.stringify(a.rows));
const b=await c.query(`select w.day_of_week, w.starts_at, w.ends_at, w.max_visitors, h.opens_at, h.closes_at
 from visit_windows w join branch_working_hours h on h.branch_id=w.branch_id and h.kind='VISIT' and h.day_of_week=w.day_of_week limit 3`);
console.log('match', JSON.stringify(b.rows));
const d=await c.query(`select status, count(*)::int n from invitations where visit_at is not null group by status order by status`);
console.log('visits', JSON.stringify(d.rows));
await c.end();
