// Anonymous proof for all service files, including the unreferenced legacy file.
// No Google cookies, OAuth token or service key is attached to image requests.
import {readFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';import dotenv from 'dotenv';
import {config,loadEncryptedJson,connectDatabase} from '../drive-migration/database.mjs';
import {checkImageDatabase} from '../private-images-preflight.mjs';
import {probeImages,probeReadEndpoint,summarize} from '../imageAccessProbe.mjs';
const inv=await loadEncryptedJson('data/drive-migration/private-cutover/drive-inventory.enc');
const plan=await loadEncryptedJson('data/drive-migration/private-cutover/registry-plan.enc');
const ids=[...new Set(inv.entries.map(x=>x.fileId))],refs=new Set(plan.rows.map(x=>createHash('sha256').update(x.file_id).digest('hex')));
const c=await config(),env=dotenv.parse(await readFile('.env'));
const db=await connectDatabase();let schema;try{schema=await checkImageDatabase(db);}finally{await db.end();}
const startedAt=new Date().toISOString(),api=await probeReadEndpoint(c.SUPABASE_URL,env.VUE_APP_SUPABASE_ANON_KEY,ids[0]);
const images=await probeImages(ids,{onProgress:p=>{if(p.completed%20===0||p.completed===p.total)console.log(JSON.stringify(p));}});
const summary=summarize(images,api,schema),report={format:'gm-note-all-service-image-access-v1',startedAt,completedAt:new Date().toISOString(),mode:'read-only-live-anonymous-network',scope:'all-191-service-files-including-one-unreferenced-file',schema,api,summary,referencedFiles:images.filter(x=>refs.has(x.fileHash)).length,unreferencedServiceFiles:images.filter(x=>!refs.has(x.fileHash)).length,images,limits:['Image bytes sampled for signatures only, not saved.','This script does not authenticate as a GM/player; those reports are separate.','No browser UI, logout/cache or inactive-account test executed.']};
const path='data/drive-diagnostics/service-image-access-'+Date.now()+'.json';await writeFile(path,JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify({report:path,images:summary.images,apiPassed:summary.apiPassed,apiCases:summary.apiCases,anonymousAccessBlocked:summary.anonymousAccessBlocked}));if(!summary.anonymousAccessBlocked)process.exitCode=2;
