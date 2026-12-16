(async()=>{
const wait=ms=>new Promise(r=>setTimeout(r,ms)),q=s=>document.querySelector(s);
const report=(obj, snapshot)=>window.__TAURI__.core.invoke('harness_report',{json:JSON.stringify(obj),progress:true,snapshot});
try {
 for(let i=0;i<80&&!q('.tile');i++)await wait(100);
 if(!q('.tile'))throw Error(document.body.innerText);
 q('[data-id="growth-curve"]').click();await wait(2800);
 const v=q('video');
 await report({cards:document.querySelectorAll('.tile').length,time:v.currentTime,paused:v.paused,error:v.error?.message,ready:v.readyState},32);
 await wait(1400);
 q('[data-id="kinetic-title"]').click();await wait(700);
 q('#add').click();await wait(900);await report({added:q('#status').textContent});
}catch(e){await report({error:String(e)})}
})();
