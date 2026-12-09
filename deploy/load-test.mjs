import {spawn} from 'node:child_process';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import http from 'node:http';
import {performance} from 'node:perf_hooks';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {hashHostPassword} from '../server/host-auth.js';
const testPassword=randomBytes(24).toString('hex');
const testPasswordHash=hashHostPassword(testPassword);
let hostCookie='';
const hostPaths=new Set(['/question','/reveal','/reset','/sets','/sets/start','/sets/next','/sets/reveal','/display/background']);
const appDir = process.env.QUIZ_APP_DIR || '/opt/millionaire-quiz/current/server';
const incremental = process.env.UPDATES !== '0';
const roundCount = Number(process.env.LOAD_ROUNDS || 4);
const dir=mkdtempSync('/tmp/quiz-loadtest-');
const processes=[]; const streams=[]; const agents=[];
const totals={bytes:0,events:0,disconnects:0,errors:0};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const report={players:200,streams:202,rounds:[],environment:{cpus:4,backend:'isolated Redis with AOF',proxy:'isolated Nginx, 4 workers, 2048 connections per worker'},started:new Date().toISOString()};
function start(cmd,args,env={}) { const p=spawn(cmd,args,{cwd:appDir,env:{...process.env,...env},stdio:['ignore','pipe','pipe']}); processes.push(p); let log=''; p.stdout.on('data',d=>log+=d); p.stderr.on('data',d=>log+=d); return {p,log:()=>log}; }
async function until(fn,timeout=20000) {const end=Date.now()+timeout; while(!fn()){if(Date.now()>end)throw new Error('Timed out waiting for condition');await sleep(20);}}
function stats(values){const v=[...values].sort((a,b)=>a-b);return {count:v.length,p50_ms:+v[Math.floor(v.length*.5)].toFixed(1),p95_ms:+v[Math.min(v.length-1,Math.floor(v.length*.95))].toFixed(1),max_ms:+v.at(-1).toFixed(1)};}
const agent=new http.Agent({keepAlive:true,maxSockets:250});agents.push(agent);
async function request(path,body){ const begin=performance.now(); return new Promise((resolve,reject)=>{ const data=body===undefined?null:JSON.stringify(body); const req=http.request({hostname:'127.0.0.1',port:18080,path:'/api'+path,method:data?'POST':'GET',agent,headers:{...(data?{'Content-Type':'application/json','Content-Length':Buffer.byteLength(data)}:{}),...(hostPaths.has(path)?{Cookie:hostCookie}:{})}},res=>{let b='';res.on('data',c=>b+=c);res.on('end',()=>{if(res.statusCode>=400){totals.errors++;reject(new Error(`${path}: ${res.statusCode} ${b}`));}else resolve({headers:res.headers,data:JSON.parse(b),ms:performance.now()-begin});});});req.on('error',reject);req.setTimeout(30000,()=>req.destroy(new Error('HTTP timeout')));if(data)req.write(data);req.end();});}
let closing=false; let peakRss=0;
try {
 const redis=start('/usr/bin/redis-server',['--bind','127.0.0.1','--port','16379','--dir',dir,'--appendonly','yes','--save','']);
 await until(()=>redis.log().includes('Ready to accept connections'));
 let app=start('/usr/bin/node',['index.js'],{HOST:'127.0.0.1',PORT:'4001',STORE_BACKEND:'redis',REDIS_URL:'redis://127.0.0.1:16379',NODE_ENV:'test',HOST_PASSWORD_HASH:testPasswordHash});
 await until(()=>app.log().includes('Redis store enabled'));
 writeFileSync(dir+'/nginx.conf',`worker_processes 4; worker_rlimit_nofile 8192; pid ${dir}/nginx.pid; error_log ${dir}/nginx-error.log; events { worker_connections 2048; } http { client_body_temp_path ${dir}/client_temp; proxy_temp_path ${dir}/proxy_temp; fastcgi_temp_path ${dir}/fastcgi_temp; uwsgi_temp_path ${dir}/uwsgi_temp; scgi_temp_path ${dir}/scgi_temp; access_log off; client_max_body_size 1m; server { listen 127.0.0.1:18080; location / { proxy_pass http://127.0.0.1:4001; proxy_http_version 1.1; proxy_set_header Connection ""; proxy_buffering off; proxy_cache off; proxy_read_timeout 24h; } } }`);
 const nginx=start('/usr/sbin/nginx',['-e',dir+'/nginx-error.log','-p',dir,'-c',dir+'/nginx.conf','-g','daemon off;']);
 await until(()=>nginx.p.exitCode!==null || readFileSafe(dir+'/nginx.pid'));
 if(nginx.p.exitCode!==null)throw new Error(nginx.log());
 await request('/health');
 const signedIn=await request('/auth/login',{password:testPassword});
 hostCookie=signedIn.headers['set-cookie'][0].split(';')[0];
 report.host_authentication=true;
 const rssTimer=setInterval(()=>{try{const m=readFileSync(`/proc/${app.p.pid}/status`,'utf8').match(/^VmRSS:\s+(\d+)/m);if(m)peakRss=Math.max(peakRss,Number(m[1]));}catch{}},100);
 try{
 const joined=await Promise.all(Array.from({length:200},(_,i)=>request('/join',{nickname:`LoadTest${i}`})));
 report.join=stats(joined.map(x=>x.ms));
 const ids=joined.map(x=>x.data.playerId);
 const sseAgent=new http.Agent({keepAlive:true,maxSockets:210}); agents.push(sseAgent);
 async function openStream(id){const s={latest:null,count:0,changedAt:0};streams.push(s);return new Promise((resolve,reject)=>{let buffer='',ready=false;const req=http.get({hostname:'127.0.0.1',port:18080,path:'/api/events?'+(incremental?'updates=1&':'')+(id?'playerId='+id:''),agent:sseAgent},res=>{s.res=res;res.on('data',chunk=>{totals.bytes+=chunk.length;buffer+=chunk;let end;while((end=buffer.indexOf('\n\n'))>=0){const frame=buffer.slice(0,end);buffer=buffer.slice(end+2);const line=frame.split('\n').find(l=>l.startsWith('data: '));if(line){const payload=JSON.parse(line.slice(6)); if(frame.startsWith('event: progress')) { const {questionId,...patch}=payload; if(s.latest?.question?.id===questionId)s.latest={...s.latest,...patch}; } else s.latest=payload;s.count++;s.changedAt=performance.now();totals.events++;if(!ready){ready=true;resolve(s);}}}});res.on('end',()=>{if(!closing)totals.disconnects++;});res.on('error',()=>{if(!closing)totals.disconnects++;});});s.req=req;req.on('error',reject);req.setTimeout(30000,()=>req.destroy(new Error('SSE idle timeout')));});}
 await Promise.all([...ids,null,null].map(openStream));
 await until(()=>streams.every(s=>s.latest.playersOnline===200));
 report.allPlayersOnline=true; report.incremental=incremental;
 const questions=JSON.parse(readFileSync(appDir+'/question_sets/oracle-christmas-2026.json')).questions;
 for(let round=0;round<roundCount;round++){
  const q=questions[round % questions.length];
  const sent=performance.now();
  const {data:{questionId}}=await request('/question',{prompt:q.prompt,options:q.options,correctIndex:q.correctIndex});
  await until(()=>streams.every(s=>s.latest.question.id===questionId));
  const questionDelivery=performance.now()-sent;
  const begin=performance.now();
  const result=await Promise.all(ids.map((playerId,i)=>(async()=>{if(round===roundCount-1)await sleep(i*25);return request('/answer',{playerId,answerIndex:q.correctIndex});})()));
  const burst=performance.now()-begin;
  await until(()=>streams.every(s=>s.latest.answerCounts.reduce((a,b)=>a+b,0)===200));
  const countDelivery=performance.now()-begin;
  const revealBegin=performance.now();
  await request('/reveal',{correctIndex:q.correctIndex});
  await until(()=>streams.every(s=>s.latest.question.status==='revealed'&&s.latest.leaderboard.length===200));
  const revealDelivery=performance.now()-revealBegin;
  for (const stream of streams) { assert.ok(stream.latest.leaderboard.every(p=>p.score===(round+1)*10)); }
  for (let i=0;i<200;i++) { assert.equal(streams[i].latest.selfAnswer.answerIndex,q.correctIndex); assert.equal(streams[i].latest.selfAnswer.correct,true); }
  assert.equal(streams[200].latest.selfAnswer,null);
  const r={round:round+1,pattern:round===roundCount-1?'200 answers spread over 5 seconds':'200 simultaneous answers',answer:stats(result.map(x=>x.ms)),all_answers_accepted_ms:+burst.toFixed(1),all_clients_received_counts_ms:+countDelivery.toFixed(1),question_all_clients_ms:+questionDelivery.toFixed(1),reveal_all_clients_ms:+revealDelivery.toFixed(1)};
  report.rounds.push(r);console.log(JSON.stringify(r));
 }
 await sleep(Number(process.env.HOLD_SECONDS || 1)*1000);
 report.hold_seconds=Number(process.env.HOLD_SECONDS || 1);
 report.application_peak_rss_mb=+(peakRss/1024).toFixed(1);
 report.traffic_mb=+(totals.bytes/1024/1024).toFixed(1);
 report.events=totals.events; report.disconnects=totals.disconnects;report.http_errors=totals.errors;
 assert.equal(totals.disconnects,0); assert.equal(totals.errors,0);
 // Verify that acknowledged answers and scores were durably persisted.
 closing=true;
 for(const stream of streams) stream.req.destroy();
 const exited = new Promise(resolve=>app.p.once('exit',resolve));
 app.p.kill('SIGTERM');
 await exited;
 app=start('/usr/bin/node',['index.js'],{HOST:'127.0.0.1',PORT:'4001',STORE_BACKEND:'redis',REDIS_URL:'redis://127.0.0.1:16379',NODE_ENV:'test',HOST_PASSWORD_HASH:testPasswordHash});
 await until(()=>app.log().includes('Quiz server ready'));
 const restored=(await request('/state')).data;
 assert.equal(restored.leaderboard.length,200);
 assert.ok(restored.leaderboard.every(p=>p.score===roundCount*10));
 assert.equal(restored.answers.length,200);
 report.persistence_after_restart=true;
 // Keep the exact pre-restart host cookie: no new login is allowed here.
 await request('/sets');
 report.host_session_after_restart=true;
 await request('/reset',{});
 await request('/sets');
 report.host_session_after_game_reset=true;
 report.success=true;
 }finally{clearInterval(rssTimer);}
}catch(e){report.success=false;report.error=e.stack;process.exitCode=1;}
finally{
 closing=true;for(const s of streams)s.req?.destroy();for(const a of agents)a.destroy();
 for(const p of processes.reverse()){p.kill('SIGTERM');}
 await sleep(500);
 for(const p of processes)if(p.exitCode===null&&p.signalCode===null)p.kill('SIGKILL');
 report.finished=new Date().toISOString();
 writeFileSync(process.env.REPORT_PATH || '/tmp/quiz-loadtest-result.json',JSON.stringify(report,null,2));
 console.log('FINAL_REPORT '+JSON.stringify(report));
 rmSync(dir,{recursive:true,force:true});
}
function readFileSafe(p){try{return readFileSync(p,'utf8')}catch{return null}}
