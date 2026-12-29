import {constants, mkdir, open, writeFile, rename, rm} from 'node:fs/promises';
import {dirname, resolve} from 'node:path';

// Windows append-only handles cannot reliably truncate a failed batch.
async function appendAt(handle, size, content) {
  const bytes=Buffer.from(content);
  for(let offset=0;offset<bytes.length;){
    const {bytesWritten}=await handle.write(bytes,offset,bytes.length-offset,size+offset);
    if(!bytesWritten)throw new Error('记录文件写入没有进展');
    offset+=bytesWritten;
  }
  await handle.sync();
}

export class DataArchive {
  constructor(directory,renderChart,onComplete) { this.onComplete=onComplete; this.directory = directory; this.renderChart=renderChart; this.sessions = new Map(); this.queue = Promise.resolve(); }
  write(packet) {
    const next = this.queue.then(() => this.save(packet));
    this.queue = next.catch(() => {});
    return next;
  }
  async directoryForRun(archiveId) {
    if (!this.sessions.has(archiveId)) await this.queue;
    const session = this.sessions.get(archiveId);
    if (!session) throw new Error('找不到本次自动采集的数据目录');
    return session.directory;
  }
  async save({id, report, part, csv, jsonl, measurements, characteristics, csvHeaders}) {
    if (!/^[a-f0-9]{32}$/.test(id)) throw new Error('记录标识无效');
    let session = this.sessions.get(id);
    if (session?.finished) {
      if (report?.running===false || !report && part<session.part) return {directory:session.directory};
      throw new Error('记录已归档');
    }
    if (!session) {
      if (!report || report.id !== id || !Number.isFinite(report.startedAt)) throw new Error('记录信息无效');
      const date = new Date(report.startedAt * 1000);
      const stamp = [date.getFullYear(),date.getMonth()+1,date.getDate(),date.getHours(),date.getMinutes(),date.getSeconds()].map(n=>String(n).padStart(2,'0')).join('-');
      const directory = resolve(this.directory, `.${stamp}_${id}`);
      session = {directory, part:0, savedCharts:new Set(), resumedFiles:{}}; this.sessions.set(id,session);
    }
    if (await mkdir(session.directory,{recursive:true})) session.savedCharts.clear();
    if (report) {
      for(const summary of report.characteristicRuns || []){
        if(session.savedCharts.has(summary.id))continue;
        if(!/^[a-f0-9]{32}$/.test(summary.id))throw new Error('曲线标识无效');
        const characteristicPoints=(report.characteristicPoints || []).filter(point=>point.runId===summary.id);
        if(!characteristicPoints.length)continue;
        const svg=await this.renderChart({...summary,running:false,characteristicSchema:2,characteristicPoints});
        const chart=resolve(session.directory,`特性图-${summary.id}.svg`);
        await writeFile(chart+'.tmp',svg);
        await rename(chart+'.tmp',chart);
        session.savedCharts.add(summary.id);
      }
      const file = resolve(session.directory, 'report.json');
      const recovery = Object.keys(session.resumedFiles).length ? {archiveResumedFromPart:session.resumedFiles} : {};
      await writeFile(file+'.tmp', JSON.stringify({...report,...recovery},null,2));
      await rename(file+'.tmp', file);
      if (this.onComplete && report.running===false) {
        session.finished=true;
        this.onComplete(session.directory);
      }
    } else {
      if (part < session.part) return;
      if (part !== session.part || typeof csv !== 'string' || typeof jsonl !== 'string' || typeof measurements !== 'string' || typeof characteristics !== 'string') throw new Error('记录数据顺序无效');
      const handles = [], resumedFiles = {};
      const results = await Promise.allSettled([['timeline.csv',csv],['timeline.jsonl',jsonl],['measurements.csv',measurements],['characteristics.csv',characteristics]].map(async ([name, body]) => {
        const handle = await open(resolve(session.directory,name),constants.O_CREAT|constants.O_RDWR);
        const entry={handle};
        handles.push(entry);
        const {size} = await handle.stat();
        entry.size=size;
        const content=(size===0 ? csvHeaders?.[name] ?? '' : '')+body;
        if (size===0 && part>0) resumedFiles[name]=part;
        await appendAt(handle,size,content);
      }));
      try {
        const failed = results.find(result=>result.status==='rejected');
        if (failed) throw failed.reason;
        Object.assign(session.resumedFiles,resumedFiles);
        session.part++;
      } catch (error) {
        const rollback=await Promise.allSettled(handles.filter(f=>f.size!=null).map(f=>f.handle.truncate(f.size)));
        const failure=rollback.find(result=>result.status==='rejected');
        if(failure)throw new Error(`写入失败且回滚未完成：${failure.reason.message}`,{cause:error});
        throw error;
      } finally {
        await Promise.all(handles.map(({handle})=>handle.close()));
      }
    }
    return {directory:session.directory};
  }
}

export class ParameterCsv {
  file = '';
  id = '';
  part = 0;
  header = '';
  restartedAtPart = null;
  queue = Promise.resolve();

  write(packet,directory) {
    const next=this.queue.then(()=>this.save(packet,directory));
    this.queue=next.catch(()=>{});
    return next;
  }

  async save({id,part,body,startedAt},directory) {
    if (!/^[a-f0-9]{32}$/.test(id) || !Number.isSafeInteger(part) || part<0 || typeof body!=='string')
      throw new Error('运行记录数据无效');
    if (id===this.id && part<this.part) return {file:this.file,restarted:part===this.restartedAtPart};
    let file=this.file;
    if (part===0) {
      const date=new Date((startedAt ?? Date.now()/1000)*1000+28_800_000).toISOString().slice(0,19).replaceAll(':','-');
      file=resolve(directory,`电机运行-${date}-${id}.csv`);
    } else if (id!==this.id || part!==this.part) throw new Error('运行记录写入顺序无效');
    try {
      await mkdir(dirname(file),{recursive:true});
      if (part===0) {
        const handle=await open(file,'wx');
        try {await handle.writeFile(body);await handle.sync();}
        catch(error) {await handle.close();await rm(file,{force:true});throw error;}
        await handle.close();
        this.file=file;this.id=id;this.part=1;this.header=body;this.restartedAtPart=null;
      } else {
        const handle=await open(file,constants.O_CREAT|constants.O_RDWR);
        try {
          const {size}=await handle.stat();
          try {await appendAt(handle,size,(size===0 ? this.header : '')+body);}
          catch(error) {await handle.truncate(size);throw error;}
          if(size===0)this.restartedAtPart=part;
          this.part++;
        } finally {await handle.close();}
      }
    } catch(error) {throw new Error(`保存 ${file} 失败：${error.message}`,{cause:error});}
    return {file:this.file,restarted:part===this.restartedAtPart};
  }
}
