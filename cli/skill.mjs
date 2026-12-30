import {mkdirSync,readFileSync,writeFileSync,unlinkSync,rmdirSync} from 'node:fs'
import {join,dirname,basename} from 'node:path'
import {homedir} from 'node:os'
import {fileURLToPath} from 'node:url'

const here=dirname(fileURLToPath(import.meta.url))
const path=join(homedir(),'.agents','skills','fairhand')
const names=['SKILL.md','agents/openai.yaml']

export function skill(action){
  if(!['install','remove'].includes(action))throw Error('Use fairhand skill install or fairhand skill remove')
  const files=names.map(name=>[join(path,name),readFileSync(join(here,'fairhand',name))])
  const missing=[]
  for(const [file,source] of files){
    try{
      if(!readFileSync(file).equals(source))throw Error('Preserving modified file '+file)
    }catch(e){
      if(e.code!=='ENOENT')throw e
      missing.push(file)
    }
  }
  if(action==='remove'){
    for(const [file] of files)if(!missing.includes(file))unlinkSync(file)
    for(const dir of [join(path,'agents'),path]){
      try{rmdirSync(dir)}catch(e){if(!['ENOENT','ENOTEMPTY'].includes(e.code))throw e}
    }
    return {removed:path}
  }
  mkdirSync(join(path,'agents'),{recursive:true})
  for(const [file,source] of files)if(missing.includes(file))writeFileSync(file,source,{flag:'wx'})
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
