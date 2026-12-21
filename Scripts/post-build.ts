import { $ } from 'bun'
import { minifyStyles } from '../Server/Tools/MinifyStyles'

await $`cp -r App dist`
await $`rm -rf dist/App/Pages`
// icon.png, icon.svg and logo.png are served: apple-touch-icon, manifest icons, og:image
await $`rm -f dist/App/Images/logo.ico dist/App/Images/logo.svg`

// Served as built: the ?v= of the pages hashes this file, and the static server keeps it in memory
await minifyStyles('dist/App/Styles')
