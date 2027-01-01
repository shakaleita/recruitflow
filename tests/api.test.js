const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createServer } = require('node:net');
async function freePort() {
  const srv = createServer();
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  await new Promise(resolve => srv.close(resolve));
  return port;
}
async function start() {
  const dir = mkdtempSync(join(tmpdir(), 'portfolio-api-'));
  const port = await freePort();
  const child = spawn(process.execPath, ['server.js'], { cwd: join(__dirname, '..'), env: {...process.env, PORT: String(port), DB_FILE: join(dir, 'test.db')}, stdio: 'ignore' });
  const base = `http://127.0.0.1:${port}`;
  for (let i=0; i<80; i++) {
    if (child.exitCode !== null) throw Error('Server terminated early');
    try { const r=await fetch(base + '/api/jobs'); if(r.ok) return {child,dir,base}; } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  child.kill(); rmSync(dir, {recursive:true,force:true});
  throw Error('Timed out waiting for application');
}
async function json(base,path,method='GET',data) {
 const r=await fetch(base+path,{method,headers:{'content-type':'application/json'},...(data?{body:JSON.stringify(data)}:{})});
 return [r.status,await r.json()];
}
test('real API: create, list, and reject invalid input', async t => {
 const {child,dir,base}=await start();
 t.after(()=>{child.kill();rmSync(dir,{recursive:true,force:true})});
 const [badStatus]=await json(base,'/api/jobs','POST',{});
 assert.equal(badStatus,400);
 const [createStatus]=await json(base,'/api/jobs','POST',{"title": "Platform Engineer", "department": "Engineering"});
 assert.equal(createStatus,200);
 const [listStatus,items]=await json(base,'/api/jobs');
 assert.equal(listStatus,200);assert.equal(items.length,1);
 const [secondStatus]=await json(base,'/api/candidates','POST',{"name": "Sam Lee", "email": "sam@example.com", "job_id": 1});
 assert.equal(secondStatus,200);
 const [,secondItems]=await json(base,'/api/candidates');
 assert.equal(secondItems.length,1);
});


test('CSV export endpoint: documented, read-only, safely cached', async t => {
  const {child,dir,base}=await start();
  t.after(()=>{child.kill();rmSync(dir,{recursive:true,force:true})});
  const response=await fetch(base+'/api/export/candidates.csv');
  assert.equal(response.status,200);
  assert.match(response.headers.get('content-type'),/text\/csv/i);
  assert.equal(response.headers.get('cache-control'),'no-store');
  const contents=await response.text();
  assert.ok(contents.includes('"id"'));
});

test('workflow history captures one transition and ignores no-op updates', async t=>{
  const {child,dir,base}=await start();
  t.after(()=>{child.kill();rmSync(dir,{recursive:true,force:true})});
  assert.equal((await json(base,"/api/jobs","POST",{"title":"Audit Role"}))[0],200);
  assert.equal((await json(base,"/api/candidates","POST",{"name":"Ada","email":"ada@example.com","job_id":1}))[0],200);
  assert.equal((await json(base,"/api/candidates/1/stage","PATCH",{"stage":"interview"}))[0],200);
  let [status,events]=await json(base,'/api/candidates/1/history');
  assert.equal(status,200);
  assert.equal(events.length,1);
  assert.equal(events[0].new_value,"interview");
  assert.equal((await json(base,"/api/candidates/1/stage",'PATCH',{"stage":"interview"}))[0],200);
  const [,eventsAfterNoop]=await json(base,'/api/candidates/1/history');
  assert.equal(eventsAfterNoop.length,1);

  assert.equal((await json(base,'/api/candidates/999999/history'))[0],404);
});

test('recruitment funnel reports per-job counts without applicant PII',async t=>{
  const {child,dir,base}=await start();
  t.after(()=>{child.kill();rmSync(dir,{recursive:true,force:true})});
  await json(base,'/api/jobs','POST',{title:'Privacy-aware recruiter'});
  await json(base,'/api/candidates','POST',{name:'Private Candidate',email:'private@example.com',job_id:1});
  await json(base,'/api/candidates/1/stage','PATCH',{stage:'hired'});
  const [status,report]=await json(base,'/api/recruiting/funnel');
  assert.equal(status,200);
  assert.equal(report.candidates,1);
  assert.equal(report.jobs[0].hired,1);
  assert.equal(report.jobs[0].hiring_rate_percent,100);
  assert.ok(!JSON.stringify(report).includes('private@example.com'));
  assert.ok(!JSON.stringify(report).includes('Private Candidate'));
});

test('candidate email uniqueness is case-insensitive per job',async t=>{
 const {child,dir,base}=await start();
 t.after(()=>{child.kill();rmSync(dir,{recursive:true,force:true})});
 await json(base,'/api/jobs','POST',{title:'Engineer role'});
 await json(base,'/api/jobs','POST',{title:'Designer role'});
 assert.equal((await json(base,'/api/candidates','POST',
   {name:'A',email:'person@example.com',job_id:1}))[0],200);
 assert.equal((await json(base,'/api/candidates','POST',
   {name:'Other',email:'PERSON@example.com',job_id:1}))[0],409);
 assert.equal((await json(base,'/api/candidates','POST',
   {name:'Same applicant, different role',email:'PERSON@example.com',job_id:2}))[0],200);
 const [,all]=await json(base,'/api/candidates');
 assert.equal(all.length,2);
});


test('atomic batch state changes reject stale records and preserve history',async t=>{
 const {child,dir,base}=await start();
 t.after(()=>{child.kill();rmSync(dir,{recursive:true,force:true})});
 assert.equal((await json(base,'/api/jobs','POST',{title:'Synthetic role'}))[0],200);
 const [s,a]=await json(base,'/api/candidates','POST',{"name":"QA candidate","email":"qa1@example.invalid","job_id":1});
 const [s2,b]=await json(base,'/api/candidates','POST',{"name":"QA candidate","email":"qa2@example.invalid","job_id":1});
 assert.equal(s,200);assert.equal(s2,200);
 const changes=[{id:a.lastInsertRowid,expected:'applied',next:'screening'},{id:b.lastInsertRowid,expected:'interview',next:'screening'}];
 assert.equal((await json(base,'/api/candidates/batch-stage','POST',{changes}))[0],409);
 assert.equal((await json(base,'/api/candidates/'+a.lastInsertRowid+'/history'))[1].length,0);
 changes[1].expected='applied';
 assert.deepEqual(await json(base,'/api/candidates/batch-stage','POST',{changes}),[200,{processed:2,changed:2}]);
 assert.equal((await json(base,'/api/candidates/'+a.lastInsertRowid+'/history'))[1].length,1);
 assert.equal((await json(base,'/api/candidates/batch-stage','POST',{changes}))[0],409);
 assert.equal((await json(base,'/api/candidates/batch-stage','POST',{changes:[changes[0],changes[0]]}))[0],400);
});
