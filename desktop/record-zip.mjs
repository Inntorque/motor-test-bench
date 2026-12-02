import {createHash} from 'node:crypto';
import {createReadStream, createWriteStream, openAsBlob, constants} from 'node:fs';
import {copyFile, link, lstat, open, readFile, readdir, rename, rm} from 'node:fs/promises';
import {basename, dirname, join} from 'node:path';
import {Readable, Writable} from 'node:stream';
import zip from '@zip.js/zip.js/index-native.cjs';

const cachedNames=new Set(['timeline.csv','timeline.jsonl','measurements.csv','characteristics.csv']);

const options={useWebWorkers:false};
const recordName=/^\d{4}(?:-\d{2}){5}_[a-f0-9]{32}$/;

async function filesIn(folder) {
  const entries=await readdir(folder,{withFileTypes:true});
  const files=new Map();
  for(const entry of entries.sort((a,b)=>a.name.localeCompare(b.name))){
    if(entry.name==='.zip-cache' && entry.isDirectory() && (basename(folder).startsWith('.') || folder.endsWith('.zip.cleanup'))){
      const contents=await readdir(join(folder,entry.name),{withFileTypes:true});
      if(contents.every(item=>item.isFile() && cachedNames.has(item.name)))continue;
    }
    if(!entry.isFile())throw new Error('记录中存在非常规文件：'+entry.name);
    const path=join(folder,entry.name);
    const {size,mtimeNs,ino}=await lstat(path,{bigint:true});
    files.set(entry.name,{path,size:Number(size),stamp:[size,mtimeNs,ino].join('/')});
  }
  return files;
}

async function verify(path,files,allowRemoved=false) {
  const reader=new zip.ZipReader(new zip.BlobReader(await openAsBlob(path)),options);
  try {
    const pending=new Map(files);
    for(const entry of await reader.getEntries()){
      const file=pending.get(entry.filename);
      if(!file && allowRemoved)continue;
      if(!file || entry.uncompressedSize!==file.size)throw new Error('压缩包文件清单不一致');
      const original=createHash('sha256'),packed=createHash('sha256');
      for await(const chunk of createReadStream(file.path))original.update(chunk);
      await entry.getData(new WritableStream({write:chunk=>{packed.update(chunk);}}),{checkSignature:true});
      if(!packed.digest().equals(original.digest()))throw new Error('压缩包内容不一致：'+entry.filename);
      pending.delete(entry.filename);
    }
    if(pending.size)throw new Error('压缩包缺少记录文件');
  } finally {await reader.close();}
}

export function archivePath(folder) {
  return join(dirname(folder),basename(folder).replace(/^\./,'')+'.zip');
}

// The caller owns the recording and has drained both the timeline and motor CSV writers.
export async function packRecord(folder) {
  const target=archivePath(folder),partial=target+'.partial',cleanup=target+'.cleanup';
  if(!recordName.test(basename(target,'.zip')))throw new Error('记录目录名无效');
  const files=await filesIn(folder);
  if(!files.has('report.json'))throw new Error('缺少记录报告');
  const existing=await lstat(target).catch(error=>{if(error.code!=='ENOENT')throw error;});
  if(existing&&!existing.isFile())throw new Error('目标不是 ZIP 文件：'+target);
  if(!existing){
    await rm(partial,{force:true});
    const stream=createWriteStream(partial,{flags:'wx',mode:0o600});
    try {
      const writer=new zip.ZipWriter(Writable.toWeb(stream),options);
      for(const [name,file] of files){
        await writer.add(name,Readable.toWeb(createReadStream(file.path)),{level:6});
      }
      await writer.close();
    } finally {stream.destroy();}
    const handle=await open(partial,'r+');
    try {await handle.sync();} finally {await handle.close();}
  }
  await verify(existing?target:partial,files);
  const current=await filesIn(folder);
  if(current.size!==files.size || [...files].some(([n,f])=>current.get(n)?.stamp!==f.stamp))
    throw new Error('压缩期间记录已变化，保留原始文件');
  if(!existing){
    try {await link(partial,target);}
    catch(error){
      if(!['ENOTSUP','EOPNOTSUPP','EPERM','ENOSYS'].includes(error.code))throw error;
      await copyFile(partial,target,constants.COPYFILE_EXCL);
      await verify(target,files);
    }
  }
  await rm(partial,{force:true});
  await rename(folder,cleanup);
  await rm(cleanup,{recursive:true});
  return target;
}

export async function previousRecords(directory,onError,inventory) {
  const entries=inventory ?? await readdir(directory,{withFileTypes:true}).catch(error=>{if(error.code==='ENOENT')return [];throw error;});
  for(const entry of entries){
    if(!entry.isDirectory())continue;
    const name=entry.name.replace(/^\./,''),folder=join(directory,entry.name);
    try {
      if(name.endsWith('.zip.cleanup') && recordName.test(name.slice(0,-12))){
        await verify(folder.slice(0,-8),await filesIn(folder),true);
        await rm(folder,{recursive:true});
      } else if(recordName.test(name)) {
        const report=JSON.parse(await readFile(join(folder,'report.json'),'utf8'));
        if(report.id===name.slice(-32) && report.running===false)await packRecord(folder);
      }
    } catch(error){onError(folder,error);}
  }
}
