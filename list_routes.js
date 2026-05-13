import app from './server.js';
const routes = [];
if (app && app._router) {
  app._router.stack.forEach(s => {
    if (s.route && s.route.path) {
      const methods = Object.keys(s.route.methods).map(m => m.toUpperCase()).join(',');
      routes.push(`${methods}\t${s.route.path}`);
    } else if (s.name === 'router' && s.handle && s.handle.stack) {
      s.handle.stack.forEach(r => {
        if (r.route && r.route.path) {
          const methods = Object.keys(r.route.methods).map(m => m.toUpperCase()).join(',');
          routes.push(`${methods}\t${r.route.path}`);
        }
      });
    }
  });
}
console.log('--- Registered routes ---');
Array.from(new Set(routes)).sort().forEach(r => console.log(r));
