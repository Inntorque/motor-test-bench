import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, readdir, rm, mkdir, rename} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import {DataArchive, ParameterCsv} from '../desktop/archive.mjs';
import {Recordings, DesktopRecordStore} from '../browser/storage.ts';

async function fixture(t) {
  const directory = await mkdtemp(resolve(tmpdir(),'bench-autosave-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const archive = new DataArchive(directory);
  let subject = {motor:null,driverBoard:null,testSetup:null};
  const recording = new Recordings(new DesktopRecordStore({call:(_method,args)=>archive.write(args.archive)}),()=>({}),()=>subject,true);
  t.after(()=>clearInterval(recording.timer));
  await recording.start({name:'自动采集'});
  const folder = resolve(directory,(await readdir(directory))[0]);
  return {recording,archive,folder,setSubject:value=>{subject=value;}};
}

test('automatic saving starts without devices and preserves every frame and current subject in native files',async t=>{
  const {recording,folder,setSubject} = await fixture(t);
  setSubject({motor:{name:'M,1'},driverBoard:{name:'D1'},testSetup:{id:'fixture',name:'裸机',ratio:1}});
  const frames=Array.from({length:1000},(_,i)=>[i+1,100+i/1000,i,200]);
  recording.observe('sensor_frames',{config:{torqueDecimals:2,speedDecimals:1},frames});
  await recording.flush();
  const rows=(await readFile(resolve(folder,'timeline.jsonl'),'utf8')).trim().split('\n').map(JSON.parse);
  const sensorRows=rows.filter(row=>row.source==='sensor_frames');
  assert.equal(sensorRows.length,1000);
  assert.equal(sensorRows[999].sensor_sequence,1000);
  assert.equal(sensorRows[999].torque_Nm,9.99);
  assert.equal(sensorRows[0].motor_name,'M,1');
  assert.match(await readFile(resolve(folder,'timeline.csv'),'utf8'),/"M,1"/);
  recording.observe('operation_request',{path:'/fixture/stop'});
  await recording.stop(null);
  const report=JSON.parse(await readFile(resolve(folder,'report.json'),'utf8'));
  assert.equal(report.state,'complete'); assert.equal(report.running,false);
  assert.equal(report.counts.sensor_frames,1000);assert.equal(report.files.csv,'timeline.csv');
  assert.match(await readFile(resolve(folder,'timeline.jsonl'),'utf8'),/fixture\/stop/);
});

test('failed native append retains the data and retries without duplicate rows',async t=>{
  const {recording,folder} = await fixture(t);
  const jsonl=resolve(folder,'timeline.jsonl');
  await mkdir(jsonl);
  await assert.rejects(recording.flush());
  assert.equal(recording.buffer.length,1);
  assert.equal(await readFile(resolve(folder,'timeline.csv'),'utf8'),'');
  await rm(jsonl,{recursive:true});
  await recording.flush();
  assert.equal(recording.buffer.length,0);
  assert.equal((await readFile(jsonl,'utf8')).trim().split('\n').length,1);
});

test('auto save resumes with valid CSV headers when its active directory is moved',async t=>{
  const {recording,folder}=await fixture(t);
  recording.observe('operation_request',{path:'/before-move'});
  await recording.flush();
  await rename(folder,folder+'-moved');
  recording.observe('operation_request',{path:'/after-move'});
  await recording.flush();
  recording.observe('operation_request',{path:'/after-recovery'});
  await recording.stop(null);
  for(const name of ['timeline.csv','measurements.csv','characteristics.csv']){
    const original=await readFile(resolve(folder+'-moved',name),'utf8');
    const recovered=await readFile(resolve(folder,name),'utf8');
    const header=original.split('\r\n')[0];
    assert.equal(recovered.split('\r\n')[0],header);
    assert.equal(recovered.split(header).length,2);
  }
  const timeline=await readFile(resolve(folder,'timeline.jsonl'),'utf8');
  assert.match(timeline,/after-move/);
  assert.match(timeline,/after-recovery/);
  assert.doesNotMatch(timeline,/before-move/);
  const report=JSON.parse(await readFile(resolve(folder,'report.json'),'utf8'));
  assert.equal(report.archiveResumedFromPart['timeline.csv'],1);
  assert.equal(report.state,'complete');
});

test('desktop backlog flush is split into bounded chunks without losing rows',async t=>{
  const chunks=[];
  const recording=new Recordings({put:async(key,value)=>{if(key.startsWith('chunks:'))chunks.push(value.rows);}},()=>({}),()=>({}),true);
  t.after(()=>clearInterval(recording.timer));
  await recording.start();
  for(let i=0;i<4096;i++)recording.observe('test_sample',{i});
  await recording.stop(null);
  assert.deepEqual(chunks.map(rows=>rows.length),[2048,2048,1]);
  const samples=chunks.flat().filter(row=>row.source==='test_sample').map(row=>JSON.parse(row.payload_json).i);
  assert.deepEqual(samples,Array.from({length:4096},(_,i)=>i));
});

test('archive rejects paths supplied in a recording identifier',async t=>{
  const {archive} = await fixture(t);
  await assert.rejects(archive.write({id:'../../outside',report:{}}),/标识无效/);
});

test('each motor CSV stays with its automatic archive when the selected directory changes',async t=>{
  const {recording,archive,folder}=await fixture(t);
  const csv=new ParameterCsv();
  const firstId='1'.repeat(32),secondId='2'.repeat(32);
  const header={part:0,body:'value\r\n',startedAt:0};
  const previous=await csv.write({...header,id:firstId},await archive.directoryForRun(recording.live.id));
  assert.equal(previous.file,resolve(folder,`电机运行-1970-01-01T08-00-00-${firstId}.csv`));
  archive.directory=resolve(archive.directory,'selected');
  await csv.write({id:firstId,part:1,body:'1\r\n'});
  await recording.stop(null);
  await recording.start({name:'自动采集'});
  const nextFolder=await archive.directoryForRun(recording.live.id);
  assert.equal(resolve(nextFolder,'..'),archive.directory);
  const next=await csv.write({...header,id:secondId},nextFolder);
  await csv.write({id:secondId,part:1,body:'2\r\n'});
  await recording.flush();
  assert.deepEqual(await readFile(previous.file,'utf8'),'value\r\n1\r\n');
  assert.deepEqual(await readFile(next.file,'utf8'),'value\r\n2\r\n');
  assert.ok((await readdir(nextFolder)).includes('measurements.csv'));
  await assert.rejects(archive.directoryForRun('/untrusted/path'),/找不到/);
  await assert.rejects(csv.write({...header,id:'3'.repeat(32)},next.file),error=>error.message.includes(next.file)&&error.message.includes('电机运行-'));
});

test('an unsuccessful final save keeps automatic acquisition active for another close attempt',async t=>{
  const {recording,folder} = await fixture(t);
  const jsonl=resolve(folder,'timeline.jsonl');await mkdir(jsonl);
  await assert.rejects(recording.stop(null));
  assert.equal(recording.live.running,true);
  recording.observe('operation_request',{path:'/after-failure'});
  await rm(jsonl,{recursive:true});await recording.stop(null);
  assert.match(await readFile(jsonl,'utf8'),/after-failure/);
});

test('aligned measurement CSV is written with the raw files and an append failure rolls all files back', async t=>{
  const {recording,folder}=await fixture(t);
  recording.source=()=>({'torque-sensor':{connected:true,snapshot:{receivedAt:Date.now()/1000,torque:-2,speed:600}}});
  recording.capture();
  const file=resolve(folder,'measurements.csv');await mkdir(file);
  await assert.rejects(recording.flush());
  assert.equal(await readFile(resolve(folder,'timeline.csv'),'utf8'),'');
  assert.equal(await readFile(resolve(folder,'timeline.jsonl'),'utf8'),'');
  await rm(file,{recursive:true});await recording.flush();
  const lines=(await readFile(file,'utf8')).trim().split('\r\n');
  assert.equal(lines.length,2);assert.match(lines[0],/sensor_age_s/);assert.match(lines[0],/motor_supply_actual_power_W/);
  assert.equal((await readFile(resolve(folder,'timeline.jsonl'),'utf8')).trim().split('\n').map(JSON.parse).filter(r=>r.source==='measurement').length,1);
});


test('characteristic table contains only accepted stage points and is saved with the raw evidence',async t=>{
  const {recording,folder}=await fixture(t);
  recording.observe('sensor_frames',{config:{torqueDecimals:2,speedDecimals:1},frames:[[1,100,99,500]]});
  recording.observe('characteristic_point',{runId:'sweep',stage:0,kind:'stage',torque:0,measuredTorque:.1,speed:100,power:1,voltage:24,current:1,inputPower:24,efficiency:100/24,startedAt:100,receivedAt:101,sampleCount:10,electricalCount:10,toleranceNm:.03});
  await recording.stop(null);
  const csv=(await readFile(resolve(folder,'characteristics.csv'),'utf8')).trim().split('\r\n');
  assert.equal(csv.length,2);assert.match(csv[0],/torque,speed/);assert.doesNotMatch(csv[0],/measuredTorque/);assert.match(csv[1],/sweep/);
  const report=JSON.parse(await readFile(resolve(folder,'report.json'),'utf8'));assert.equal(report.characteristicPoints.length,1);assert.equal(report.files.characteristics,'characteristics.csv');
  assert.match(await readFile(resolve(folder,'timeline.jsonl'),'utf8'),/sensor_frames/);
});

test('a sweep stopped before the first point persists its reason without producing an empty chart',async t=>{
  const {recording,folder}=await fixture(t);
  const summary={id:'1'.repeat(32),reason:'制动电源反馈过期',measurementEndedAt:Date.now()/1000};
  recording.observe('characteristic_end',summary);
  await recording.stop(null);
  const report=JSON.parse(await readFile(resolve(folder,'report.json'),'utf8'));
  assert.deepEqual(report.characteristicRuns,[summary]);
  assert.equal((await readdir(folder)).some(file=>file.endsWith('.svg')),false);
});
