import {spawn} from 'node:child_process'
import {mkdtemp,rm,mkdir,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,dirname} from 'node:path'
import {z} from 'zod'
import {ensure,parse,redact,safeError,sha,ToolError,type Guard,type Invocation} from './scope.js'

export const filePath=z.string().max(240).regex(/^[A-Za-z0-9._/-]+$/).refine(p=>p.split('/').every(s=>s&&!/^\.{1,2}$/.test(s)&&!s.endsWith('.')&&!/^(?:\.git|\.ssh|\.aws|\.kube|\.netrc|\.npmrc|\.env(?:\..*)?|credentials.*|id_(?:rsa|ed25519)|.*\.(?:pem|p12|key))$/i.test(s)))
const content=z.string().max(262144).refine(v=>!v.includes('\0')&&Buffer.byteLength(v)<=262144&&v.isWellFormed())
export const file=z.strictObject({path:filePath,content})
export const patch=z.array(file).min(1).max(32).superRefine((files,ctx)=>{
 if(new Set(files.map(f=>f.path.toLowerCase())).size!==files.length||files.some(f=>redact(f.content)!==f.content)||files.reduce((n,f)=>n+Buffer.byteLength(f.content),0)>524288)ctx.addIssue({code:'custom',message:'BAD_INPUT'})
})
export type SourceFile=z.infer<typeof file>
export function validateFiles(input:unknown){
 const files=parse(z.array(file).max(500),input)
 ensure(new Set(files.map(f=>f.path.toLowerCase())).size===files.length&&files.reduce((n,f)=>n+Buffer.byteLength(f.content),0)<=8*1024*1024,'LIMIT')
 return files
}
export const checkId=z.enum(['python_unittest','go_test','scrub_proof'])
export const checkResult=z.strictObject({check:checkId,sha,status:z.enum(['pass','fail','timeout','limit']),output:z.string().max(65536)})
export type CheckRequest={check:z.infer<typeof checkId>;sha:string;files:SourceFile[];signal:AbortSignal;guard:Guard}
export interface WorkspaceRunner {run(request:CheckRequest):Promise<z.infer<typeof checkResult>>}

const commands={
 python_unittest:['python3','-E','-s','-B','-m','unittest','discover'],
 go_test:['go','test','-mod=readonly','./...'],
 scrub_proof:[process.execPath,'-e',`const allowed = new Set(['HOME','PATH','TMPDIR','LANG','GOPROXY','GOSUMDB','GOTOOLCHAIN','GOWORK','CGO_ENABLED','GOENV','__CF_USER_TEXT_ENCODING']);
 if(Object.keys(process.env).some(k=>!allowed.has(k)))process.exit(1);
 console.log("scrubbed")`]
}
// Environment hygiene only. Local code can access host files and the network.
// Production untrusted workloads must use a separately contained backend.
export class LocalScrubbedRunner implements WorkspaceRunner {
 constructor(private readonly options:{trustedDevelopment?:boolean;timeoutMs?:number;outputBytes?:number}={}){}
 async run(request:CheckRequest){
 const {signal,guard}=request
 const check=parse(checkId,request.check),revision=parse(sha,request.sha)
 ensure(check==='scrub_proof'||this.options.trustedDevelopment===true,'CONTAINMENT_REQUIRED')
 const files=validateFiles(request.files)
 const timeout=parse(z.int().min(1).max(120000),this.options.timeoutMs??30000)
 const limit=parse(z.int().min(1).max(65536),this.options.outputBytes??16384)
 await guard()
 ensure(!signal.aborted,'CANCELLED')
 const root=await mkdtemp(join(tmpdir(),'detent-')).catch(()=>{throw new ToolError('UNAVAILABLE')})
 try{
 const cwd=join(root,'repo'),home=join(root,'home')
 await mkdir(cwd);await mkdir(home)
 for(const f of files){
 ensure(!signal.aborted,'CANCELLED')
 const path=join(cwd,f.path)
 await mkdir(dirname(path),{recursive:true})
 await writeFile(path,f.content,{flag:'wx',mode:0o600})
 }
 const [command,...args]=commands[check]
 await guard()
 ensure(!signal.aborted,'CANCELLED')
 const result=await new Promise<z.infer<typeof checkResult>>((resolve,reject)=>{
 const child=spawn(command!,args,{cwd,detached:true,shell:false,stdio:['ignore','pipe','pipe'],env:{
 HOME:home,TMPDIR:home,LANG:'C',PATH:'/usr/bin:/bin:/usr/local/bin:/usr/local/go/bin:/opt/homebrew/bin',
 GOPROXY:'off',GOSUMDB:'off',GOTOOLCHAIN:'local',GOWORK:'off',CGO_ENABLED:'0',GOENV:'off'}})
 const chunks:Buffer[]=[]
 let size=0,stop:'timeout'|'limit'|undefined,failed=false
 function kill(){if(child.pid)try{process.kill(-child.pid,'SIGKILL')}catch{child.kill('SIGKILL')}}
 const timer=setTimeout(()=>{stop??='timeout';kill()},timeout)
 signal.addEventListener('abort',kill,{once:true})
 for(const stream of [child.stdout,child.stderr])stream.on('data',(buf:Buffer)=>{
 size+=buf.length
 if(size>limit){stop??='limit';kill()}else chunks.push(buf)
 })
 child.on('error',()=>{failed=true})
 child.on('exit',kill)
 child.once('close',code=>{
 clearTimeout(timer);signal.removeEventListener('abort',kill)
 if(signal.aborted)return reject(new ToolError('CANCELLED'))
 if(failed)return reject(new ToolError('UNAVAILABLE'))
 const output=stop?'':redact(Buffer.concat(chunks).toString().replaceAll(root,'[workspace]')).slice(0,limit)
 resolve({check,sha:revision,status:stop??(code===0?'pass':'fail'),output})
 })
 })
 await guard()
 return result
 }catch(e){throw safeError(e)}finally{await rm(root,{recursive:true,force:true,maxRetries:2}).catch(()=>{throw new ToolError('UNAVAILABLE')})}
 }
}

export const checksInput=z.strictObject({check:checkId,sha,patch:patch.optional()})
export async function runChecks(call:Invocation,args:z.infer<typeof checksInput>,runner:WorkspaceRunner,stage:()=>Promise<SourceFile[]>){
 const input=parse(checksInput,args)
 await call.guard()
 const files=new Map(validateFiles(await stage()).map(f=>[f.path,f]))
 for(const f of input.patch??[])files.set(f.path,f)
 ensure(!call.scope.child)
 await call.guard()
 const result=parse(checkResult,await runner.run({check:input.check,sha:input.sha,files:validateFiles([...files.values()]),signal:call.signal,guard:call.guard}))
 await call.guard()
 ensure(result.sha===input.sha&&result.check===input.check)
 return {...result,output:call.scope.classification==='restricted'?'':redact(result.output)}
}
