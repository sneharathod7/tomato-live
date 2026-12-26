import type { Role } from '../auth/guard.js';

export const STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] as const;
export type Status = (typeof STATUSES)[number];

/**
 * The whole state machine: from -> to -> who may do it. Anything absent is illegal.
 * Cancellation: customers until the food is ready, restaurants until pickup,
 * and nobody once the rider has the food.
 */
const TRANSITIONS: Record<Status, Partial<Record<Status, Role[]>>> = {
  PLACED: { ACCEPTED: ['restaurant', 'admin'], CANCELLED: ['customer', 'restaurant', 'admin'] },
  ACCEPTED: { READY: ['restaurant', 'admin'], CANCELLED: ['customer', 'restaurant', 'admin'] },
  READY: { PICKED_UP: ['rider', 'admin'], CANCELLED: ['restaurant', 'admin'] },
  PICKED_UP: { DELIVERED: ['rider', 'admin'] },
  DELIVERED: {},
  CANCELLED: {},
};

export const allowedNext = (from: Status) => Object.keys(TRANSITIONS[from]) as Status[];
export const isLegal = (from: Status, to: Status) => TRANSITIONS[from][to] !== undefined;
export const mayMove = (from: Status, to: Status, role: Role) => TRANSITIONS[from][to]?.includes(role) ?? false;
export const isFinal = (status: Status) => allowedNext(status).length === 0;
