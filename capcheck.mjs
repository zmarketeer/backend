import pg from 'pg';
const c=new pg.Client({connectionString:'postgres://zmarketeer:zmarketeer@localhost:5432/zmarketeer'});
await c.connect();
const zone={EG:'Africa/Cairo',SA:'Asia/Riyadh'};
const windows=(await c.query(`select w.id,w.branch_id,w.day_of_week,to_char(w.starts_at,'HH24:MI') s,to_char(w.ends_at,'HH24:MI') e,w.max_visitors cap,b.country_code country,b.name from visit_windows w join branches b on b.id=w.branch_id`)).rows;
const inv=(await c.query(`select branch_id,visit_at,status from invitations where visit_at is not null and status in ('VISIT_BOOKED','CHECKED_IN','CONTENT_SUBMITTED','PUBLISHED','COMPLETED')`)).rows;
const parts=(at,z)=>{const p=new Intl.DateTimeFormat('en-CA',{timeZone:z,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}).formatToParts(at);const o={};for(const x of p)if(x.type!=='literal')o[x.type]=x.value;return o;};
const taken=new Map(); let outside=0;
for(const i of inv){
  const w=windows.find(w=>w.branch_id===i.branch_id); if(!w) continue;
  const z=zone[w.country]||'UTC'; const p=parts(new Date(i.visit_at),z);
  const dow=new Date(Date.UTC(+p.year,+p.month-1,+p.day)).getUTCDay(); const hh=`${p.hour==='24'?'00':p.hour}:${p.minute}`;
  const m=windows.find(x=>x.branch_id===i.branch_id&&x.day_of_week===dow&&x.s<=hh&&hh<x.e);
  if(m) taken.set(m.id,(taken.get(m.id)||0)+1); else outside++;
}
const rows=windows.map(w=>({branch:w.name,day:w.day_of_week,taken:taken.get(w.id)||0,cap:w.cap}));
const bad=rows.filter(r=>r.taken>r.cap);
console.log('windows',rows.length,'booked visits',inv.length,'over cap',bad.length,'outside every window',outside);
if(bad.length) console.table(bad.slice(0,8)); else console.table(rows.filter(r=>r.taken>0));
await c.end();
