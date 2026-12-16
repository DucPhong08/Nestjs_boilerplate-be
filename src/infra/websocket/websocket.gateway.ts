import { Inject, Logger, Module, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
  WsException,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import type { AuthUser } from '@/common/interfaces/auth-user';
import { resolveCorsOrigins, type AppConfig } from '@/config/configuration';

export const WS_AUTH_VERIFIER = Symbol('WS_AUTH_VERIFIER');

export interface WsAuthResult {
  user: AuthUser;
  exp?: number;
}

export interface WsAuthVerifier {
  authenticate(token: string): Promise<WsAuthResult>;
}

interface AuthenticatedSocket extends Socket {
  userId?: string;
  user?: AuthUser;
}

export const WS_PACKET_AUTH_TTL_MS = 5_000;
export const MAX_TIMEOUT_MS = 2_147_483_647;

const roomOf = (userId: string): string => `user:${userId}`;

export function isWsOriginAllowed(
  origin: string | undefined,
  policy: boolean | readonly string[],
): boolean {
  if (policy === true) return true;
  if (!origin) return true;
  if (policy === false) return false;
  return policy.includes(origin);
}

export function scheduleExpiry(
  expEpochSec: number,
  onExpire: () => void,
  nowFn: () => number = Date.now,
): () => void {
  let activeTimer: ReturnType<typeof setTimeout> | undefined;
  let cancelled = false;
  const expMs = expEpochSec * 1000;

  const arm = () => {
    if (cancelled) return;
    const remaining = expMs - nowFn();
    if (remaining <= 0) {
      onExpire();
      return;
    }
    const delay = Math.min(remaining, MAX_TIMEOUT_MS);
    activeTimer = setTimeout(() => {
      if (cancelled) return;
      if (expMs - nowFn() <= 0) onExpire();
      else arm();
    }, delay);
  };

  arm();
  return () => {
    cancelled = true;
    if (activeTimer !== undefined) clearTimeout(activeTimer);
  };
}

function packetAuth(
  verifier: WsAuthVerifier,
  token: string,
  initialResult: WsAuthResult,
  ttlMs = WS_PACKET_AUTH_TTL_MS,
): () => Promise<WsAuthResult> {
  let cached: { result: WsAuthResult; verifiedAt: number } | undefined = {
    result: initialResult,
    verifiedAt: Date.now(),
  };
  let inFlight: Promise<WsAuthResult> | undefined;

  return () => {
    const now = Date.now();
    if (cached) {
      if (cached.result.exp && now >= cached.result.exp * 1000) {
        return Promise.reject(new Error('Token expired'));
      }
      if (now - cached.verifiedAt < ttlMs) {
        return Promise.resolve(cached.result);
      }
    }
    if (inFlight) return inFlight;

    const req = verifier.authenticate(token).then(
      (res) => {
        cached = { result: res, verifiedAt: Date.now() };
        inFlight = undefined;
        return res;
      },
      (err: unknown) => {
        cached = undefined;
        inFlight = undefined;
        throw err instanceof Error ? err : new Error(String(err));
      },
    );
    inFlight = req;
    return req;
  };
}

@WebSocketGateway({
  cors: {
    origin: (
      origin: string | undefined,
      callback: (err: Error | null, allow?: boolean) => void,
    ) => {
      if (isWsOriginAllowed(origin, resolveCorsOrigins())) {
        callback(null, true);
      } else {
        callback(new Error('CORS origin not allowed'), false);
      }
    },
    credentials: true,
  },
  namespace: '/',
})
export class WebsocketGateway
  implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect
{
  @WebSocketServer()
  server!: Server;

  private readonly logger = new Logger(WebsocketGateway.name);
  private readonly userSockets = new Map<string, Set<string>>();

  constructor(
    @Optional()
    @Inject(WS_AUTH_VERIFIER)
    private readonly authVerifier?: WsAuthVerifier,
    @Optional()
    private readonly configService?: ConfigService,
  ) {}

  afterInit(): void {
    this.logger.log('Khởi tạo WebSocket Gateway thành công');
  }

  private corsPolicy(): boolean | readonly string[] {
    return (
      this.configService?.get<AppConfig>('app')?.corsOrigins ??
      resolveCorsOrigins()
    );
  }

  async handleConnection(client: AuthenticatedSocket): Promise<void> {
    try {
      const { auth, headers } = client.handshake as {
        auth?: { token?: string };
        headers: { authorization?: string; origin?: string };
      };
      if (!isWsOriginAllowed(headers?.origin, this.corsPolicy())) {
        this.logger.warn(`Client ${client.id} bị từ chối bởi chính sách CORS`);
        client.disconnect(true);
        return;
      }

      const token =
        auth?.token ??
        headers.authorization?.replace(/^Bearer\s+/i, '') ??
        null;

      if (!token || !this.authVerifier) {
        this.logger.warn(
          `Client ${client.id} kết nối thiếu token hoặc bộ xác thực`,
        );
        client.disconnect();
        return;
      }

      const verifier = this.authVerifier;
      const initialResult = await verifier.authenticate(token);
      if (!client.connected) return;

      const verifyPacket = packetAuth(verifier, token, initialResult);

      client.use((_packet, next) => {
        void verifyPacket().then(
          ({ user }) => {
            client.user = user;
            next();
          },
          () => {
            next(new Error('Unauthorized'));
            client.disconnect(true);
          },
        );
      });

      const { user, exp } = initialResult;

      client.userId = user.id;
      client.user = user;

      if (exp) {
        const cancelExpiry = scheduleExpiry(exp, () => client.disconnect(true));
        client.once('disconnect', cancelExpiry);
      }

      let sockets = this.userSockets.get(user.id);
      if (!sockets) {
        sockets = new Set<string>();
        this.userSockets.set(user.id, sockets);
      }
      sockets.add(client.id);

      await client.join(roomOf(user.id));
      this.logger.log(
        `User ${user.id} kết nối (${client.id}) | clients: ${this.clientCount()}`,
      );

      client.emit('connected', { userId: user.id, socketId: client.id });
    } catch (err) {
      this.logger.warn(
        `Xác thực thất bại cho client ${client.id}: ${err instanceof Error ? err.message : String(err)}`,
      );
      client.disconnect();
    }
  }

  handleDisconnect(client: AuthenticatedSocket): void {
    const userId = client.userId;
    if (userId) {
      const sockets = this.userSockets.get(userId);
      sockets?.delete(client.id);
      if (sockets?.size === 0) this.userSockets.delete(userId);
    }
    this.logger.log(
      `User ${userId ?? 'unknown'} ngắt kết nối (${client.id}) | clients: ${this.clientCount()}`,
    );
  }

  @SubscribeMessage('message')
  onMessage(
    @MessageBody() data: unknown,
    @ConnectedSocket() client: AuthenticatedSocket,
  ): void {
    client.emit('message', { echo: data, userId: client.userId });
  }

  @SubscribeMessage('join-room')
  async onJoinRoom(
    @MessageBody() room: string,
    @ConnectedSocket() client: AuthenticatedSocket,
  ): Promise<void> {
    if (!client.userId || room !== roomOf(client.userId)) {
      throw new WsException('Forbidden room');
    }
    await client.join(room);
    client.emit('joined-room', { room });
  }

  @SubscribeMessage('leave-room')
  async onLeaveRoom(
    @MessageBody() room: string,
    @ConnectedSocket() client: AuthenticatedSocket,
  ): Promise<void> {
    if (!client.userId || room !== roomOf(client.userId)) {
      throw new WsException('Forbidden room');
    }
    await client.leave(room);
    client.emit('left-room', { room });
  }

  broadcast(event: string, data: unknown): void {
    this.server.emit(event, data);
  }

  sendToRoom(room: string, event: string, data: unknown): void {
    this.server.to(room).emit(event, data);
  }

  sendToUser(userId: string, event: string, data: unknown): void {
    this.server.to(roomOf(userId)).emit(event, data);
  }

  sendToSocket(socketId: string, event: string, data: unknown): void {
    this.server.to(socketId).emit(event, data);
  }

  isUserOnline(userId: string): boolean {
    return this.userSockets.has(userId);
  }

  userSocketCount(userId: string): number {
    return this.userSockets.get(userId)?.size ?? 0;
  }

  onlineUserIds(): string[] {
    return Array.from(this.userSockets.keys());
  }

  clientCount(): number {
    return (
      this.server?.engine?.clientsCount ??
      this.server?.sockets?.sockets?.size ??
      0
    );
  }

  onlineCount(): number {
    return this.userSockets.size;
  }
}

@Module({
  providers: [WebsocketGateway],
  exports: [WebsocketGateway],
})
export class WebsocketModule {}
