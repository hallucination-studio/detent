import {z} from 'zod'
import {checkId,checkResult,patch,validateFiles,type WorkspaceRunner,type SourceFile} from './runner.js'
import {ensure,parse,redact,sha,type Invocation} from './scope.js'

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
