// Every domain's procedures, composed in the contract's shape. A domain moves
// onto the contract by adding its router here.
import { benchmarksRouter } from '@/app/(benchmarks)/lib/procedures';
import { devicesRouter } from '@/app/(devices)/lib/procedures';
import { accountsRouter } from '@/app/(subscriptions)/lib/procedures';
import { skillsRouter } from '@/app/(skills)/lib/procedures';
import { hub } from './orpc';

export const hubRouter = hub.router({
  devices: devicesRouter,
  benchmarks: benchmarksRouter,
  accounts: accountsRouter,
  skills: skillsRouter,
});
