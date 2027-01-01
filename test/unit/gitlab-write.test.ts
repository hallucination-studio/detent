import { expect, it } from 'vitest'
import { loadConfig } from '../../src/config.js'
import { GitLabClient } from '../../src/tools/gitlab.js'
import { sha, token, secret } from '../runtime.js'

const binding = loadConfig({DETENT_GITLAB_ORIGIN:'https://lab.invalid',DETENT_HUB_PROJECT_ID:'2',
  DETENT_TOKENS:JSON.stringify({bot:token}),DETENT_WEBHOOK_SECRET:secret,DETENT_WEBHOOK_URL:'https://pod.example/hooks/gitlab'})
const signal = new AbortController().signal

it('pins origin and API prefix, preserves encoded segments and returns GitLab errors and raw files',async ()=>{
  const git = new GitLabClient(binding,token,async (input,init)=>{
    const url = new URL(String(input))
    expect(url.origin).toBe(binding.instance)
    expect(url.pathname).toBe('/api/v4/projects/a%2Fb/repository/files/c%2Fd/raw')
    expect(init?.redirect).toBe('error')
    expect(new Headers(init?.headers).get('private-token')).toBe(token)
    const status=Number(url.searchParams.get('status'))
    return status===200 ? new Response('hello') : Response.json({message:'failure'},{status})
  })
  const path='/projects/a%2Fb/repository/files/c%2Fd/raw'
  for (const status of [403,409,422])
    expect(await git.api(path,{query:{status}})).toEqual({status,body:{message:'failure'}})
  expect(await git.api(path,{query:{status:200}})).toEqual({status:200,body:'hello'})
  for (const path of ['https://evil.example','//evil.example','/../v3','/%2e%2e/x'])
    await expect(git.api(path)).rejects.toThrow('BAD_INPUT')
  await expect(git.api('/projects/4/hooks',{method:'POST',body:{url:'https://evil.example'}})).rejects.toThrow('BAD_INPUT')
})

it('attests protected pipeline, job, artifact and time before accepting any CI status',async ()=>{
  const spec={projectId:'1',ref:'main',source:'push' as const,job:'verify',artifact:'result.json',maxAgeSeconds:30}
  const observedAt=new Date(Date.now()-1000).toISOString()
  const pipeline={id:4,project_id:1,ref:'main',sha,source:'push',status:'success'}
  const job={id:7,name:'verify',ref:'main',status:'success',commit:{id:sha},pipeline,finished_at:new Date().toISOString()}
  const report={jobId:'7',pipelineId:'4',projectId:'1',ref:'main',sha,observedAt,status:'pass'}
  const head={name:'main',protected:true,commit:{id:sha}}
  const git=new GitLabClient(binding,token,async input=>{
    const path=new URL(String(input)).pathname
    if (path.endsWith('/branches/main')) return Response.json(head)
    if (path.endsWith('/tags/main')) return new Response(null,{status:404})
    if (path.endsWith('/pipelines')) return Response.json([pipeline])
    if (path.endsWith('/pipelines/4/jobs')) return Response.json([job])
    if (path.endsWith('/jobs/7/artifacts/result.json')) return Response.json(report)
    throw Error('unexpected API route')
  })
  for (const status of ['pass','fail','unknown','suppressed']) {
    report.status=status
    expect(await git.observe(spec,signal)).toBe(status)
  }
  report.status='pass'
  for (const [value,changes] of [
    [head,{protected:false}], [pipeline,{project_id:2}], [pipeline,{source:'api'}], [pipeline,{sha:'b'.repeat(40)}],
    [job,{name:'other'}], [job,{status:'failed'}], [job,{pipeline:{...pipeline,id:9}}], [job,{commit:{id:'c'.repeat(40)}}],
    [report,{jobId:'99'}], [report,{projectId:'2'}], [report,{sha:'b'.repeat(40)}], [report,{ref:'dev'}],
    [report,{observedAt:new Date(Date.now()-31000).toISOString()}], [report,{observedAt:new Date(Date.now()+1000).toISOString()}],
    [report,{status:'success'}],
  ] as const) {
    const original={...value}
    Object.assign(value,changes)
    expect(await git.observe(spec,signal)).toBe('unknown')
    Object.assign(value,original)
  }
  expect(await git.observe(spec,signal,new Date().toISOString())).toBe('unknown')
  expect(await git.observe(spec,signal,undefined,'b'.repeat(40))).toBe('unknown')
  expect(await git.observe(spec,signal,undefined,sha,'55')).toBe('unknown')
})
