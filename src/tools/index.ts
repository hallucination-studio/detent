import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import type { Catalog } from '../hub/catalog.js'
import { apiSchema, type GitLabClient } from './gitlab.js'
import { parse, safeError, sha } from './scope.js'

export function registerTools(ctx:Context, git:GitLabClient, {observations,output}:Catalog) {
  const names = ['skill']
  function tool<T>(name:string,description:string,schema:z.ZodType<T>,run:(args:T,signal:AbortSignal)=>Promise<unknown>) {
    names.push(name)
    const parameters = z.toJSONSchema(schema,{io:'input'})
    delete parameters.$schema
    ctx.tools.register({
      name,description,host:'independent',parameters:JSON.parse(JSON.stringify(parameters)),
      output:{schema:{type:'string'},render:(_,value)=>[{type:'text',text:String(value)}]},
      async execute(args,exec) {
        try {
          const result = await run(parse(schema,args),exec.signal)
          const json = JSON.stringify(result,(key,value)=>{
            if (/^(?:.*_)?(?:token|secret|password|authorization|cookie|api_key|private_key)$/i.test(key)) return '[redacted]'
            return typeof value==='string'?git.redact(value):value
          })
          return json.slice(0,65536)
        } catch (error) { throw safeError(error) }
      },
    })
  }
  // Confidential agents can never fetch an artifact or bypass the renderer with a direct note.
  if (!output) tool('gitlab_api','GitLab REST v4. Path starts with /, excluding /api/v4. Encode full project and file paths. '+
    'Returns status and body. Omit url and token for Detent hooks.',apiSchema,
    ({path,...options},signal)=>git.api(path,{...options,signal}))
  const namesToObserve = output ? [output.observation] : Object.keys(observations)
  if (namesToObserve.length) tool('observe','Verify protected CI evidence. Only a verified pass confirms recovery.',
    z.strictObject({name:z.enum(namesToObserve),after:z.iso.datetime({offset:true}).optional(),sha:sha.optional()}),
    async ({name,after,sha},signal)=>({name,status:await git.observe(observations[name],signal,after,sha)}))
  return names
}
