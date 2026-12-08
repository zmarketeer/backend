import pg from 'pg';
const c=new pg.Client({connectionString:'postgres://zmarketeer:zmarketeer@localhost:5432/zmarketeer'});
await c.connect();
const r=await c.query(`select cv.status, count(*) n, count(cv.url) with_url, count(cv.media_key) with_key
 from coverages cv join invitations i on i.id=cv.invitation_id
 where i.campaign_id='3e995ba5-59df-45c5-b5b1-248bea599b99' group by cv.status order by cv.status`);
console.table(r.rows);
const s=await c.query(`select cv.status, cv.url, cv.media_key from coverages cv join invitations i on i.id=cv.invitation_id
 where i.campaign_id='3e995ba5-59df-45c5-b5b1-248bea599b99' limit 5`);
console.table(s.rows);
await c.end();
