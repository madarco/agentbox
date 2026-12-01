// Every domain's procedures, composed in the contract's shape. A domain moves
// onto the contract by adding its router here.
import { devicesRouter } from '@/app/(devices)/lib/procedures';
import { projectsRouter } from '@/app/(projects)/lib/procedures';
import { hub } from './orpc';

export const hubRouter = hub.router({
  devices: devicesRouter,
  projects: projectsRouter,
});
