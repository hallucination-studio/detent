import { readFile, readdir } from 'node:fs/promises'
import { parse, stringify } from 'yaml'

/** Render checked-in agents with the IDs and paths assigned by the test GitLab. */
export async function hubFiles(ids:Record<string,number>,paths:Record<string,string>={},agents?:string[]) {
  const root = 'examples/hub'
  const files = []
  const mapping:Record<string,number> = {order_api:1,quota_ledger:2,order_helm:4,order_ansible:5,detent:6,ops_jumpserver:7}
  for (const file of await readdir(root+'/agents',{recursive:true,withFileTypes:true})) {
    if (!file.isFile()) continue
    const path = (file.parentPath+'/'+file.name).slice(root.length+1)
    if (agents && !agents.includes(path.split('/')[1])) continue
    let content = await readFile(root+'/'+path,'utf8')
    if (path.endsWith('.yaml')) {
      const config = parse(content,(key,value)=>{
        if (key==='projectId') {
          const name = Object.keys(mapping).find(k=>String(mapping[k])===value)!
          return String(ids[name]??value)
        }
        if (key==='projects' && Array.isArray(value)) return value.map((p:string)=>paths[p.slice(2)]??p)
        return value
      })
      content = stringify(config)
    }
    content = content.replace(/(order_api|order_helm|order_ansible)=\d+/g,(_,name)=>name+'='+(ids[name]??mapping[name]))
      .replace('ops_jumpserver (project 7)','ops_jumpserver (project '+(ids.ops_jumpserver??7)+')')
    files.push({path,content})
  }
  return files
}
