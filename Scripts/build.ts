await Bun.build({
  entrypoints: ['./Main.ts', './Cluster.ts'],
  outdir: './dist',

  format: 'esm',
  target: 'bun',

  packages: 'external'
})

// Core workers run from their own files, next to Main.js
await Bun.build({
  entrypoints: ['./Server/Core/SessionWorker.ts', './Server/Core/JobWorker.ts'],
  outdir: './dist/Workers',

  format: 'esm',
  target: 'bun',

  packages: 'external'
})
