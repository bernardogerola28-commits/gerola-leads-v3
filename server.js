const express=require('express'),session=require('express-session'),PgStore=require('connect-pg-simple')(session),{Pool}=require('pg'),bcrypt=require('bcryptjs'),helmet=require('helmet'),limit=require('express-rate-limit');
const niches=require('./niches'),search=require('./search'),path=require('path');
const{hasOwnSite,normalizePhone}=require('./contacts');
const{DATABASE_URL,SESSION_SECRET,ADMIN_EMAIL,ADMIN_PASSWORD,NODE_ENV,PORT=3000}=process.env;
if(!DATABASE_URL||!SESSION_SECRET||!ADMIN_EMAIL||!ADMIN_PASSWORD)throw new Error('Defina DATABASE_URL, SESSION_SECRET, ADMIN_EMAIL e ADMIN_PASSWORD');
const db=new Pool({connectionString:DATABASE_URL}),app=express(),q=async(s,p)=>(await db.query(s,p)).rows;
db.on('error',e=>console.error('[db] conexão ociosa perdida:',e.message));
const allLeads=async()=>(await q('SELECT * FROM leads ORDER BY updated_at DESC')).filter(l=>!hasOwnSite(l.website));
const STATUS=['Novo lead','Interessado','Contatado','Em negociação','Cliente','Não interessado'];
const F=['osm_id','name','niche','phone','whatsapp','address','city','state','website','instagram','lat','lon','source'];
app.set('trust proxy',1);
app.use(helmet({referrerPolicy:{policy:'strict-origin-when-cross-origin'},contentSecurityPolicy:{directives:{scriptSrc:["'self'",'https://unpkg.com'],styleSrc:["'self'",'https://unpkg.com',"'unsafe-inline'"],imgSrc:["'self'",'data:','https://tile.openstreetmap.org','https://unpkg.com'],upgradeInsecureRequests:NODE_ENV==='production'?[]:null}}}));
app.use(express.json({limit:'50kb'}),express.static(path.join(__dirname,'public')));
app.get('/healthz',async(req,res)=>{try{await db.query('SELECT 1');res.status(200).json({ok:true})}catch(error){console.error('[health] database unavailable:',String(error.message||error).slice(0,250));res.status(503).json({ok:false})}});
app.use(session({store:new PgStore({pool:db,createTableIfMissing:true}),secret:SESSION_SECRET,resave:false,saveUninitialized:false,cookie:{httpOnly:true,sameSite:'strict',secure:NODE_ENV==='production',maxAge:288e5}}));
app.post('/api/login',limit({windowMs:9e5,limit:10}),async(req,res)=>{const{email,password}=req.body||{};const[u]=await q('SELECT * FROM users WHERE email=$1',[String(email)]);if(!u||!await bcrypt.compare(String(password),u.hash))return res.status(401).json({error:'E-mail ou senha incorretos'});req.session.regenerate(()=>{req.session.uid=u.id;res.json({ok:true})})});
app.use('/api',(req,res,next)=>req.session.uid?next():res.status(401).json({error:'Faça login'}));
app.post('/api/logout',(req,res)=>req.session.destroy(()=>res.json({ok:true})));
app.get('/api/niches',(req,res)=>res.json(niches.map(({name,category})=>({name,category}))));
app.post('/api/search',limit({windowMs:6e4,limit:6,standardHeaders:true,legacyHeaders:false}),async(req,res)=>{
 const{locations,niches:n}=req.body||{};
 if(!Array.isArray(locations)||!Array.isArray(n)||!locations.length||locations.length>5||!n.length||n.length>20||locations.some(x=>typeof x!=='string'||!x.trim()||x.length>100)||n.some(x=>typeof x!=='string'))return res.status(400).json({error:'Informe de 1 a 5 locais e de 1 a 20 nichos válidos'});
 const cacheStore={
  get:async key=>{const rows=await q('SELECT payload,expires_at FROM search_cache WHERE cache_key=$1 AND expires_at>now()',[key]);return rows[0]?{value:rows[0].payload,expiresAt:new Date(rows[0].expires_at).getTime()}:null},
  set:async(key,value,expiresAt)=>q('INSERT INTO search_cache(cache_key,payload,expires_at) VALUES($1,$2,$3) ON CONFLICT(cache_key) DO UPDATE SET payload=EXCLUDED.payload,expires_at=EXCLUDED.expires_at',[key,JSON.stringify(value),new Date(expiresAt)])
 };
 const r=await search(locations,n,cacheStore);
 if(r.results.length)await q('INSERT INTO found SELECT unnest($1::text[]) ON CONFLICT DO NOTHING',[r.results.map(x=>x.osm_id)]);
 res.json(r)
});
app.get('/api/leads',async(req,res)=>res.json(await allLeads()));
app.post('/api/leads',async(req,res)=>{const b=req.body||{};if(typeof b.osm_id!=='string'||typeof b.name!=='string'||!b.osm_id||!b.name)return res.status(400).json({error:'Dados incompletos'});if(hasOwnSite(b.website))return res.status(400).json({error:'Empresa com site próprio não entra nos leads'});const r=await q(`INSERT INTO leads(${F}) VALUES(${F.map((_,i)=>'$'+(i+1))}) ON CONFLICT(osm_id) DO NOTHING RETURNING id`,F.map(k=>b[k]??null));if(r[0])await q('INSERT INTO history(lead_id,change) VALUES($1,$2)',[r[0].id,'Lead salvo']);res.json({saved:!!r[0]})});
app.patch('/api/leads/:id',async(req,res)=>{const id=parseInt(req.params.id)||0,keys=['name','phone','whatsapp','address','website','instagram','status','notes'].filter(k=>typeof req.body?.[k]==='string');if(!keys.length||(keys.includes('status')&&!STATUS.includes(req.body.status)))return res.status(400).json({error:'Alteração inválida'});
 if(req.body.whatsapp&&keys.includes('whatsapp')){const w=normalizePhone(req.body.whatsapp);if(!w)return res.status(400).json({error:'WhatsApp inválido: use DDD + número'});req.body.whatsapp=w}
 const r=await q(`UPDATE leads SET ${keys.map((k,i)=>`${k}=$${i+2}`)},updated_at=now() WHERE id=$1 RETURNING id`,[id,...keys.map(k=>req.body[k].slice(0,2000))]);if(!r[0])return res.sendStatus(404);await q('INSERT INTO history(lead_id,change) VALUES($1,$2)',[id,keys.map(k=>`${k}: ${req.body[k].slice(0,200)}`).join('; ')]);res.json({ok:true})});
app.delete('/api/leads/:id',async(req,res)=>{const id=Number(req.params.id);if(!Number.isInteger(id)||id<1)return res.status(400).json({error:'Lead inválido'});const c=await db.connect();try{await c.query('BEGIN');await c.query('DELETE FROM history WHERE lead_id=$1',[id]);const r=await c.query('DELETE FROM leads WHERE id=$1',[id]);await c.query('COMMIT');if(!r.rowCount)return res.status(404).json({error:'Este lead já não existe'});res.json({ok:true})}catch(e){await c.query('ROLLBACK').catch(()=>{});throw e}finally{c.release()}});
app.get('/api/leads/:id/history',async(req,res)=>res.json(await q('SELECT change,at FROM history WHERE lead_id=$1 ORDER BY at DESC',[parseInt(req.params.id)||0])));
app.get('/api/stats',async(req,res)=>{const l=await allLeads(),[f]=await q('SELECT count(*) n FROM found');const count=fn=>l.filter(fn).length;const g=c=>Object.entries(l.reduce((m,x)=>{const k=x[c]||'Não informado';m[k]=(m[k]||0)+1;return m},Object.create(null))).map(([k,n])=>({k,n})).sort((a,b)=>b.n-a.n).slice(0,10);res.json({t:{total:l.length,encontradas:f.n,sem_site:l.length,com_tel:count(x=>x.phone),com_wa:count(x=>x.whatsapp),neg:count(x=>x.status==='Em negociação'),clientes:count(x=>x.status==='Cliente')},niche:g('niche'),city:g('city')})});
app.get('/api/export.csv',async(req,res)=>{const cols=['name','niche','status','phone','whatsapp','address','city','state','website','instagram','notes','source'];const cell=v=>{let s=String(v??'');if(/^[=+\-@]/.test(s))s="'"+s;return`"${s.replace(/"/g,'""')}"`};res.attachment('leads.csv').send('\ufeff'+[cols.join(';'),...(await allLeads()).map(l=>cols.map(c=>cell(l[c])).join(';'))].join('\n'))});
app.use((e,req,res,next)=>{console.error(`[http-error] method=${req.method} path=${req.path} status=${e.status||500} message=${String(e.message||e).slice(0,500)}`);if(res.headersSent)return next(e);res.status(e.status||500).json({error:e.status===429?'Muitas pesquisas em pouco tempo. Aguarde um minuto.':'Erro no servidor. Tente novamente.'})});
(async()=>{await db.query(`CREATE TABLE IF NOT EXISTS users(id serial PRIMARY KEY,email text UNIQUE,hash text);
CREATE TABLE IF NOT EXISTS leads(id serial PRIMARY KEY,osm_id text UNIQUE,name text,niche text,phone text,address text,city text,state text,website text,instagram text,lat float,lon float,source text,status text DEFAULT 'Novo lead',notes text DEFAULT '',updated_at timestamptz DEFAULT now());
ALTER TABLE leads ADD COLUMN IF NOT EXISTS whatsapp text DEFAULT '';
CREATE TABLE IF NOT EXISTS history(id serial PRIMARY KEY,lead_id int REFERENCES leads ON DELETE CASCADE,change text,at timestamptz DEFAULT now());
CREATE TABLE IF NOT EXISTS found(osm_id text PRIMARY KEY);
CREATE TABLE IF NOT EXISTS search_cache(cache_key text PRIMARY KEY,payload jsonb NOT NULL,expires_at timestamptz NOT NULL);
CREATE INDEX IF NOT EXISTS search_cache_expires_idx ON search_cache(expires_at);`);
await q('DELETE FROM search_cache WHERE expires_at < now()');
await q('INSERT INTO users(email,hash) VALUES($1,$2) ON CONFLICT(email) DO UPDATE SET hash=$2',[ADMIN_EMAIL,await bcrypt.hash(ADMIN_PASSWORD,12)]);app.listen(PORT,()=>console.log('GEROLA LEADS na porta '+PORT+' | Node '+process.version))})().catch(e=>{console.error('[startup] falha:',e.message||e.code,'- confira DATABASE_URL e se o PostgreSQL está ativo');process.exit(1)});
