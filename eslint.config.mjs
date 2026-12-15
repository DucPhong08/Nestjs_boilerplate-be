// @ts-check
import eslint from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import eslintPluginPrettierRecommended from 'eslint-plugin-prettier/recommended';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default defineConfig(
  globalIgnores([
    'eslint.config.mjs',
    'mikro/**/*.js',
    'dist/**/*',
    'coverage/**/*',
  ]),

  eslint.configs.recommended,
  tseslint.configs.recommendedTypeChecked,

  {
    languageOptions: {
      globals: {
        ...globals.node,
      },
      sourceType: 'module',
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },

  {
    rules: {
      '@typescript-eslint/no-empty-object-type': [
        'error',
        { allowInterfaces: 'with-single-extends' },
      ],
      '@typescript-eslint/no-namespace': ['error', { allowDeclarations: true }],
      '@typescript-eslint/no-deprecated': 'error',
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-unsafe-argument': 'error',
      '@typescript-eslint/no-unsafe-assignment': 'error',
      '@typescript-eslint/no-unsafe-member-access': 'error',
      '@typescript-eslint/no-unsafe-return': 'error',
      '@typescript-eslint/no-unsafe-call': 'error',
      '@typescript-eslint/require-await': 'error',
      'no-prototype-builtins': 'error',
      '@typescript-eslint/consistent-type-imports': [
        'error',
        {
          prefer: 'type-imports',
          fixStyle: 'inline-type-imports',
          disallowTypeAnnotations: true,
        },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: 'TSEnumDeclaration',
          message:
            'Cấm dùng enum; hãy dùng hằng object as const và suy luận union type.',
        },
        {
          selector: 'ExportAllDeclaration',
          message:
            'Cấm dùng barrel export * from ...; hãy import trực tiếp từ file nguồn.',
        },
      ],
    },
  },

  {
    files: ['src/**/*.ts'],
    ignores: ['**/*.spec.ts', '**/*.test.ts'],
    rules: {
      'max-lines': [
        'error',
        { max: 400, skipBlankLines: true, skipComments: true },
      ],
      'max-lines-per-function': [
        'error',
        { max: 80, skipBlankLines: true, skipComments: true },
      ],
      'max-params': ['error', 4],
      'max-depth': ['error', 3],
    },
  },

  {
    files: ['src/common/**/*.ts', 'src/infra/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@/modules/*', '**/modules/**'],
              message:
                'Tầng common và infra phải độc lập 100%, cấm import ngược từ src/modules/*.',
            },
          ],
        },
      ],
    },
  },

  {
    files: [
      'src/infra/repositories/**/*.ts',
      'src/infra/services/**/*.ts',
      'src/infra/query/**/*.ts',
      'src/infra/dto/**/*.ts',
      'src/infra/excel/**/*.ts',
      'src/infra/exchange/**/*.ts',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'express',
              message:
                'Tầng base và excel không được import trực tiếp từ express.',
            },
          ],
          patterns: [
            {
              group: ['@/modules/*', '**/modules/**'],
              message:
                'Tầng common và infra phải độc lập 100%, cấm import ngược từ src/modules/*.',
            },
          ],
        },
      ],
    },
  },

  {
    files: ['src/modules/**/entities/*.entity.ts', 'src/common/entity/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'class-validator',
              message:
                'Entity cấm gắn decorator của class-validator; hãy dùng PickDto / PartialDto để tự suy luận từ @Property.',
            },
          ],
        },
      ],
    },
  },

  {
    files: ['src/modules/**/*controller.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@mikro-orm/*', '**/repositories/**', '*repository*'],
              message:
                'Controller cấm import trực tiếp ORM hoặc Repository; chỉ giao tiếp qua Service.',
            },
          ],
        },
      ],
    },
  },

  {
    files: ['**/*.spec.ts', '**/*.test.ts', 'test/**/*.ts'],
    languageOptions: {
      globals: {
        ...globals.jest,
      },
    },
    rules: {
      '@typescript-eslint/unbound-method': 'off',
    },
  },

  eslintPluginPrettierRecommended,

  {
    rules: {
      'prettier/prettier': ['error', { endOfLine: 'auto' }],
    },
  },
);
