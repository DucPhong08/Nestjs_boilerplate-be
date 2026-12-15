import type { IAuthUser } from './auth-user.interface';

export const WS_AUTH_VERIFIER = Symbol('WS_AUTH_VERIFIER');

export interface WsAuthVerifier {
  authenticate(token: string): Promise<{ user: IAuthUser; exp?: number }>;
}
