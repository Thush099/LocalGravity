import globals from 'globals';

const BUG_CATCHING_RULES = {
  'no-undef': 'error',
  'no-unreachable': 'error',
  'no-dupe-keys': 'error',
  'no-duplicate-case': 'error',
  'no-constant-binary-expression': 'error',
  'no-self-assign': 'error',
  'no-loss-of-precision': 'error',
  'valid-typeof': 'error',
};

export default [
  {
    ignores: [
      'node_modules/**',
      'build/**',
      'dist/**',
      '**/*.app/**',
      'graphify-out/**',
      '.localgravity/**',
    ],
  },
  {
    files: ['backend/**/*.mjs', 'scripts/**/*.mjs', 'test/**/*.mjs'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'module',
      globals: {
        ...globals.node,
        ...globals.es2024,
      },
    },
    rules: BUG_CATCHING_RULES,
  },
  {
    files: ['test/**/*.mjs'],
    languageOptions: {
      globals: {
        localStorage: 'writable',
      },
    },
  },
  {
    files: ['ui/**/*.js'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'module',
      globals: {
        ...globals.browser,
        ...globals.es2024,
        webkit: 'readonly',
      },
    },
    rules: BUG_CATCHING_RULES,
  },
];
