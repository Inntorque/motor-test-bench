import {openAsBlob} from 'node:fs';
import zip from '@zip.js/zip.js/index-native.cjs';

export async function readRecordZip(path) {
  const reader=new zip.ZipReader(new zip.BlobReader(await openAsBlob(path)),{useWebWorkers:false});
  try {
    const files=new Map();
    for(const entry of await reader.getEntries())files.set(entry.filename,await entry.getData(new zip.TextWriter(),{checkSignature:true}));
    return files;
  } finally {await reader.close();}
}
