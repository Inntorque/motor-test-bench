import assert from 'node:assert/strict';
import {createReadStream} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {createHash,verify} from 'node:crypto';
import {join,resolve} from 'node:path';
import {verifiedRelease} from '../desktop/update-service.mjs';
const root=resolve(import.meta.dirname,'..');
const {version}=JSON.parse(await readFile(join(root,'desktop/package.json'),'utf8'));
const dir=resolve(process.argv[2]||join(root,'artifacts/releases','v'+version));
const key=await readFile(join(root,'desktop/release-public-key.pem'));
const json=async name=>JSON.parse(await readFile(join(dir,name),'utf8'));
const platformFilter=process.argv[3];
const platforms=['linux','win32'];
if(platformFilter)assert.ok(platforms.includes(platformFilter),'unsupported release platform');
for(const platform of platformFilter?[platformFilter]:platforms){
  const arch='x64';
  const envelope=await json(`artifacts-${platform}-${arch}.json`),payload=Buffer.from(envelope.payload,'base64');
  assert.ok(verify(null,payload,key,Buffer.from(envelope.signature,'base64')));
  const index=JSON.parse(payload);
  assert.deepEqual([index.version,index.platform,index.arch],[version,platform,arch]);
  const release=verifiedRelease(await json(`update-${platform}-${arch}.json`),key,{platform,arch});
  assert.equal(release.version,version);
  const updateName=`update-${platform}-${arch}-${version}.zip`;
  const names=[`InntorqueBench-${platform}-${arch}-${version}-portable.zip`,updateName,`upgrade-${platform}-${arch}-${version}.zip`];
  assert.deepEqual(index.files.map(f=>f.name).sort(),names.sort());
  for(const file of index.files){
    const hash=createHash('sha256');let size=0;
    for await(const chunk of createReadStream(join(dir,file.name))){size+=chunk.length;hash.update(chunk);}
    assert.equal(size,file.size,file.name);
    assert.equal(hash.digest('hex'),file.sha256,file.name);
    if(file.name===updateName){
      assert.equal(release.sha256,file.sha256);assert.equal(release.size,file.size);
      const source=JSON.parse(await readFile(join(root,'desktop/update-source.json'),'utf8'));
      assert.equal(release.url,`https://github.com/${source.repository}/releases/download/v${version}/${updateName}`);
    }
  }
}
console.log(`Verified signed ${platformFilter||'Windows and Linux'} release artifacts for ${version}.`);
