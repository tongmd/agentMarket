import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import path from 'node:path';
const tools=process.env.README_PREVIEW_TOOLS;
if(!tools)throw Error('Set README_PREVIEW_TOOLS to a prefix containing marked and mermaid.');
const {marked}=await import(pathToFileURL(tools+'/node_modules/marked/lib/marked.esm.js'));
const require=createRequire(import.meta.url);
const puppeteer=require(process.env.AGENT_MARKET_PUPPETEER || 'puppeteer');
const markdown=await readFile('README.md','utf8');
await mkdir('artifacts/readme',{recursive:true});
const html=`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Fairhand README preview</title><style>
*{box-sizing:border-box}body{margin:0;color:#1f2328;background:#fff;font:16px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}main{max-width:1000px;margin:32px auto;padding:32px;border:1px solid #d1d9e0;border-radius:6px}h1,h2{border-bottom:1px solid #d1d9e0;padding-bottom:.3em;line-height:1.3}h1{font-size:32px}h2{font-size:24px;margin-top:32px}h3{font-size:20px;margin-top:24px}a{color:#0969da;text-decoration:none}p{margin:16px 0}pre{overflow:auto;padding:16px;background:#f6f8fa;border-radius:6px;font:13px/1.5 ui-monospace,monospace}code{background:#eff1f3;border-radius:4px;padding:.15em .3em;font-size:85%}pre code{padding:0;background:none;font-size:100%}table{display:block;max-width:100%;overflow:auto;border-collapse:collapse}td,th{padding:8px 13px;border:1px solid #d1d9e0;text-align:left}tr:nth-child(2n){background:#f6f8fa}li+li{margin-top:8px}.mermaid{overflow:auto;text-align:center}.mermaid svg{height:auto;max-width:100%}blockquote{color:#59636e;border-left:4px solid #d1d9e0;padding-left:16px}@media(max-width:600px){main{margin:0;border:none;padding:20px}h1{font-size:28px}}
</style><main>${marked(markdown)}</main><script src="/mermaid/mermaid.min.js"></script><script>for(const code of document.querySelectorAll('.language-mermaid')){const box=document.createElement('div');box.className='mermaid';box.textContent=code.textContent;code.parentElement.replaceWith(box)}mermaid.initialize({startOnLoad:false,theme:'neutral',securityLevel:'strict'});mermaid.run().then(()=>window.previewReady=true)</script></html>`;
await writeFile('artifacts/readme/preview.html',html);
const server=createServer(async(req,res)=>{try{if(req.url==='/'){res.setHeader('content-type','text/html');res.end(html);return}if(!req.url.startsWith('/mermaid/')||req.url.includes('..')){res.writeHead(404);res.end();return}res.setHeader('content-type','text/javascript');res.end(await readFile(path.join(tools,'node_modules/mermaid/dist',req.url.slice(9))))}catch{res.writeHead(404);res.end()}});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const browser=await puppeteer.launch({headless:true,...(process.env.BROWSER_EXECUTABLE ? {executablePath:process.env.BROWSER_EXECUTABLE} : {})});
try{const page=await browser.newPage();const errors=[];page.on('pageerror',e=>errors.push(e.message));for(const [device,width,height] of [['desktop',1280,960],['mobile',390,844]]){await page.setViewport({width,height});await page.goto('http://127.0.0.1:'+server.address().port,{waitUntil:'networkidle0'});await page.waitForFunction(()=>window.previewReady);if(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth))throw Error('Page overflow');await page.screenshot({path:`artifacts/readme/${device}-preview.png`,fullPage:true});await page.screenshot({path:`artifacts/readme/${device}-fold.png`});if(device==='desktop')await (await page.$('.mermaid')).screenshot({path:'artifacts/readme/points-diagram.png'});}if(errors.length)throw Error(errors.join('\n'));console.log('PASS rendered desktop/mobile Markdown + Mermaid; no page overflow or JS errors');}finally{await browser.close();server.close()}
