import pg from 'pg';
const c=new pg.Client({connectionString:'postgres://zmarketeer:zmarketeer@localhost:5432/zmarketeer'});
await c.connect();
const zone={EG:'Africa/Cairo',SA:'Asia/Riyadh'};
const windows=(await c.query(`select w.id,w.branch_id,w.day_of_week,w.starts_at::text s,w.ends_at::text e,w.max_visitors cap,b.country_code country from visit_windows w join branches b on b.id=w.branch_id`)).rows;
const inv=(await c.query(`select branch_id,visit_at,status from invitations where visit_at is not null and status in ('VISIT_BOOKED','CHECKED_IN','CONTENT_SUBMITTED','PUBLISHED','COMPLETED')`)).rows;
const parts=(at,z)=>{const p=new Intl.DateTimeFormat('en-CA',{timeZone:z,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}).formatToParts(at);const o={};for(const x of p)if(x.type!=='literal')o[x.type]=x.value;return o;};
let unmatched=0; const times=new Set();
for(const i of inv){
  const w=windows.find(w=>w.branch_id===i.branch_id); if(!w){unmatched++;continue;}
  const z=zone[w.country]||'UTC'; const p=parts(new Date(i.visit_at),z);
  const dow=new Date(Date.UTC(+p.year,+p.month-1,+p.day)).getUTCDay(); const hh=`${p.hour==='24'?'00':p.hour}:${p.minute}`;
  times.add(hh);
  if(!windows.find(x=>x.branch_id===i.branch_id&&x.day_of_week===dow&&x.s<=hh&&hh<x.e)) unmatched++;
}
console.log('booked',inv.length,'outside a window',unmatched,'local times',[...times].sort().join(' '));
const w=await c.query(`select count(*)::int n from visit_windows`); const b=await c.query(`select count(*)::int n from branches`);
console.log('windows',w.rows[0].n,'branches',b.rows[0].n);
await c.end();
