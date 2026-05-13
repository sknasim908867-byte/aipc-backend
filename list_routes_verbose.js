import app from './server.js';
function showLayer(i, s){
  try{
    const type = s.name || (s.handle && s.handle.name) || 'anonymous';
    const hasRoute = !!s.route;
    if(hasRoute){
      const path = s.route.path;
      const methods = Object.keys(s.route.methods).map(m=>m.toUpperCase()).join(',');
      console.log(`${i}: ROUTE    ${methods} ${path}`);
    } else if(s.name === 'router' || (s.handle && s.handle.stack)){
      console.log(`${i}: ROUTER   ${type}`);
      const stack = (s.handle && s.handle.stack) || s.stack || [];
      stack.forEach((r, idx)=> {
        if(r.route){
          const methods = Object.keys(r.route.methods).map(m=>m.toUpperCase()).join(',');
          console.log(`   -> ${i}.${idx}  ${methods} ${r.route.path}`);
        } else {
          console.log(`   -> ${i}.${idx}  layer: ${r.name || 'anonymous'}`);
        }
      });
    } else {
      console.log(`${i}: LAYER    ${type}`);
    }
  }catch(e){ console.log(`${i}: ERR ${e.message}`) }
}
if(!app || !app._router){
  console.error('No app._router found. Is server exporting app?');
  process.exit(1);
}
console.log('--- Router stack length:', app._router.stack.length,'---');
app._router.stack.forEach((s,i)=> showLayer(i,s));
