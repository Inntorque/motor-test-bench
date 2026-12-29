interface PartStore {
  count(prefix:string):Promise<number>;
  get(key:string):Promise<unknown>;
}
type Row=Record<string,unknown>;
export const csvCell=(value:unknown)=>value==null?'':'"'+String(value).replaceAll('"','""')+'"';

async function* readParts(store:PartStore,prefix:string,count:number) {
  for (let index=0;index<count;index++) {
    const chunk=await store.get(prefix+String(index).padStart(10,'0')) as {rows:Row[]}|undefined;
    if (!Array.isArray(chunk?.rows)) throw new Error('记录缺少数据分块 '+index);
    yield chunk.rows;
  }
}

// Freeze the number of committed parts so a live export cannot chase incoming samples.
export async function exportRows(store:PartStore,prefix:string,format:'csv'|'jsonl',fields?:readonly string[],include?:(row:Row)=>boolean) {
  const count=await store.count(prefix);
  const parts:Blob[]=[];
  if (format==='csv') {
    if (!fields) {
      const names=new Set<string>();
      for await (const rows of readParts(store,prefix,count)) {
        for (const row of rows) for (const key of Object.keys(row)) names.add(key);
      }
      fields=Array.from(names);
    }
    parts.push(new Blob(['\ufeff',fields.join(','),'\r\n']));
  }
  for await (const rows of readParts(store,prefix,count)) {
    let lines:string[]=[];
    for (const row of rows) {
      if (include && !include(row)) continue;
      lines.push(format==='jsonl'?JSON.stringify(row)+'\n':fields!.map(field=>csvCell(row[field])).join(',')+'\r\n');
      if (lines.length===512) {
        parts.push(new Blob([lines.join('')]));
        lines=[];
        await new Promise(resolve=>setTimeout(resolve,0));
      }
    }
    if (lines.length) parts.push(new Blob([lines.join('')]));
  }
  const type=format==='jsonl'?'application/x-ndjson':'text/csv';
  return {type,body:new Blob(parts,{type})};
}
