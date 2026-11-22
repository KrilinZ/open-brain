// Lint de la parte Node (main.js, lib/, scripts/, test/, preload.cjs).
// Complementa a eslint.config.js (solo TS/React) sin cambiarlo: npm run lint:node
import js from '@eslint/js'
import globals from 'globals'
import { defineConfig, globalIgnores } from 'eslint/config'

export default defineConfig([
  globalIgnores([
    'dist',
    'release',
    'release_dir',
    'build',
    'graphify-out',
    'node_modules',
    'landing',
    'public',
    'src',
    '.claude',
    '**/*.bak-*',
  ]),
  {
    files: ['**/*.{js,mjs}'],
    extends: [js.configs.recommended],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: globals.node,
    },
  },
  {
    files: ['**/*.cjs'],
    extends: [js.configs.recommended],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'commonjs',
      globals: globals.node,
    },
  },
])
