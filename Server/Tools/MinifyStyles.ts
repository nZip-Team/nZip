import { readdirSync } from 'fs'
import path from 'path'

/**
 * Replaces every stylesheet of a directory with its minified form
 * @param dir Directory holding the .css files
 */
export async function minifyStyles(dir: string): Promise<void> {
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.css')) continue

    const file = path.join(dir, name)
    const result = await Bun.build({ entrypoints: [file], minify: true })
    if (!result.success || result.outputs.length !== 1) throw new Error(`Could not minify ${file}: ${result.logs.join('\n')}`)

    await Bun.write(file, await result.outputs[0]!.text())
  }
}
