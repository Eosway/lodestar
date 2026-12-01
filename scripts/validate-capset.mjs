#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { loadCapset } from '../packages/lodestar-runtime/dist/node/index.js'

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const schemasDirectory = path.join(repositoryRoot, 'packages/lodestar-spec/src/schemas')

function readSchema(name) {
  return JSON.parse(fs.readFileSync(path.join(schemasDirectory, `${name}.schema.json`), 'utf8'))
}

const target = process.argv[2]
if (target === undefined) {
  process.stderr.write('Usage: node scripts/validate-capset.mjs <capset-directory>\n')
  process.exit(1)
}

const directory = path.resolve(repositoryRoot, target)

try {
  const result = await loadCapset({
    dir: directory,
    schemas: { capset: readSchema('capset'), tool: readSchema('tool'), binding: readSchema('binding') },
  })

  process.stdout.write(`capset ok: ${result.manifest.name}@${result.manifest.version}\n`)
  if (result.kind === 'index') {
    const members = result.members.map((member) => `${member.dir}(${member.manifest.name}@${member.manifest.version} x${member.toolCount})`)
    process.stdout.write(`members: ${members.join(', ')}\n`)
  }
  process.stdout.write(`tools: ${result.registry.names().join(', ') || '(none)'}\n`)
  for (const diagnostic of result.diagnostics) {
    const where = diagnostic.source === undefined ? '' : ` [${diagnostic.source}]`
    process.stdout.write(`diagnostic:${where} ${diagnostic.kind} ${diagnostic.tool ?? '-'} - ${diagnostic.reason}\n`)
  }
} catch (error) {
  if (error !== null && typeof error === 'object' && Array.isArray(error.issues)) {
    process.stderr.write(`capset invalid: ${error.message}\n`)
    for (const issue of error.issues) {
      const where = issue.source === undefined ? '' : `[${issue.source}] `
      process.stderr.write(`  ${where}${issue.file} ${issue.path} ${issue.message}\n`)
    }
  } else {
    process.stderr.write(`capset validation failed: ${error instanceof Error ? error.message : String(error)}\n`)
  }
  process.exitCode = 1
}
