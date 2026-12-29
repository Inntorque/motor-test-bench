import test from 'node:test';
import assert from 'node:assert/strict';
import {Recordings} from '../browser/storage.ts';
import {exportRows} from '../browser/recording-export.ts';
import {utc} from '../browser/bytes.ts';

test('CSV and JSONL preserve order, quotes, missing cells and Chinese text across parts',async()=>{
  const records=[{rows:[{num:0,name:'第 "一" 行'}]},{rows:[{num:1,extra:'a,b'}]}];
  const store={count:async()=>records.length,get:async key=>records[Number(key.slice(-10))]};
  const csv=await exportRows(store,'rows:','csv');
  assert.equal(await csv.body.text(),'num,name,extra\r\n"0","第 ""一"" 行",\r\n"1",,"a,b"\r\n');
  const jsonl=await exportRows(store,'rows:','jsonl');
  assert.deepEqual((await jsonl.body.text()).trim().split('\n').map(JSON.parse),records.flatMap(part=>part.rows));
  const filtered=await exportRows(store,'rows:','csv',['num'],row=>row.num===0);
  assert.equal(await filtered.body.text(),'num\r\n"0"\r\n');
  delete records[0];
  await assert.rejects(exportRows(store,'rows:','jsonl'),/缺少数据分块/);
});
test('failed initial report releases the recorder, retries preserve the exact failed batch',async t=>{
  let fail=true;
  const writes=[];
  const store={async put(key,value){
    if (key.startsWith('chunks:')) writes.push([key,structuredClone(value.rows)]);
    if (fail) throw Error('quota');
  }};
  const r=new Recordings(store,()=>({log:{connected:true,snapshot:{receivedAt:utc()}}}),()=>({}));
  t.after(()=>clearInterval(r.timer));
  await assert.rejects(r.start(),/quota/);
  assert.equal(r.live,null);
  assert.equal(r.timer,undefined);
  fail=false;
  const report=await r.start();
  r.observe('note',{v:1});
  fail=true;
  await assert.rejects(r.flush(),/quota/);
  r.observe('note',{v:2});
  fail=false;
  await r.flush();
  assert.deepEqual(writes[0],writes[1]);
  assert.notEqual(writes[1][0],writes[2][0]);
  assert.equal(writes[2][1].length,1);
  assert.equal(r.buffer.length,0);
  await r.stop(report.id);
});
test('accumulated writes have a finite limit and cannot be marked complete after data loss',async t=>{
  const r=new Recordings({put:async()=>{}},()=>({}),()=>({}),true);
  t.after(()=>clearInterval(r.timer));
  const {id}=await r.start();
  r.buffer.length=65536;
  r.observe('note',{v:2});
  assert.equal(r.buffer.length,65536);
  r.buffer=[];
  const report=await r.stop(id);
  assert.equal(report.state,'interrupted');
  assert.equal(report.droppedRows,1);
});
