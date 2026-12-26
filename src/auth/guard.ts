import type { FastifyRequest } from 'fastify';
import { forbidden, unauthorized } from '../shared/errors.js';

export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';
export interface Actor {
  id: string;
  role: Role;
}

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: { sub: string; role: Role };
    user: { sub: string; role: Role };
  }
}
declare module 'fastify' {
  interface FastifyRequest {
    actor: Actor;
  }
}

/** Route guard: a valid token, and optionally one of the given roles. */
export const requireRole =
  (...roles: Role[]) =>
  async (req: FastifyRequest): Promise<void> => {
    try {
      await req.jwtVerify();
    } catch {
      throw unauthorized();
    }
    req.actor = { id: req.user.sub, role: req.user.role };
    if (roles.length > 0 && !roles.includes(req.actor.role)) {
      throw forbidden(`This needs role: ${roles.join(' or ')}`);
    }
  };

/** Riders act only as themselves; admins may act for anyone. */
export function requireSelf(actor: Actor, id: string): void {
  if (actor.role !== 'admin' && actor.id !== id) throw forbidden('This belongs to another account');
}
