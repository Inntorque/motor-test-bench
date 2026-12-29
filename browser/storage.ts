import {csvCell,exportRows} from './recording-export.ts';
export {csvCell};
import {characteristicFields,isOutputPoint} from './characteristic-points.ts';
import {sensorColumns,motorColumns,supplyColumns,brakeColumns,alignedColumns,measurementFields,alignmentLimits} from './recording-data.ts';
import type {RecordingContext} from './recording-data.ts';
import profile from '../profiles/bench.json' with {type:'json'};
import {jsonValue,jsonText,utc,now,finite,SerialQueue} from './bytes.ts';
export const uid = () => crypto.randomUUID().replaceAll('-','');
export class BrowserStore {
  declare db;
  declare prefix: string;

  constructor(app) { this.prefix = app + ':'; }
  async open() {
    this.db = await new Promise((resolve,reject) => {
      const request = indexedDB.open('inntorque-browser-tests',2);
      request.onupgradeneeded = event => {
        const data=event.oldVersion===0?request.result.createObjectStore('data'):request.transaction.objectStore('data');
        data.createIndex('startedAt','startedAt');
      };
      request.onblocked=()=>reject(new Error('请关闭其他测功机页面后重新打开以升级记录索引'));
      request.onsuccess = () => {request.result.onversionchange=()=>request.result.close();resolve(request.result);}; request.onerror = () => reject(request.error);
    });
    return this;
  }
  transaction(mode, action) {
    return new Promise((resolve,reject) => {
      const transaction = this.db.transaction('data',mode), store = transaction.objectStore('data');
      let result;
      const request = action(store);
      request.onsuccess = () => { result = request.result; };
      transaction.oncomplete = () => resolve(result);
      transaction.onerror = () => reject(transaction.error); transaction.onabort = () => reject(transaction.error || new Error('浏览器记录写入已取消'));
    });
  }
  get(key) { return this.transaction('readonly',store => store.get(this.prefix + key)); }
  put(key:string,value:unknown) {
    // IndexedDB clones plain sample rows. Avoid serializing each chunk twice.
    return this.transaction('readwrite',store => store.put(key.startsWith('chunks:')?value:jsonValue(value),this.prefix + key));
  }
  count(prefix:string) {
    const range=IDBKeyRange.bound(this.prefix+prefix,this.prefix+prefix+'\uffff');
    return this.transaction('readonly',store=>store.count(range)) as Promise<number>;
  }
  latest(prefix:string,accept=(report)=>!!report?.id) {
    const key=this.prefix+prefix;
    return new Promise<any[]>((resolve,reject)=>{
      const tx=this.db.transaction('data','readonly');
      const request=tx.objectStore('data').index('startedAt').openCursor(null,'prev');
      const reports=[];
      request.onsuccess=()=>{
        const cursor=request.result;
        if (!cursor) return;
        if (String(cursor.primaryKey).startsWith(key) && accept(cursor.value)) reports.push(cursor.value);
        if (reports.length<200) cursor.continue();
      };
      tx.oncomplete=()=>resolve(reports);
      tx.onabort=()=>reject(tx.error || new Error('读取历史记录失败'));
    });
  }
}
const subjectGroups = {motor:'motors',driverBoard:'driverBoards',testSetup:'testSetups'} as const;
type SubjectKind = keyof typeof subjectGroups;

function subjectName(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 80) throw new Error('请输入 1–80 字的名称');
  return value.trim();
}

export class TestSubjects {
  private writes = new SerialQueue();
  declare busy;
  declare data;
  declare store;

  constructor(store,busy) { this.store = store; this.busy = busy; }
  async initialize() {
    this.data = await this.store.get('subjects');
    if (!this.data) {
      const motor = {id:uid(),name:profile.motor.label};
      this.data = {schema:2,motors:[motor],driverBoards:[],selected:{motorId:'',driverBoardId:'',testSetupId:''},testSetups:[{id:uid(),motorId:motor.id,name:'原带减速箱配置（待确认）',hasGearbox:true,gearboxName:'',ratio:profile.motor.nameplate.reduction_ratio,axis:'output',massKg:null,volumeL:null,revision:0,ratioConfirmed:false,ratioSource:'旧设备档案；待现场核对'}]};
      await this.store.put('subjects',this.data);
    }
  }
  status() { return {...structuredClone(this.data),configurationLocked:!!this.busy()}; }
  selection() {
    const {selected} = this.data;
    const motor = this.data.motors.find(item => item.id === selected.motorId) || null;
    const driverBoard = this.data.driverBoards.find(item => item.id === selected.driverBoardId) || null;
    const testSetup = this.data.testSetups.find(item => item.id === selected.testSetupId && item.motorId === selected.motorId) || null;
    return structuredClone({motor,driverBoard,testSetup});
  }
  editable() { if (this.busy()) throw new Error('测试或记录进行中，请结束后再切换或修改测试配置'); }
  private change<T>(edit: (data: typeof this.data) => T) {
    return this.writes.run(async () => {
      const data = structuredClone(this.data);
      const result = edit(data);
      await this.store.put('subjects',data);
      this.data = data;
      return {catalog:this.status(),item:result};
    });
  }
  create(kind: 'motor' | 'driverBoard',name) {
    return this.change(data => {
      if (kind !== 'motor' && kind !== 'driverBoard') throw new Error('未知档案类型');
      const group = data[subjectGroups[kind]], clean = subjectName(name);
      const existing = group.find(item => item.name.toLowerCase() === clean.toLowerCase());
      if (existing) return existing;
      const item = {id:uid(),name:clean};
      group.push(item);
      return item;
    });
  }
  rename(kind: 'motor' | 'driverBoard',id,name) {
    return this.change(data => {
      if (kind !== 'motor' && kind !== 'driverBoard') throw new Error('未知档案类型');
      if (data.selected[kind+'Id'] === id) this.editable();
      const group = data[subjectGroups[kind]], clean = subjectName(name);
      const item = group.find(entry => entry.id === id);
      if (!item) throw new Error('档案不存在');
      if (group.some(entry => entry.id !== id && entry.name.toLowerCase() === clean.toLowerCase())) throw new Error('该名称已被使用');
      item.name = clean;
      return item;
    });
  }
  remove(kind: SubjectKind,id) {
    return this.change(data => {
      if (!Object.hasOwn(subjectGroups,kind)) throw new Error('未知档案类型');
      const key = subjectGroups[kind];
      if (!data[key].some(item => item.id === id)) throw new Error('档案不存在');
      if (data.selected[kind+'Id'] === id) {
        this.editable();
        data.selected[kind+'Id'] = '';
        if (kind === 'motor') data.selected.testSetupId = '';
      }
      data[key] = data[key].filter(item => item.id !== id);
      if (kind === 'motor') data.testSetups = data.testSetups.filter(item => item.motorId !== id);
    });
  }
  saveSetup(value) {
    return this.change(data => {
      this.editable();
      if (typeof value.name !== 'string' || !value.name.trim() || value.name.trim().length > 80 || typeof value.hasGearbox !== 'boolean') throw new Error('请填写配置名称并选择裸机或带减速箱');
      const ratio = finite(value.ratio,'减速比',.000001);
      if (!value.hasGearbox && ratio !== 1) throw new Error('裸机减速比必须为 1');
      if (!data.motors.some(item => item.id === value.motorId)) throw new Error('请先选择电机');
      const existing = data.testSetups.find(item => item.id === value.id && item.motorId === value.motorId);
      if (value.id && !existing) throw new Error('测试配置不存在或不属于所选电机');
      if (data.testSetups.some(item => item.id !== value.id && item.motorId === value.motorId && item.name.toLowerCase() === value.name.trim().toLowerCase())) throw new Error('该电机下已有同名配置');
      const item = {id:value.id || uid(),motorId:value.motorId,name:value.name.trim(),hasGearbox:value.hasGearbox,gearboxName:value.hasGearbox ? String(value.gearboxName || '').slice(0,80) : '',ratio,axis:value.hasGearbox ? 'output' : 'motor',massKg:value.massKg == null ? null : finite(value.massKg,'质量',Number.MIN_VALUE),volumeL:value.volumeL == null ? null : finite(value.volumeL,'体积',Number.MIN_VALUE),revision:(existing?.revision || 0) + 1,ratioConfirmed:true,ratioSource:'操作者保存的测试配置'};
      if (existing) data.testSetups[data.testSetups.indexOf(existing)] = item;
      else data.testSetups.push(item);
      return item;
    });
  }
  async select(value) {
    const change = await this.change(data => {
      this.editable(); const result: {motorId?: string; driverBoardId?: string; testSetupId?: string} = {};
      for (const [key,group] of [['motorId','motors'],['driverBoardId','driverBoards']]) {
        const id = value[key] || '';
        if (typeof id !== 'string' || id && !data[group].some(item => item.id === id)) throw new Error('选择的电机或驱动板不存在');
        result[key] = id;
      }
      result.testSetupId = value.testSetupId || '';
      if (result.testSetupId && !data.testSetups.some(item => item.id === result.testSetupId && item.motorId === result.motorId)) throw new Error('测试配置不属于所选电机');
      if (value.hasGearbox !== undefined) {
        const motor = data.motors.find(item=>item.id===result.motorId);
        if (!motor || typeof value.hasGearbox !== 'boolean') throw new Error('请选择电机及是否带减速箱');
        const ratio = value.hasGearbox ? finite(value.ratio,'减速比',.000001) : 1;
        const previous = data.testSetups.find(item=>item.id===result.testSetupId);
        if (!previous || previous.ratioConfirmed===false || previous.hasGearbox!==value.hasGearbox || previous.ratio!==ratio) {
          let setup = data.testSetups.find(item=>item.motorId===motor.id && item.gearboxSetting);
          if (!setup) {
            setup = {id:uid(),motorId:motor.id,gearboxSetting:true,gearboxName:'',massKg:null,volumeL:null,revision:0};
            data.testSetups.push(setup);
          }
          Object.assign(setup,{hasGearbox:value.hasGearbox,ratio,axis:value.hasGearbox?'output':'motor',
            name:value.hasGearbox?'带减速箱':'裸机',revision:setup.revision+1,ratioConfirmed:true,ratioSource:'电机减速箱设置'});
          result.testSetupId = setup.id;
        }
        motor.defaultSetupId = result.testSetupId;
      }
      data.selected = result;
    });
    return change.catalog;
  }
}
const fields = ['elapsed_s','recording_elapsed_s','source_recording_elapsed_s','pc_recorded_unix_s','phase','source','source_received_unix_s','sensor_sequence','torque_Nm','sensor_speed_rpm','shaft_power_W','commanded_iq_A','reported_iq_reference_A','actual_iq_A','actual_id_A','rotor_position_deg','output_position_deg','rotor_speed_rpm','output_speed_rpm','motor_ntc_C','motor_output_on','motor_mode','motor_fault','supply_target_voltage_V','supply_target_current_A','supply_actual_voltage_V','supply_actual_current_A','supply_actual_power_W','supply_output_on','supply_max_voltage_V','supply_max_current_A','brake_target_torque_Nm','brake_feedback_torque_Nm','brake_command_current_A','payload_json','motor_name','driver_board_name','test_setup_id','test_setup_name','gearbox_name','has_gearbox','reduction_ratio','measurement_axis','measured_object_mass_kg','measured_object_volume_L'];
const extraFields = ['timestamp_basis','sensor_stream_id','sensor_batch_id','sensor_frame_index','sensor_batch_size','run_id','test_kind','shaft_power_signed_W',...measurementFields];
const allFields = [...new Set([...fields,...extraFields])];
const alignedFields = [...new Set(['elapsed_s','recording_elapsed_s','pc_recorded_unix_s','timestamp_basis','run_id','test_kind','phase',...measurementFields,...fields.slice(fields.indexOf('motor_name'))])];
const desktopCsvHeaders = Object.fromEntries(Object.entries({
  'timeline.csv':allFields,'measurements.csv':alignedFields,'characteristics.csv':characteristicFields,
}).map(([name,columns])=>[name,'\ufeff'+columns.join(',')+'\r\n']));
export const rowsPerPart=2048;
export const maxBufferedRows=65536;
export class Recordings {
  declare phase;
  declare automatic: boolean;
  declare source: () => Record<string, {connected?: boolean; snapshot?: {receivedAt:number;torque?:number;speed?:number}}>;
  declare stamps: {} | undefined;
  declare store;
  declare subject;
  declare timer: number | undefined;

  context: () => RecordingContext = () => ({});
  drain = () => {};
  paused = false;
  private resumedAt = -Infinity;
  startedMonotonic = 0; hadMeasurements = false;
  private beforeFinalReport?: Promise<unknown>;
  private pendingCount=0;
  private finalizing=false;
  private starting=false;
  private flushing=false;
  private historyCache?:Promise<any[]>;
  private scheduleFlush() {
    this.timer=setInterval(()=>{
      if (this.flushing) return;
      this.flushing=true;
      const report=this.live;
      void this.flush().catch(error=>{report.error=error.message;}).finally(()=>{this.flushing=false;});
    },1000);
  }
  live = null; buffer = []; queue = new SerialQueue(); part = 0;
  constructor(store,source,subject,automatic=false) { this.store = store; this.source = source; this.subject = subject; this.automatic = automatic; }
  async initialize() {
    for (const report of await this.history()) if (report.running) {
      report.running = false; report.state = 'interrupted'; report.reason = '网页已关闭或重新加载，记录中断；已有数据保留'; report.finishedAt = utc();
      await this.store.put(`reports:recordings:${report.id}`,report);
    }
  }
  status() { return this.live ? structuredClone(this.live) : null; }
  async history() {
    this.historyCache??=this.store.latest('reports:recordings:',value=>value?.recordSchema===2 && !!value.id);
    try {
      const reports=await this.historyCache;
      return reports.map(report=>report.id===this.live?.id?this.status():report);
    } catch(error) {this.historyCache=undefined;throw error;}
  }
  async start(data: {name?: string; range?: number} = {}, subject = this.subject()) {
    if (this.live?.running || this.finalizing || this.starting) throw new Error('已有首页记录，请先停止记录并等待保存');
    this.starting=true;
    try {return await this.begin(data,subject);}
    finally {this.starting=false;}
  }
  private async begin(data:{name?:string;range?:number},subject) {
    const source = this.source();
    if (!this.automatic && !Object.values(source).some(channel => channel?.connected && utc() - (channel.snapshot?.receivedAt || 0) < 3)) throw new Error('请先连接并读取至少一个真实设备');
    if (this.buffer.length || this.live?.error && !this.live?.droppedRows) await this.flush();
    const previous=this.live;
    this.pendingCount=0;
    const id = uid(); this.startedMonotonic = now(); this.hadMeasurements = false; this.buffer = []; this.part = 0; this.stamps = {};
    this.live = {id,recordSchema:2,hostApi:1,name:String(data.name || '工作台试验').slice(0,100),testSubject:structuredClone(subject),ratio:subject.testSetup?.ratio ?? null,range:data.range || (this.automatic ? null : 100),startedAt:utc(),running:true,state:'recording',reason:'',elapsedS:0,sourceAtStart:source,counts:{},files:{csv:`/api/recordings/files/${id}/timeline.csv`,jsonl:`/api/recordings/files/${id}/timeline.jsonl`,report:`/api/recordings/files/${id}/report.json`,characteristics:`/api/recordings/files/${id}/characteristics.csv`}};
    Object.assign(this.live,{dataFormat:3,timing:{sensor:'host receive time; frames received together may share timestamps; no invented 1 kHz timestamps',elapsed_s:'source receive UTC minus session start UTC, or monotonic recording time for events',recording_elapsed_s:'monotonic host recording time',source_recording_elapsed_s:'source receive UTC minus session start UTC; blank when unavailable'},alignment:{mode:'latest received snapshot at each 50 ms host poll; no interpolation or future samples',maxAgeSeconds:alignmentLimits},power:{shaft_power_W:'abs(T*n)/9550*1000, matches UI',shaft_power_signed_W:'T*n/9550*1000',supply_actual_power_W:'measured V * measured A'}});
    const opening=this.status();
    const initial=this.queue.run(()=>this.store.put('reports:recordings:'+id,opening));
    if (!this.automatic) {
      try {await initial;}
      catch(error) {
        this.live=previous;
        this.buffer=[];
        throw error;
      }
      this.historyCache=undefined;
      if (!this.live.running) return this.status();
    }
    this.scheduleFlush();
    this.observe('configuration',{testSubject:subject,recordingId:id});
    if (this.automatic) await initial.catch(error=>{this.live.error=error.message;});
    return this.status();
  }
  setPaused(paused:boolean) {
    if (paused === this.paused) return;
    this.drain();
    this.paused = paused;
    if (!paused) this.resumedAt = utc();
  }
  observe(kind,payload) {
    if (!this.live?.running || this.paused || payload.receivedAt < this.resumedAt) return;
    const count=kind==='sensor_frames'?payload.frames.length:1;
    if (this.buffer.length+count>maxBufferedRows) {
      this.live.droppedRows=(this.live.droppedRows||0)+count;
      this.live.error='写入积压，部分数据未保存';
      return;
    }
    const report = this.live, subject = this.automatic ? this.subject() : report.testSubject, setup = subject.testSetup || {};
    if (this.automatic) { report.testSubject = subject; report.ratio = setup.ratio ?? null; }
    const stamp = utc(), elapsed = now() - this.startedMonotonic, context = this.context();
    const received = Number.isFinite(payload.receivedAt) ? payload.receivedAt : null;
    const sourceElapsed = received == null ? null : received - report.startedAt;
    this.buffer.push({elapsed_s:sourceElapsed ?? elapsed,recording_elapsed_s:elapsed,source_recording_elapsed_s:sourceElapsed,pc_recorded_unix_s:stamp,timestamp_basis:received == null ? 'host_recorded' : 'host_received',phase:context.phase || this.phase || 'idle',run_id:context.runId ?? null,test_kind:context.kind ?? null,source:kind,source_received_unix_s:received,payload_json:kind === 'sensor_frames' ? '' : jsonText(payload),motor_name:subject.motor?.name || '',driver_board_name:subject.driverBoard?.name || '',test_setup_id:setup.id,test_setup_name:setup.name,gearbox_name:setup.gearboxName,has_gearbox:setup.hasGearbox,reduction_ratio:setup.ratio,measurement_axis:setup.axis,measured_object_mass_kg:setup.massKg,measured_object_volume_L:setup.volumeL});
    if (kind === 'sensor_frames') {
      const base = this.buffer.pop(), config = payload.config, configJson = JSON.stringify(config);
      for (const [index,[sequence,receivedAt,rawTorque,rawSpeed]] of payload.frames.entries()) {
        const torque = rawTorque / 10 ** config.torqueDecimals, speed = rawSpeed / 10 ** config.speedDecimals;
        this.buffer.push({...base,elapsed_s:receivedAt-report.startedAt,source_recording_elapsed_s:receivedAt-report.startedAt,source_received_unix_s:receivedAt,timestamp_basis:'host_receive_batch',sensor_stream_id:payload.streamId ?? null,sensor_batch_id:payload.batchId ?? null,sensor_frame_index:index,sensor_batch_size:payload.frames.length,sensor_sequence:sequence,...sensorColumns(torque,speed),payload_json:'{"rawTorque":'+JSON.stringify(rawTorque)+',"rawSpeed":'+JSON.stringify(rawSpeed)+',"config":'+configJson+'}'});
      }
    }
    if (kind === 'characteristic_end') (report.characteristicRuns ??= []).push(structuredClone(payload));
    if (kind === 'characteristic_start') report.characteristicSchema=payload.characteristicSchema;
    if (kind === 'characteristic_point') {
      Object.assign(this.buffer.at(-1),payload);
      (report.characteristicPoints ??= []).push(structuredClone(payload));
      report.characteristicSchema ??= 1;
    }
    if (kind === 'torque_feedback') Object.assign(this.buffer.at(-1),brakeColumns(payload));
    report.counts[kind] = (report.counts[kind] || 0) + (kind === 'sensor_frames' ? payload.frames.length : 1); report.elapsedS = elapsed;
    return this.buffer.at(-1);
  }
  capture(source?: ReturnType<Recordings['source']>) {
    if (!this.live?.running || this.paused) return;
    const devices = Object.fromEntries(Object.entries(source ?? this.source()).filter(([,device])=>!(device.snapshot?.receivedAt<this.resumedAt)));
    for (const [key,channel] of Object.entries(devices)) {
      if (!channel?.connected || !channel.snapshot) continue;
      const snapshot = channel.snapshot;
      if (snapshot.receivedAt === this.stamps[key]) continue;
      this.stamps[key] = snapshot.receivedAt;
      const row=this.observe(key,snapshot),ratio=this.live.ratio;
      if (!row) continue;
      if (key === 'current-motor') Object.assign(row,motorColumns(snapshot,ratio));
      else if (key === 'torque-sensor') Object.assign(row,sensorColumns(snapshot.torque,snapshot.speed));
      else if (key.endsWith('-supply')) Object.assign(row,supplyColumns(snapshot));
    }
    this.hadMeasurements ||= Object.values(devices).some(device => !!device?.snapshot);
    if (this.hadMeasurements) {
      const stamp = utc();
      const row=this.observe('measurement',{receivedAt:stamp});
      if (row) Object.assign(row,alignedColumns(devices,stamp,this.live.ratio,this.context()),{timestamp_basis:'host_poll_latest'});
    }
  }

  flush() {
    return this.queue.run(async () => {
      if (!this.live) return;
      const report = this.status();
      let remaining = this.buffer.length;
      while (remaining > 0) {
        this.pendingCount ||= Math.min(remaining,rowsPerPart);
        const rows=this.buffer.slice(0,this.pendingCount);
        await this.store.put(`chunks:recordings:${report.id}:${String(this.part).padStart(10,'0')}`,{rows});
        this.pendingCount=0; this.part++; this.buffer.splice(0,rows.length); remaining -= rows.length;
      }
      if (!report.running) await this.beforeFinalReport;
      if (!report.droppedRows) delete report.error;
      await this.store.put(`reports:recordings:${report.id}`,report);
      if (!this.live.droppedRows) delete this.live.error;
    });
  }
  async stop(id,resumeOnFailure=true,beforeReport?:Promise<unknown>,interrupted='') {
    if (!this.live || id && this.live.id !== id) throw new Error('当前记录不存在或已变化');
    if (this.live.running) {
      this.beforeFinalReport=beforeReport;
      void beforeReport?.catch(()=>{});
      this.drain(); clearInterval(this.timer); this.capture(); this.live.running = false;
      if (this.live.droppedRows) interrupted='存储写入积压，缺少 '+this.live.droppedRows+' 行';
      this.live.state = interrupted ? 'interrupted' : 'complete';
      if (interrupted) this.live.reason = interrupted;
      this.live.finishedAt = utc();
    }
    this.finalizing=true;
    try { await this.flush(); }
    catch (error) {
      this.live.error=error.message;
      if (this.automatic && resumeOnFailure) {
        this.live.running = true; this.live.state = 'recording'; delete this.live.finishedAt;
        this.scheduleFlush();
      }
      throw error;
    } finally {this.finalizing=false;}
    this.historyCache=undefined;
    return this.status();
  }
  async file(id,name) {
    if (this.live?.id === id) await this.flush();
    const report = await this.store.get(`reports:recordings:${id}`);
    if (!report) throw new Error('记录不存在');
    if (name === 'report.json') return {body:JSON.stringify(report,null,2),type:'application/json'};
    const prefix='chunks:recordings:'+id+':';
    if (name==='characteristics.csv') return exportRows(this.store,prefix,'csv',characteristicFields,row=>row.source==='characteristic_point' && isOutputPoint(row));
    if (name==='timeline.jsonl') return exportRows(this.store,prefix,'jsonl');
    if (name==='timeline.csv') return exportRows(this.store,prefix,'csv',allFields);
    throw new Error('记录文件不存在');
  }
}

export class DesktopRecordStore {
  declare io: import('./messages.ts').DeviceIo;
  constructor(io: import('./messages.ts').DeviceIo) { this.io = io; }
  put(key: string, value) {
    const [, , id, part] = key.split(':');
    if (part === undefined) return this.io.call('archive-write',{archive:{id,report:{...value,files:{csv:'timeline.csv',jsonl:'timeline.jsonl',report:'report.json',measurements:'measurements.csv',characteristics:'characteristics.csv'}}}});
    let csv = '', measurements = '', characteristics = '', jsonl = '', first = true;
    for (const row of value.rows) {
      csv += (first ? '' : '\r\n') + allFields.map(field => csvCell(row[field])).join(',');
      jsonl += (first ? '' : '\n') + JSON.stringify(row);
      first = false;
      if (row.source === 'measurement') measurements += alignedFields.map(field => csvCell(row[field])).join(',') + '\r\n';
      if (row.source === 'characteristic_point' && isOutputPoint(row)) characteristics += characteristicFields.map(field => csvCell(row[field])).join(',') + '\r\n';
    }
    const packet = {
      id,part:Number(part),csvHeaders:desktopCsvHeaders,
      csv:csv + '\r\n',
      measurements, characteristics,
      jsonl:jsonl + '\n',
    };
    return this.io.call('archive-write',{archive:packet});
  }
}
