// Every domain's procedures, composed in the contract's shape. A domain moves
// onto the contract by adding its router here.
import { devicesRouter } from '@/app/(devices)/lib/procedures';
import { accountsRouter } from '@/app/(subscriptions)/lib/procedures';
import { historyRouter } from '@/app/(history)/lib/procedures';
import { usageRouter } from '@/app/(usage)/lib/procedures';
import { skillsRouter } from '@/app/(skills)/lib/procedures';
import { projectsRouter } from '@/app/(projects)/lib/procedures';
import { hub } from './orpc';

export const hubRouter = hub.router({
  devices: devicesRouter,
  accounts: accountsRouter,
  history: historyRouter,
  usage: usageRouter,
  skills: skillsRouter,
  projects: projectsRouter,
});
