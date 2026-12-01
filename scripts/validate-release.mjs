#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const registryBaseUrl = 'https://registry.npmjs.org'
const internalScope = '@eosway/'
const semverPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const universalEntries = ['package/package.json', 'package/README.md', 'package/LICENSE', 'package/dist/index.js', 'package/dist/index.d.ts']
const packageEntries = {
  '@eosway/lodestar-runtime': ['package/dist/node/index.js', 'package/dist/node/index.d.ts'],
}

function fail(message) {
  throw new Error(message)
}

function parseArguments(argv) {
  const options = { artifacts: undefined, checkRegistry: true, requireChangelog: true, tag: undefined }

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--skip-registry') {
      options.checkRegistry = false
      continue
    }
    if (argument === '--skip-changelog') {
      options.requireChangelog = false
      continue
    }
    if (argument === '--tag' || argument === '--artifacts') {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) fail(`${argument} requires a value.`)
      options[argument.slice(2)] = value
      index += 1
      continue
    }
    fail(`Unknown argument: ${argument}`)
  }

  if (options.tag === undefined) fail('--tag is required, for example --tag lodestar-spec@0.1.0')
  if (options.artifacts === undefined) fail('--artifacts is required, pointing at the directory produced by pnpm pack')

  return options
}

function parseTag(tag) {
  const separator = tag.lastIndexOf('@')
  if (separator <= 0) fail(`Tag must use the format <package-directory>@<version>: ${tag}`)

  const directory = tag.slice(0, separator)
  const version = tag.slice(separator + 1)
  if (!semverPattern.test(version)) fail(`Invalid release version in tag: ${tag}`)

  return { directory, version }
}

function readManifest(directory) {
  const relativePath = path.join('packages', directory, 'package.json')
  const absolutePath = path.join(repositoryRoot, relativePath)
  if (!fs.existsSync(absolutePath)) fail(`Missing ${relativePath}`)

  return JSON.parse(fs.readFileSync(absolutePath, 'utf8'))
}

function assertChangelog(directory) {
  const relativePath = path.join('packages', directory, 'CHANGELOG.md')
  if (!fs.existsSync(path.join(repositoryRoot, relativePath))) {
    fail(`Missing ${relativePath}; run the package release script before publishing`)
  }
}

function findTarball(artifactsDirectory) {
  const absoluteDirectory = path.resolve(repositoryRoot, artifactsDirectory)
  if (!fs.existsSync(absoluteDirectory)) fail(`Missing release artifact directory: ${artifactsDirectory}`)

  const tarballs = fs.readdirSync(absoluteDirectory).filter((entry) => entry.endsWith('.tgz'))
  if (tarballs.length !== 1) fail(`Expected exactly one tarball in ${artifactsDirectory}, found ${tarballs.length}`)

  return path.join(absoluteDirectory, tarballs[0])
}

function readTarballManifest(tarballPath) {
  return JSON.parse(execFileSync('tar', ['-xOf', tarballPath, 'package/package.json'], { encoding: 'utf8' }))
}

function readTarballEntries(tarballPath) {
  return execFileSync('tar', ['-tzf', tarballPath], { encoding: 'utf8' }).split(/\r?\n/).filter(Boolean)
}

function assertEntry(entries, entry, packageName) {
  if (!entries.includes(entry)) fail(`${packageName} tarball is missing ${entry}`)
}

async function assertPublishedVersion(name, version) {
  const url = `${registryBaseUrl}/${name.replace('/', '%2F')}/${version}`
  let response
  try {
    response = await fetch(url, { headers: { accept: 'application/json' } })
  } catch (error) {
    fail(`Unable to reach the npm registry for ${name}${version ? `@${version}` : ''}: ${error instanceof Error ? error.message : String(error)}`)
  }

  if (response.status === 404) fail(`${name}@${version} is not published; publish it before this package`)
  if (!response.ok) fail(`Registry lookup for ${name}@${version} failed with HTTP ${response.status}`)
}

async function main() {
  const options = parseArguments(process.argv.slice(2))
  const { directory, version } = parseTag(options.tag)
  const manifest = readManifest(directory)

  if (manifest.version !== version) {
    fail(`${manifest.name} package.json version ${manifest.version} does not match tag version ${version}`)
  }
  if (options.requireChangelog) assertChangelog(directory)

  const tarballPath = findTarball(options.artifacts)
  const tarballManifest = readTarballManifest(tarballPath)

  if (tarballManifest.name !== manifest.name) fail(`Tarball package name ${tarballManifest.name} does not match ${manifest.name}`)
  if (tarballManifest.version !== version) fail(`Tarball version ${tarballManifest.version} does not match tag version ${version}`)
  if (JSON.stringify(tarballManifest).includes('workspace:')) fail(`${manifest.name} tarball still contains workspace: dependency references`)

  const entries = readTarballEntries(tarballPath)
  for (const entry of universalEntries) assertEntry(entries, entry, manifest.name)
  for (const entry of packageEntries[manifest.name] ?? []) assertEntry(entries, entry, manifest.name)

  const hasSchemas = entries.some((entry) => /^package\/dist\/schemas\/[^/]+\.json$/.test(entry))
  if (manifest.name === '@eosway/lodestar-spec' && !hasSchemas) fail('@eosway/lodestar-spec tarball is missing dist/schemas/*.json')

  const internalDependencies = Object.entries(tarballManifest.dependencies ?? {}).filter(([name]) => name.startsWith(internalScope))
  for (const [name, range] of internalDependencies) {
    if (!semverPattern.test(range)) fail(`${manifest.name} dependency ${name} must be published as an exact version, found ${range}`)
    if (options.checkRegistry) await assertPublishedVersion(name, range)
  }

  process.stdout.write(`Release validation passed for ${manifest.name}@${version}.\n`)
}

try {
  await main()
} catch (error) {
  process.stderr.write(`Release validation failed: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
}
