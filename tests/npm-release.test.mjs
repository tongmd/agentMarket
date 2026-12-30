import test from 'node:test'
import assert from 'node:assert/strict'
import { nextVersion } from '../deploy/npm-release.mjs'

test('release explicit stable versions in numeric order',()=>{
  assert.equal(nextVersion('0.3.0','0.2.1',true),'0.3.0')
  assert.equal(nextVersion('0.10.0','0.9.9',false),'0.10.0')
})
test('only changed contents advance the last registry patch',()=>{
  assert.equal(nextVersion('0.3.0','0.3.0',true),'0.3.1')
  assert.equal(nextVersion('0.3.0','0.3.9',true),'0.3.10')
  assert.equal(nextVersion('0.3.0','0.3.9',false),null)
  assert.equal(nextVersion('0.3.0','0.3.0',false),null)
})
test('reject invalid or prerelease versions',()=>{
  for (const v of ['beta','0.3.0-rc.1','v0.3.0','00.1.2']) assert.throws(()=>nextVersion(v,'0.3.0',true))
})
