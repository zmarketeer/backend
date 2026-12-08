import pg from 'pg';
const c=new pg.Client({connectionString:'postgres://zmarketeer:zmarketeer@localhost:5432/zmarketeer'});
await c.connect();
const r=await c.query(`select i.id, i.status, i.visit_at, cp.name campaign, b.name branch
 from invitations i join influencers f on f.id=i.influencer_id join users u on u.id=f.user_id
 join campaigns cp on cp.id=i.campaign_id join branches b on b.id=i.branch_id
 where u.email='influencer1@example.com' order by i.status`);
console.table(r.rows.map(x=>({id:x.id.slice(0,8), status:x.status, visit:x.visit_at, campaign:x.campaign, branch:x.branch})));
const v=await c.query(`select i.id from invitations i join influencers f on f.id=i.influencer_id join users u on u.id=f.user_id where u.email='influencer1@example.com' and i.status='VISIT_BOOKED' limit 1`);
console.log('LATE_FIXTURE', v.rows[0]?.id);
await c.end();
