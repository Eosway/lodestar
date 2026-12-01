#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const packages = ['lodestar-spec', 'lodestar-core', 'lodestar-capset', 'lodestar-runtime', 'lodestar-client', 'lodestar-vue']
const repositoryUrl = 'https://github.com/eosway/lodestar'
const separator = '-'.repeat(80)

const ajvLicense = `The MIT License (MIT)

Copyright (c) 2015-2021 Evgeny Poberezkin

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`

const earendilLicense = `MIT License

Copyright (c) 2026 Earendil Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`

const eventsourceParserLicense = `MIT License

Copyright (c) 2026 Espen Hovlandsdal <espen@hovlandsdal.com>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`

const thirdPartyNotices = {
  ajv: { by: 'Evgeny Poberezkin', license: 'MIT', repository: 'https://github.com/ajv-validator/ajv', text: ajvLicense },
  'eventsource-parser': {
    by: 'Espen Hovlandsdal',
    license: 'MIT',
    repository: 'https://github.com/rexxars/eventsource-parser',
    text: eventsourceParserLicense,
  },
  '@earendil-works/pi-agent-core': {
    by: 'Mario Zechner',
    license: 'MIT',
    repository: 'https://github.com/earendil-works/pi/tree/main/packages/agent',
    text: earendilLicense,
  },
  '@earendil-works/pi-ai': {
    by: 'Mario Zechner',
    license: 'MIT',
    repository: 'https://github.com/earendil-works/pi/tree/main/packages/ai',
    text: earendilLicense,
  },
}

function quote(text) {
  return text
    .trimEnd()
    .split('\n')
    .map((line) => (line.length === 0 ? '>' : `> ${line}`))
    .join('\n')
}

function internalNotice(name) {
  const directory = name.replace('@eosway/', '')
  return {
    by: 'Eosway',
    license: 'Apache-2.0',
    repository: `${repositoryUrl}/tree/main/packages/${directory}`,
    text: 'Same license as this package; the full Apache License 2.0 text appears above.',
  }
}

function describe(name) {
  if (thirdPartyNotices[name]) return thirdPartyNotices[name]
  if (name.startsWith('@eosway/')) return internalNotice(name)
  throw new Error(`Missing license notice for dependency ${name}`)
}

function renderFooter(manifest, dependencyNames) {
  const blocks = dependencyNames.map((name) => {
    const notice = describe(name)
    return [`## ${name}`, '', `License: ${notice.license}`, `by: ${notice.by}`, `Repository: ${notice.repository}`, '', quote(notice.text)].join('\n')
  })

  return [
    separator,
    '',
    '# Licenses of dependencies',
    '',
    `The published ${manifest.name} package depends on the packages listed below.`,
    'They are installed as separate runtime dependencies and are not bundled into `dist/`.',
    '',
    '# Direct dependencies:',
    '',
    blocks.join('\n\n'),
  ].join('\n')
}

const baseLicense = fs.readFileSync(path.join(repositoryRoot, 'LICENSE'), 'utf8').trimEnd()

for (const directory of packages) {
  const manifestPath = path.join(repositoryRoot, 'packages', directory, 'package.json')
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  const dependencyNames = Object.keys(manifest.dependencies ?? {}).sort()
  const content = dependencyNames.length === 0 ? `${baseLicense}\n` : `${baseLicense}\n\n${renderFooter(manifest, dependencyNames)}\n`

  fs.writeFileSync(path.join(repositoryRoot, 'packages', directory, 'LICENSE'), content, 'utf8')
  process.stdout.write(`wrote packages/${directory}/LICENSE (${dependencyNames.length} dependencies)\n`)
}
