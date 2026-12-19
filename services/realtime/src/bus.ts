import type { Server } from 'socket.io';

/** Delivery targets. Every socket joins user:{id} and device:{id}:{deviceId}. */
export type Bus = {
  toUser(userId: string, event: string, data: unknown, exceptSocketId?: string): void;
  toUsers(userIds: string[], event: string, data: unknown, exceptSocketId?: string): void;
  toDevice(userId: string, deviceId: string, event: string, data: unknown): void;
  toRoom(room: string, event: string, data: unknown): void;
};

export const userRoom = (userId: string) => `user:${userId}`;
export const deviceRoom = (userId: string, deviceId: string) => `device:${userId}:${deviceId}`;
export const presenceRoom = (userId: string) => `presence:${userId}`;

export function socketBus(io: Server): Bus {
  return {
    toUser(userId, event, data, exceptSocketId) {
      const target = io.to(userRoom(userId));
      (exceptSocketId ? target.except(exceptSocketId) : target).emit(event, data);
    },
    toUsers(userIds, event, data, exceptSocketId) {
      if (!userIds.length) return;
      const target = io.to(userIds.map(userRoom));
      (exceptSocketId ? target.except(exceptSocketId) : target).emit(event, data);
    },
    toDevice(userId, deviceId, event, data) {
      io.to(deviceRoom(userId, deviceId)).emit(event, data);
    },
    toRoom(room, event, data) {
      io.to(room).emit(event, data);
    },
  };
}
