#!/usr/bin/env node
// Matterbridge refuses to load a plugin whose package.json lists matterbridge
// (or any @matter / @matterbridge package) in ANY dependency field, including
// devDependencies and peerDependencies (see PluginManager.findInvalidDependencies
// in @matterbridge/core). We keep matterbridge as a devDependency for types and
// tests, and remove it from the manifest only while npm packs the tarball:
//
//   prepack:  node scripts/pack-manifest.mjs strip     (backs up package.json)
//   postpack: node scripts/pack-manifest.mjs restore
import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import process from 'node:process'

const MANIFEST = 'package.json'
const BACKUP = 'package.json.prepack'
const FIELDS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'peerDependenciesMeta',
  'optionalDependencies',
]
const forbidden = name => name.startsWith('matterbridge') || name.startsWith('@matterbridge') || name.startsWith('@matter') || name.startsWith('@project-chip')

const command = process.argv[2]
if (command === 'strip') {
  copyFileSync(MANIFEST, BACKUP)
  const pkg = JSON.parse(readFileSync(MANIFEST, 'utf8'))
  for (const field of FIELDS) {
    if (!pkg[field]) {
      continue
    }
    for (const name of Object.keys(pkg[field]).filter(forbidden)) {
      delete pkg[field][name]
    }
    if (Object.keys(pkg[field]).length === 0) {
      delete pkg[field]
    }
  }
  writeFileSync(MANIFEST, `${JSON.stringify(pkg, null, 2)}\n`)
} else if (command === 'restore') {
  if (existsSync(BACKUP)) {
    renameSync(BACKUP, MANIFEST)
  }
} else {
  console.error('usage: pack-manifest.mjs strip|restore')
  process.exit(1)
}
