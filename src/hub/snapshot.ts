import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isAlias, parseDocument, visit } from 'yaml'
import { z } from 'zod'
import type { Enrollment } from '../config.js'
import { nameSchema, providerIdSchema, refSchema, shaSchema } from '../contracts/domain.js'
import { check, SafeError } from '../contracts/errors.js'
import { validatePolicy, type Policy } from './policy.js'

const description = z.string().trim().min(1).max(1024)
const label = z.string().regex(/^[A-Za-z0-9._:-]{1,64}$/)
const skillMeta = z.strictObject({name:nameSchema,description})
const recipeMeta = skillMeta.extend({
  whenToUse:description.optional(),
  phases:z.array(z.strictObject({title:description,detail:description.optional()})).max(12).optional(),
  approvedArgs:z.record(label,z.array(label).min(1).max(12)).optional(),
  requiredEvidence:z.array(label).min(1).max(12).optional(),
})
const names = z.array(nameSchema).max(128).refine(a=>new Set(a).size === a.length).default([])
const projectSchema = z.strictObject({
  projectId:providerIdSchema, branches:z.array(refSchema).max(64).default([]),
  conventions:z.array(description).max(64).default([]),targets:names,sharedSkills:names,
})
export interface HubFile { path:string; mode:string; content:string }
export interface RecipeDescriptor {name:string; script:string; meta:z.infer<typeof recipeMeta>}
export interface Snapshot {
  revision:string; project:string; config:z.infer<typeof projectSchema>; policy:Policy
  skills:readonly {name:string;content:string}[]
  recipes:readonly RecipeDescriptor[]
}

function yaml(text:string) {
  const doc = parseDocument(text,{strict:true,uniqueKeys:true,stringKeys:true,version:'1.2'})
  check(!doc.errors.length && !doc.warnings.length && !doc.directives?.yaml.explicit,'HUB_INVALID')
  let remaining = 4096
  visit(doc,(_,node,path)=>{
    check(--remaining >= 0 && path.length <= 12 && !isAlias(node) &&
      !(node !== null && typeof node === 'object' &&
        (('anchor' in node && node.anchor) || ('tag' in node && node.tag))),'HUB_INVALID')
  })
  return doc.toJS({maxAliasCount:0}) as unknown
}
export function immutable<T>(value:T):T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) immutable(child)
    Object.freeze(value)
  }
  return value
}

const sensitive = /-----BEGIN [^\n]*PRIVATE KEY|(?:glpat-|gh[pousr]_|sk-|AKIA)[a-z0-9_-]{12,}|https?:\/\/[^\s/]+@|(?:password|secret|api[_-]?key|token|authorization)["']?\s*[:=]|\bbearer\s+\S+/i
const pathPattern = /^(?:shared\/skills\/[a-z0-9_-]+\/SKILL\.md|projects\/([a-z0-9_-]+)\/(?:(?:project|wakeup)\.yaml|skills\/[a-z0-9_-]+\/SKILL\.md|workflows\/[a-z0-9_-]+\.(?:js|json)))$/

function validateFiles(files:readonly HubFile[],bindings:readonly Enrollment[]) {
  const paths = new Map<string,string>()
  let bytes = 0
  check(files.length <= 512,'HUB_INVALID')
  for (const file of files) {
    const match = pathPattern.exec(file.path)
    check(file.mode === '100644' && file.path.length <= 240 && match && !paths.has(file.path) &&
      (!match[1] || bindings.some(b=>b.project === match[1])),'HUB_INVALID')
    const size = Buffer.byteLength(file.content)
    bytes += size
    check(size > 0 && size <= 65536 && bytes <= 2097152 &&
      !file.content.includes('\0') && !sensitive.test(file.content),'HUB_INVALID')
    paths.set(file.path,file.content)
  }
  return paths
}

function readSkills(paths:Map<string,string>,prefix:string) {
  const skills = []
  for (const [path,content] of paths) {
    if (!path.startsWith(prefix+'skills/')) continue
    const front = /^---\r?\n([\s\S]+?)\r?\n---\r?\n([\s\S]+)$/.exec(content)
    check(front && front[2]!.trim(),'HUB_INVALID')
    const {name} = skillMeta.parse(yaml(front[1]!))
    check(path === prefix+'skills/'+name+'/SKILL.md','HUB_INVALID')
    skills.push({name,content})
  }
  return skills
}

function readRecipes(paths:Map<string,string>,prefix:string,b:Enrollment) {
  const recipes:RecipeDescriptor[] = []
  for (const path of paths.keys()) {
    if (!path.startsWith(prefix)) continue
    const name = nameSchema.parse(path.slice(prefix.length,path.lastIndexOf('.')))
    const script = paths.get(prefix+name+'.js')
    const json = paths.get(prefix+name+'.json')
    check(script?.trim() && json && b.recipes.includes(name),'HUB_INVALID')
    if (!path.endsWith('.json')) continue
    JSON.parse(json) // Require JSON syntax and reject duplicate keys through the strict YAML parser.
    const meta = recipeMeta.parse(yaml(json))
    check(meta.name === name,'HUB_INVALID')
    recipes.push({name,script:script!,meta})
  }
  return recipes
}

/** The input must be the entire tree of one protected commit, including modes. */
export function validateSnapshot(revision:string,files:readonly HubFile[],bindings:readonly Enrollment[]):readonly Snapshot[] {
  try {
    shaSchema.parse(revision)
    check(!/^0+$/.test(revision) && bindings.length && new Set(bindings.map(b=>b.project)).size === bindings.length &&
      new Set(bindings.map(b=>b.projectId)).size === bindings.length,'HUB_INVALID')
    const paths = validateFiles(files,bindings)
    const shared = readSkills(paths,'shared/')
    return immutable(bindings.map(b=>{
      const prefix = 'projects/'+b.project+'/'
      const raw = paths.get(prefix+'project.yaml')
      check(raw || !Array.from(paths.keys()).some(p=>p.startsWith(prefix)),'HUB_INVALID')
      const config = projectSchema.parse(raw ? yaml(raw) : {projectId:b.projectId})
      check(config.projectId === b.projectId && config.targets.every(t=>b.targets.includes(t)),'HUB_INVALID')
      const skills = readSkills(paths,prefix)
      for (const name of config.sharedSkills) {
        const skill = shared.find(s=>s.name === name)
        check(skill && b.sharedSkills.includes(name) && !skills.some(s=>s.name === name),'HUB_INVALID')
        skills.push(skill)
      }
      const rules = paths.get(prefix+'wakeup.yaml')
      return {project:b.project,revision,config,skills,
        policy:validatePolicy(rules ? yaml(rules) : {version:1,rules:[]},b),
        recipes:readRecipes(paths,prefix+'workflows/',b)}
    }))
  } catch { throw new SafeError('HUB_INVALID') }
}

/** Private per-handle projection. The host disposes it after draining DSH. */
export async function materialize(snapshot:Snapshot) {
  const root = snapshot.skills.length ? await mkdtemp(join(tmpdir(),'detent-skills-')) : undefined
  const dirs:string[] = []
  async function dispose() {
    if (!root) return
    await chmod(root,0o700)
    for (const dir of dirs) await chmod(dir,0o700)
    await rm(root,{recursive:true,force:true})
  }
  try {
    if (root) {
      for (const skill of snapshot.skills) {
        const dir = join(root,nameSchema.parse(skill.name))
        await mkdir(dir,{mode:0o700})
        dirs.push(dir)
        await writeFile(join(dir,'SKILL.md'),skill.content,{flag:'wx',mode:0o400})
        await chmod(dir,0o500)
      }
      await chmod(root,0o500)
    }
    return immutable({...snapshot,skillRoots:root?[root]:[],dispose})
  } catch {
    await dispose()
    throw new SafeError('HUB_INVALID')
  }
}
