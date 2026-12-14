// @ts-check
import eslint from '@eslint/js';
import eslintPluginPrettierRecommended from 'eslint-plugin-prettier/recommended';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: ['eslint.config.mjs', 'src/generated/**'],
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  eslintPluginPrettierRecommended,
  {
    languageOptions: {
      globals: {
        ...globals.node,
        ...globals.jest,
      },
      sourceType: 'commonjs',
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-floating-promises': 'warn',
      '@typescript-eslint/no-unsafe-argument': 'warn',
      // Verbose object literals everywhere: `{ id: id }`, never `{ id }`.
      'object-shorthand': ['error', 'never'],
      // Braces on every if, else and loop body, even a one-line return.
      curly: ['error', 'all'],
      "prettier/prettier": ["error", { endOfLine: "auto" }],
    },
  },
  {
    // Only the edge (guards, param decorators, pipes, filters, controllers)
    // may use Nest's HTTP exceptions and status codes.
    files: ['src/**/*.ts'],
    ignores: [
      'src/**/*.spec.ts',
      'src/**/*.guard.ts',
      'src/**/*.decorator.ts',
      'src/**/*.pipe.ts',
      'src/**/*.filter.ts',
      'src/**/*.controller.ts',
      'src/main.ts',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@nestjs/common'],
              importNamePattern: '^HttpStatus$|Exception$',
              message:
                'Services throw domain errors (src/common/errors/domain-errors.ts); DomainErrorFilter turns them into HTTP responses.',
            },
          ],
        },
      ],
    },
  },
);
