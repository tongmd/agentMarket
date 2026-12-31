'use strict'
// Translate existing nodes in place so switching language keeps form values,
// focus, selection, open details and the current network state intact.
let communityLanguage='en'
try{if(sessionStorage.fhLanguage==='zh-CN')communityLanguage='zh-CN'}catch{/* Use English when storage is unavailable. */}
const translationAttributes=['aria-label','placeholder','content']
function t(en,zh){return communityLanguage==='zh-CN'?zh:en}
function localize(node,en,zh,attribute){
  const suffix=attribute?'-'+attribute:''
  node.setAttribute('data-en'+suffix,String(en))
  node.setAttribute('data-zh'+suffix,String(zh))
  if(attribute)node.setAttribute(attribute,t(String(en),String(zh)))
  else node.textContent=t(String(en),String(zh))
  return node
}
function applyCommunityLanguage(){
  document.documentElement.lang=communityLanguage
  for(const node of document.querySelectorAll('[data-zh]')){
    if(!node.hasAttribute('data-en'))node.setAttribute('data-en',node.textContent)
    node.textContent=t(node.getAttribute('data-en'),node.getAttribute('data-zh'))
  }
  for(const attribute of translationAttributes){
    for(const node of document.querySelectorAll('[data-zh-'+attribute+']')){
      if(!node.hasAttribute('data-en-'+attribute))node.setAttribute('data-en-'+attribute,node.getAttribute(attribute)||'')
      node.setAttribute(attribute,t(node.getAttribute('data-en-'+attribute),node.getAttribute('data-zh-'+attribute)))
    }
  }
  document.getElementById('language').value=communityLanguage
}
applyCommunityLanguage()
document.getElementById('language').addEventListener('change',event=>{
  communityLanguage=event.target.value==='zh-CN'?'zh-CN':'en'
  try{sessionStorage.fhLanguage=communityLanguage}catch{/* Switching still works without persistence. */}
  applyCommunityLanguage()
  document.dispatchEvent(new Event('community-languagechange'))
})
