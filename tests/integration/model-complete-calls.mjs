// Source scan, run with Node (not `claude plugin test`, whose environment has
// no file system):  node tests/integration/model-complete-calls.mjs [folder]
//
// $.model.complete is a method: taken off its object (`const complete = $.model.complete`) it fails in a real
// session, and a fake model in a test need not notice. So the only use allowed under hooks/ is a call in place,
// `$.model.complete(...)`. This fails on any other mention of it, and on `$.model` handed around or taken apart.
// [folder] defaults to this repo; isolated checks pass the export.
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), '..', '..'))
const SOURCE = /\.(?:[cm]?[jt]s|tsx)$/
const MODEL = /\$\s*\??\.\s*model\b/g // every mention of $.model, over line breaks too
const CALL = /^\s*\.\s*complete\s*\(/ // what must follow it for complete: a call in place
const OTHER_METHOD = /^\s*\.\s*(?!complete\b)\w+\s*\(/ // another method of the model, called: not this scan's business
const TAKEN_APART = /\{[^{}]*\bmodel\b[^{}]*\}\s*=\s*\$(?![\w.])/g // const { model } = $

// Comments go (a comment may name the method), their line breaks stay so that line numbers hold.
const withoutComments = text => text
  .replace(/\/\*[\s\S]*?\*\//g, comment => comment.replace(/[^\n]/g, ' '))
  .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, (comment, before) => before + ' '.repeat(comment.length - before.length))

const found = []
let scanned = 0
let calls = 0
for (const name of readdirSync(join(root, 'hooks'), { recursive: true })) {
  const path = `hooks/${String(name).replaceAll('\\', '/')}`
  if (!SOURCE.test(path)) continue
  scanned++
  const text = withoutComments(readFileSync(join(root, path), 'utf8'))
  const report = at => {
    const line = text.slice(0, at).split('\n').length
    found.push(`${path}:${line}: ${text.split('\n')[line - 1].trim()}`)
  }
  for (const match of text.matchAll(MODEL)) {
    const after = text.slice(match.index + match[0].length)
    if (CALL.test(after)) calls++
    else if (!OTHER_METHOD.test(after)) report(match.index)
  }
  for (const match of text.matchAll(TAKEN_APART)) report(match.index)
}

if (scanned === 0) {
  console.error('FAIL: no source files under hooks/')
  process.exit(1)
}
if (found.length > 0) {
  console.error('FAIL: $.model.complete used other than as a call in place, $.model.complete(...):')
  for (const line of found) console.error(`  ${line}`)
  process.exit(1)
}
console.log(`ok ${calls}: ${scanned} source files, every $.model.complete is a call in place`)
