import pg from 'pg';
const c = new pg.Client({connectionString:'postgres://zmarketeer:zmarketeer@localhost:5432/zmarketeer'});
await c.connect();
const mode = process.argv[2];
if (mode === 'show') {
  const r = await c.query(`select i.id, u.email, i.status, i.visit_at from invitations i join influencers f on f.id=i.influencer_id join users u on u.id=f.user_id order by i.created_at`);
  console.table(r.rows);
} else if (mode === 'late') {
  const r = await c.query(`update invitations i set visit_at = timestamptz '2026-12-02 13:00:00+02' from influencers f, users u where u.id=f.user_id and f.id=i.influencer_id and u.email='influencer1@example.com' and i.status='VISIT_BOOKED' returning i.id, i.visit_at`);
  console.table(r.rows);
} else if (mode === 'restore') {
  const r = await c.query(`update invitations i set visit_at = timestamptz '2026-12-11 13:00:00+02' from influencers f, users u where u.id=f.user_id and f.id=i.influencer_id and u.email='influencer1@example.com' and i.status='VISIT_BOOKED' returning i.id, i.visit_at`);
  console.table(r.rows);
}
await c.end();
