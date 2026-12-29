import { cpSync, readFileSync, writeFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'

cpSync('public', 'dist', { recursive: true })
for (const name of ['capture', 'popup', 'worker']) {
  const source = readFileSync(`src/${name}.ts`, 'utf8')
  writeFileSync(`dist/${name}.js`, stripTypeScriptTypes(source))
}
