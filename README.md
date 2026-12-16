# NestJS Clean Architecture Boilerplate

<p align="center">
  <a href="http://nestjs.com/" target="blank">
    <img src="https://nestjs.com/img/logo-small.svg" width="120" alt="Nest Logo" />
  </a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/NestJS-11-E0234E?logo=nestjs" alt="NestJS" />
  <img src="https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript" alt="TypeScript" />
  <img src="https://img.shields.io/badge/MikroORM-6.6-FF6D00" alt="MikroORM" />
  <img src="https://img.shields.io/badge/PostgreSQL-16-4169E1?logo=postgresql" alt="PostgreSQL" />
  <img src="https://img.shields.io/badge/MongoDB-7-47A248?logo=mongodb" alt="MongoDB" />
  <img src="https://img.shields.io/badge/Redis-7-DC382D?logo=redis" alt="Redis" />
  <img src="https://img.shields.io/badge/License-MIT-green.svg" alt="License: MIT" />
</p>

A reusable, production-oriented **NestJS 11 backend starter** that turns a single
entity class into a fully working, secured REST resource — paging, filtering,
sorting, soft delete, Excel import/export, audit logging and Swagger docs —
without writing a controller method by hand.

It is the foundation we use to bootstrap internal business systems (admin panels,
learning-management and records-management back ends) and is published so other
teams can start from the same hardened base instead of rebuilding auth, query
parsing and repository plumbing for every project.

## Table of contents

- [Why this project](#why-this-project)
- [Features](#features)
- [Architecture](#architecture)
- [Getting started](#getting-started)
- [Configuration](#configuration)
- [Building a feature module](#building-a-feature-module)
- [Query API](#query-api)
- [Excel import / export](#excel-import--export)
- [Authentication & security](#authentication--security)
- [Testing](#testing)
- [Project scripts](#project-scripts)
- [Further documentation](#further-documentation)
- [Contributing](#contributing)
- [License](#license)

## Why this project

Most CRUD-heavy back ends re-implement the same things in every module:
pagination SQL, ad-hoc filter parsing, permission checks, soft-delete rules,
"export this table to Excel" endpoints and audit trails. Each copy drifts and
each drift becomes a bug or a security hole (unbounded `limit`, filtering on
hidden columns, deleted rows leaking into lists).

This boilerplate solves that **once, at the base layer**:

- **One vocabulary across layers.** `getPage`, `getMany`, `getById`, `create`,
  `updateById`, `deleteById`… mean the same thing and return the same shape in
  the repository, the service and the HTTP route.
- **Declarative resources.** A controller is configured with
  `extends BaseController({ entity, dto, softDelete, import, export })`; routes,
  validation and allow-lists are derived from entity metadata.
- **Swappable persistence.** The same service code runs on a zero-ORM raw
  PostgreSQL repository or on MikroORM (PostgreSQL or MongoDB), selected by
  environment variables.
- **Secure by default.** Every route requires a JWT unless marked public; query
  fields, sort keys and page sizes are allow-listed and capped.

## Features

- **Generic CRUD stack** — `BaseRepository` → `BaseService` → `BaseController`
  with 8 standard REST routes plus `restore` when soft delete is enabled;
  single-record filter routes (`getOne`, `updateOne`, `deleteOne`) are opt-in.
- **Dual repository driver** — `RawRepository` (parameterised SQL on `pg`, no ORM
  overhead) or `OrmRepository` (MikroORM 6, PostgreSQL + MongoDB), chosen with
  `DB_REPO_DRIVER`.
- **Dual database contexts** — a `main` database for business data and a separate
  `logs` database (PostgreSQL or MongoDB) for audit logs.
- **Entity-driven DTOs** — `@Field` metadata on the entity generates
  `class-validator` rules; `PickDto`, `PartialDto` and `OmitConditionDto` derive
  create/update/filter DTOs from it.
- **Safe query language** — `filter[field][op]=value`, full-text `q`, multi-field
  `sort`, sparse `fields`, `page`/`limit` with hard caps.
- **Excel exchange** — template download, row-level validation with an error
  workbook, batch commit and `.xlsx` export for any resource.
- **Authentication** — email/password with account lockout, Google and Facebook
  OAuth, short-lived access tokens, rotating refresh tokens stored as SHA-256
  hashes in a `sessions` table, logout and logout-all.
- **Authorization** — global `JwtAuthGuard` + `RolesGuard`, `@Public()` and
  `@Authorize(...)` decorators, row-level `scope(user)` on queries.
- **Audit logging** — `@Auditable` interceptor, processed asynchronously through
  Bull queues when Redis is configured.
- **Operational endpoints** — `/health`, `/ready` and `/stats` probes, request
  logging middleware, timeouts, rate limiting (`@nestjs/throttler`).
- **i18n error messages** — English and Vietnamese via `nestjs-i18n`
  (`?lang=en`, `x-custom-lang` or `Accept-Language`).
- **Realtime** — Socket.IO gateway with authenticated per-user rooms; sessions are
  re-validated against the database on every packet.
- **Developer experience** — Swagger UI at `/api`, VS Code snippets for overriding
  base service methods, Husky + lint-staged, Docker multi-stage image.

## Architecture

```mermaid
flowchart LR
    Client -->|HTTP / WebSocket| Guards["Global guards: Throttler, JWT, Roles"]
    Guards --> Pipes["Validation & QueryPipe"]
    Pipes --> Controller["Feature controller extends BaseController"]
    Controller --> Service["Feature service extends BaseService"]
    Service --> Port["BaseRepository port"]
    Port --> Raw["RawRepository (pg)"]
    Port --> Orm["OrmRepository (MikroORM)"]
    Raw --> PG[("PostgreSQL main")]
    Orm --> PG
    Orm --> Mongo[("MongoDB / PostgreSQL logs")]
    Service -.->|audit events| Queue["Bull queue (Redis)"]
    Queue -.-> Mongo
```

The repository layer follows a **ports & adapters** design: services depend on
the `BaseRepository<E>` interface only, and the concrete adapter is chosen at
bootstrap. Business rules live in services; invariants that must hold for every
caller (soft-delete visibility, row scope, allow-lists) are enforced in the base
classes so feature modules cannot accidentally bypass them.

### Project layout

```text
src/
├── main.ts                  # bootstrap, CORS, Swagger
├── app.module.ts            # global guards, pipes, interceptors, i18n, queues
├── config/                  # typed configuration from environment variables
├── common/                  # base entity, errors, guards, filters, interceptors, i18n
├── infra/
│   ├── repositories/        # BaseRepository port + raw PostgreSQL & MikroORM adapters
│   ├── controllers/         # BaseController factory and Excel exchange routes
│   ├── services/            # BaseService (CRUD + hooks)
│   ├── dto/                 # @EntityMeta / @Field metadata and DTO mappers
│   ├── query/               # query string parser with allow-lists and row scope
│   ├── excel/, exchange/    # .xlsx workbook helpers and batch import pipeline
│   ├── cache/               # Redis cache service
│   ├── monitoring/          # health, readiness and stats endpoints
│   └── websocket/           # Socket.IO gateway
└── modules/
    ├── auth/                # login, register, refresh, OAuth, sessions
    ├── users/               # user management (reference implementation)
    ├── settings/            # typed key/value system settings
    └── audit-logs/          # audit trail stored in the logs database
mikro/                       # MikroORM config, migrations (main + logs) and seeds
test/                        # unit and e2e test suites
docs/                        # in-depth design notes (Vietnamese)
```

## Getting started

### Prerequisites

- Node.js 22+ and npm
- PostgreSQL 16 (MongoDB 7 and Redis 7 are optional)
- Docker + Docker Compose (optional, for the bundled infrastructure)

### Option A — Local development

```bash
git clone https://github.com/DucPhong08/backend.git
cd backend
npm ci
cp .env.example .env            # then set JWT_SECRET and database credentials

# Start PostgreSQL (and MongoDB) from the bundled compose file, or use your own
docker compose up -d postgres mongo

# Create the logs database used by the default .env
docker compose exec postgres createdb -U postgres hoc_tap_logs

# Apply migrations for both contexts and seed an admin account
npm run db:migration:up
MIKRO_ORM_CLI_CONTEXT=logs npm run db:migration:up
npm run db:seed

npm run start:dev
```

The API listens on `http://localhost:3000` and Swagger UI is available at
`http://localhost:3000/api`. The seed creates `admin@example.com`; see
[`mikro/seeds/auth.seed.js`](mikro/seeds/auth.seed.js) for its initial password
and change it after the first login.

> Redis is optional. Leave `REDIS_HOST` empty to run without cache and queues;
> audit logs are then written directly to the logs database instead of through
> a Bull queue.

### Option B — Docker Compose

```bash
cp .env.example .env
# Point the app at the compose service names instead of localhost
sed -i 's/^DB_MAIN_HOST=.*/DB_MAIN_HOST=postgres/;s/^DB_LOGS_HOST=.*/DB_LOGS_HOST=postgres/;s/^REDIS_HOST=.*/REDIS_HOST=redis/' .env

docker compose up -d --build
```

The image is a multi-stage `node:22-alpine` build that runs as the non-root
`node` user under `dumb-init`. Run the migration commands from Option A against
the exposed PostgreSQL port (`127.0.0.1:5432`) before the first start, or set
`DB_ORM_ENABLED=true` together with `DB_AUTO_MIGRATE=true`.

## Configuration

All settings come from environment variables; `.env.example` lists every key.
The most important ones:

| Variable                                    | Default                        | Purpose                                                        |
| :------------------------------------------ | :----------------------------- | :------------------------------------------------------------- |
| `PORT`, `HOST`                              | `3000`, `0.0.0.0`              | HTTP listener                                                  |
| `CORS_ORIGINS`                              | `http://localhost:3001`        | Comma-separated allowed origins                                |
| `DB_REPO_DRIVER`                            | `raw`                          | `raw` (pg, no ORM) or `orm` (MikroORM)                         |
| `DB_ORM_ENABLED`                            | `false`                        | Boot MikroORM even when the raw driver is used                 |
| `DB_AUTO_MIGRATE`                           | `false`                        | Run pending migrations on startup                              |
| `DB_MAIN_*`                                 | PostgreSQL on `localhost:5432` | Main business database                                         |
| `DB_LOGS_DRIVER`                            | `postgresql`                   | `postgresql` or `mongodb` (with `DB_LOGS_URI`) for audit logs  |
| `JWT_SECRET`                                | —                              | Access-token signing secret; **must be changed in production** |
| `JWT_EXPIRES_IN` / `JWT_REFRESH_EXPIRES_IN` | `15m` / `7d`                   | Token lifetimes                                                |
| `REDIS_HOST`                                | `localhost`                    | Enables cache and Bull queues when set                         |
| `GOOGLE_*`, `FACEBOOK_*`                    | empty                          | Optional OAuth providers                                       |

## Building a feature module

A resource needs an entity, its DTOs, a service and a controller. The `users`
module is the reference implementation.

**1. Entity** — metadata drives the schema, validation and query allow-lists:

```ts
@EntityMeta({ table: 'users', softDelete: true })
export class User extends BaseEntity {
  @Field({ type: 'email', length: 150, unique: true })
  email!: string;

  @Field({ length: 150 })
  firstName!: string;

  @Field({ nullable: true, hidden: true })
  password?: string;

  @Field({ type: 'boolean', default: true })
  isActive = true;
}
```

**2. Service** — inherits the full CRUD contract; override only what is special:

```ts
@Injectable()
export class UserService extends BaseService<
  User,
  CreateUserDto,
  UpdateUserDto,
  UserRepo // optional: only when the module has a custom repository
> {
  // custom business rules, hooks or overrides
}
```

**3. Controller** — routes are generated from the configuration object:

```ts
@Controller('users')
@ApiTags('users')
export class UserController extends BaseController({
  entity: User,
  softDelete: true,
  dto: {
    create: CreateUserDto,
    update: UpdateUserDto,
    condition: UserConditionDto,
    import: ImportUserDto,
  },
  export: { fileName: 'users.xlsx' },
}) {
  constructor(private readonly userService: UserService) {
    super(userService);
  }
}
```

This produces:

| Method   | Route                | Description                             |
| :------- | :------------------- | :-------------------------------------- |
| `GET`    | `/users`             | Paginated list (`PageResult`)           |
| `GET`    | `/users/many`        | Plain array, capped by `limit`          |
| `GET`    | `/users/:id`         | Single record or `404`                  |
| `POST`   | `/users`             | Create                                  |
| `PUT`    | `/users/:id`         | Update by id                            |
| `PUT`    | `/users/bulk`        | Update all records matching a condition |
| `DELETE` | `/users/:id`         | Delete (soft delete when enabled)       |
| `DELETE` | `/users/bulk`        | Delete all records matching a condition |
| `POST`   | `/users/:id/restore` | Restore a soft-deleted record           |

Add a dedicated repository (extending `RawRepository<E>` or `OrmRepository<E>`)
only when the module needs custom queries.

### VS Code snippets

Type `ovget` inside a service class and press `Ctrl + Space` to insert an
override of `getById`, `getOne`, `getMany` or `getPage`. Other prefixes:
`ovcreate`, `ovinsertMany`, `ovupdateById`, `ovupdateOne`, `ovupdateMany`,
`ovupdateManyByIds`, `ovdeleteById`, `ovdeleteOne`, `ovdeleteMany`,
`ovdeleteManyByIds`. Snippets live in `.vscode/base-service.code-snippets`.

## Query API

List routes accept a uniform, allow-listed query string:

```http
GET /users?filter[role][eq]=admin&filter[createdAt][between]=2026-01-01,2026-12-31
          &q=john&sort=-createdAt,lastName&fields=id,email,firstName
          &page=2&limit=20
```

| Parameter                 | Description                                                                                      |
| :------------------------ | :----------------------------------------------------------------------------------------------- |
| `filter[field][op]=value` | Operators: `eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `in`, `nin`, `like`, `ilike`, `between`, `null` |
| `q` (or `search`)         | Case-insensitive search across the resource's searchable fields                                  |
| `sort`                    | Comma-separated fields, prefix `-` for descending                                                |
| `fields`                  | Sparse field selection                                                                           |
| `page`, `limit`           | Defaults `1` / `10`; `limit` is capped per resource (100 by default, 1000 absolute)              |
| `withTotal`               | Include the total count in paginated responses                                                   |
| `withDeleted`             | Include soft-deleted rows (when permitted)                                                       |

Fields that are not declared filterable, sortable or searchable are rejected
with a `400` error instead of being silently ignored.

## Excel import / export

Enable `import` and/or `export` on a controller to mount:

| Method | Route                        | Description                                              |
| :----- | :--------------------------- | :------------------------------------------------------- |
| `GET`  | `/<path>/import/template`    | Download an `.xlsx` template derived from the import DTO |
| `POST` | `/<path>/import/validate`    | Validate an uploaded workbook row by row                 |
| `POST` | `/<path>/import/errors.xlsx` | Download the workbook annotated with row errors          |
| `POST` | `/<path>/import/commit`      | Persist validated rows in batches                        |
| `GET`  | `/<path>/export.xlsx`        | Export the filtered list as `.xlsx`                      |

A `beforeSave` hook lets a module transform rows before persistence (for
example, hashing imported passwords).

## Authentication & security

| Endpoint                                 | Description                               |
| :--------------------------------------- | :---------------------------------------- |
| `POST /auth/register`                    | Create a local account                    |
| `POST /auth/login`                       | Issue an access token and a refresh token |
| `POST /auth/refresh`                     | Rotate the refresh token                  |
| `POST /auth/logout`                      | Revoke the current session                |
| `POST /auth/logout-all`                  | Revoke every session of the user          |
| `GET /auth/me`                           | Current principal                         |
| `GET /auth/google`, `GET /auth/facebook` | OAuth sign-in (optional)                  |

Design highlights:

- Access tokens carry a session id; every request checks that the session is not
  revoked and the user is active, so logout and account suspension take effect
  immediately.
- Refresh tokens are random, rotated on every use and stored only as SHA-256
  hashes in the `sessions` table.
- Failed logins increment a counter and temporarily lock the account.
- Routes are private by default; `@Public()` opts out and `@Authorize(Role...)`
  restricts by role.
- Global rate limiting, request timeouts, a 5 MB JSON body limit and
  parameterised SQL in the raw PostgreSQL adapter.

See [`docs/auth-architecture.md`](docs/auth-architecture.md) and
[`docs/auth-security.md`](docs/auth-security.md) for the full design.

## Testing

```bash
npm test            # unit tests (Jest)
npm run test:cov    # unit tests with coverage
npm run test:e2e    # end-to-end tests (requires a reachable database)
```

The unit suite covers the query parser, both repository adapters (PostgreSQL
and MongoDB), the Excel exchange pipeline, auth hardening and role policies.

## Project scripts

| Script                                 | Description                          |
| :------------------------------------- | :----------------------------------- |
| `npm run start:dev`                    | Start in watch mode                  |
| `npm run build` / `npm run start:prod` | Compile and run the production build |
| `npm run lint` / `npm run lint:fix`    | Lint, optionally auto-fix            |
| `npm run format`                       | Format sources with Prettier         |
| `npm run db:migration:create`          | Create a MikroORM migration          |
| `npm run db:migration:up` / `down`     | Apply or roll back migrations        |
| `npm run db:seed`                      | Seed the initial admin account       |

## Further documentation

The `docs/` folder contains detailed design notes (currently in Vietnamese):

- [`docs/base-v2.md`](docs/base-v2.md) — base layer vocabulary, repository
  architecture and module conventions
- [`docs/auth-architecture.md`](docs/auth-architecture.md) — authentication and
  authorization design decisions
- [`docs/auth-security.md`](docs/auth-security.md) — security controls and
  threat model

## Contributing

Issues and pull requests are welcome.

1. Fork the repository and create a branch from `main`.
2. Keep changes focused; follow the existing base-class conventions.
3. Run `npm run lint` and `npm test` before opening a pull request.
4. Describe the problem and the behaviour change in the pull request.

## License

Released under the [MIT License](LICENSE).
