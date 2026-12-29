import {createReadStream} from 'node:fs';
import {cp,mkdir,mkdtemp,readFile,rename,rm,writeFile,chmod} from 'node:fs/promises';
import {dirname,resolve,join} from 'node:path';
import {createHash,createPublicKey,sign} from 'node:crypto';
import {execFileSync} from 'node:child_process';
const root=resolve(import.meta.dirname,'..');
const platform=process.env.BENCH_PLATFORM||process.platform,arch='x64';
if(!['linux','win32'].includes(platform))throw new Error('unsupported release platform');
const pkg=JSON.parse(await readFile(join(root,'desktop/package.json'),'utf8')),version=pkg.version;
if(!/^\d+\.\d+\.\d+$/.test(version))throw new Error('发布版本应为 x.y.z');
const go=process.env.GO_BINARY||'go';
const keyFile=process.env.INNTORQUE_SIGNING_KEY_FILE;if(!keyFile)throw new Error('必须指定仓库外的 INNTORQUE_SIGNING_KEY_FILE');
const key=await readFile(keyFile),publicKey=await readFile(join(root,'desktop/release-public-key.pem'));
if(createPublicKey(key).export({type:'spki',format:'pem'}).toString()!==publicKey.toString())throw new Error('发布私钥与受信公钥不匹配');
const output=join(root,'artifacts/releases',`v${version}`);
await mkdir(dirname(output),{recursive:true});
const work=await mkdtemp(join(dirname(output),`.v${version}-${platform}-`));
try{
  const name=`InntorqueBench-${platform}-${arch}`,portable=join(work,name);
  const app=join(portable,'versions',version);
  execFileSync(process.execPath,[join(root,'desktop/package.mjs'),app],{cwd:root,stdio:'inherit',env:{...process.env,BENCH_PLATFORM:platform}});
  const launcher=join(portable,platform==='win32'?'测功机.exe':'测功机');
  const buildGo=(file,flags,...args)=>execFileSync(go,['build','-trimpath',...args,'-ldflags','-s -w '+flags,'-o',file,'.'],{
    cwd:join(root,'desktop/launcher'),stdio:'inherit',env:{...process.env,CGO_ENABLED:'0',GOOS:platform==='win32'?'windows':'linux',GOARCH:'amd64'}});
  buildGo(launcher,platform==='win32'?'-H windowsgui':'');
  await writeFile(join(portable,'active.json'),JSON.stringify({version}));
  await cp(join(root,'desktop/release-public-key.pem'),join(portable,'release-public-key.pem'));
  await cp(join(root,'desktop/update-source.json'),join(portable,'update-source.json'));
  await cp(join(root,'docs/portable-deployment.md'),join(portable,'使用说明.md'));
  if(platform==='linux'){
    // An unprivileged copy beside Electron overrides the host's configured helper.
    // Portable installations use Ubuntu user namespaces or CHROME_DEVEL_SANDBOX.
    await rm(join(app,'chrome-sandbox'));
    await cp(join(root,'desktop/setup-ubuntu.sh'),join(portable,'首次配置Ubuntu.sh'));await chmod(join(portable,'首次配置Ubuntu.sh'),0o755);
    await writeFile(join(portable,'启动测功机.sh'),'#!/bin/sh\nset -eu\nROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\nexec "$ROOT/测功机" "$@"\n');await chmod(join(portable,'启动测功机.sh'),0o755);
  }
  const updateName=`update-${platform}-${arch}-${version}.zip`,update=join(work,updateName);
  const pack=(source,file)=>execFileSync(go,['run','./cmd/pack',source,file],{cwd:join(root,'desktop/launcher'),stdio:'inherit'});
  pack(app,update);
  const writeSigned=async (name,data)=>{
    const payload=Buffer.from(JSON.stringify(data));
    await writeFile(join(work,name),JSON.stringify({payload:payload.toString('base64'),signature:sign(null,payload,key).toString('base64')},null,2)+'\n');
  };
  const portableName=`${name}-${version}-portable.zip`;
  pack(portable,join(work,portableName));
  const describe=async name=>{
    const hash=createHash('sha256');let size=0;
    for await(const chunk of createReadStream(join(work,name))){size+=chunk.length;hash.update(chunk);}
    return {name,size,sha256:hash.digest('hex')};
  };
  const updateFile=await describe(updateName);
  const {size,sha256}=updateFile;
  const source=JSON.parse(await readFile(join(root,'desktop/update-source.json'),'utf8'));
  const release={schema:1,version,platform,arch,minLauncher:1,protocolMajor:1,dataSchema:3,size,sha256,url:`https://github.com/${source.repository}/releases/download/v${version}/${updateName}`,notes:await readFile(join(root,'docs/releases',`${version}.md`),'utf8')};
  const updateManifest=`update-${platform}-${arch}.json`,index=`artifacts-${platform}-${arch}.json`;
  await writeSigned(updateManifest,release);
  const upgradeName=`upgrade-${platform}-${arch}-${version}.zip`,upgrade=join(work,'upgrade');
  const manifest=await readFile(join(work,updateManifest),'base64');
  await mkdir(upgrade);
  buildGo(join(upgrade,platform==='win32'?'在线升级测功机.exe':'在线升级测功机'),'-X main.signedManifest='+manifest,'-tags','onlineupgrade');
  pack(upgrade,join(work,upgradeName));
  const files=[await describe(portableName),updateFile,await describe(upgradeName)];
  await writeSigned(index,{version,platform,arch,files});
  execFileSync(process.execPath,[join(root,'scripts/verify_release.mjs'),work,platform],{cwd:root,stdio:'inherit'});
  await mkdir(output,{recursive:true});
  for(const name of [...files.map(file=>file.name),updateManifest,index])await rename(join(work,name),join(output,name));
}finally{
  await rm(work,{recursive:true,force:true});
}
console.log(`本地发布包已准备：${output}；没有上传或发布。`);
