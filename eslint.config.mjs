// @ts-check
import eslint from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import eslintPluginPrettierRecommended from 'eslint-plugin-prettier/recommended';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const NO_MODULES_PATTERN = {
  group: ['@/modules/*', '**/modules/**'],
  message:
    'Tầng common và infra phải độc lập 100%, cấm import ngược từ src/modules/*.',
};

const NO_ORM_PATTERN = {
  group: [
    '@mikro-orm/*',
    '**/repositories/mikro-orm/**',
    '**/mikro-orm/**',
    'typeorm',
    'typeorm/*',
    'prisma',
    '@prisma/*',
    'sequelize',
    'sequelize/*',
    'mongoose',
    'knex',
  ],
  message:
    'Tầng thuần Raw SQL / domain / service cấm import ORM (@mikro-orm/*, TypeORM, Prisma, Sequelize, Mongoose, Knex).',
};

const NO_PG_IN_ORM_PATTERN = {
  group: [
    'pg',
    'pg/*',
    '@/infra/repositories/postgres/*',
    '**/infra/repositories/postgres/*',
    '**/repositories/postgres/*',
  ],
  message:
    'Tầng MikroORM và *-orm.repository.ts cấm import trực tiếp pg hoặc @/infra/repositories/postgres/*.',
};

const NO_EXPRESS_PATH = {
  name: 'express',
  message: 'Tầng base và excel không được import trực tiếp từ express.',
};

const NO_CLASS_VALIDATOR_ON_ENTITY_PATH = {
  name: 'class-validator',
  message:
    'Entity cấm gắn decorator của class-validator; hãy dùng PickDto / PartialDto để tự suy luận từ @Field.',
};

export default defineConfig(
  globalIgnores([
    'eslint.config.mjs',
    'mikro/**/*.js',
    'dist/**/*',
    'coverage/**/*',
    'base-fe/**',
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
      'max-lines': 'off',
      'max-lines-per-function': 'off',
      'max-params': ['error', 4],
      'max-depth': ['error', 3],
    },
  },

  {
    files: ['src/common/**/*.ts'],
    ignores: ['src/common/entity/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        { patterns: [NO_MODULES_PATTERN, NO_ORM_PATTERN] },
      ],
    },
  },

  {
    files: ['src/common/entity/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [NO_CLASS_VALIDATOR_ON_ENTITY_PATH],
          patterns: [NO_MODULES_PATTERN, NO_ORM_PATTERN],
        },
      ],
    },
  },

  {
    files: ['src/infra/controllers/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        { patterns: [NO_MODULES_PATTERN, NO_ORM_PATTERN] },
      ],
    },
  },

  {
    files: [
      'src/infra/repositories/postgres/**/*.ts',
      'src/infra/repositories/common/**/*.ts',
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
          paths: [NO_EXPRESS_PATH],
          patterns: [NO_MODULES_PATTERN, NO_ORM_PATTERN],
        },
      ],
    },
  },

  {
    files: [
      'src/infra/cache/**/*.ts',
      'src/infra/monitoring/**/*.ts',
      'src/infra/websocket/**/*.ts',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        { patterns: [NO_MODULES_PATTERN, NO_ORM_PATTERN] },
      ],
    },
  },

  {
    files: ['src/modules/**/entities/*.entity.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [NO_CLASS_VALIDATOR_ON_ENTITY_PATH],
          patterns: [NO_ORM_PATTERN],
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
            NO_ORM_PATTERN,
            {
              group: ['**/repositories/**', '*repository*'],
              message:
                'Controller cấm import trực tiếp Repository; chỉ giao tiếp qua Service.',
            },
          ],
        },
      ],
    },
  },

  {
    files: ['src/infra/repositories/mikro-orm/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [NO_EXPRESS_PATH],
          patterns: [NO_MODULES_PATTERN, NO_PG_IN_ORM_PATTERN],
        },
      ],
    },
  },

  {
    files: ['src/infra/repositories/database.module.ts'],
    rules: {
      'no-restricted-imports': ['error', { patterns: [NO_MODULES_PATTERN] }],
    },
  },

  {
    files: ['src/modules/**/repositories/*-orm.repository.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        { patterns: [NO_PG_IN_ORM_PATTERN] },
      ],
    },
  },

  {
    files: [
      'src/modules/**/*.ts',
      'src/config/**/*.ts',
      'src/app.module.ts',
      'src/main.ts',
    ],
    ignores: [
      'src/modules/**/entities/*.entity.ts',
      'src/modules/**/*controller.ts',
      'src/modules/**/repositories/*-orm.repository.ts',
    ],
    rules: {
      'no-restricted-imports': ['error', { patterns: [NO_ORM_PATTERN] }],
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

  {
    files: ['**/*.spec.ts', '**/*.test.ts', 'test/**/*.ts'],
    ignores: ['test/**/*mikro*', 'test/**/*dual-repository*', 'test/**/*mongo*'],
    rules: {
      'no-restricted-imports': ['error', { patterns: [NO_ORM_PATTERN] }],
    },
  },

  eslintPluginPrettierRecommended,

  {
    rules: {
      'prettier/prettier': ['error', { endOfLine: 'auto' }],
    },
  },
);
