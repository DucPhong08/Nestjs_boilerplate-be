import { Inject, Logger, Optional } from '@nestjs/common';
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
import type { IAuthUser } from '@/common/interfaces/auth-user.interface';
import {
  WS_AUTH_VERIFIER,
  type WsAuthVerifier,
} from '@/common/interfaces/ws-auth.interface';

interface AuthenticatedSocket extends Socket {
  userId?: string;
  user?: IAuthUser;
}

const roomOf = (userId: string): string => `user:${userId}`;

@WebSocketGateway({
  cors: { origin: true, credentials: true },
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
  ) {}

  afterInit(): void {
    this.logger.log('Khởi tạo WebSocket Gateway thành công');
  }

  async handleConnection(client: AuthenticatedSocket): Promise<void> {
    try {
      const { auth, headers } = client.handshake as {
        auth?: { token?: string };
        headers: { authorization?: string };
      };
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
      const initialAuth = verifier.authenticate(token);
      client.use((_packet, next) => {
        void initialAuth
          .then(() => verifier.authenticate(token))
          .then(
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

      const { user, exp } = await initialAuth;
      if (!client.connected) return;

      client.userId = user.id;
      client.user = user;

      if (exp) {
        const timer = setTimeout(
          () => client.disconnect(true),
          Math.max(0, exp * 1000 - Date.now()),
        );
        client.once('disconnect', () => clearTimeout(timer));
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
