// Test-only loader: stubs out .css imports so Node/tsx can load components
// that Vite normally compiles. Registered via `node --import` alongside tsx.
export function load(url, context, nextLoad) {
  if (url.endsWith('.css')) {
    return { format: 'module', shortCircuit: true, source: 'export default {};' };
  }
  return nextLoad(url, context);
}
