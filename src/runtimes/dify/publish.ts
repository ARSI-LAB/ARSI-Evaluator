// Dify workflow publication adapted from ARSI-LAB/ResourceHarness under Apache-2.0.
import {checkWorkspacePlugins,workflowPlugins} from "./plugin-dependencies.js";
import { mkdir,readFile,rename,writeFile,rm } from 'node:fs/promises';
import { dirname,join } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { parse,stringify } from 'yaml';
import { DifyConsoleClient, type DifyFetch, type DifyConsoleOptions } from './console.js';
import {normalizeIfElseCases,normalizeHumanInputFields} from './dsl.js';
import { inspect } from "./assets/resources.mjs";

export function defaultRegistryPath(){return join(homedir(),'.arsi-evaluator','installations.json')}
type Credentials=Omit<DifyConsoleOptions,'fetchFn'>;
export async function resolveDifyConsole(env:NodeJS.ProcessEnv):Promise<Credentials>{
  const baseUrl=env.DIFY_BASE;
  if(!baseUrl)throw new Error("DIFY_BASE required");
  if(env.DIFY_ADMIN_API_KEY)return {baseUrl,adminApiKey:env.DIFY_ADMIN_API_KEY};
  if(env.DIFY_EMAIL&&env.DIFY_PASSWORD)return {baseUrl,email:env.DIFY_EMAIL,password:env.DIFY_PASSWORD};
  throw new Error("Configure DIFY_ADMIN_API_KEY or DIFY_EMAIL and DIFY_PASSWORD");
}
type Installation={digest:string;installationId:string;appId:string;apiKey:string;baseUrl:string};
export async function loadRegistry(path:string):Promise<Installation[]>{
  const data=await readFile(path,"utf8").catch((e:unknown)=>{
    if(e instanceof Error&&'code' in e&&e.code==='ENOENT')return '[]';
    throw e;
  });
  const records:unknown=JSON.parse(data);
  if(!Array.isArray(records)||records.some(row=>!row||typeof row.digest!=='string'||typeof row.baseUrl!=='string'||!row.appId))throw new Error('Invalid Dify registry');
  return records;
}
export async function publish(root:string,digest:string,options:{env:NodeJS.ProcessEnv;registryPath:string;fetchFn:DifyFetch}){
  const {harness}=await inspect(root, digest);
  const records=await loadRegistry(options.registryPath);
  const prior=records.find(record=>record.digest===digest);
  if(prior && prior.baseUrl!==options.env.DIFY_BASE)throw new Error("Dify service mismatch");
  const required=await workflowPlugins(root);
  if(prior && !required.size)return {...prior,harness,reused:true};
  const credentials=await resolveDifyConsole(options.env);
  const client=new DifyConsoleClient({...credentials,fetchFn:options.fetchFn});
  await checkWorkspacePlugins(client,required);
  await inspect(root, digest);
  if(prior)return {...prior,harness,reused:true};
  const doc=parse(await readFile(join(root,'workflow.yaml'),'utf8'),{maxAliasCount:0});
  normalizeIfElseCases(doc);
  normalizeHumanInputFields(doc);
  await inspect(root, digest);
  const installationId='workflow-'+digest.slice(7,23);
  const {appId}=await importWorkflow(client,stringify(doc),installationId);
  await publishWorkflow(client,appId);
  const apiKey=await createApiKey(client,appId);
  const row={appId,apiKey,baseUrl:credentials.baseUrl,digest,installationId};
  const temp=options.registryPath+'.'+randomUUID();
  await mkdir(dirname(options.registryPath),{recursive:true,mode:0o700});
  try{
    await writeFile(temp,JSON.stringify([...records,row]),{flag:'wx',mode:0o600});
    await rename(temp,options.registryPath);
  }finally{await rm(temp,{force:true})}
  return {...row,harness,reused:false};
}
export interface ImportedApp {
  readonly appId: string
}

async function importWorkflow(client: DifyConsoleClient, yamlContent: string, name: string): Promise<ImportedApp> {
  const imported = await client.call('POST', '/console/api/apps/imports', {
    mode: 'yaml-content', yaml_content: yamlContent, name,
  })
  if (imported.status !== 200) {
    throw new Error(`dify DSL import failed: ${imported.status} ${JSON.stringify(imported.body).slice(0, 300)}`)
  }
  const body = imported.body as { id?: string; status?: string; app_id?: string; error?: string }
  let appId = body.app_id
  if (appId === undefined && body.id !== undefined && (body.status === 'pending' || body.status === 'waiting')) {
    const confirmed = await client.call('POST', `/console/api/apps/imports/${body.id}/confirm`, {})
    if (confirmed.status !== 200) {
      throw new Error(`dify import confirm failed: ${confirmed.status} ${JSON.stringify(confirmed.body).slice(0, 300)}`)
    }
    const confirmedBody = confirmed.body as { app_id?: string }
    appId = confirmedBody.app_id
  }
  if (appId === undefined) {
    throw new Error(`dify import did not yield app_id: ${JSON.stringify(imported.body).slice(0, 300)}`)
  }
  return { appId }
}

async function publishWorkflow(client: DifyConsoleClient, appId: string): Promise<void> {
  const published = await client.call('POST', `/console/api/apps/${appId}/workflows/publish`, {})
  if (published.status !== 200 && published.status !== 201) {
    throw new Error(`dify workflow publish failed: ${published.status} ${JSON.stringify(published.body).slice(0, 300)}`)
  }
}

async function createApiKey(client: DifyConsoleClient, appId: string): Promise<string> {
  const created = await client.call('POST', `/console/api/apps/${appId}/api-keys`, {})
  if (created.status !== 200 && created.status !== 201) {
    throw new Error(`dify api-key creation failed: ${created.status} ${JSON.stringify(created.body).slice(0, 300)}`)
  }
  const body = created.body as { token?: string; data?: { token?: string } }
  const token = body.token ?? body.data?.token
  if (token === undefined) {
    throw new Error(`dify api-key response did not contain a token: ${JSON.stringify(created.body).slice(0, 300)}`)
  }
  return token
}
