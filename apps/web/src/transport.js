import { io } from 'socket.io-client';
import { pollingRoom } from '../../../packages/shared/src/polling.js';

export function roomConnection(base, options) {
  return import.meta.env.VITE_TRANSPORT === 'polling' ? pollingRoom(base) : io(base, options);
}
