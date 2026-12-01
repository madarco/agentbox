// Every domain's procedures, composed in the contract's shape. A domain moves
// onto the contract by adding its router here.
import { devicesRouter } from '@/app/(devices)/lib/procedures';
import {
  managersRouter,
  tasksRouter,
  workspacesRouter,
} from '@/app/(workspaces)/lib/procedures';
import { hub } from './orpc';

export const hubRouter = hub.router({
  devices: devicesRouter,
  workspaces: workspacesRouter,
  managers: managersRouter,
  tasks: tasksRouter,
});
