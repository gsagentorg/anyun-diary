import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,readdir,stat,rm,mkdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {mergePartialByFile,publish,prepareAudio,publishedAudioByFile,resolveCacheDir,resolveConcurrency} from './publish-data.mjs';
import {localStore} from '../src/lib/server/storage.mjs';
import {monthBounds} from '../src/lib/server/months.mjs';

const SIGNATURE='ffmpeg version 0.0-test | -vn -c:a libopus -b:a 96k';

async function workspace(prefix){return mkdtemp(join(tmpdir(),`publish-audio-${prefix}-`));}

function fakeMedia({delay=0}={}){
  const calls=[];let inFlight=0,peak=0;
  const media=async(command,args)=>{
    if(args[0]==='-version'){calls.push({type:'version',command});return {stdout:'ffmpeg version 0.0-test',stderr:''};}
    assert.equal(command,'ffmpeg');
    calls.push({type:'transcode',args});
    inFlight++;peak=Math.max(peak,inFlight);
    try{await new Promise(r=>setTimeout(r,delay));await writeFile(args[args.length-1],Buffer.concat([Buffer.from('OggS'),Buffer.from('fake-opus')]));}
    finally{inFlight--;}
    return {stdout:'',stderr:''};
  };
  return {media,calls,peak:()=>peak,reset(){calls.length=0;peak=0;},transcodes(){return calls.filter(c=>c.type==='transcode');}};
}

async function sourcesFor(dir,count,extension='.flac'){
  const audios=[],sources={};
  for(let i=0;i<count;i++){const id=`track-${i}`;const file=join(dir,`source-${i}${extension}`);await writeFile(file,Buffer.from(`original-bytes-${i}`));audios.push({id});sources[id]=file;}
  return {audios,sources};
}

async function preparedPublication(prefix){
  const mediaDir=await workspace(prefix+'-media');
  const now=monthBounds('2026-11').startAt+100;
  const audios=[],media=new Map();
  for(let i=0;i<2;i++){
    const file=join(mediaDir,`track-${i}.opus`);
    await writeFile(file,Buffer.concat([Buffer.from('OggS'),Buffer.from(`prepared-${i}`)]));
    const audio={id:`track-${i}`,file:`track-${i}.opus`,title:`Track ${i}`,startAt:now+3600*(i+1),monthId:'2026-11',duration:5,lyrics:[]};
    audios.push(audio);media.set(audio.id,file);
  }
  return {audios,media,now};
}

test('cache hit: identical sources are not transcoded twice',async()=>{
  const root=await workspace('hit');
  const mediaDir=await workspace('hit-sources');
  const temp=await workspace('hit-temp');
  const cacheDir=join(root,'cache');
  const {audios,sources}=await sourcesFor(mediaDir,2);
  const fake=fakeMedia();
  const first=await prepareAudio(audios,sources,temp,fake.media,{cacheDir,concurrency:2,encoderSignature:SIGNATURE});
  assert.equal(fake.transcodes().length,2);
  for(const path of first.values())assert.equal(await readFile(path,'utf8').then(v=>v.slice(0,4)),'OggS');
  fake.reset();
  const second=await prepareAudio(audios,sources,temp,fake.media,{cacheDir,concurrency:2,encoderSignature:SIGNATURE});
  assert.equal(fake.transcodes().length,0,'second run must reuse cached artifacts');
  assert.deepEqual([...second.values()],[...first.values()]);
});

test('concurrency is bounded and actually parallel',async()=>{
  const mediaDir=await workspace('conc-sources');
  const temp=await workspace('conc-temp');
  const {audios,sources}=await sourcesFor(mediaDir,8);
  const bounded=fakeMedia({delay:15});
  await prepareAudio(audios,sources,temp,bounded.media,{cacheDir:join(await workspace('conc-cache'),'c'),concurrency:4,encoderSignature:SIGNATURE});
  assert.ok(bounded.peak()<=4,`max in-flight ${bounded.peak()} exceeded 4`);
  assert.ok(bounded.peak()>=2,`max in-flight ${bounded.peak()} was not parallel`);
  const serial=fakeMedia({delay:5});
  await prepareAudio(audios,sources,temp,serial.media,{cacheDir:join(await workspace('conc-cache'),'d'),concurrency:1,encoderSignature:SIGNATURE});
  assert.equal(serial.peak(),1);
});

test('encoder signature change misses the cache',async()=>{
  const mediaDir=await workspace('sig-sources');
  const temp=await workspace('sig-temp');
  const cacheDir=join(await workspace('sig-cache'),'cache');
  const {audios,sources}=await sourcesFor(mediaDir,2);
  const fake=fakeMedia();
  await prepareAudio(audios,sources,temp,fake.media,{cacheDir,concurrency:2,encoderSignature:SIGNATURE});
  assert.equal(fake.transcodes().length,2);
  fake.reset();
  await prepareAudio(audios,sources,temp,fake.media,{cacheDir,concurrency:2,encoderSignature:SIGNATURE.replace('96k','64k')});
  assert.equal(fake.transcodes().length,2,'different codec args must not reuse the cache');
});

test('corrupt or empty cache entries fall back to transcoding',async()=>{
  const mediaDir=await workspace('bad-sources');
  const temp=await workspace('bad-temp');
  const cacheDir=join(await workspace('bad-cache'),'cache');
  const {audios,sources}=await sourcesFor(mediaDir,1);
  const fake=fakeMedia();
  const [cachedPath]=[...(await prepareAudio(audios,sources,temp,fake.media,{cacheDir,concurrency:1,encoderSignature:SIGNATURE})).values()];
  assert.equal((await readdir(cacheDir)).length,2,'artifact plus its sidecar');
  fake.reset();
  await writeFile(cachedPath,'not-an-ogg-file');
  const repaired=await prepareAudio(audios,sources,temp,fake.media,{cacheDir,concurrency:1,encoderSignature:SIGNATURE});
  assert.equal(fake.transcodes().length,1,'corrupt entry must be re-transcoded');
  assert.equal((await readFile([...repaired.values()][0])).subarray(0,4).toString(),'OggS');
  fake.reset();
  await writeFile(cachedPath,'');
  await prepareAudio(audios,sources,temp,fake.media,{cacheDir,concurrency:1,encoderSignature:SIGNATURE});
  assert.equal(fake.transcodes().length,1,'empty entry must be re-transcoded');
});

test('a cache hit requires a matching {size,sha256} sidecar',async()=>{
  const mediaDir=await workspace('sidecar-sources');
  const temp=await workspace('sidecar-temp');
  const cacheDir=join(await workspace('sidecar-cache'),'cache');
  const {audios,sources}=await sourcesFor(mediaDir,1);
  const fake=fakeMedia();
  const [path]=[...(await prepareAudio(audios,sources,temp,fake.media,{cacheDir,concurrency:1,encoderSignature:SIGNATURE})).values()];
  const meta=path+'.json';
  const recorded=JSON.parse(await readFile(meta,'utf8'));
  const bytes=await readFile(path);
  assert.equal(recorded.size,bytes.length);
  assert.equal(recorded.sha256,createHash('sha256').update(bytes).digest('hex'),'the sidecar records the produced digest');
  const cases=[
    ['missing sidecar',async()=>{await rm(meta,{force:true});}],
    ['size mismatch',async()=>{await writeFile(meta,JSON.stringify({...recorded,size:recorded.size+1}));}],
    ['sha256 mismatch',async()=>{await writeFile(meta,JSON.stringify({...recorded,sha256:'0'.repeat(64)}));}]
  ];
  for(const [label,mutate] of cases){
    fake.reset();
    await mutate();
    await prepareAudio(audios,sources,temp,fake.media,{cacheDir,concurrency:1,encoderSignature:SIGNATURE});
    assert.equal(fake.transcodes().length,1,`${label} must re-transcode`);
    assert.equal(JSON.parse(await readFile(meta,'utf8')).size,bytes.length,`${label}: sidecar rewritten`);
  }
  // Same-size corruption is caught by the digest, which the old 4-byte probe missed.
  fake.reset();
  const tampered=Buffer.from(bytes);
  tampered[tampered.length-1]^=0xff;
  await writeFile(path,tampered);
  await prepareAudio(audios,sources,temp,fake.media,{cacheDir,concurrency:1,encoderSignature:SIGNATURE});
  assert.equal(fake.transcodes().length,1,'digest mismatch must re-transcode');
  assert.deepEqual(await readFile(path),bytes);
});

test('a failed sidecar write leaves no partial cache entry',async()=>{
  const mediaDir=await workspace('partial-sources');
  const temp=await workspace('partial-temp');
  const cacheDir=join(await workspace('partial-cache'),'cache');
  const {audios,sources}=await sourcesFor(mediaDir,1);
  const sourceHash=createHash('sha256').update(await readFile(sources['track-0'])).digest('hex');
  const key=createHash('sha256').update(sourceHash).update('\0').update(SIGNATURE).digest('hex');
  await mkdir(cacheDir,{recursive:true});
  // A directory on the sidecar path makes the final rename fail after the
  // artifact was already renamed into place: the worst case for the pair.
  await mkdir(join(cacheDir,key+'.opus.json'));
  const fake=fakeMedia();
  const media=await prepareAudio(audios,sources,temp,fake.media,{cacheDir,concurrency:1,encoderSignature:SIGNATURE});
  assert.equal(fake.transcodes().length,1);
  const [artifact]=[...media.values()];
  assert.equal((await readFile(artifact)).subarray(0,4).toString(),'OggS','the run still gets a usable artifact');
  assert.deepEqual((await readdir(cacheDir)).filter(name=>name!==key+'.opus.json'),[],'no partial cache entry remains');
  fake.reset();
  await rm(join(cacheDir,key+'.opus.json'),{recursive:true,force:true});
  await prepareAudio(audios,sources,temp,fake.media,{cacheDir,concurrency:1,encoderSignature:SIGNATURE});
  assert.equal(fake.transcodes().length,1,'the leftover was not a hit');
});

test('opus inputs bypass both ffmpeg and the cache',async()=>{
  const mediaDir=await workspace('opus-sources');
  const temp=await workspace('opus-temp');
  const cacheDir=join(await workspace('opus-cache'),'cache');
  const {audios,sources}=await sourcesFor(mediaDir,2,'.opus');
  const fake=fakeMedia();
  const media=await prepareAudio(audios,sources,temp,fake.media,{cacheDir,concurrency:2,encoderSignature:SIGNATURE});
  assert.equal(fake.calls.length,0,'no ffmpeg invocation expected');
  for(const a of audios)assert.equal(media.get(a.id),sources[a.id]);
  await assert.rejects(stat(cacheDir),'cache directory must not be created');
});

test('invalid concurrency values are rejected',()=>{
  for(const value of ['0','65','2.5','abc','-1'])assert.throws(()=>resolveConcurrency(value),/1 to 64/);
  assert.equal(resolveConcurrency('4'),4);
  assert.equal(resolveCacheDir('/tmp/explicit-cache'),'/tmp/explicit-cache');
});

test('first failure rejects without leaving running work',async()=>{
  const mediaDir=await workspace('fail-sources');
  const temp=await workspace('fail-temp');
  const {audios,sources}=await sourcesFor(mediaDir,4);
  let started=0,settled=0;
  const failing=async(command,args)=>{
    if(args[0]==='-version')return {stdout:'ffmpeg version 0.0-test',stderr:''};
    const mine=++started;
    await new Promise(r=>setTimeout(r,10));
    settled++;
    if(mine===1)throw Error('transcode exploded');
    await writeFile(args[args.length-1],Buffer.concat([Buffer.from('OggS'),Buffer.from('ok')]));
    return {stdout:'',stderr:''};
  };
  await assert.rejects(prepareAudio(audios,sources,temp,failing,{cacheDir:join(await workspace('fail-cache'),'c'),concurrency:2,encoderSignature:SIGNATURE}),/transcode exploded/);
  assert.equal(started,settled,'every started transcode must be awaited');
  assert.ok(started<=audios.length);
});

test('a second publish over unchanged inputs reads and writes no audio',async()=>{
  const root=await workspace('republish');
  const base=localStore(root);
  const stats={reads:0,writes:0,audioReads:0,audioWrites:0};
  const store={
    async read(key,options){stats.reads++;if(key.startsWith('audio/'))stats.audioReads++;return base.read(key,options);},
    async write(key,bytes,type){stats.writes++;if(key.startsWith('audio/'))stats.audioWrites++;return base.write(key,bytes,type);},
    async remove(key){return base.remove(key);},
    async head(key){return base.head(key);}
  };
  const mediaDir=await workspace('republish-media');
  const now=monthBounds('2026-11').startAt+100;
  const audios=[],media=new Map();
  for(let i=0;i<2;i++){
    const file=join(mediaDir,`track-${i}.opus`);
    await writeFile(file,Buffer.concat([Buffer.from('OggS'),Buffer.from(`prepared-${i}`)]));
    const audio={id:`track-${i}`,file:`track-${i}.opus`,title:`Track ${i}`,startAt:now+3600*(i+1),monthId:'2026-11',duration:5,lyrics:[]};
    audios.push(audio);media.set(audio.id,file);
  }
  const first=await publish(audios,media,store,{now});
  assert.equal(stats.audioWrites,2,'every prepared audio is uploaded once');
  assert.equal(stats.audioReads,0,'a fresh publication never reads audio back');
  stats.reads=0;stats.writes=0;stats.audioReads=0;stats.audioWrites=0;
  const second=await publish(audios,media,store,{now});
  assert.equal(second.revision,first.revision);
  assert.equal(stats.audioReads,0,'referenced audio keys are never read');
  assert.equal(stats.audioWrites,0,'already published audio is not uploaded again');
  assert.equal(stats.writes,0,'an unchanged release writes nothing at all');
});

test('publish confirms each upload from PUT metadata or one HEAD when reported',async()=>{
  const {audios,media,now}=await preparedPublication('verify');
  const audioKeys=()=>[...media.values()];

  // localStore reports nothing from write(): one HEAD per new audio, no body read.
  const silentRoot=await workspace('verify-silent');
  const silentBase=localStore(silentRoot);
  const heads=[],audioReads=[];
  const silent={...silentBase,
    async read(key,options){if(key.startsWith('audio/'))audioReads.push(key);return silentBase.read(key,options);},
    async head(key){if(key.startsWith('audio/'))heads.push(key);return silentBase.head(key);}};
  await publish(audios,media,silent,{now});
  assert.equal(heads.length,2,'one HEAD per newly uploaded audio');
  assert.equal(audioReads.length,0,'never a body read');
  assert.equal(new Set(heads).size,2);

  // A store that reports ContentLength+ETag needs no HEAD at all.
  const etagRoot=await workspace('verify-etag');
  const etagBase=localStore(etagRoot);
  const md5=bytes=>createHash('md5').update(bytes).digest('hex');
  let etagHeads=0;
  const withEtag={...etagBase,
    async head(){etagHeads++;throw Error('HEAD must not be needed');},
    async write(key,bytes,type){await etagBase.write(key,bytes,type);return {ContentLength:Buffer.byteLength(bytes),ETag:'"'+md5(bytes)+'"'};}};
  await publish(audios,media,withEtag,{now});
  assert.equal(etagHeads,0,'metadata-verified uploads need no HEAD');

  // A reported length or digest that disagrees with the bytes must fail.
  for(const [label,response] of [
    ['length',bytes=>({ContentLength:Buffer.byteLength(bytes)+1})],
    ['integrity',bytes=>({ETag:'"'+'0'.repeat(32)+'"'})]
  ]){
    const badRoot=await workspace('verify-bad-'+label);
    const badBase=localStore(badRoot);
    const bad={...badBase,async head(){throw Error('HEAD must not be needed');},async write(key,bytes,type){await badBase.write(key,bytes,type);return response(bytes);}};
    await assert.rejects(publish(audios,media,bad,{now}),new RegExp(label),label+' mismatch must fail the publish');
  }

  // A store that answers the existence probe with "absent" is a real failure.
  const blind={...localStore(await workspace('verify-blind')),async write(){},async head(){return null;}};
  await assert.rejects(publish(audios,media,blind,{now}),/missing/i,'a missing object after upload is caught');

  // Verification is best-effort: a store that reports nothing and exposes no
  // HEAD at all must not fail the publish.
  const muteBase=localStore(await workspace('verify-mute'));
  const mute={read:muteBase.read.bind(muteBase),remove:muteBase.remove.bind(muteBase),async write(key,bytes,type){await muteBase.write(key,bytes,type);}};
  const muteManifest=await publish(audios,media,mute,{now});
  assert.equal(typeof muteManifest.revision,'string','publish completes without any verification surface');
  assert(audioKeys().length===2);
});


test('filename reuse: a published file keeps its object without any media',async()=>{
  const root=await workspace('reuse');const store=localStore(root);
  const {audios,media,now}=await preparedPublication('reuse');
  const first=await publish(audios,media,store,{now});
  const firstBlock=JSON.parse(await (await store.read(first.months[0].key)).text());
  const firstKeys=new Map(firstBlock.audios.map(a=>[a.file,a.opus]));
  const reuse=await publishedAudioByFile(store,first);
  const manifest=await publish(audios,new Map(),store,{now,previous:first,reuse});
  assert.equal(manifest.revision,first.revision,'reused objects leave the release unchanged');
  const block=JSON.parse(await (await store.read(manifest.months[0].key)).text());
  for(const a of block.audios)assert.equal(a.opus,firstKeys.get(a.file),'published object is kept by filename');
});

test('force mode re-resolves audio by byte digest instead of the published object',async()=>{
  const root=await workspace('force');const store=localStore(root);
  const {audios,media,now}=await preparedPublication('force');
  const first=await publish(audios,media,store,{now});
  const firstBlock=JSON.parse(await (await store.read(first.months[0].key)).text());
  const firstKeys=new Map(firstBlock.audios.map(a=>[a.file,a.opus]));
  // A fresh transcode of the same sources yields different bytes, so no reuse must happen.
  const encoded=await workspace('force-encoded');
  const fresh=new Map();
  for(const a of audios){
    const file=join(encoded,a.file);
    await writeFile(file,Buffer.concat([Buffer.from('OggS'),Buffer.from('re-encoded-'+a.id)]));
    fresh.set(a.id,file);
  }
  const manifest=await publish(audios,fresh,store,{now,previous:first,reuse:new Map()});
  assert.notEqual(manifest.revision,first.revision);
  const block=JSON.parse(await (await store.read(manifest.months[0].key)).text());
  for(const a of block.audios)assert.notEqual(a.opus,firstKeys.get(a.file),'force resolves the key from the new bytes');
});

test('partial publish keeps files that are not in this run',async()=>{
  const previous=new Map([
    ['old-a.m4a',{id:'a',file:'old-a.m4a',opus:'audio/'+'a'.repeat(64)+'.opus'}],
    ['old-b.m4a',{id:'b',file:'old-b.m4a',opus:'audio/'+'b'.repeat(64)+'.opus'}]
  ]);
  const derived=[
    {id:'b',file:'old-b.m4a',title:'B updated',startAt:2},
    {id:'c',file:'new-c.m4a',title:'C',startAt:3}
  ];
  const merged=mergePartialByFile(previous,derived);
  assert.deepEqual(merged.map(a=>a.file).sort(),['new-c.m4a','old-a.m4a','old-b.m4a']);
  assert.equal(merged.find(a=>a.file==='old-b.m4a').title,'B updated','derived wins for the same filename');
  assert.equal(merged.find(a=>a.file==='new-c.m4a').id,'c');
});
