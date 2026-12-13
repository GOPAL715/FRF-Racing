// ESLint flat config — deliberately scoped: undefined-variable safety
// (no-undef as errors) plus unused-var warnings. Style/formatting is NOT
// enforced (legacy zero-build codebase); this gate exists to catch the
// ReferenceError class of bug (e.g. a debug field referencing a variable
// from an unmerged branch) before it reaches the browser.
import globals from 'globals';

export default [
  { ignores: ['www/**', 'android/**', 'ios/**', 'node_modules/**'] },
  {
    files: ['game.js', 'client/**/*.js'],
    languageOptions: { ecmaVersion: 2022, sourceType: 'module', globals: { ...globals.browser } },
    rules: { 'no-undef': 'error', 'no-unused-vars': 'warn' },
  },
  {
    files: ['sw.js'],
    languageOptions: { ecmaVersion: 2022, sourceType: 'script', globals: { ...globals.serviceworker, ...globals.browser } },
    rules: { 'no-undef': 'error' },
  },
  {
    files: ['test/**/*.mjs', 'automation/**/*.mjs'],
    languageOptions: { ecmaVersion: 2022, sourceType: 'module', globals: { ...globals.node } },
    rules: { 'no-undef': 'error', 'no-unused-vars': 'warn' },
  },
  {
    files: ['server/**/*.js', 'api/**/*.js', 'electron/**/*.cjs'],
    languageOptions: { ecmaVersion: 2022, sourceType: 'commonjs', globals: { ...globals.node } },
    rules: { 'no-undef': 'error', 'no-unused-vars': 'warn' },
  },
];
