import {mkdirSync,readFileSync,writeFileSync,unlinkSync,rmdirSync,renameSync} from 'node:fs'
import {join,dirname,basename} from 'node:path'
import {homedir} from 'node:os'
import {fileURLToPath} from 'node:url'
import {createHash,randomUUID} from 'node:crypto'

const here=dirname(fileURLToPath(import.meta.url))
const names=['SKILL.md','agents/openai.yaml']
const manifestName='.fairhand-managed.json'

function sha256(buf){
  return createHash('sha256').update(buf).digest('hex')
}

function readManaged(file){
  try{return JSON.parse(readFileSync(file,'utf8'))}
  catch(e){if(e.code!=='ENOENT')throw e;return null}
}

export function skill(action, home=homedir(), {force=false}={}){
  if(!['install','remove'].includes(action))throw Error('Use fairhand skill install or fairhand skill remove')
  const path=join(home,'.agents','skills','fairhand')
  const manifestPath=join(path,manifestName)
  const managed=readManaged(manifestPath)
  const files=names.map(name=>({name,file:join(path,name),source:readFileSync(join(here,'fairhand',name))}))
  const pending=[]
  for(const {name,file,source} of files){
    try{
      const existing=readFileSync(file)
      const sameAsSource=existing.equals(source)
      const sameAsManaged=managed&&typeof managed[name]==='string'&&sha256(existing)===managed[name]
      if(!sameAsSource&&!sameAsManaged&&!(action==='install'&&force))throw Error('Preserving modified file '+file)
      if(!sameAsSource&&(sameAsManaged||(action==='install'&&force)))pending.push({name,file,source,replace:true})
    }catch(e){
      if(e.code!=='ENOENT')throw e
      pending.push({name,file,source,replace:false})
    }
  }
  if(action==='remove'){
    for(const {file} of files){
      try{unlinkSync(file)}catch(e){if(e.code!=='ENOENT')throw e}
    }
    try{unlinkSync(manifestPath)}catch(e){if(e.code!=='ENOENT')throw e}
    for(const dir of [join(path,'agents'),path]){
      try{rmdirSync(dir)}catch(e){if(!['ENOENT','ENOTEMPTY'].includes(e.code))throw e}
    }
    return {removed:path}
  }
  mkdirSync(join(path,'agents'),{recursive:true})
  for(const {file,source,replace} of pending){
    if(replace){
      const tmp=file+'.'+randomUUID()
      writeFileSync(tmp,source,{flag:'wx'})
      renameSync(tmp,file)
    }else{
      writeFileSync(file,source,{flag:'wx'})
    }
  }
  const nextManaged={}
  for(const {name,source} of files)nextManaged[name]=sha256(source)
  const tmp=manifestPath+'.'+randomUUID()
  writeFileSync(tmp,JSON.stringify(nextManaged),{flag:'wx'})
  renameSync(tmp,manifestPath)
  return {installed:path}
}

export function globalInstall(env,root){
  const modules=dirname(root)
  return env.npm_config_global==='true' && !env.CI && env.FAIRHAND_AUTO_SKILL!=='0' &&
    basename(root)==='fairhand' && basename(modules)==='node_modules' &&
    !dirname(modules).split(/[\\/]/).includes('node_modules')
}
if(process.env.npm_lifecycle_event==='postinstall'&&process.argv[1]===fileURLToPath(import.meta.url)&&globalInstall(process.env,here)){
  try{skill('install')}catch(e){console.warn('Fairhand skill setup skipped:',e.message)}
}
