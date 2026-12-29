import {now, SerialQueue, utc} from './bytes.ts';
import type {DeviceIo} from './messages.ts';
import {alignedColumns, alignmentLimits, measurementFields, type RecordingContext} from './recording-data.ts';
import {csvCell, uid, rowsPerPart, maxBufferedRows} from './storage.ts';
export {parameterRow} from './recording-data.ts';

export interface ParameterRecordingStatus {running:boolean; filePath:string; rows:number; error:string; saving?:boolean}
interface RunFile extends ParameterRecordingStatus {
  id:string; archiveId:string; startedAt:number; started:number; driveKey:string; lastOnAt:number;
  droppedRows:number; part:number; buffer:string[]; pendingCount:number; lastFlush:number; writing:boolean; completion?:Promise<void>;
}
const columns = [...new Set(['time_beijing','time_unix_ms','elapsed_s','run_id','test_kind','phase',
  'motor_name','driver_board_name','test_setup_name','reduction_ratio',...measurementFields])];

export class ParameterRecording {
  private readonly queue = new SerialQueue();
  private run?:RunFile;
  private isolatedAt = -Infinity;
  private readonly io:DeviceIo;
  lastFailure = '';
  constructor(io:DeviceIo) {this.io=io;}

  get running() {return this.run?.running===true;}
  status(): ParameterRecordingStatus {
    const run=this.run;
    return {running:this.running,saving:run?.saving===true,filePath:run?.filePath ?? '',rows:run?.rows ?? 0,
      error:run?.error || this.lastFailure};
  }
  private async write(run:RunFile) {
    try {
      if (run.part===0) {
        const result=await this.io.call('parameter-write',{parameter:{
          id:run.id,archiveId:run.archiveId,startedAt:run.startedAt,part:0,body:'\ufeff'+columns.join(',')+'\r\n',
        }}) as {file:string};
        run.filePath=result.file; run.part=1;
      }
      // A lost acknowledgement must retry the same batch even if more rows arrived.
      let remaining=run.buffer.length;
      while (remaining>0) {
        run.pendingCount ||= Math.min(remaining,rowsPerPart);
        const count=run.pendingCount;
        const result=await this.io.call('parameter-write',{parameter:{
          id:run.id,part:run.part,body:run.buffer.slice(0,count).join(''),
        }}) as {restarted?:boolean};
        run.rows=(result.restarted ? 0 : run.rows)+count;
        run.buffer.splice(0,count); run.part++; run.pendingCount=0; remaining-=count;
      }
      run.error=run.droppedRows?'参数记录写入积压，缺少 '+run.droppedRows+' 行':'';
    } catch (error) {
      run.error=error.message;
      throw error;
    }
  }
  capture(devices,archiveId:string | (()=>string),subject,context:RecordingContext) {
    const stamp=utc(), clock=now();
    const drive=devices['current-motor'];
    const motor=drive?.snapshot?.motor;
    const age=stamp-motor?.updated_at;
    const output=drive?.connected && motor?.available===true && age>=0 && age<=alignmentLimits['current-motor'] ? motor.output_on : null;
    const driveKey=drive?.connected ? JSON.stringify([drive.snapshot?.deviceUid,drive.snapshot?.bootId]) : '';
    if (this.running && driveKey && this.run.driveKey!==driveKey) void this.stop().catch(()=>{});
    if (!this.running && output===true && motor.updated_at>this.isolatedAt) {
      this.lastFailure='';
      this.run={id:uid(),archiveId:typeof archiveId==='function' ? archiveId() : archiveId,startedAt:stamp,started:clock,driveKey,lastOnAt:motor.updated_at,
        running:true,filePath:'',rows:0,error:'',droppedRows:0,part:0,buffer:[],pendingCount:0,lastFlush:-Infinity,writing:false};
    }
    const run=this.run;
    if (!run?.running) return;
    if (output===true) run.lastOnAt=Math.max(run.lastOnAt,motor.updated_at);
    const row={...alignedColumns(devices,stamp,subject.testSetup?.ratio,context),
      elapsed_s:Math.round((clock-run.started)*1000)/1000,run_id:run.id,test_kind:context.kind,phase:context.phase,
      motor_name:subject.motor?.name,driver_board_name:subject.driverBoard?.name,
      test_setup_name:subject.testSetup?.name,reduction_ratio:subject.testSetup?.ratio};
    if (run.buffer.length<maxBufferedRows) run.buffer.push(columns.map(key=>csvCell(row[key])).join(',')+'\r\n');
    else run.error='参数记录写入积压，缺少 '+(++run.droppedRows)+' 行';
    if (output===false && motor.updated_at>=run.lastOnAt) void this.stop().catch(()=>{});
    else if (!run.writing && clock-run.lastFlush>=1) {
      run.writing=true; run.lastFlush=clock;
      void this.queue.run(()=>this.write(run)).catch(()=>{}).finally(()=>{run.writing=false;});
    }
  }
  flush() {
    const run=this.run;
    return run?.running ? this.queue.run(()=>this.write(run)) : run?.completion;
  }
  powerIsolated() {
    this.isolatedAt=utc();
    return this.stop();
  }
  stop() {
    const run=this.run;
    if (!run?.running) return run?.completion;
    run.running=false;
    run.saving=true;
    run.completion=this.queue.run(async()=>{
      await this.write(run);
      if (run.droppedRows) throw new Error(run.error);
    }).catch(error=>{
      this.lastFailure=run.error;
      throw error;
    }).finally(()=>{run.saving=false;});
    return run.completion;
  }
}
