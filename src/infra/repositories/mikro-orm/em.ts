import { AsyncLocalStorage } from 'node:async_hooks';
import { RequestContext, type EntityManager } from '@mikro-orm/core';
import { SqlEntityManager } from '@mikro-orm/postgresql';
import { AppError } from '@/common/errors/app.error';
import { toQmarkSql } from '../common/helpers';
import type { TxHandle } from '../common/repository';

const txStorage = new AsyncLocalStorage<ReadonlyMap<symbol, EntityManager>>();
const rootEmScopes = new WeakMap<EntityManager, symbol>();

export function isMongoEm(em: EntityManager): boolean {
  return em.getPlatform().usesDifferentSerializedPrimaryKey();
}

export function hasMikroTx(
  scopeKey: symbol,
  tx?: TxHandle,
  detached?: boolean,
): boolean {
  if (detached) return false;
  if (tx !== undefined && tx !== null) return true;
  return txStorage.getStore()?.has(scopeKey) ?? false;
}

export function getRootEmScopeKey(rootEm: EntityManager): symbol {
  let key = rootEmScopes.get(rootEm);
  if (!key) {
    key = Symbol('mikro_tx_scope');
    rootEmScopes.set(rootEm, key);
  }
  return key;
}

function narrowMikroEm(tx?: TxHandle): EntityManager | undefined {
  if (tx === undefined || tx === null) return undefined;
  const cand = tx as Partial<EntityManager>;
  if (
    typeof tx !== 'object' ||
    typeof cand.findOne !== 'function' ||
    typeof cand.transactional !== 'function' ||
    typeof cand.getConnection !== 'function'
  ) {
    throw AppError.badRequest('INVALID_TX_HANDLE');
  }
  return tx as EntityManager;
}

export function activeEm(
  rootEm: EntityManager,
  scopeKey: symbol,
  tx?: TxHandle,
  detached?: boolean,
): EntityManager {
  const explicit = narrowMikroEm(tx);
  if (explicit) return explicit;
  if (!detached) {
    const current = txStorage.getStore()?.get(scopeKey);
    if (current) return current;
    const request = RequestContext.getEntityManager(rootEm.name);
    if (rootEm.global && request?.getDriver() === rootEm.getDriver()) {
      return request;
    }
  }
  return rootEm.fork({ clear: true });
}

export function runMikroTx<T>(
  rootEm: EntityManager,
  scopeKey: symbol,
  fn: (tx: TxHandle) => Promise<T>,
  existingTx?: TxHandle,
): Promise<T> {
  const base = activeEm(rootEm, scopeKey, existingTx);
  const run = (txEm: EntityManager) => {
    const next = new Map(txStorage.getStore());
    next.set(scopeKey, txEm);
    return txStorage.run(next, () => fn(txEm));
  };
  if (isMongoEm(rootEm) && base.getTransactionContext()) return run(base);
  return base.transactional(run);
}

export async function execMikroRaw<R>(
  em: EntityManager,
  sql: string,
  params: readonly unknown[],
): Promise<R[]> {
  if (!(em instanceof SqlEntityManager)) {
    throw AppError.badRequest('QUERY_BUILDER_REQUIRES_SQL_DRIVER');
  }
  const compiled = toQmarkSql(sql, params);
  const res: unknown = await em.execute(compiled.sql, compiled.params);
  if (Array.isArray(res)) return res as R[];
  if (
    typeof res === 'object' &&
    res !== null &&
    Array.isArray((res as { rows?: unknown }).rows)
  ) {
    return (res as { rows: R[] }).rows;
  }
  return [];
}
